import {existsSync, readFileSync, rmSync} from 'node:fs'
import {isIP} from 'node:net'
import {join} from 'node:path'
import {renderSVG} from 'uqr'
import {Manager, type Connector, type Question, type Shown, type State} from '../connect/manager.ts'
import {GROUPS, type Field, type Manifest} from '../connect/manifest.ts'
import type {Config} from '../config.ts'
import {attempt, Fault, text} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'
import {Mutex} from '../sync.ts'
import type {Routes} from './api.ts'
import {writePrivate, type Daemon} from './daemon.ts'
import {needDesk, type Desk} from './desk.ts'
import type {DeskStore, Event, Message} from './deskstore.ts'
import {hostOf} from './jira.ts'
import {getSecret, setSecret} from './secret.ts'
import {maxMedia} from './media.ts'
import {setSmart, smart} from './sorting.ts'

/** What the user chose for a connector. The secrets are in the keychain. */
interface Choice {
  On: boolean
  Agreed: boolean
  Settings: Record<string, string>
  /** Its pictures, voice messages and documents are downloaded and read. */
  Files: boolean
  /** What the config of the first version has is not used any more. */
  Forgot: boolean
}

const COLLECT = 'collect' // that of the first version
const positionOf = (name: string): string => `connector/${name}`
/** How far a new connector goes back. */
const firstLook = 24 * 3_600_000

const str: Schema = {type: 'string'}
const bool: Schema = {type: 'boolean'}
const texts: Schema = {type: 'object', additionalProperties: str}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const saved: Schema = {type: 'object', additionalProperties: obj({On: bool, Agreed: bool, Settings: texts, Files: bool, Forgot: bool})}

/** The connectors of a daemon, with what the user set for them. */
export class Connectors {
  readonly manager: Manager
  readonly #path: string
  readonly #changing = new Mutex()

  constructor(readonly d: Daemon, desk: Desk) {
    this.#path = join(d.home, 'connectors.json')
    this.manager = new Manager(d.home, {
      store: m => { desk.store.saveMessage(m) },
      position: name => d.store.pref(positionOf(name)),
      setPosition: (name, value) => d.store.setPref(positionOf(name), value),
      files: name => (this.choices()[name]?.Files ? maxMedia : 0),
      since: name => new Date(Math.max(desk.store.latest(name)?.getTime() ?? 0, Date.now() - firstLook)),
    }, d.signal)
  }

  get on(): boolean { return this.d.store.pref<boolean>(COLLECT) === true }

  choices(): Record<string, Choice> {
    if (!existsSync(this.#path)) return {}
    return decode<Record<string, Choice>>(saved, JSON.parse(readFileSync(this.#path, 'utf8')), false)
  }

  choice(c: Connector): Choice {
    const own = this.choices()[c.name]
    const defaults = Object.fromEntries(c.manifest.fields.filter(f => f.kind !== 'secret').map(f => [f.key, f.default]))
    return {
      On: own?.On ?? false, Agreed: own?.Agreed ?? false, Files: own?.Files ?? false, Forgot: own?.Forgot ?? false,
      Settings: {...defaults, ...(own?.Forgot ? {} : legacy(this.d.runner.cfg, c.name).settings), ...own?.Settings},
    }
  }

  #save(name: string, c: Choice | undefined): void {
    const {[name]: _, ...rest} = this.choices()
    writePrivate(this.#path, c ? {...rest, [name]: c} : rest)
  }

  /** The secrets that are there. */
  async secrets(c: Connector, settings: Record<string, string>): Promise<Record<string, string>> {
    const old = this.choice(c).Forgot ? NOTHING : legacy(this.d.runner.cfg, c.name)
    const fits = Object.entries(old.settings).every(([k, v]) => settings[k] === v) // a secret of the config file is for what is set there
    const found = await Promise.all(c.manifest.fields.filter(f => f.kind === 'secret').map(async f => {
      const name = secretName(c.manifest, f, settings)
      const value = name === undefined ? '' : (await getSecret(variable(c.manifest, f), name)) || (fits ? old.secrets[f.key] ?? '' : '')
      return [f.key, value] as const
    }))
    return Object.fromEntries(found.filter(([, v]) => v !== ''))
  }

  /** Goes on with what was running when the workstation ended. */
  resume(): Promise<void> {
    return this.#changing.with(() => this.#startAll()) // the user may switch something off meanwhile
  }

  /** Runs what is switched on. */
  async #startAll(): Promise<void> {
    if (!this.on) return
    this.manager.look()
    for (const c of this.manager.all.values()) {
      if (!this.choice(c).On) continue
      const failed = await attempt(() => this.#start(c))
      if (failed !== undefined) c.set('failed', text(failed)) // the others can still run
    }
  }

  async #start(c: Connector): Promise<void> {
    if (this.d.signal.aborted || c.running) return
    const {Settings, Agreed} = this.choice(c)
    const secrets = await this.secrets(c, Settings)
    const missing = c.manifest.fields.filter(f => !f.optional && f.kind !== 'switch' && !(f.kind === 'secret' ? secrets[f.key] : Settings[f.key]))
    if (c.manifest.risk !== '' && !Agreed) return c.set('failed', '要先看过风险并勾选同意')
    if (missing.length > 0) return c.set('failed', `还没填 ${missing.map(f => f.label).join('、')}`)
    c.start({settings: Settings, secrets})
    this.d.work.go(() => c.done()) // the daemon waits for its end
  }

  /** Switches all of them on or off, without forgetting which. */
  collect(on: boolean): Promise<void> {
    return this.#changing.with(async () => {
      this.d.store.setPref(COLLECT, on)
      if (on) await this.#startAll()
      else await this.manager.stop()
    })
  }

  /** Takes over what the user filled in and runs the connector with it, or stops it. An empty secret stays as it was. */
  change(name: string, q: {On: boolean; Agreed: boolean; Files: boolean; Settings: Record<string, string>; Secrets: Record<string, string>}): Promise<void> {
    return this.#changing.with(async () => {
      this.manager.look()
      const c = this.get(name)
      const {Forgot, Settings: before} = this.choice(c)
      const Settings = checked(c.manifest, q.Settings)
      if (q.On && c.manifest.risk !== '' && !q.Agreed) throw new Fault('要先看过风险并勾选同意', 'input')
      for (const f of c.manifest.fields) {
        const value = f.kind === 'secret' ? compact(q.Secrets[f.key] ?? '') : ''
        if (value === '') continue
        const at = secretName(c.manifest, f, Settings)
        if (at === undefined) throw new Fault('先填服务器地址', 'input')
        await setSecret(at, value)
      }
      await c.stop()
      this.manager.look() // while it ran a new version may have been added, with a risk that the user has not seen
      const now = this.get(name)
      if (c.manifest.fields.some(f => (f.server || f.account) && before[f.key] && before[f.key] !== Settings[f.key])) this.#anew(c)
      this.#save(name, {On: q.On, Agreed: q.Agreed && now.manifest.risk === c.manifest.risk, Files: q.Files && now.manifest.files, Settings, Forgot})
      if (!q.On) return
      const others = !this.on
      this.d.store.setPref(COLLECT, true)
      await this.#start(now)
      if (others) await this.#startAll()
    })
  }

  /** Forgets its login and how far it has read. */
  #anew(c: Connector): void {
    rmSync(c.data, {recursive: true, force: true})
    this.d.store.setPref(positionOf(c.name), null)
  }

  /** Forgets the login, the secrets and how far it has read. The messages stay. */
  forget(name: string): Promise<void> {
    return this.#changing.with(async () => {
      const c = this.get(name)
      await c.stop()
      const {Settings} = this.choice(c)
      for (const f of c.manifest.fields) {
        const at = f.kind === 'secret' ? secretName(c.manifest, f, Settings) : undefined
        if (at !== undefined) await setSecret(at, '')
      }
      const old = legacy(this.d.runner.cfg, name)
      if (old.keychain !== '') await setSecret(old.keychain, '')
      this.#anew(c)
      this.#save(name, old === NOTHING ? undefined : {On: false, Agreed: false, Files: false, Settings: {}, Forgot: true})
      c.set('off')
    })
  }

  get(name: string): Connector {
    if (!this.manager.all.has(name)) this.manager.look() // it may have been added since
    const c = this.manager.all.get(name)
    if (!c) throw new Fault(`没有连接器 ${JSON.stringify(name)}`, 'input')
    return c
  }
}

interface Old {
  settings: Record<string, string>
  secrets: Record<string, string>
  /** Where the first version kept the secret. */
  keychain: string
}
const NOTHING: Old = {settings: {}, secrets: {}, keychain: ''}

/** What the config of the first version has for its three services. */
function legacy(cfg: Config, name: string): Old {
  const {slack, telegram: t, feishu: f} = cfg.ingest
  switch (name) {
    case 'slack':
      return {settings: {}, secrets: {token: slack.user_token}, keychain: 'slack'}
    case 'telegram':
      return {
        settings: {...(t.api_id ? {api_id: String(t.api_id)} : {}), ...(t.phone ? {phone: t.phone} : {})}, secrets: {api_hash: t.api_hash}, keychain: 'telegram',
      }
    case 'feishu':
      if (f.app_id === '') return NOTHING
      return {
        settings: {...(f.host ? {host: f.host.replace(/\/+$/, '')} : {}), app_id: f.app_id, me: f.me}, secrets: {app_secret: f.app_secret}, keychain: `feishu@${f.app_id}`,
      }
  }
  return NOTHING
}

/** Where a secret is kept. It is bound to the server that it is for; undefined without one. */
function secretName(m: Manifest, f: Field, settings: Record<string, string>): string | undefined {
  const server = m.fields.find(x => x.server)
  if (!server) return `connector/${m.name}/${f.key}`
  const given = settings[server.key] ?? ''
  const host = given.includes('://') ? hostOf(given) : given.toLowerCase()
  return host === '' ? undefined : `connector/${m.name}/${f.key}@${host}`
}

/** The environment variable that a secret is read from first, for systems without a keychain. */
const variable = (m: Manifest, f: Field): string => `WORK_AGENT_${m.name}_${f.key}`.toUpperCase().replaceAll('-', '_')

/** A key that is a JSON file fits in one line. */
function compact(value: string): string {
  const v = value.trim()
  if (!v.startsWith('{')) return v
  try {
    return JSON.stringify(JSON.parse(v))
  } catch {
    return v
  }
}

const isHost = (s: string): boolean => /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i.test(s) || isIP(s) > 0

/** The settings that the connector knows, checked. Throws if one is wrong; what is missing is allowed until it runs. */
function checked(m: Manifest, given: Record<string, string>): Record<string, string> {
  return Object.fromEntries(m.fields.filter(f => f.kind !== 'secret').map(f => {
    let v = (given[f.key] ?? f.default).trim()
    if (f.server) v ||= f.default
    const bad = (why: string) => new Fault(`${f.label}${why}`, 'input')
    if (v.length > 2000 || /[\x00-\x1f]/.test(v)) throw bad('太长，或者有不可见的字符')
    if (f.kind === 'number' && v !== '' && !/^\d{1,15}$/.test(v)) throw bad('要是一个数字')
    if (f.kind === 'choice' && !Object.hasOwn(f.options, v)) throw bad('没有这个选项')
    if (f.kind === 'switch') v = v === '1' ? '1' : ''
    if (f.server && v !== '') {
      v = v.replace(/\/+$/, '')
      if (v.includes('://') ? !/^https:/i.test(v) && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(v) : !isHost(v)) {
        throw bad('要以 https:// 开头，或者是一个主机名')
      }
    }
    return [f.key, v]
  }))
}

/** A connector as the page shows it. */
interface Row extends Pick<Manifest, 'name' | 'title' | 'group' | 'about' | 'risk' | 'help' | 'docs' | 'fields' | 'sends' | 'files'> {
  Own: boolean
  /** The user has set something. */
  Saved: boolean
  On: boolean
  Agreed: boolean
  Files: boolean
  Settings: Record<string, string>
  /** Which are there. */
  Secrets: Record<string, boolean>
  State: State
  Detail: string
  Since: Date
  Ask: Question | null
  /** SVG has the QR code. */
  Show: {Kind: string; Value: string; Label: string; SVG: string} | null
  Log: string[]
  /** The model reads its messages. */
  Smart: boolean
  /** Why it could not, '' if it can. */
  SmartProblem: string
}

function drawn(s: Shown): Row['Show'] {
  if (s.Kind !== 'qr') return {...s, SVG: ''}
  try {
    return {...s, Value: '', SVG: renderSVG(s.Value)}
  } catch {
    return {...s, Kind: 'text', Value: '二维码的内容太长，画不出来', SVG: ''}
  }
}

async function row(k: Connectors, c: Connector): Promise<Row> {
  const {name, title, group, about, risk, help, docs, fields, sends, files} = c.manifest
  const {On, Agreed, Files, Settings} = k.choice(c)
  const has = await k.secrets(c, Settings)
  const own = k.choices()[name]
  return {
    name, title, group, about, risk, help, docs, fields, sends, files, Files, Own: c.own, Saved: own !== undefined && (!own.Forgot || Object.keys(own.Settings).length > 0), On, Agreed, Settings, State: c.state, Detail: c.detail, Since: c.since,
    Secrets: Object.fromEntries(fields.filter(f => f.kind === 'secret').map(f => [f.key, f.key in has])), Ask: c.question ?? null,
    Show: c.shown ? drawn(c.shown) : null, Log: c.tail, Smart: smart(k.d).includes(name), SmartProblem: k.d.sorting.problem,
  }
}

/** How the connectors get on, for every page. */
export interface Collecting { On: boolean; Sources: {Name: string; Title: string; State: State; Detail: string}[] }

export function collecting(d: Daemon): Collecting {
  const k = d.connectors
  if (!k) return {On: false, Sources: []}
  const choices = k.choices()
  return {
    On: k.on, Sources: [...k.manager.all.values()].filter(c => choices[c.name]?.On)
      .map(c => ({Name: c.name, Title: c.manifest.title, State: c.state, Detail: c.detail})),
  }
}

/** The names of all chat services that are known, by platform. */
export const titles = (d: Daemon): Record<string, string> =>
  Object.fromEntries([...(d.connectors?.manager.all.values() ?? [])].map(c => [c.name, c.manifest.title]))

/** The services over which the user can answer now, in whose name, and whether the model may draft it. */
export const answering = (d: Daemon): Record<string, {As: 'user' | 'bot'; Draft: boolean}> => {
  const drafts = smart(d)
  return Object.fromEntries([...(d.connectors?.manager.all.values() ?? [])]
    .flatMap(c => (c.manifest.sends && c.state === 'on' ? [[c.name, {As: c.manifest.sends, Draft: drafts.includes(c.name)}]] : [])))
}

export function connectorRoutes(d: Daemon): Routes {
  const need = (): Connectors => {
    needDesk(d)
    return d.connectors!
  }
  return {
    'POST /ui/collect': async q => {
      await need().collect(q.read<{On: boolean}>(obj({On: bool})).On)
      return collecting(d)
    },
    'GET /ui/connectors': async () => {
      const k = need()
      k.manager.look()
      const choices = k.choices()
      const List = [...k.manager.all.values()].map(c => {
        const {name, title, group, about} = c.manifest
        return {name, title, group, about, On: choices[name]?.On ?? false, State: c.state, Detail: c.detail}
      })
      return {Groups: GROUPS, Collect: k.on, List, Broken: [...k.manager.broken.values()]}
    },
    'GET /ui/connectors/{name}': q => {
      const k = need()
      return row(k, k.get(q.params.name ?? ''))
    },
    'POST /ui/connectors/{name}': async q => {
      await need().change(q.params.name ?? '', q.read(obj({On: bool, Agreed: bool, Files: bool, Settings: texts, Secrets: texts})))
    },
    'POST /ui/connectors/{name}/answer': q => {
      const {ID, Value} = q.read<{ID: string; Value: string}>(obj({ID: str, Value: str}))
      need().get(q.params.name ?? '').answer(ID, Value.trim())
    },
    'POST /ui/connectors/{name}/smart': q => setSmart(d, need().get(q.params.name ?? '').name, q.read<{On: boolean}>(obj({On: bool})).On),
    'POST /ui/connectors/{name}/forget': q => need().forget(q.params.name ?? ''),
  }
}

// Reports are made of what messages mean. Only rules decide that, so that no message leaves the computer.

const NOISE = [/^(?:👍|👎|👌|🙏|❤️|🎉|😄|😂|🤝|🔥|✅|❌|👀)+$/u, /^(?:pong|ping|heartbeat|test)$/i, /\b(?:joined|left|invited)\b.*(?:channel|group)/i]

export function meaningOf(m: Message): Omit<Event, 'raw_message_id'> {
  const said = m.text.trim()
  if (said === '' || (said.length <= 200 && NOISE.some(p => p.test(said)))) { // a long one is none, and takes the rules very long
    return {category: 'noise', project_topic: '杂音过滤', action_items: [], key_summary: '自动过滤的无实质内容消息', importance: 1, is_resolved: true, event_time: m.created_at}
  }
  const mine = m.is_mention_me || (m.is_self && /我来|排查|修复/.test(m.text))
  return {
    category: mine ? 'my_task' : /通知|公告/.test(m.text) ? 'notification' : 'collaboration', project_topic: /\[([\w-]+)\]/.exec(m.text)?.[1] ?? '日常工作',
    action_items: [m.text], key_summary: m.text, importance: mine ? 4 : 2, is_resolved: !mine, event_time: m.created_at,
  }
}

/** Sorts the messages that arrived. */
export function sortMessages(s: DeskStore): void {
  for (;;) {
    const some = s.unsorted(200)
    if (some.length === 0) return
    s.together(() => { for (const {row: at, message} of some) s.sorted(at, meaningOf(message)) })
  }
}

export async function startConnectors(d: Daemon): Promise<void> {
  const failed = await attempt(() => d.connectors?.resume())
  if (failed !== undefined) console.error(`[flow] 连接器没启动好: ${text(failed)}`)
}
