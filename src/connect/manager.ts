import {createHash} from 'node:crypto'
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {attempt, Fault, text} from '../errors.ts'
import {newMessage, type Message} from '../flow/deskstore.ts'
import {Lines} from '../lines.ts'
import {grace, killGroup, runGroup} from '../proc.ts'
import {decode, type Schema} from '../schema.ts'
import {Mutex, sleep, within} from '../sync.ts'
import {self} from '../flow/daemon.ts'
import {BUILTIN, KIT, RUN} from './builtin.ts'
import {NAME, readManifest, type Manifest} from './manifest.ts'

type Files = Record<string, string>

/** Has work-agent/connector and work-agent/chatsdk for installed connectors. */
const KIT_PACKAGE = JSON.stringify({name: 'work-agent', version: '1.0.0', type: 'module', exports: {'./connector': './kit.ts', './chatsdk': './chatsdk.ts'}})

export type State = 'off' | 'installing' | 'connecting' | 'on' | 'retrying' | 'login' | 'failed'
export interface Question { ID: string; Label: string; Kind: 'text' | 'code' | 'password'; Help: string }
export interface Shown { Kind: 'qr' | 'image' | 'text'; Value: string; Label: string }

/** What a connector starts with. */
export interface Setup { settings: Record<string, string>; secrets: Record<string, string> }

/** What the manager needs of the workstation. */
export interface Host {
  /** Stores a message, if it is not known. */
  store(m: Message): void
  position(name: string): unknown
  setPosition(name: string, value: unknown): void
  /** Where a connector without a position begins. */
  since(name: string): Date
  /** The largest file in bytes that it may download, 0 for none. */
  files(name: string): number
}

/** What the user wants to say. The ids are those of a stored message. */
export interface Outgoing { chat: string; thread: string; reply: string; text: string }

const maxLine = 4 << 20 // bytes; a picture to log in with is the longest
const maxText = 100_000
const maxTail = 30
/** Between the starts of a connector that ends by itself. Tests shorten it. */
export const pause = {first: 2000, longest: 300_000, stable: 60_000}
/** How long sending may take, in ms. Tests shorten it. */
export const sending = {ms: 60_000}

const str: Schema = {type: 'string'}
const bool: Schema = {type: 'boolean'}
const int: Schema = {type: 'integer'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const said = obj({
  type: str, state: {type: 'string', enum: ['connecting', 'on', 'retrying', 'login', 'failed'], default: 'connecting'}, detail: str, n: int, id: str,
  label: str, help: str, kind: str, value: str,
})
interface Said { type: string; state: Exclude<State, 'off' | 'installing'>; detail: string; id: string; label: string; help: string; kind: string; value: string }
const incoming = obj({
  id: str, chat: obj({id: str, name: str, direct: bool}), sender: obj({id: str, name: str}), text: str, time: str, self: bool, mention: bool, thread: str,
  file: obj({kind: str, name: str, size: {type: 'number'}}),
})
interface Incoming {
  id: string; chat: {id: string; name: string; direct: boolean}; sender: {id: string; name: string}; text: string; time: string; self: boolean
  mention: boolean; thread: string; file: {kind: string; name: string; size: number}
}

const FILE_WORDS: Record<string, string> = {photo: '图片', video: '视频', audio: '语音', document: '文件', sticker: '表情'}

/** Makes a message of what a connector handed over. Throws if something of it is missing. */
export function received(platform: string, given: unknown): Message {
  const m = decode<Incoming>(incoming, given, false)
  const at = new Date(m.time)
  if (m.id === '' || m.chat.id === '') throw new Fault('消息没有 id')
  if ([m.id, m.chat.id, m.sender.id, m.thread].some(s => s.length > 1000)) throw new Fault('消息的 id 太长')
  if (Number.isNaN(at.getTime())) throw new Fault(`时间不对: ${JSON.stringify(m.time)}`)
  const word = FILE_WORDS[m.file.kind]
  const name = m.file.name.slice(0, 500)
  const words = m.text.trim() === '' && word ? `[${word}] ${name}`.trim() : m.text
  if (words.trim() === '') throw new Fault('消息没有内容')
  const who = m.sender.name || m.sender.id || '未知'
  return newMessage({
    platform, chat_id: m.chat.id, chat_name: (m.chat.name || (m.chat.direct && !m.self ? who : m.chat.id)).slice(0, 500), sender_id: m.sender.id,
    sender_name: who.slice(0, 500), message_id: m.id, thread_id: m.thread, text: words.slice(0, maxText), is_self: m.self,
    is_mention_me: !m.self && (m.mention || m.chat.direct), created_at: at > new Date() ? new Date() : at, // a wrong clock must not keep it on top
    media_type: word ? m.file.kind : '', media_name: name, media_size: Math.max(0, Math.trunc(m.file.size)),
  })
}

/** What programs need to run and to reach the internet, and nothing else of the environment. */
const cleanEnv = (): Record<string, string> => {
  const wanted = /^(?:PATH|HOME|USER|TMPDIR|LANG|LC_\w+|TZ|(?:https?|no|all)_proxy|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS)$/i
  return Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && wanted.test(e[0])))
}

/** Bun, which connectors in TypeScript that somebody else wrote need. As machine code this program cannot run them itself. */
function bun(): string {
  const found = Bun.isStandaloneExecutable ? Bun.which('bun') : process.execPath
  if (!found) throw new Fault('这个连接器要用 Bun 来跑，这台电脑上没有。先装 Bun（https://bun.com），再重新连接')
  return found
}

const hashOf = (files: Files): string => createHash('sha256').update(JSON.stringify([Bun.version, KIT, Object.entries(files).sort()])).digest('hex')

/** One connector and the program that it runs in. */
export class Connector {
  state: State = 'off'
  detail = ''
  /** Of the state. */
  since = new Date()
  question: Question | undefined
  shown: Shown | undefined
  /** The last lines of what it wrote to stderr, without its secrets. */
  readonly tail: string[] = []
  #end: AbortController | undefined
  #done: Promise<void> = Promise.resolve()
  #say: ((o: object) => void) | undefined
  readonly #sending = new Map<number, {done: (id: string) => void; no: (e: Error) => void}>()
  #sent = 0

  constructor(readonly manifest: Manifest, readonly says: string, readonly dir: string, readonly own: boolean, readonly manager: Manager) {}

  get name(): string { return this.manifest.name }
  get data(): string { return join(this.manager.home, 'connector-data', this.name) }
  get running(): boolean { return this.#end !== undefined }

  set(state: State, detail = ''): void {
    if (state !== this.state) this.since = new Date()
    Object.assign(this, {state, detail})
  }

  /** Runs it until stop, or until it says that going on is of no use. */
  start(setup: Setup): void {
    if (this.#end) return
    const end = (this.#end = new AbortController())
    const signal = AbortSignal.any([end.signal, this.manager.signal])
    this.tail.length = 0
    this.set('connecting')
    this.#done = this.#keep(signal, setup).catch((e: unknown) => { this.set('failed', text(e)) }).finally(() => {
      this.question = this.shown = this.#say = undefined
      this.#end = undefined
      if (signal.aborted) this.set('off')
    })
  }

  async stop(): Promise<void> {
    this.#end?.abort()
    await this.#done
    this.set('off') // also after it gave up
  }

  done(): Promise<void> { return this.#done }

  /** Hands the user's answer to it. */
  answer(id: string, value: string): void {
    if (!this.#say || this.question?.ID !== id) throw new Fault('它已经不再等这个回答了', 'input')
    this.question = undefined
    this.set('connecting')
    this.#say({type: 'answer', id, value})
  }

  /**
   * Sends what the user wrote and returns the id that it has now, '' if that is not known. Nothing is ever sent again
   * by itself: without an answer it may have arrived.
   */
  send(m: Outgoing): Promise<string> {
    if (this.manifest.sends === '') throw new Fault(`${this.manifest.title} 不能从这里回`, 'input')
    if (!this.#say || this.state !== 'on') throw new Fault(`${this.manifest.title} 现在没连上，没有发`, 'input')
    const n = ++this.#sent
    const {promise, resolve: done, reject: no} = Promise.withResolvers<string>()
    this.#sending.set(n, {done, no})
    const timer = setTimeout(() => no(unsure()), sending.ms)
    this.#say({type: 'send', n, ...m})
    return promise.finally(() => {
      clearTimeout(timer)
      this.#sending.delete(n)
    })
  }

  async #keep(signal: AbortSignal, setup: Setup): Promise<void> {
    for (let wait = pause.first; !signal.aborted; wait = Math.min(wait * 2, pause.longest)) {
      const began = Date.now()
      // What it asks for or what it warns of may be different now.
      if (this.own && attemptRead(join(this.dir, 'connector.json')) !== this.says) throw new Fault('这个连接器更新过了，看一下它的设置再重新连接')
      if (this.own && this.manifest.run.length === 0) bun() // throws without it
      const failed = await attempt(() => this.manager.install(this, signal)) // without a connection to the internet, for example
      if (signal.aborted) return
      const why = failed === undefined ? await this.#run(signal, setup) : text(failed)
      if (signal.aborted || this.state === 'failed') return
      if (Date.now() - began > pause.stable) wait = pause.first
      this.question = this.shown = undefined
      this.set('retrying', why)
      await sleep(wait, signal)
    }
  }

  /** Runs the program once and returns why it ended. */
  async #run(signal: AbortSignal, {settings, secrets}: Setup): Promise<string> {
    const {run} = this.manifest
    const argv = run.length > 0 ? run : this.own ? [bun(), '--no-env-file', 'main.ts'] : [...self(), RUN, this.name]
    mkdirSync(this.data, {recursive: true, mode: 0o700})
    let p: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
    try {
      p = Bun.spawn(argv, {cwd: this.own ? this.dir : this.data, env: cleanEnv(), detached: true, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
    } catch (e) {
      throw new Fault(`运行不了 ${argv[0]}: ${text(e)}`)
    }
    const say = (o: object) => {
      try {
        void p.stdin.write(`${JSON.stringify(o)}\n`)
        void Promise.resolve(p.stdin.flush()).catch(() => {}) // it has ended, which exited tells
      } catch {
        // As above.
      }
    }
    this.#say = say
    say({
      type: 'start', v: 1, settings, secrets, position: this.manager.host.position(this.name) ?? null, since: this.manager.host.since(this.name).toISOString(),
      data: this.data, files: this.manifest.files ? this.manager.host.files(this.name) : 0,
    })
    let timer: Timer | undefined
    const stop = () => {
      try {
        void Promise.resolve(p.stdin.end()).catch(() => {})
      } catch {
        // It has ended.
      }
      timer = setTimeout(() => killGroup(p.pid, 'SIGKILL'), grace.ms)
    }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, {once: true})
    const hidden = Object.values(secrets).filter(s => s.length > 3)
    const read = async (from: ReadableStream<Uint8Array>, each: (line: string) => void) => {
      const lines = new Lines(from as unknown as AsyncIterable<Uint8Array>, maxLine)
      for (;;) {
        const {line, long, end} = await lines.next()
        if (long) this.note('写了一行太长的内容，没有用')
        else if (line.trim() !== '') each(line)
        if (end) return
      }
    }
    const heard = Promise.all([
      read(p.stdout, line => {
        if (!signal.aborted) this.#hear(line, say, hidden)
      }),
      read(p.stderr, line => this.note(line, hidden)),
    ])
    const code = await p.exited
    signal.removeEventListener('abort', stop)
    clearTimeout(timer)
    killGroup(p.pid, 'SIGKILL') // what it left behind, which may also hold the pipes
    await Promise.race([attempt(() => heard), sleep(grace.ms)])
    this.#say = undefined
    for (const s of this.#sending.values()) s.no(unsure())
    return p.signalCode ? `程序被结束了（${p.signalCode}）` : `程序自己结束了（${code}）${this.tail.length > 0 ? `：${this.tail.at(-1)}` : ''}`
  }

  note(line: string, hidden: readonly string[] = []): void {
    let clean = line.slice(0, 2000)
    for (const s of hidden) clean = clean.replaceAll(s, '……')
    this.tail.push(clean.slice(0, 500))
    if (this.tail.length > maxTail) this.tail.shift()
  }

  /** Takes over the file that the connector put into its own directory. A name and nothing else, so it leads nowhere else. */
  #file(m: Message, given: unknown): void {
    if (typeof given !== 'string' || !/^[0-9a-f-]{36}$/.test(given)) return
    const from = join(this.data, 'files', given)
    const {size} = lstatSync(from)
    if (!lstatSync(from).isFile() || size > this.manager.host.files(this.name)) return
    const to = join(this.manager.home, 'media', this.name, createHash('sha256').update(JSON.stringify([m.chat_id, m.message_id])).digest('hex').slice(0, 32))
    mkdirSync(dirname(to), {recursive: true, mode: 0o700})
    renameSync(from, to)
    Object.assign(m, {media_path: to, media_size: size, media_state: 'wait'} satisfies Partial<Message>)
  }

  #take(given: {n?: unknown; file?: {path?: unknown}}, say: (o: object) => void, hidden: readonly string[]): void {
    let m: Message | undefined
    try {
      m = received(this.name, given)
    } catch (e) {
      this.note(`一条消息没有用: ${text(e)}`, hidden) // it would be no better the next time, so the connector goes on
    }
    try {
      if (m) this.#file(m, given.file?.path)
    } catch (e) {
      this.note(`一个文件没拿到: ${text(e)}`, hidden)
    }
    try {
      if (m) this.manager.host.store(m)
      say({type: 'saved', n: given.n})
    } catch (e) {
      this.note(`一条消息没存下: ${text(e)}`, hidden)
      say({type: 'refused', n: given.n, why: text(e)})
    }
  }

  #hear(line: string, say: (o: object) => void, hidden: readonly string[]): void {
    let given: {n?: unknown; value?: unknown; type?: unknown; why?: unknown; unsure?: unknown}
    let m: Said
    try {
      given = JSON.parse(line) as typeof given
      const {value} = given
      m = decode<Said>(said, given.type === 'message' ? {type: 'message'} : typeof value === 'string' ? given : {...given, value: ''}, false)
    } catch (e) {
      this.note(`写了一行看不懂的内容: ${text(e)}`, hidden)
      return
    }
    const clean = (s: string) => hidden.reduce((t, h) => t.replaceAll(h, '……'), s).slice(0, 500)
    switch (m.type) {
      case 'status':
        this.set(m.state, clean(m.detail))
        if (m.state !== 'login') this.question = undefined
        if (m.state === 'on' && this.shown?.Kind !== 'text') this.shown = undefined
        return
      case 'message':
        this.#take(given, say, hidden)
        return
      case 'sent': {
        const s = this.#sending.get(Number(given.n))
        if (given.unsure === true) s?.no(unsure())
        else if (typeof given.why === 'string') s?.no(new Fault(`没发出去: ${clean(given.why)}`))
        else s?.done(m.id.slice(0, 1000))
        return
      }
      case 'position':
        try {
          if (given.value === undefined) throw new Fault('没有 value')
          this.manager.host.setPosition(this.name, given.value)
        } catch (e) {
          this.note(`收到哪了没存下: ${text(e)}`, hidden) // the next one will do, and what comes twice is stored once
        }
        return
      case 'ask':
        this.question = {ID: m.id, Label: clean(m.label), Kind: m.kind === 'code' || m.kind === 'password' ? m.kind : 'text', Help: clean(m.help)}
        this.set('login', clean(m.label))
        return
      case 'show':
        this.shown = m.kind === 'qr' || m.kind === 'image' || m.kind === 'text' ? {Kind: m.kind, Value: m.value, Label: clean(m.label)} : undefined
    }
  }
}

/** The connectors of the workstation: those that come with it and those in the directory connectors of home. */
export class Manager {
  readonly all = new Map<string, Connector>()
  /** What is wrong with those that cannot be used, by name. */
  readonly broken = new Map<string, string>()
  readonly #installing = new Mutex()

  constructor(readonly home: string, readonly host: Host, readonly signal: AbortSignal) {
    this.look()
  }

  get root(): string { return join(this.home, 'connectors') }

  /** Looks for connectors that were added or taken away. */
  look(): void {
    this.broken.clear()
    const found = new Set(Object.keys(BUILTIN))
    for (const [name, says] of Object.entries(BUILTIN)) {
      if (!this.all.has(name)) this.#know(name, says, '', false)
    }
    for (const name of foreign(this.root)) {
      if (Object.hasOwn(BUILTIN, name)) {
        this.broken.set(name, `${name} 和自带的连接器重名`)
        continue
      }
      found.add(name)
      const known = this.all.get(name)
      if (known?.running) continue
      const says = attemptRead(join(this.root, name, 'connector.json'))
      if (says === undefined) this.broken.set(name, `连接器 ${name} 里没有 connector.json`)
      else if (known?.says !== says) this.#know(name, says, join(this.root, name), true)
    }
    for (const [name, c] of this.all) if (!found.has(name) && !c.running) this.all.delete(name)
  }

  #know(name: string, says: string, dir: string, own: boolean): void {
    try {
      const c = new Connector(readManifest(name, says), says, dir, own, this)
      const before = this.all.get(name)
      if (before) c.set(before.state, before.detail)
      this.all.set(name, c)
    } catch (e) {
      this.all.delete(name)
      this.broken.set(name, text(e))
    }
  }

  /** Puts what a connector that somebody else wrote needs into its directory, if it is not there yet. */
  async install(c: Connector, signal: AbortSignal): Promise<void> {
    if (!c.own || c.manifest.run.length > 0) return // in another language it sees to itself
    const mark = join(c.dir, '.installed')
    const files = readFiles(c.dir)
    const want = hashOf(files)
    if (existsSync(mark) && readFileSync(mark, 'utf8') === want) return
    await this.#installing.with(async () => {
      c.set('installing', files['package.json'] ? '第一次用，正在下载它需要的包' : '')
      if (files['package.json']) await packages(c.dir, 'bun.lock' in files, signal)
      const to = join(c.dir, 'node_modules', 'work-agent')
      mkdirSync(to, {recursive: true})
      for (const [name, content] of Object.entries({...KIT, 'package.json': KIT_PACKAGE})) writeFileSync(join(to, name), content)
      writeFileSync(mark, want)
    }, signal)
    c.set('connecting')
  }

  async stop(): Promise<void> {
    await Promise.all([...this.all.values()].map(c => c.stop()))
  }
}

const unsure = (): Fault => new Fault('不知道发出去没有，去软件里看一眼再决定要不要重发')

const foreign = (root: string): string[] => {
  try {
    return readdirSync(root, {withFileTypes: true}).filter(e => e.isDirectory() && NAME.test(e.name)).map(e => e.name)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}

const attemptRead = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

const readFiles = (dir: string): Files => Object.fromEntries(
  readdirSync(dir, {withFileTypes: true}).filter(e => e.isFile() && !e.name.startsWith('.')).map(e => [e.name, readFileSync(join(dir, e.name), 'latin1')]))

/** Downloads packages. No script of theirs runs, and with a lock file they are exactly those that were tested. */
async function packages(dir: string, locked: boolean, signal: AbortSignal): Promise<void> {
  const argv = [bun(), 'install', '--production', '--ignore-scripts', '--no-progress', '--no-summary', ...(locked ? ['--frozen-lockfile'] : [])]
  const ran = await runGroup(within(signal, 300_000), {argv, cwd: dir, env: cleanEnv(), what: '下载连接器的包'})
  if (ran.error) throw ran.error
  if (ran.exit) throw new Fault(`连接器的包没装上: ${ran.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`)
}

/** Copies files and folders, but no links, nothing hidden and no packages, which are downloaded again. */
function copy(from: string, to: string): void {
  mkdirSync(to, {recursive: true, mode: 0o700})
  for (const e of readdirSync(from, {withFileTypes: true})) {
    const [at, there] = [join(from, e.name), join(to, e.name)]
    if (e.name.startsWith('.') || e.name === 'node_modules') continue
    if (e.isDirectory()) copy(at, there)
    else if (e.isFile()) writeFileSync(there, readFileSync(at), {mode: statSync(at).mode & 0o100 ? 0o700 : 0o600})
  }
}

/** Copies a connector that somebody else wrote from the directory at from. Returns what it says about itself. */
export function addConnector(home: string, from: string): Manifest {
  if (!existsSync(join(from, 'connector.json'))) throw new Fault(`${from} 里没有 connector.json`, 'input')
  const given = readFileSync(join(from, 'connector.json'), 'utf8')
  const m = readManifest(String((JSON.parse(given) as {name?: unknown}).name), given)
  if (Object.hasOwn(BUILTIN, m.name)) throw new Fault(`已经有自带的连接器 ${m.name}，请换个名字`, 'input')
  const to = join(home, 'connectors', m.name)
  const temp = join(home, 'connectors', `.new-${process.pid}`)
  rmSync(temp, {recursive: true, force: true})
  copy(from, temp)
  rmSync(to, {recursive: true, force: true})
  mkdirSync(dirname(to), {recursive: true})
  renameSync(temp, to)
  return m
}

export function removeConnector(home: string, name: string): void {
  const dir = join(home, 'connectors', name)
  if (!NAME.test(name) || !existsSync(dir)) throw new Fault(`没有自己加的连接器 ${JSON.stringify(name)}`, 'input')
  rmSync(dir, {recursive: true})
}

/** For whoever only wants to know which connectors there are. */
export const noHost: Host = {store: () => {}, position: () => null, setPosition: () => {}, since: () => new Date(), files: () => 0}
