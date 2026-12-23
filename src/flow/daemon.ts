import {createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {loadConfig, type Config} from '../config.ts'
import {attempt, Fault, isKind, join as joinErrors, text, wrap} from '../errors.ts'
import {tryLock} from '../flock.ts'
import {environ, groups, runGroup} from '../proc.ts'
import {Group, Mutex, sleep, within} from '../sync.ts'
import {apiRoutes, Refusal, router, todo} from './api.ts'
import {daily} from './brief.ts'
import {autoBackup, tellUpgrade, watchSpace} from './care.ts'
import {applyChoices} from './choices.ts'
import {spawnDaemon} from './client.ts'
import {tellCrash} from './crash.ts'
import {Connectors, sortMessages, startConnectors} from './connectors.ts'
import {openDesk, type Desk} from './desk.ts'
import type {InboxItem} from './deskstore.ts'
import {enc, newEngines, type Engine} from './engine.ts'
import {goOn} from './hold.ts'
import {runJobs} from './jobs.ts'
import {lookBack} from './learn.ts'
import {qualified} from './qualify.ts'
import {LimitFault} from './quota.ts'
import {dropReviews} from './reviewrun.ts'
import {dropStudies} from './study.ts'
import {Runner, stopping} from './runner.ts'
import {openAgents, rescan, type Transcripts} from './sessions.ts'
import {checkCI, type Checked} from './ci.ts'
import {checkPhone, forPhone, forwarded, fromPhone, pairPhone} from './phone.ts'
import {readFiles} from './media.ts'
import {understand} from './sorting.ts'
import {fillSecrets, pullAll, Pulling, remindEvents} from './sources.ts'
import {hashOf, Store} from './store.ts'
import {remind, settleTodos} from './todos.ts'
import {isWaiting, NEVER, type Task} from './types.ts'
import {openUI, publicRoutes, sessionRoutes} from './ui.ts'

/** Milliseconds. A hidden tab may ask only once a minute. */
const watchedFor = 90_000

/** Milliseconds. Tests shorten them. */
export const waits = {
  /** How long requests may finish normally before their connections are closed. */
  shutdown: 10_000,
  /** How long a restarted daemon waits for a workstation tab that is still open. */
  tab: watchedFor,
  tick: 30_000,
}

/** daemon.json: how clients find the daemon. It does not prove that one runs, only the file lock does. */
export interface DaemonInfo {
  port: number
  token: string
  pid: number
  version: string
  /** ConfigFile.hash */
  config: string
}

/** The config file a daemon started with, as it was then. The hash is '' without a file. */
export interface ConfigFile { path: string; hash: string }

/** Hashes the file at path. Read the config after this, so that a change in between is noticed. */
export function readConfigFile(given: string): ConfigFile {
  if (given === '') return {path: '', hash: ''}
  const path = resolve(given)
  try {
    return {path, hash: hashOf(readFileSync(path, 'utf8'))}
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {path, hash: ''} // loadConfig takes the defaults
    throw wrap('读不了配置文件', e)
  }
}

/** Reports that the file is not what it was. Throws if it changed but cannot be used. */
export function configChanged(f: ConfigFile): boolean {
  if (f.path === '') return false
  const now = readConfigFile(f.path)
  if (now.hash === f.hash) return false
  if (now.hash === '') throw new Fault(`配置文件 ${f.path} 不见了`)
  loadConfig(f.path)
  return true
}

const infoPath = (home: string): string => join(home, 'daemon.json')
export const lockPath = (home: string): string => join(home, 'daemon.lock')
/** Keeps the port after daemon.json is gone, so that a new daemon can take it again and pages stay alive. */
const portPath = (home: string): string => join(home, 'daemon.port')

export const readInfo = (home: string): DaemonInfo => JSON.parse(readFileSync(infoPath(home), 'utf8')) as DaemonInfo

/** Replaces the file at path by the JSON of v, readable only by the user. */
export function writePrivate(path: string, v: unknown): void {
  const temp = join(path, '..', `daemon-${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(temp, enc(v), {mode: 0o600, flag: 'wx'})
    renameSync(temp, path)
  } finally {
    rmSync(temp, {force: true})
  }
}

/** A random secret of 32 bytes. */
export const rand256 = (): string => randomBytes(32).toString('base64url')

const SOURCES = join(import.meta.dir, '..')
/** What starts this program once more. */
export const self = (): string[] => (Bun.isStandaloneExecutable ? [process.execPath] : [process.execPath, '--no-env-file', join(SOURCES, 'cli.ts')])

let ownVersion = ''

/** Identifies the running program, so that a client notices a daemon started from an older build. */
export function selfVersion(): string {
  if (ownVersion !== '') return ownVersion
  const h = createHash('sha256')
  try {
    if (Bun.isStandaloneExecutable) {
      const fd = openSync(process.execPath, 'r')
      const part = Buffer.alloc(1 << 20)
      try {
        for (let n = readSync(fd, part); n > 0; n = readSync(fd, part)) h.update(part.subarray(0, n))
      } finally {
        closeSync(fd)
      }
    } else {
      h.update(Bun.version)
      const files = readdirSync(SOURCES, {recursive: true, encoding: 'utf8'}).filter(n => /\.\w+$/.test(n)).sort()
      for (const f of files) h.update(f).update(readFileSync(join(SOURCES, f)))
    }
  } catch {
    return 'unknown'
  }
  return (ownVersion = h.digest('hex').slice(0, 16))
}

/** Shows a URL to the user and returns soon. The URL contains a login key, so it must not be logged. */
export type Open = (url: string) => void | Promise<void>

export class Daemon {
  /** For every call of the runner, because the signal of a request ends too early. */
  readonly signal: AbortSignal
  readonly stop: () => void
  readonly token = rand256()
  readonly runner: Runner
  url = ''
  /** The config file to restart with once no step runs any more. */
  respawn: string | undefined
  /** Digests this daemon has told about. */
  readonly noticed = new Set<string>()
  /** When a workstation tab last asked. */
  seen = 0
  /** Background work that is awaited at the end. */
  readonly work = new Group()
  /** Name of an engine that is being checked, with what is done now. */
  readonly checks = new Map<string, string>()
  /** When the finished tasks were last looked at. */
  learnt = NEVER
  readonly pulls = new Pulling()
  /** How the model gets on with the messages. again: not before then. */
  readonly sorting = {busy: false, again: NEVER, problem: ''}
  /** The same for the files in them. */
  readonly reading = {busy: false, again: NEVER, /** Of the file that could not be read just now. */ row: 0, tries: 0}
  /** The checks of pushed tasks: last is what each showed, problems why they cannot be seen. */
  readonly pipelines = {busy: false, again: NEVER, last: new Map<number, Checked>(), problems: new Map<number, string>()}
  /** Ids of the jobs that run. */
  readonly jobs = new Set<number>()
  /** When the jobs that wait for issues ask for them next, in ms. */
  readonly issues = new Map<number, number>()
  readonly started = Date.now()
  /** The backup of the day is being made. */
  saving = false
  /** What an upgrade does now, '' for none. */
  upgrading = ''
  /** Undefined without the user's own data. */
  readonly connectors?: Connectors
  readonly #ticking = new Mutex()

  constructor(
    outer: AbortSignal, readonly store: Store, engines: Record<string, Engine>, cfg: Config, readonly config: ConfigFile, readonly home: string,
    readonly open: Open,
    /** Undefined without the user's own data. */
    readonly desk?: Desk,
    /** Undefined if they cannot be read. */
    readonly agents?: Transcripts,
  ) {
    const own = new AbortController()
    this.signal = AbortSignal.any([outer, own.signal])
    this.stop = () => own.abort()
    this.runner = new Runner(store, engines, cfg, t => this.waiting(t))
    this.runner.outdated = () => this.outdated()
    this.runner.files = join(home, 'files')
    this.runner.onHold = (t, h) => (h.Kind === 'quota' ? undefined : this.tell(t.ID, `任务 #${t.ID}：${h.Why.split('\n', 1)[0]}`))
    this.runner.quotas.onLimit = (name, l) => this.tell(0, `${text(new LimitFault(name, l))}。用它的事都先放着，到时候自动接着做`)
    if (desk) this.connectors = new Connectors(this, desk)
  }

  /** Runner.outdated. A changed config file has the daemon restart when no step runs any more. */
  outdated(): boolean {
    if (this.respawn !== undefined) return true
    if (!configChanged(this.config)) return false
    this.restart(this.config.path)
    return true
  }

  /** Has the daemon start again with the config file at path once nothing works on a task. Until then no step begins. */
  restart(path: string): void {
    if (this.respawn !== undefined) return
    this.respawn = path
    console.error('[flow] 配置文件改了，正在进行的步骤做完后重新启动')
    this.work.go(async () => {
      while (!this.signal.aborted && !this.runner.idle()) await sleep(50, this.signal)
      this.stop()
    })
  }

  /** Asks the user to cancel a task. One that is held stops for it at once. */
  requestCancel(id: number): void {
    this.runner.requestCancel(id)
    if (this.runner.held(id)) this.runner.launch(this.signal, id, true)
  }

  /** Reports whether a workstation tab is open. */
  watched(): boolean {
    return Date.now() - this.seen < watchedFor
  }

  /**
   * Tells about the tasks that have been waiting since before the start; resume does not report them. The workstation
   * is opened for them unless a tab is still open and asks within waits.tab.
   */
  async announce(): Promise<void> {
    let first = 0
    for (const t of this.store.listTasks()) if (isWaiting(t.State) && (await this.notice(t.ID)) && first === 0) first = t.ID
    if (first === 0) return
    for (const end = Date.now() + waits.tab; !this.watched(); await sleep(50, this.signal)) {
      if (this.signal.aborted) return
      if (Date.now() > end) return this.show(first)
    }
  }

  /** Tells the user about a task that needs a decision or is done, and opens the workstation if no tab is open. */
  async waiting(t: Task): Promise<void> {
    if (t.State === 'DONE') {
      await this.tell(t.ID, doneText(t, this.store))
      this.learnt = NEVER // there is something new to learn from
      await this.tick()
      return
    }
    if (!this.signal.aborted && (await this.notice(t.ID)) && !this.watched()) await this.show(t.ID) // without the signal the next daemon does it
  }

  /**
   * Reports whether this daemon meets the task's stop for the first time. The user gets a notification if no daemon
   * did.
   */
  async notice(id: number): Promise<boolean> {
    let first = false
    try {
      const {task, digest} = await this.runner.shown(id)
      if (!isWaiting(task.State) || this.noticed.has(digest)) return false
      this.noticed.add(digest)
      first = true
      if (this.store.claimNotice(id, digest)) await this.tell(id, `任务 #${id}：${todo(task.State)}`)
    } catch (e) {
      console.error(`[flow] 任务 ${id} 的提醒出错: ${text(e)}`)
    }
    return first
  }

  async show(id: number): Promise<void> {
    const failed = await attempt(() => openUI(this, id))
    if (failed !== undefined) console.error(`[flow] 工作站没能为任务 ${id} 自动打开: ${text(failed)}`)
  }

  async tell(id: number, what: string): Promise<void> {
    const failed = await attempt(() => desktop.notify(what))
    if (failed !== undefined) console.error(`[flow] 任务 ${id} 的通知没发出去: ${text(failed)}`)
  }

  /** Adds something to the inbox. It is only logged when that fails, because the work itself is done. */
  put(i: Omit<InboxItem, 'CreatedAt'>): void {
    try {
      this.desk?.store.putInbox({...i, CreatedAt: new Date()})
    } catch (e) {
      console.error(`[flow] 收件箱没写进去: ${text(e)}`)
    }
  }

  /** Does what is due at now. Also called when a task ends. */
  tick(now = new Date()): Promise<void> {
    return this.#ticking.with(async () => {
      if (this.signal.aborted) return
      const due = [goOn, ...(this.desk ? [settleTodos, () => sortMessages(this.desk!.store), readFiles, understand, remind, daily] : []), runJobs, lookBack, remindEvents, checkCI, watchSpace, autoBackup, tellUpgrade]
      const failures: unknown[] = []
      for (const step of due) failures.push(await attempt(() => step(this, now)))
      const failed = joinErrors(...failures)
      if (failed) console.error(`[flow] 到点的事没处理好: ${text(failed)}`)
    })
  }

  /** Starts what goes on without a request. */
  background(): void {
    this.work.go(() => tellCrash(this))
    this.work.go(() => pullAll(this))
    this.work.go(() => startConnectors(this))
    this.work.go(async () => {
      for (; !this.signal.aborted; await sleep(waits.tick, this.signal)) {
        await this.tick()
        const failed = await attempt(() => rescan(this))
        if (failed !== undefined) console.error(`[flow] 会话记录没读好: ${text(failed)}`)
      }
    })
  }
}

/** The notification for a finished task. */
export function doneText(t: Task, s: Store): string {
  let mode = ''
  try {
    mode = s.getVersion(t.ID, t.Version).Mode
  } catch (e) {
    if (!isKind(e, 'notFound')) console.error(`[flow] 任务 ${t.ID} 的评估读不到: ${text(e)}`)
  }
  if (mode === 'investigate') return `任务 #${t.ID} 调研完成，看报告：work-agent flow status ${t.ID}`
  return t.MR !== '' ? `任务 #${t.ID} 已推送：${t.MR}` : `任务 #${t.ID} 已完成，合到了 ${t.BaseBranch}`
}

const HEADERS = {
  'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
}

const isLoopback = (host: string): boolean => /^(?:(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?|::1)$/.test(host)

/** Keeps other web sites out: Host stops DNS rebinding, Origin and Sec-Fetch-Site stop foreign forms. */
function isLocal(req: Request): boolean {
  const host = req.headers.get('host') ?? ''
  // Because of no-referrer a browser may send "null" for the page's own request; Sec-Fetch-Site then has to be right.
  const origin = req.headers.get('origin') || 'null'
  if (!isLoopback(host) || forwarded(req) || (origin !== 'null' && origin !== `http://${host}`)) return false
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true
  const site = req.headers.get('sec-fetch-site')
  return site ? site === 'same-origin' || site === 'none' : !req.headers.get('origin') || origin !== 'null'
}

const loginKey = {type: 'object', properties: {Key: {type: 'string'}}} as const

const plainAnswer = (status: number, said: string): Response => new Response(said, {status, headers: {'Content-Type': 'text/plain; charset=utf-8'}})

/** Answers every request to the daemon. */
export function handler(d: Daemon, version: string): (req: Request) => Promise<Response> {
  const want = createHash('sha256').update(`Bearer ${d.token}`).digest()
  const api = router(apiRoutes(d, version))
  const open = router(publicRoutes(d))
  const member = router(sessionRoutes(d), req => {
    if (!d.store.hasKey('session', req.headers.get('x-session') ?? '')) throw new Refusal(401, '登录已失效，请重新打开工作站')
  })
  const phoneOpen = router({...publicRoutes(d), 'POST /ui/login': q => pairPhone(d, q.read<{Key: string}>(loginKey).Key, q.agent)})
  const phone = router(forPhone(sessionRoutes(d)), req => checkPhone(d, req))
  const answer = async (req: Request): Promise<Response> => {
    if (fromPhone(d, req)) {
      const url = new URL(req.url)
      return (await phoneOpen(req, url)) ?? (await phone(req, url)) ?? plainAnswer(404, '404 page not found')
    }
    if (!isLocal(req)) return plainAnswer(403, '只接受本机页面的请求')
    if (d.signal.aborted) return plainAnswer(503, text(stopping()))
    const url = new URL(req.url)
    if (url.pathname.startsWith('/api/')) {
      const given = createHash('sha256').update(req.headers.get('authorization') ?? '').digest()
      if (!timingSafeEqual(given, want)) return plainAnswer(401, '需要 daemon.json 里的 token')
      return (await api(req, url)) ?? plainAnswer(404, '404 page not found')
    }
    return (await open(req, url)) ?? (await member(req, url)) ?? plainAnswer(404, '404 page not found')
  }
  return async req => {
    const res = await answer(req)
    for (const [k, v] of Object.entries(HEADERS)) if (!res.headers.has(k)) res.headers.set(k, v)
    return res
  }
}

/** Takes the port of the last daemon if it is free. */
function listen(home: string, answer: (req: Request, server: Bun.Server<undefined>) => Promise<Response>): Bun.Server<undefined> {
  const at = (port: number) => Bun.serve({
    hostname: '127.0.0.1', port, development: false,
    idleTimeout: 60, // seconds
    maxRequestBodySize: 1 << 30, // the limits of the routes are lower, and their answer says what is wrong
    fetch: answer,
    error: e => {
      console.error(`[flow] 请求出错: ${text(e)}`)
      return plainAnswer(500, '内部错误')
    },
  })
  let last = 0
  try {
    last = Number(readFileSync(portPath(home), 'utf8'))
  } catch {
    // The first start.
  }
  if (Number.isInteger(last) && last > 0 && last < 65536) {
    try {
      return at(last)
    } catch {
      // Somebody else has it now.
    }
  }
  const server = at(0)
  try {
    writeFileSync(portPath(home), String(server.port), {mode: 0o600})
  } catch (e) {
    console.error(`[flow] 端口没记下，下次会换一个: ${text(e)}`)
  }
  return server
}

/**
 * Runs the daemon until signal ends or a client stops it. cfg was loaded from file, after readConfigFile. home is its
 * data directory. When the config file changes, the daemon starts a new one in the background and returns.
 */
export async function serve(signal: AbortSignal, cfg: Config, file: ConfigFile, given: string, open: Open): Promise<void> {
  const home = resolve(given)
  mkdirSync(home, {recursive: true, mode: 0o700})
  applyChoices(cfg, home)
  const locked = await attempt(() => fillSecrets(cfg)) // the keychain may be locked; most of the workstation does without
  if (locked !== undefined) console.error(`[flow] 读不了钥匙串: ${text(locked)}`)
  const engines = newEngines(cfg, home)
  const again = await serveWith(signal, cfg, file, home, engines, qualified(engines, home), open)
  if (again === undefined) return
  console.error(`[flow] 配置文件改了，daemon 重新启动: ${again}`)
  await spawnDaemon(home, again)
}

/** serve with given engines. Returns the config file to start again with, if the daemon has to. */
export async function serveWith(
  signal: AbortSignal, cfg: Config, file: ConfigFile, home: string, engines: Record<string, Engine>, fit: Runner['qualified'], open: Open,
): Promise<string | undefined> {
  const version = selfVersion() // before anybody replaces the file
  mkdirSync(home, {recursive: true, mode: 0o700})
  chmodSync(home, 0o700)
  const unlock = tryLock(lockPath(home))
  if (!unlock) throw new Fault('daemon 已在运行', 'running')
  groups.changed() // empties the list of the daemon before, not of one that still runs
  try {
    const store = new Store(join(home, 'flow.db'))
    let desk: Desk | undefined
    let agents: Transcripts | undefined
    try {
      desk = openDesk(cfg, store)
      agents = openAgents(cfg, home)
      return await run(new Daemon(signal, store, engines, cfg, file, home, open, desk, agents), fit, version, signal)
    } finally {
      agents?.close()
      desk?.store.close()
      rmSync(infoPath(home), {force: true})
      store.close()
    }
  } finally {
    unlock()
  }
}

async function run(d: Daemon, fit: Runner['qualified'], version: string, outer: AbortSignal): Promise<string | undefined> {
  d.runner.qualified = fit
  const answer = handler(d, version)
  const ready = Promise.withResolvers<void>()
  const requests = new Group() // closed connections do not end their handlers
  const server = listen(d.home, (req, s) => {
    s.timeout(req, 255) // seconds, the most there is: creating a worktree of a big repository takes a while
    const done = Promise.withResolvers<Response>()
    requests.go(async () => {
      try {
        await ready.promise
        done.resolve(await answer(req))
      } catch (e) {
        done.reject(e)
      }
    })
    return done.promise
  })
  try {
    d.url = `http://127.0.0.1:${server.port}`
    await d.runner.resume(d.signal)
    await dropReviews(d)
    await dropStudies(d)
    writePrivate(infoPath(d.home), {port: server.port!, token: d.token, pid: process.pid, version, config: d.config.hash} satisfies DaemonInfo)
    console.error(`[flow] daemon ${version} 在 ${d.url} 运行`)
    ready.resolve()
    d.background()
    d.work.go(async () => {
      const failed = await attempt(() => d.announce())
      if (failed !== undefined) console.error(`[flow] 读不到任务: ${text(failed)}`)
    })
    if (!d.signal.aborted) await new Promise(done => d.signal.addEventListener('abort', done, {once: true}))
  } finally {
    d.stop()
    ready.resolve()
    const over = new AbortController()
    await Promise.race([server.stop(), sleep(waits.shutdown, over.signal)])
    over.abort()
    await server.stop(true)
    await requests.wait()
    await d.work.wait()
    await d.runner.wait()
  }
  console.error('[flow] daemon 停止')
  return outer.aborted ? undefined : d.respawn
}

/** What reaches out of the program. Tests replace it. */
export const desktop = {
  /** Shows a system notification. */
  async notify(what: string): Promise<void> {
    const argv = {
      darwin: ['osascript', '-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "work-agent"', '-e', 'end run', what],
      linux: ['notify-send', 'work-agent', what],
    }[process.platform as string]
    if (!argv) return
    const {error, exit} = await runGroup(within(new AbortController().signal, 10_000), {argv, cwd: '/', env: environ()})
    if (error ?? exit) throw (error ?? exit)!
  },
}
