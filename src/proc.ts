import {delimiter, isAbsolute} from 'node:path'
import {Fault, text} from './errors.ts'
import {sleep, timedOut} from './sync.ts'

/** How long a group gets between SIGTERM and SIGKILL, and leftover children to close their pipes. Tests shorten it. */
export const grace = {ms: 5000}

export interface Command {
  argv: readonly string[]
  cwd: string
  env: Record<string, string>
  stdin?: string
  /** stdout and stderr in one, in the order of writing. */
  merge?: boolean
  /** What the command is called in errors, such as 会话. */
  what?: string
}

export interface Ran {
  stdout: string
  stderr: string
  /** Set after a non-zero exit. */
  exit?: Fault
  /** A timeout, a cancellation, or a command that cannot run. The output up to then is kept. */
  error?: Fault
}

/** What a program writes, without its middle if it writes more than a session or a test run ever should. */
export class Output {
  #head: Buffer[] = []
  #tail: Buffer[] = []
  #headSize = 0
  #tailSize = 0
  #dropped = false
  constructor(readonly half = 16 << 20) {}

  add(b: Buffer): void {
    if (this.#headSize < this.half) {
      const part = b.subarray(0, this.half - this.#headSize)
      this.#head.push(part)
      this.#headSize += part.length
      b = b.subarray(part.length)
    }
    if (b.length === 0) return
    this.#tail.push(b)
    this.#tailSize += b.length
    if (this.#tailSize > 2 * this.half) this.#trim()
  }

  #trim(): void {
    const all = Buffer.concat(this.#tail)
    if (all.length <= this.half) return
    this.#dropped = true
    this.#tail = [Buffer.from(all.subarray(all.length - this.half))]
    this.#tailSize = this.half
  }

  toString(): string {
    this.#trim()
    const [head, tail] = [Buffer.concat(this.#head), Buffer.concat(this.#tail)]
    return this.#dropped ? `${head.toString()}\n…（输出太长，中间的没有保留）\n${tail.toString()}` : Buffer.concat([head, tail]).toString()
  }
}

/** Signals a whole group. Returns false if nothing of it is left. */
export function killGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(-pid, signal)
  } catch {
    return false
  }
}

export interface Child {
  pid: number
  /** What it ended with: a code, or the name of a signal. */
  exited: Promise<{code: number; signal?: string}>
  /** Reports whether all that it wrote has arrived, which it has not if a child of it still holds the pipes after ms. */
  drained(ms: number): Promise<boolean>
  /** Stops reading. */
  leave(): void
}

/**
 * Starts a program as the leader of a new process group, so that a Ctrl-C at the daemon does not reach it. Throws if it
 * cannot run. This is Bun.spawn and not node:child_process, which in Bun 1.4 now and then loses the exit and close
 * events of a program that has long ended, and then its caller waits forever.
 */
export function launch(
  argv: readonly string[], o: {cwd: string; env: Record<string, string>; stdin?: string | Buffer}, onOut: (b: Buffer) => void, onErr: (b: Buffer) => void,
): Child {
  const p = Bun.spawn([...argv], {cwd: o.cwd, env: o.env, detached: true, stdin: Buffer.from(o.stdin ?? ''), stdout: 'pipe', stderr: 'pipe'})
  const readers = [p.stdout.getReader(), p.stderr.getReader()]
  const read = async (from: (typeof readers)[number], to: (b: Buffer) => void) => {
    for (;;) {
      const {done, value} = await from.read()
      if (done) return
      to(Buffer.from(value))
    }
  }
  const all = Promise.all([read(readers[0]!, onOut), read(readers[1]!, onErr)]).then(() => true, () => false)
  return {
    pid: p.pid,
    exited: p.exited.then(code => (p.signalCode ? {code, signal: String(p.signalCode)} : {code})),
    drained: async ms => {
      const enough = new AbortController()
      const ok = await Promise.race([all, sleep(ms, enough.signal).then(() => false)])
      enough.abort()
      return ok
    },
    leave: () => {
      for (const r of readers) r.cancel().catch(() => {})
    },
  }
}

/** The process groups that run now. A daemon keeps a list of them, so that what it leaves behind after a crash can be ended. */
export const groups = {running: new Set<number>(), changed: (): void => {}}

/** Runs a command in a process group of its own and leaves no process of that group behind. Never throws. */
export async function runGroup(signal: AbortSignal, c: Command): Promise<Ran> {
  const what = c.what ?? c.argv[0] ?? ''
  const stopped = (): Fault =>
    timedOut(signal) ? new Fault(`${what}超时`, ['environment', 'timeout'], signal.reason) : new Fault(`${what}已取消`, 'cancelled', signal.reason)
  if (signal.aborted) return {stdout: '', stderr: '', error: stopped()}

  const out = new Output()
  const err = new Output()
  let p: Child
  try {
    p = launch(c.argv, c, b => out.add(b), b => (c.merge ? out : err).add(b))
  } catch (e) { // no such program, or arguments that are too long or contain a NUL
    return {stdout: '', stderr: '', error: new Fault(`无法运行 ${c.argv[0]}: ${text(e)}`, 'environment', e)}
  }

  groups.running.add(p.pid)
  groups.changed()
  let running = true
  let stopSent = false
  let timer: Timer | undefined
  const stop = () => {
    stopSent = running
    killGroup(p.pid, 'SIGTERM') // first, because a program may have to stop processes in groups of their own
    timer = setTimeout(() => killGroup(p.pid, 'SIGKILL'), grace.ms)
  }
  signal.addEventListener('abort', stop, {once: true})
  const ended = await p.exited
  running = false
  const complete = await p.drained(grace.ms)
  signal.removeEventListener('abort', stop)
  clearTimeout(timer)
  // Callers look at the directory next, so nothing may still be on its way out.
  for (let i = 0; i < 200 && killGroup(p.pid, 'SIGKILL'); i++) await sleep(5)
  groups.running.delete(p.pid)
  groups.changed()
  if (!complete) await p.drained(200) // what held the pipes is gone now, unless it left the group
  p.leave()

  const ran: Ran = {stdout: out.toString(), stderr: err.toString()}
  // A program that ends with 0 because it was told to stop has not done its work.
  if (stopSent || (signal.aborted && (ended.code !== 0 || ended.signal))) ran.error = stopped()
  else if (ended.signal) ran.exit = new Fault(`signal: ${ended.signal}`)
  else if (ended.code !== 0) ran.exit = new Fault(`exit status ${ended.code}`)
  return ran
}

/**
 * Drops relative entries from PATH. Programs are started in worktrees, and Bun looks relative entries up from there: a
 * task could bring its own claude or git, past the checks of the engine.
 */
export function absolutePATH(): void {
  process.env.PATH = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter)
}

/** The environment of this program as a plain object. */
export const environ = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))
