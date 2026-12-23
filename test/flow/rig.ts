import {expect, onTestFinished} from 'bun:test'
import {writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {dirname, join} from 'node:path'
import {loadConfig, type Config} from '../../src/config.ts'
import {text} from '../../src/errors.ts'
import {firstBackup} from '../../src/flow/care.ts'
import {applyChoices} from '../../src/flow/choices.ts'
import {connect, type Client} from '../../src/flow/client.ts'
import {DeskStore} from '../../src/flow/deskstore.ts'
import {agentHomes} from '../../src/flow/sessions.ts'
import {keychain} from '../../src/flow/secret.ts'
import {desktop, readConfigFile, serveWith, waits, type ConfigFile} from '../../src/flow/daemon.ts'
import {isFinal, isWaiting, type State, type Task} from '../../src/flow/types.ts'
import {fillSecrets} from '../../src/flow/sources.ts'
import {Store} from '../../src/flow/store.ts'
import {sleep} from '../../src/sync.ts'
import {Bench, checkScript} from './bench.ts'
import {commitAll, newRepo, put, tempDir} from './git.ts'

desktop.notify = async () => {}
waits.shutdown = 1000
firstBackup.after = Infinity
agentHomes.of = () => ({claude: join(tempDir(), 'none'), codex: join(tempDir(), 'none')}) // never those of the user

for (const name of Object.keys(process.env)) if (/^(?:JIRA|SLACK|TELEGRAM|FEISHU|GITLAB)_/.test(name)) delete process.env[name] // of whoever runs the tests

/** What the keychain of the tests holds. It is never the real one. */
export const secrets = new Map<string, string>()
keychain.there = true
keychain.run = async (input, ...args) => {
  const name = args[args.indexOf('-a') + 1]!
  if (args[0] === '-i') {
    const [, to, quoted] = /-a (\S+) -w "(.*)"\n$/.exec(input)!
    secrets.set(to!, quoted!.replace(/\\(.)/g, '$1'))
  } else if (args[0] === 'delete-generic-password') secrets.delete(name)
  else return secrets.get(name)
  return ''
}
waits.tab = 0

export interface Answer { code: number; body: string; headers: Record<string, string | string[] | undefined> }
/** What the workstation sends for the card it got. */
export interface Form { digest: string; draft: string; feedback: string; answers: string[]; cancel: boolean }

/** Collects what is logged until the test ends. */
export function captureLog(): string[] {
  const lines: string[] = []
  const before = console.error
  console.error = (...all: unknown[]) => { lines.push(all.map(text).join(' ')) }
  onTestFinished(() => { console.error = before })
  return lines
}

export async function eventually(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 30_000; !(await ok()); await sleep(20)) if (Date.now() > end) throw new Error(`waited in vain until ${what}`)
}

/** Not with fetch, which would not send every Host. */
export function send(method: string, url: string, body = '', headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((done, fail) => {
    const req = request(url, {method, headers, agent: false}, res => {
      const parts: Buffer[] = []
      res.on('data', (b: Buffer) => parts.push(b))
      res.on('end', () => done({code: res.statusCode ?? 0, body: Buffer.concat(parts).toString(), headers: res.headers}))
      res.on('error', fail)
    })
    req.on('error', fail)
    req.end(body)
  })
}

export function wantCode(what: string, got: Answer, code: number, ...texts: string[]): Answer {
  if (got.code !== code) throw new Error(`${what}: status ${got.code}, want ${code}\n${got.body.slice(0, 2000)}`)
  for (const s of texts) expect(got.body, what).toContain(s)
  return got
}

export function formOf(body: string): Form {
  const v = JSON.parse(body) as {Digest: string; Draft: string; Feedback: string; Questions: {Value: string}[]; Task: {CancelRequested: boolean}}
  return {digest: v.Digest, draft: v.Draft, feedback: v.Feedback, answers: v.Questions.map(q => q.Value), cancel: v.Task.CancelRequested}
}

/** The server, key and task of a link to the workstation. */
export function split(link: string): {base: string; key: string; task: string} {
  const [base = '', fragment = ''] = link.split('/#')
  const q = new URLSearchParams(fragment)
  return {base, key: q.get('k') ?? '', task: q.get('t') ?? ''}
}

/** A bench whose tasks run in a daemon. store reads the daemon's database. */
export class Rig extends Bench {
  readonly home = join(tempDir(), 'flow')
  /** The user's own data, as the daemon has it. Without a daemon it is there after the first call. */
  own(): DeskStore {
    return (this.#own ??= new DeskStore(this.cfg.storage.db_path))
  }
  #own?: DeskStore
  c!: Client
  /** The links the daemon opened. */
  readonly pages: string[] = []
  openFn: (link: string) => void | Promise<void> = link => { this.pages.push(link) }
  stop: () => Promise<void> = async () => {}
  /** Of a daemon, also by itself. */
  starts = 0
  config: ConfigFile = {path: '', hash: ''}
  current: Config
  readonly #sessions = new Map<string, Promise<string>>()
  readonly #releases: (() => void)[] = []

  constructor(repo: string) {
    super(repo)
    this.store.close()
    Object.assign(this, {store: new Store(join(this.home, 'flow.db')), dbPath: join(this.home, 'flow.db')})
    this.cfg.storage.db_path = join(this.home, 'own.db')
    this.current = this.cfg
    this.restart()
  }

  async serve(): Promise<void> {
    const end = new AbortController()
    let failure: unknown
    const run = async () => {
      for (;;) {
        this.starts++
        const again = await serveWith(end.signal, this.current, this.config, this.home, {claude: this}, undefined, link => this.openFn(link))
        if (again === undefined) return
        this.config = readConfigFile(again) // like serve, which starts the next daemon
        this.current = loadConfig(this.config.path)
        applyChoices(this.current, this.home)
        this.current.dispatcher.repos ??= this.cfg.dispatcher.repos
        await fillSecrets(this.current)
      }
    }
    const done = run().catch((e: unknown) => { failure = e })
    this.stop = async () => {
      end.abort()
      await done
      if (failure !== undefined) throw failure
    }
    await eventually('the daemon answers', async () => {
      if (failure !== undefined) throw failure
      try {
        this.c = (await connect(this.home)).client
        return true
      } catch {
        return false
      }
    })
  }

  async close(): Promise<void> {
    for (const r of this.#releases) r()
    try {
      await this.stop()
    } finally {
      this.#own?.close()
      this.store.close()
    }
  }

  /** Has the next daemon read its config from a file, written from yaml, and returns its path. */
  useConfigFile(yaml: string): string {
    const path = join(tempDir(), 'config.yaml')
    this.writeConfig(path, yaml)
    this.config = readConfigFile(path)
    this.current = loadConfig(path)
    this.current.dispatcher.repos = this.cfg.dispatcher.repos
    return path
  }

  writeConfig(path: string, yaml: string): void {
    writeFileSync(path, `flow:
  max_rework: 3
  step_timeout_minutes: 1
storage:
  db_path: ${this.cfg.storage.db_path}
dispatcher:
  workspace_root: ${dirname(this.repo)}
  default_base_branch: main
${yaml}`)
  }

  /** Has the first session of role wait until release is called. */
  hold(role: string): {entered: Promise<void>; release: () => void} {
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    this.#releases.push(held.resolve)
    this.on(role, async req => {
      if (this.calls(role) === 1) {
        entered.resolve()
        await held.promise
      }
      return this.answer(req)
    })
    return {entered: entered.promise, release: held.resolve}
  }

  async reach(id: number, want: State): Promise<Task> {
    await eventually(`the task is ${want}`, () => {
      const t = this.task(id)
      if (t.State === 'NEEDS_YOU' && want !== 'NEEDS_YOU') throw new Error(`needs you: ${t.Reason}`)
      if (t.State !== want && isFinal(t.State)) throw new Error(`the task is ${t.State}`)
      return t.State === want
    })
    return this.task(id)
  }

  /** Waits until a task that was just decided about waits again or is over. */
  async rests(id: number): Promise<void> {
    await eventually('the step is over', () => isWaiting(this.task(id).State) || isFinal(this.task(id).State))
  }

  async page(): Promise<string> {
    await eventually('a page is opened', () => this.pages.length > 0)
    return this.pages.shift()!
  }

  async begin(): Promise<{task: Task; link: string}> {
    const task = await this.c.start('repo', '加限流')
    return {task, link: await this.page()}
  }

  /** Logs in with a link, once. */
  session(link: string): Promise<string> {
    const known = this.#sessions.get(link)
    if (known) return known
    const {base, key} = split(link)
    const fresh = send('POST', `${base}/ui/login`, JSON.stringify({Key: key})).then(res => {
      const {Session} = JSON.parse(wantCode('login', res, 200).body) as {Session: string}
      expect(Session).toHaveLength(43)
      return Session
    })
    this.#sessions.set(link, fresh)
    return fresh
  }

  /** Asks for a path of the page with the session of link. */
  async ask(link: string, method: string, path: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<Answer> {
    return send(method, split(link).base + path, method === 'GET' ? '' : JSON.stringify(body), {'X-Session': await this.session(link), ...headers})
  }

  get(link: string, headers: Record<string, string> = {}): Promise<Answer> {
    return this.ask(link, 'GET', `/ui/tasks/${split(link).task}`, {}, headers)
  }

  async form(link: string): Promise<Form> {
    return formOf(wantCode('page', await this.get(link), 200).body)
  }

  post(link: string, f: Partial<Form>, action: string, headers: Record<string, string> = {}): Promise<Answer> {
    const body = {Action: action, Digest: f.digest, Draft: f.draft, Feedback: f.feedback, Answers: f.answers, CancelSeen: f.cancel}
    return this.ask(link, 'POST', `/ui/tasks/${split(link).task}/decide`, body, headers)
  }
}

export async function newRig(): Promise<Rig> {
  let r: Rig | undefined
  onTestFinished(() => r?.close()) // before the directories go
  captureLog()
  const repo = newRepo()
  put(repo, 'check.sh', checkScript, 'pkg/x.go', 'x\n', 'other/y.go', 'y\n')
  commitAll(repo, 'check')
  r = new Rig(repo)
  await r.serve()
  return r
}
