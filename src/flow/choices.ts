import {readFileSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute, join, resolve} from 'node:path'
import {projectOf, type Config, type HardRule, type ProjectConfig} from '../config.ts'
import {Fault, wrap} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {Mutex} from '../sync.ts'
import {readAny, type Routes} from './api.ts'
import {dailyPlan, type DailyPlan} from './brief.ts'
import type {Limits, Spent} from './budget.ts'
import {autoFix} from './ci.ts'
import {writePrivate, type Daemon} from './daemon.ts'
import {oneLine} from './history.ts'
import {wake} from './hold.ts'
import {hostOf, jiraEmail, jiraToken, jiraURL, MINE, sameServer} from './jira.ts'
import type {Limit} from './quota.ts'
import {confirmRepoFile, repoFileText} from './repofile.ts'
import {draftHardRules, repoPath} from './repos.ts'
import {orDefault} from './runner.ts'
import {getSecret, setSecret} from './secret.ts'
import {pullSoon, type Pulled} from './sources.ts'

/** A rule as the page and settings.json have it, for both versions of the program. The config files have other names. */
export interface RuleChoice { Name: string; Paths: string[]; Keywords: string[]; Risk: string }

/** Replaces what the config file says about a repository. */
export interface RepoChoice {
  Base: string
  MRTarget: string
  Aliases: string[]
  Tests: string[]
  Engines: string[]
  /** What an implementer may run, empty for Tests. */
  Writes: string[]
  TestSeconds: number
  Rules: RuleChoice[]
  Confirmed: boolean
}

/** A repository of the user's list. Name stays the same whatever the user calls it. */
export interface PlaceChoice { Name: string; Path: string; Title: string; Out: boolean }

/** What counts for all repositories. */
export interface CommonChoice { Engines: string[]; Rules: RuleChoice[] }

/** Engines is by role. */
export interface WorkChoices { Root: string; Engines: Record<string, string>; Writers: number; StepMinutes: number }
/** StandIns tells which engine does the work of another one while that has no quota. It is no choice of settings.json: it needs no restart. */
interface WorkInput extends WorkChoices { StandIns: Record<string, string> }

/** Where messages, issues and events come from. The secrets for it are in the keychain. */
export interface SourceChoices {
  Jira: {URL: string; Email: string; JQL: string}
  Feishu: {Host: string; AppID: string; Me: string}
  Telegram: {APIID: string; Phone: string}
  Calendars: {ID: number; Name: string}[]
  /** The GitLab servers, each as host or host:port. */
  Hosts: string[]
}

/**
 * What the user set in the workstation. It is kept apart from the config file, which belongs to the user, and comes on
 * top of it. A daemon reads it when it starts.
 */
export interface Choices extends WorkChoices {
  Repos: Record<string, RepoChoice>
  /** These are missing until the user has set them. */
  Sources?: SourceChoices
  List?: PlaceChoice[]
  Common?: CommonChoice
}

export const str: Schema = {type: 'string'}
const int: Schema = {type: 'integer'}
const num: Schema = {type: 'number'}
export const strs: Schema = {type: 'array', items: str}
export const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const work = {Root: str, Engines: {type: 'object', additionalProperties: str}, Writers: int, StepMinutes: int} satisfies Record<string, Schema>
const rules: Schema = {type: 'array', items: obj({Name: str, Paths: strs, Keywords: strs, Risk: str})}
export const repo = {
  Base: str, MRTarget: str, Aliases: strs, Tests: strs, Engines: strs, Writes: strs, TestSeconds: int,
  Rules: rules, Confirmed: {type: 'boolean'},
} satisfies Record<string, Schema>
export const common = {Engines: strs, Rules: rules} satisfies Record<string, Schema>
const list: Schema = {type: 'array', items: obj({Name: str, Path: str, Title: str, Out: {type: 'boolean'}})}
export const sourceInput = obj({
  Jira: obj({URL: str, Email: str, JQL: str}), Feishu: obj({Host: str, AppID: str, Me: str}), Telegram: obj({APIID: str, Phone: str}),
  Calendars: {type: 'array', items: obj({ID: int, Name: str})}, Hosts: strs,
})

export const choicesPath = (home: string): string => join(home, 'settings.json')

export function readChoices(home: string): Choices {
  let given: unknown = {}
  try {
    given = JSON.parse(readFileSync(choicesPath(home), 'utf8'))
    const c = readAny<Choices>(obj({...work, Repos: {type: 'object', additionalProperties: obj(repo)}}), given)
    const {Sources, List, Common} = given as Partial<Record<string, object>>
    return {
      ...c, ...(Sources && {Sources: readAny<SourceChoices>(sourceInput, Sources)}), ...(List && {List: readAny<PlaceChoice[]>(list, List)}),
      ...(Common && {Common: readAny<CommonChoice>(obj(common), Common)}),
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {Root: '', Engines: {}, Writers: 0, StepMinutes: 0, Repos: {}}
    throw wrap(`读不了设置 ${choicesPath(home)}`, e)
  }
}

/** Writes what the version in Go can read, and writes itself. */
export const writeChoices = (home: string, c: Choices): void => {
  const empty = (v: unknown) => !v || (typeof v === 'object' && Object.keys(v).length === 0)
  writePrivate(choicesPath(home), Object.fromEntries(Object.entries(c).filter(([, v]) => !empty(v))))
}

export const ruleChoice = (r: HardRule): RuleChoice => ({Name: r.name, Paths: r.paths, Keywords: r.keywords, Risk: r.risk})

export const repoChoice = (p: ProjectConfig): RepoChoice => ({
  Base: p.base_branch, MRTarget: p.mr_target, Aliases: p.aliases, Tests: p.test_commands, Engines: p.allowed_engines, Writes: p.agent_commands,
  TestSeconds: p.test_timeout_seconds, Rules: p.hard_rules.map(ruleChoice), Confirmed: p.hard_rules_confirmed,
})

export const hardRule = (l: RuleChoice): HardRule => ({name: l.Name, paths: l.Paths, keywords: l.Keywords, risk: l.Risk})

export const settingsOf = (r: RepoChoice): Omit<ProjectConfig, 'remote'> => ({
  base_branch: r.Base, mr_target: r.MRTarget, aliases: r.Aliases, test_commands: r.Tests, allowed_engines: r.Engines, agent_commands: r.Writes,
  test_timeout_seconds: r.TestSeconds, hard_rules_confirmed: r.Confirmed,
  hard_rules: r.Rules.map(hardRule),
})

/** Puts what the user set in the workstation on top of cfg. The secrets come from fillSecrets. */
export function applyChoices(cfg: Config, home: string): void {
  const c = readChoices(home)
  cfg.dispatcher.workspace_root = c.Root || cfg.dispatcher.workspace_root
  cfg.flow = {
    ...cfg.flow, engines: {...cfg.flow.engines, ...c.Engines}, max_writers: c.Writers || cfg.flow.max_writers,
    step_timeout_minutes: c.StepMinutes || cfg.flow.step_timeout_minutes,
  }
  // What cannot be set in the workstation stays.
  const set = Object.entries(c.Repos).map(([name, r]) => [name, {...projectOf(cfg, name), ...settingsOf(r)}] as const)
  cfg.dispatcher.projects = {...cfg.dispatcher.projects, ...Object.fromEntries(set)}
  if (c.List) cfg.dispatcher.repos = c.List.map(r => ({name: r.Name, path: r.Path, title: r.Title, out: r.Out}))
  if (c.Common) cfg.dispatcher.common = {allowed_engines: c.Common.Engines, hard_rules: c.Common.Rules.map(hardRule)}
  if (!c.Sources) return
  const {Jira, Feishu, Telegram} = c.Sources
  const before = jiraURL(cfg)
  Object.assign(cfg.jira, {base_url: Jira.URL, email: Jira.Email})
  if (before !== '' && !sameServer(before, jiraURL(cfg))) cfg.jira.api_token = '' // that of the config file is for the server there
  const {feishu, telegram} = cfg.ingest
  Object.assign(feishu, {host: Feishu.Host, app_id: Feishu.AppID, me: Feishu.Me})
  telegram.api_id = Number(/^\d+$/.exec(Telegram.APIID)?.[0] ?? telegram.api_id)
  telegram.phone = Telegram.Phone || telegram.phone
}

/** The roles whose engine the user can choose, in the order of the work. */
export const STEPS: readonly {Role: string; Name: string; Kind: 'read' | 'write'}[] = [
  {Role: 'evaluator', Name: '评估需求、拆分大任务', Kind: 'read'}, {Role: 'challenger', Name: '挑错', Kind: 'read'},
  {Role: 'test_writer', Name: '写验收测试', Kind: 'write'}, {Role: 'worker', Name: '写代码、调研', Kind: 'write'}, {Role: 'reviewer', Name: '审查', Kind: 'read'},
]

const choosing = new Mutex()

/** Edits the choices and has the daemon start again with them. Waits says that a step is still going on. */
export const change = (d: Daemon, edit: (c: Choices) => void | Promise<void>): Promise<{Waits: boolean}> => choosing.with(async () => {
  const c = readChoices(d.home)
  await edit(c)
  writeChoices(d.home, c)
  const Waits = !d.runner.idle()
  d.restart(d.config.path)
  return {Waits}
})

export const hasEngine = (d: Daemon, name: string): boolean => Object.hasOwn(d.runner.engines, name)

/** A directory as the user writes it. */
export function expanded(given: string): string {
  const s = given.trim()
  return s === '~' || s.startsWith('~/') ? join(homedir(), s.slice(1)) : s
}

async function saveWork(d: Daemon, {StandIns, ...q}: WorkInput): Promise<{Waits: boolean}> {
  const root = expanded(q.Root)
  if (!isAbsolute(root) || !statSync(root, {throwIfNoEntry: false})?.isDirectory()) throw new Fault(`没有这个目录: ${q.Root}`, 'input')
  if (q.Writers < 1 || q.Writers > 8 || q.StepMinutes < 5 || q.StepMinutes > 240) {
    throw new Fault('同时写代码的数量要在 1 到 8 之间，每步时限要在 5 到 240 分钟之间', 'input')
  }
  for (const [role, name] of Object.entries(q.Engines)) {
    if (!STEPS.some(s => s.Role === role) || !hasEngine(d, name)) throw new Fault(`没有步骤 ${JSON.stringify(role)} 或引擎 ${JSON.stringify(name)}`, 'input')
  }
  for (const [name, other] of Object.entries(StandIns)) {
    if (!hasEngine(d, name) || (other !== '' && !hasEngine(d, other))) throw new Fault(`没有引擎 ${JSON.stringify(name)} 或 ${JSON.stringify(other)}`, 'input')
    if (name === other) throw new Fault('备用的要是另一个引擎', 'input')
  }
  d.runner.quotas.setStandIns(StandIns)
  wake(d)
  return change(d, c => { Object.assign(c, {...q, Root: resolve(root)}) })
}

export const bad = (why: string): Fault => new Fault(why, 'input')

/** An address without what is around it. */
function https(given: string): string {
  const s = given.trim().replace(/\/+$/, '')
  if (s !== '' && !(/^https:/i.test(s) && hostOf(s) !== '')) throw bad(`地址要以 https:// 开头: ${s}`)
  return s
}

/** The server of an address, as the URL of a remote names it. */
function gitlabHost(given: string): string {
  const s = given.trim()
  const at = /^[a-z]+:\/\//i.test(s) ? s : `https://${s}`
  const host = /^https?:/i.test(at) && URL.canParse(at) ? new URL(at).host : ''
  if (host === '') throw bad(`代码平台的地址不对: ${s}`)
  if (host === 'github.com') throw bad('GitHub 不用填在这里，工作站用 gh 的登录')
  return host
}

export async function saveSources(d: Daemon, q: SourceChoices): Promise<{Waits: boolean}> {
  q.Jira.URL = https(q.Jira.URL)
  q.Feishu.Host = https(q.Feishu.Host)
  if (!/^[A-Za-z0-9_]*$/.test(q.Feishu.AppID)) throw bad('飞书 App ID 不对')
  if (!/^\d{0,10}$/.test(q.Telegram.APIID)) throw bad('Telegram 的 api_id 是一个数字')
  if (q.Calendars.length > 20) throw bad('日历太多了')
  if (q.Hosts.length > 20) throw bad('代码平台太多了')
  q.Hosts = [...new Set(q.Hosts.map(gitlabHost))]
  q.Calendars.forEach((c, i) => {
    c.Name = oneLine(c.Name, 40)
    if (c.Name === '') throw bad('日历要有名字')
    if (c.ID <= 0) c.ID = Date.now() + i
  })
  return change(d, async c => {
    // The address of a calendar that is gone is of no use.
    for (const {ID} of c.Sources?.Calendars ?? []) if (!q.Calendars.some(n => n.ID === ID)) await setSecret(calendarSecret(ID), '')
    for (const host of c.Sources?.Hosts ?? []) if (!q.Hosts.includes(host)) await setSecret(gitlabSecret(host), '')
    c.Sources = q
  })
}

export const calendarSecret = (id: number): string => `calendar@${id}`
export const gitlabSecret = (host: string): string => `gitlab@${host}`

/** Of says what it is for, if there can be several of a kind. */
export interface SecretInput { Kind: string; Of: string; Value: string }
export const secretInput = obj({Kind: str, Of: str, Value: str})

/** Tells where a secret of the settings page is kept. A token is bound to the server it is for. */
function secretName(d: Daemon, {Kind, Of}: SecretInput): string {
  const {cfg} = d.runner
  switch (Kind) {
    case 'slack':
    case 'telegram':
      return Kind
    case 'feishu':
      if (cfg.ingest.feishu.app_id === '') throw bad('先填飞书 App ID 并保存')
      return `feishu@${cfg.ingest.feishu.app_id}`
    case 'jira': {
      const host = hostOf(jiraURL(cfg))
      if (host === '') throw bad('先填 Jira 地址并保存')
      return `jira@${host}`
    }
    case 'gitlab':
      if (Of !== '') return gitlabSecret(Of)
      break
    case 'calendar': {
      const known = sourceChoices(d).Calendars.find(c => String(c.ID) === Of)
      if (known) return calendarSecret(known.ID)
    }
  }
  throw bad('没有这种密钥')
}

/** Puts a secret into the keychain, an empty one removes it. No page gets it back. */
export async function saveSecret(d: Daemon, q: SecretInput): Promise<{Waits: boolean} | undefined> {
  await setSecret(secretName(d, q), q.Value.trim())
  if (q.Kind === 'gitlab') return undefined // read for every call
  if (q.Kind !== 'calendar') return change(d, () => {})
  pullSoon(d)
  return undefined
}

/** What settings.json or else the config file says about the sources. */
export function sourceChoices(d: Daemon): SourceChoices {
  try {
    const given = readChoices(d.home).Sources
    if (given) return given
  } catch {
    // Whoever saves something learns of it.
  }
  const {cfg} = d.runner
  const {feishu: f, telegram: t} = cfg.ingest
  return {
    Jira: {URL: jiraURL(cfg), Email: jiraEmail(cfg), JQL: ''}, Feishu: {Host: f.host, AppID: f.app_id, Me: f.me},
    Telegram: {APIID: t.api_id ? String(t.api_id) : '', Phone: t.phone}, Calendars: [], Hosts: [],
  }
}

/** The settings page. */
export interface SettingsPage {
  Work: WorkChoices
  Steps: typeof STEPS
  Sources: SourceChoices
  /** Which are there. By kind, or kind@what it is for. */
  Secrets: Record<string, boolean>
  Pulled: Record<string, Pulled>
  Daily: DailyPlan
  Limits: Limits
  StandIns: Record<string, string>
  /** The engines without quota. */
  Out: ({Name: string} & Limit)[]
  /** Repairs of a failed CI start by themselves. */
  CIFix: boolean
  Today: Spent
  /** What an empty query means. */
  JQL: string
  Config: string
  /** Waits for a step to end. */
  Restart: boolean
}

async function settings(d: Daemon): Promise<SettingsPage> {
  const {cfg} = d.runner
  const {slack, telegram, feishu} = cfg.ingest
  const Work: WorkChoices = {
    Root: cfg.dispatcher.workspace_root, Engines: Object.fromEntries(STEPS.map(s => [s.Role, cfg.flow.engines[s.Role] || 'claude'])),
    Writers: orDefault(cfg.flow.max_writers, 2), StepMinutes: d.runner.stepTimeout() / 60_000,
  }
  const Sources = sourceChoices(d)
  const names = [...Sources.Calendars.map(c => calendarSecret(c.ID)), ...Sources.Hosts.map(gitlabSecret)]
  const kept = await Promise.all(names.map(async n => [n, (await getSecret('', n)) !== ''] as const))
  return {
    Work, Steps: STEPS, Sources, Pulled: Object.fromEntries(d.pulls.last), Daily: dailyPlan(d), JQL: MINE, Config: d.config.path,
    CIFix: autoFix(d), Limits: d.runner.budget.limits(), StandIns: d.runner.quotas.standIns(),
    Out: Object.keys(d.runner.engines).flatMap(Name => { const l = d.runner.quotas.of(Name); return l ? [{Name, ...l}] : [] }),
    Today: d.runner.budget.today(),
    Secrets: {
      slack: slack.user_token !== '', telegram: telegram.api_hash !== '', feishu: feishu.app_secret !== '', jira: jiraToken(cfg) !== '',
      ...Object.fromEntries(kept),
    },
    Restart: d.respawn !== undefined,
  }
}

export const settingsRoutes = (d: Daemon): Routes => ({
  'GET /ui/settings': () => settings(d),
  'POST /ui/settings/work': q => saveWork(d, q.read<WorkInput>(obj({...work, StandIns: work.Engines}))),
  'POST /ui/engines/again': q => { // the user knows that there is quota again
    d.runner.quotas.clear(q.read<{Name: string}>(obj({Name: str})).Name)
    wake(d)
  },
  'POST /ui/settings/limits': q => d.runner.budget.setLimits(q.read<Limits>(obj({DayUSD: num, TaskUSD: num, DayRuns: num, TaskRuns: num}))),
  'POST /ui/repos/draft': q => draftHardRules(d.runner.cfg, q.read<{Repo: string}>(obj({Repo: str})).Repo).rules.map(ruleChoice),
  'POST /ui/repos/file': q => {
    const {Repo, Hash} = q.read<{Repo: string; Hash: string}>(obj({Repo: str, Hash: str}))
    return confirmRepoFile(d.runner, repoPath(d.runner.cfg, Repo).name, Hash)
  },
  'GET /ui/repos/file': q => repoFileText(d.runner, repoPath(d.runner.cfg, q.query.get('repo') ?? '').name),
})
