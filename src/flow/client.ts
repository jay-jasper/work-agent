import {spawn} from 'node:child_process'
import {closeSync, existsSync, mkdirSync, openSync, renameSync, statSync} from 'node:fs'
import {request} from 'node:http'
import {join, resolve} from 'node:path'
import {loadConfig} from '../config.ts'
import {Fault, text, wrap} from '../errors.ts'
import {tryLock} from '../flock.ts'
import {environ} from '../proc.ts'
import {sleep} from '../sync.ts'
import {apiVersion, busy, Refusal, type DecideRequest, type Pong, type Status, type TextCard} from './api.ts'
import {KEEPER} from './crash.ts'
import {self, configChanged, lockPath, readConfigFile, readInfo, selfVersion, type ConfigFile, type DaemonInfo} from './daemon.ts'
import {enc} from './engine.ts'
import {emptyAssessment, type Assessment, type Step, type Task} from './types.ts'

const startWait = 5000
const stopWait = 30_000
const maxLog = 10 << 20

/** The connection failed. The daemon may have done what was asked all the same, unless it was never reached. */
export class NoAnswer extends Fault {
  constructor(e: unknown, readonly reached: boolean, readonly slow: boolean) {
    super(`daemon 没有回应: ${slow ? '等得太久' : text(e)}`, [], e)
  }
}

const TIMES = new Set(['CreatedAt', 'UpdatedAt', 'StartedAt', 'EndedAt'])
/** Lists that a daemon in Go answers as null are empty ones here. */
const filled = <T extends object>(empty: T, given: T): T =>
  ({...empty, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== null))}) as T

/** Talks to the daemon. It has no way to learn a page key or its URL. */
export class Client {
  /** What the user should know about the daemon, usually ''. */
  notice = ''
  /** The client's own, which the daemon has to follow. */
  config: ConfigFile = {path: '', hash: ''}
  /** Milliseconds. Creating a worktree of a big repository takes a while. */
  timeout = 2 * 60_000

  constructor(readonly info: DaemonInfo) {}

  // Not with fetch, which would send the token to the proxy of the environment.
  async call<T>(method: 'GET' | 'POST', path: string, given: unknown = {}): Promise<T> {
    const limit = AbortSignal.timeout(this.timeout)
    let reached = false
    const {status, answer} = await new Promise<{status: number; answer: string}>((done, fail) => {
      const lost = (e: unknown) => fail(new NoAnswer(e, reached, limit.aborted))
      const req = request({
        host: '127.0.0.1', port: this.info.port, path, method, agent: false, signal: limit, headers: {Authorization: `Bearer ${this.info.token}`},
      }, res => {
        const parts: Buffer[] = []
        res.on('data', (b: Buffer) => parts.push(b))
        res.on('error', lost)
        res.on('aborted', () => lost(new Error('回答中断了')))
        res.on('end', () => done({status: res.statusCode ?? 0, answer: Buffer.concat(parts).toString()}))
      })
      req.on('socket', s => s.on('connect', () => { reached = true }))
      req.on('error', e => {
        if ((e as NodeJS.ErrnoException).code !== 'ECONNREFUSED') reached = true
        lost(e)
      })
      req.end(method === 'POST' ? enc(given) : undefined)
    })
    if (status === 200) return JSON.parse(answer, (k, v: unknown) => (TIMES.has(k) && typeof v === 'string' ? new Date(v) : v)) as T
    let error = ''
    try {
      error = String((JSON.parse(answer) as {error?: string}).error ?? '')
    } catch {
      // Refusals before a route are plain text.
    }
    throw new Refusal(status, error || `daemon 返回 ${status}: ${answer.trim()}`)
  }

  /** Creates a task and returns without waiting for its result. */
  start(repo: string, asked: string): Promise<Task> {
    return this.call('POST', '/api/tasks', {Repo: repo, Request: asked})
  }

  async status(id: number): Promise<Status> {
    const s = await this.call<Status>('GET', `/api/tasks/${id}`)
    const lists = {RuleHits: [], Disputes: [], Actions: [], Errors: []} as unknown as Status
    return {...filled(lists, s), Assessment: s.Assessment && filled<Assessment>(emptyAssessment(), s.Assessment)}
  }

  /** Returns all tasks, newest first. */
  async list(): Promise<Task[]> {
    return (await this.call<Task[] | null>('GET', '/api/tasks')) ?? []
  }

  /** Only for the user's own terminal, like decide. */
  card(id: number): Promise<TextCard> {
    return this.call('GET', `/api/tasks/${id}/card`)
  }

  /** Returns the steps of a task, oldest first, without their outputs. */
  async log(id: number): Promise<Step[]> {
    return (await this.call<Step[] | null>('GET', `/api/log/${id}`)) ?? []
  }

  /** Returns the nth step, counted from 1, with its output. */
  logStep(id: number, n: number): Promise<Step> {
    return this.call('GET', `/api/log/${id}?step=${n}`)
  }

  /** Suggests feedback, which counts only when the user confirms it on the page. */
  async saveDraft(id: number, draft: string): Promise<void> {
    await this.call('POST', `/api/tasks/${id}/draft`, {Text: draft})
  }

  /** Asks the user to cancel the task. */
  async cancel(id: number): Promise<void> {
    await this.call('POST', `/api/tasks/${id}/cancel`)
  }

  /** Has the daemon open the page in the user's browser. */
  async requestDecision(id: number): Promise<void> {
    await this.call('POST', `/api/tasks/${id}/open`)
  }

  /** Has the daemon open the workstation in the user's browser. */
  async open(): Promise<void> {
    await this.call('POST', '/api/open')
  }

  /**
   * Only for the user's own terminal; it must not be offered to agents. digest comes from what the user was shown,
   * confirm is the word they typed.
   */
  async decide(ID: number, Digest: string, Action: string, Confirm: string, Feedback: string, CancelSeen: boolean): Promise<void> {
    await this.call('POST', '/api/decide', {ID, Digest, Action, Confirm, Feedback, CancelSeen} satisfies DecideRequest)
  }

  /** Reports that the config file has changed since the client was made, or that it was told something. */
  outdated(): boolean {
    try {
      return this.notice !== '' || configChanged(this.config)
    } catch {
      return true
    }
  }

  /** Ends the daemon unless a task is being worked on. */
  async stop(): Promise<void> {
    await this.call('POST', '/api/stop')
  }
}

const refusedWith = (e: unknown, status: number): boolean => e instanceof Refusal && e.status === status

/** Stops the daemon of home and waits for its end. force also interrupts working tasks. Returns false if none was running. */
export async function stopDaemon(home: string, force: boolean): Promise<boolean> {
  let c: Client
  try {
    c = (await connect(home)).client
  } catch (e) {
    if (lockFree(home)) return false
    throw wrap('daemon 可能正在启动或停止，过一会儿再试', e)
  }
  try {
    await c.call('POST', '/api/stop', {Force: force})
  } catch (e) {
    if (refusedWith(e, 409)) throw busy()
    if (!refusedWith(e, 503)) throw e // 503: it is stopping already
  }
  for (const end = Date.now() + stopWait; !lockFree(home); await sleep(50)) {
    if (Date.now() > end) throw new Fault(`已经要求 daemon 停止，但 ${stopWait / 1000} 秒后它还在收尾`)
  }
  return true
}

/** Returns a client for the daemon that daemon.json names, if it answers. */
export async function connect(home: string): Promise<{client: Client; pong: Pong}> {
  const client = new Client(readInfo(home))
  const usual = client.timeout
  client.timeout = 2000
  const pong = await client.call<Pong>('GET', '/api/ping')
  client.timeout = usual
  return {client, pong}
}

/**
 * Connects to the daemon of the data directory home and starts one in the background if there is none. A daemon of
 * another build or with another config is replaced, unless it is busy.
 */
export const ensureDaemon = (home: string, configPath: string): Promise<Client> => ensure(home, configPath, selfVersion(), spawnDaemon)

export async function ensure(
  given: string, configPath: string, version: string, start: (home: string, configPath: string) => unknown,
): Promise<Client> {
  const home = resolve(given)
  const config = readConfigFile(configPath)
  let spawned = false
  for (const end = Date.now() + startWait; ; await sleep(50)) {
    let last: unknown
    let found: {client: Client; pong: Pong} | undefined
    try {
      found = await connect(home)
    } catch (e) {
      last = e
    }
    if (found) {
      const {client: c, pong} = found
      c.config = config
      // The program may have been replaced while this process ran; what it starts then is newer, and good.
      const sameBuild = pong.version === version || (spawned && pong.api === apiVersion)
      // A daemon of an older build has no hash, and is replaced for its version anyway.
      const newRules = c.info.config !== config.hash && (sameBuild || !!c.info.config)
      if (sameBuild && !newRules) return c
      if (newRules) {
        try {
          loadConfig(config.path)
        } catch (e) {
          if (pong.api !== apiVersion) throw e
          c.notice = `${text(e)}。daemon 还在用旧配置，任务会停在下一步之前，等配置修好后重试。`
          return c
        }
      }
      try {
        await c.call('POST', '/api/stop', {Restart: newRules ? config.path : ''})
      } catch (e) {
        last = e
        if (e instanceof Refusal && e.status !== 503) { // 503: it is stopping already
          if (e.status !== 409) throw wrap('daemon 停不下来', e)
          if (pong.api !== apiVersion) throw wrap('正在运行的 daemon 是另一个版本，不能通用', e)
          c.notice = newRules
            ? '配置文件改过了。因为有任务在进行，新配置在正在进行的这一步做完后生效，到时 daemon 会自己重启。'
            : '正在运行的 daemon 是另一个版本，因为有任务在进行，先继续用它。任务停下后会自动换成当前版本。'
          return c
        }
      }
    } else if (!spawned && lockFree(home)) {
      try {
        await start(home, configPath)
      } catch (e) {
        throw wrap('启动 daemon 失败', e)
      }
      spawned = true
    }
    if (Date.now() > end) throw wrap(`daemon 在 ${startWait / 1000} 秒内没有启动，原因看 ${join(home, 'daemon.log')}`, last ?? '还没有回应')
  }
}

/** Reports that no daemon runs, not even one that is starting or stopping. */
export function lockFree(home: string): boolean {
  if (!existsSync(lockPath(home))) return true
  const unlock = tryLock(lockPath(home), true)
  unlock?.()
  return unlock !== undefined
}

/** Starts program, usually this one, as the daemon, detached from the terminal. It is started again after a crash. Returns its process group. */
export async function spawnDaemon(home: string, configPath: string, program = self()): Promise<number> {
  mkdirSync(home, {recursive: true, mode: 0o700})
  const name = join(home, 'daemon.log')
  if ((statSync(name, {throwIfNoEntry: false})?.size ?? 0) > maxLog) renameSync(name, `${name}.1`)
  const out = openSync(name, 'a', 0o600)
  try {
    const child = spawn('/bin/sh', ['-c', KEEPER, 'work-agent', ...program, 'flow', 'daemon', '--config', configPath], {
      cwd: home, env: {...environ(), WORK_AGENT_FLOW_HOME: home}, detached: true, stdio: ['ignore', out, out],
    })
    await new Promise<void>((done, fail) => {
      child.once('spawn', done)
      child.once('error', fail)
    })
    child.unref()
    return child.pid!
  } finally {
    closeSync(out)
  }
}
