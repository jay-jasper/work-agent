import {onTestFinished} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {Unsure} from '../../src/connect/kit.ts'
import {received, type Outgoing} from '../../src/connect/manager.ts'
import {readManifest} from '../../src/connect/manifest.ts'
import {text} from '../../src/errors.ts'
import type {Message} from '../../src/flow/deskstore.ts'
import {sleep} from '../../src/sync.ts'
import {tempDir} from '../flow/git.ts'

export const CONNECTORS = join(import.meta.dir, '..', '..', 'connectors')

export interface Given { settings?: Record<string, string>; secrets?: Record<string, string>; position?: unknown; since?: Date; data?: string; files?: number; /** An empty one if it is left out. */ home?: string; /** Which server stands for which host; '*' for all others. */ hosts?: Record<string, string>; /** How much faster timers are. */ speed?: number }

/**
 * Keeps a connector that is tested from the internet, also one whose library connects in a way that preload.ts does not
 * see, such as ws. shortcut: only on macOS; elsewhere run the tests without a network.
 */
const CUT = process.platform === 'darwin'
  ? ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*") (remote unix-socket))'] : []

/** The connectors as machine code. */
const NATIVE = process.env.NATIVE_CONNECTORS

/** A connector of this repository that runs as in the workstation, with a test in the place of the workstation. */
export class Running {
  readonly messages: Message[] = []
  /** Like 'on' or 'retrying why'. */
  readonly states: string[] = []
  readonly asked: {id: string; label: string; kind: string}[] = []
  readonly shown: {kind: string; value: string; label: string}[] = []
  /** What was downloaded, by the id of its message. */
  readonly files = new Map<string, string>()
  /** Why messages were not used. */
  readonly unusable: string[] = []
  position: unknown
  stderr = ''
  /** Decides what happens to a message: '' stores it, anything else refuses it. */
  refuse: (m: Message) => string = () => ''
  readonly #data: string
  readonly #sent = new Map<number, (o: Record<string, unknown>) => void>()
  readonly #p: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  readonly #read: Promise<unknown>

  constructor(readonly name: string, given: Given) {
    this.position = given.position ?? null
    this.#data = given.data ?? tempDir()
    const program = NATIVE ? [NATIVE, name] : [process.execPath, '--no-env-file', '--preload', join(import.meta.dir, 'preload.ts'), 'main.ts']
    this.#p = Bun.spawn([...CUT, ...program], {
      cwd: join(CONNECTORS, name), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: {
        PATH: process.env.PATH ?? '', HOME: given.home ?? tempDir(), FAKE_HOSTS: JSON.stringify(given.hosts ?? {}), SPEED: String(given.speed ?? 30),
      },
    })
    this.#send({
      type: 'start', v: 1, settings: given.settings ?? {}, secrets: given.secrets ?? {}, position: this.position,
      since: (given.since ?? new Date(Date.now() - 86_400_000)).toISOString(), data: this.#data, files: given.files ?? 0,
    })
    this.#read = Promise.all([
      this.#lines(this.#p.stdout, line => this.#hear(JSON.parse(line) as Record<string, unknown>)),
      this.#lines(this.#p.stderr, line => { this.stderr += `${line}\n` }),
    ])
  }

  #send(o: object): void {
    void this.#p.stdin.write(`${JSON.stringify(o)}\n`)
    void this.#p.stdin.flush()
  }

  async #lines(from: ReadableStream<Uint8Array>, each: (line: string) => void): Promise<void> {
    let rest = ''
    const decoder = new TextDecoder()
    for await (const part of from) {
      const all = (rest + decoder.decode(part, {stream: true})).split('\n')
      rest = all.pop()!
      for (const line of all) if (line !== '') each(line)
    }
  }

  #hear(o: Record<string, unknown>): void {
    switch (o.type) {
      case 'status':
        this.states.push(`${String(o.state)} ${String(o.detail)}`.trim())
        return
      case 'message': {
        let m: Message | undefined
        try {
          m = received(this.name, o)
        } catch (e) {
          this.unusable.push(text(e)) // it counts as stored, as in the workstation
        }
        const {path} = (o.file ?? {}) as {path?: string}
        if (path) this.files.set(String(o.id), readFileSync(join(this.#data, 'files', path), 'latin1'))
        const why = m ? this.refuse(m) : ''
        if (m && why === '') this.messages.push(m)
        return this.#send(why === '' ? {type: 'saved', n: o.n} : {type: 'refused', n: o.n, why})
      }
      case 'sent':
        this.#sent.get(Number(o.n))?.(o)
        return
      case 'position':
        this.position = o.value
        return
      case 'ask':
        this.asked.push(o as never)
        return
      case 'show':
        this.shown.push(o as never)
    }
  }

  answer(value: string): void { this.#send({type: 'answer', id: this.asked.at(-1)!.id, value}) }

  /** Sends as the user and returns the id of the message. Rejects with why it was not sent. */
  send(m: Partial<Outgoing>): Promise<string> {
    const n = this.#sent.size + 1
    return new Promise((done, no) => {
      this.#sent.set(n, o => (typeof o.why === 'string' ? no(new (o.unsure ? Unsure : Error)(o.why)) : done(String(o.id))))
      this.#send({type: 'send', n, chat: '', thread: '', reply: '', text: '', ...m})
    })
  }

  /** Waits until ok. Throws with what the connector said if that takes too long. */
  async until(what: string, ok: () => boolean, ms = 8000): Promise<void> {
    for (const end = Date.now() + ms; !ok(); await sleep(10)) {
      if (Date.now() > end) throw new Error(`waited in vain until ${what}\nstates: ${this.states.join(' | ')}\nmessages: ${this.messages.length}\n${this.stderr.slice(-2000)}`)
    }
  }
  /** Waits for n messages and returns them. */
  async got(n: number): Promise<Message[]> {
    await this.until(`there are ${n} messages`, () => this.messages.length >= n)
    return this.messages
  }
  on(): Promise<void> { return this.until('it is connected', () => this.states.includes('on')) }

  /** Has it stop as the workstation does, and returns its exit code. */
  async stop(): Promise<number> {
    void this.#p.stdin.end()
    const timer = setTimeout(() => this.#p.kill('SIGKILL'), 5000)
    const code = await this.#p.exited
    clearTimeout(timer)
    await this.#read
    return this.#p.signalCode ? -1 : code
  }
}

/** Runs the connector called name until the test ends. */
export function run(name: string, given: Given = {}): Running {
  readManifest(name, readFileSync(join(CONNECTORS, name, 'connector.json'), 'utf8'))
  const r = new Running(name, given)
  onTestFinished(async () => { await r.stop() })
  return r
}

export type Answer = (path: string, req: Request, server: Bun.Server<unknown>) => unknown

/** A server that stands for the chat service. What answer returns is sent as JSON if it is no Response. */
export function fake(answer: Answer, websocket?: Bun.WebSocketHandler<unknown>): string {
  const s = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0, ...(websocket ? {websocket} : {}),
    fetch: async (req: Request, server: Bun.Server<unknown>) => {
      const r = await answer(new URL(req.url).pathname, req, server)
      return r === undefined ? undefined : r instanceof Response ? r : Response.json(r)
    },
  } as never) as Bun.Server<unknown>
  onTestFinished(() => s.stop(true))
  return `http://127.0.0.1:${s.port}`
}

/** What tests compare of a message. */
export const brief = (m: Message) => ({
  chat: `${m.chat_id} ${m.chat_name}`, from: `${m.sender_id} ${m.sender_name}`, id: m.message_id, text: m.text, at: m.created_at.toISOString(),
  ...(m.is_self ? {self: true} : {}), ...(m.is_mention_me ? {me: true} : {}), ...(m.thread_id ? {thread: m.thread_id} : {}), ...(m.media_type ? {file: `${m.media_type} ${m.media_name} ${m.media_size}`} : {}),
})

/** A port that nobody listens on. */
export async function freePort(): Promise<number> {
  const s = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: () => new Response('')})
  const {port} = s
  await s.stop(true)
  return port!
}
