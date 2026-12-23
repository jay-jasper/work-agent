import {readFileSync} from 'node:fs'
import {parse} from 'yaml'
import {wrap} from './errors.ts'
import {decode, type Schema} from './schema.ts'

export interface HardRule {
  name: string
  paths: string[]
  keywords: string[]
  risk: string
}

/** Settings of one repository. The key under dispatcher.projects is its name. */
export interface ProjectConfig {
  /** Where tasks start and what they are merged into. Empty: default_base_branch. */
  base_branch: string
  aliases: string[]
  /** Run in order, stopping at the first failure. Empty: found by the files of the repository. */
  test_commands: string[]
  /** Limit of each test command. 0: 180. */
  test_timeout_seconds: number
  /** Engines that may work here. Empty: only claude. */
  allowed_engines: string[]
  /** What an implementer may run. Empty: the test commands. */
  agent_commands: string[]
  hard_rules: HardRule[]
  /** A human has looked at hard_rules. Until then every task is high risk. */
  hard_rules_confirmed: boolean
  /** Where merge requests go. Empty: the base branch. */
  mr_target: string
  /** Where task branches are pushed. Empty: origin. */
  remote: string
}

/** A repository of the user's list. */
export interface RepoPlace {
  /** What tasks, rules and settings know it by. It never changes. */
  name: string
  path: string
  /** What the pages show. Empty: name. */
  title: string
  /** Taken off the list. Its name stays taken and its settings stay. */
  out: boolean
}

export interface Config {
  flow: {engines: Record<string, string>; max_rework: number; step_timeout_minutes: number; max_writers: number}
  dispatcher: {
    /** Where the workstation looks first when the user adds a repository. */
    workspace_root: string
    default_base_branch: string
    runners: Record<'claude' | 'codex' | 'grok' | 'agy', {bin: string}>
    projects: Record<string, ProjectConfig>
    /** From the workstation: only what the user put on the list. */
    repos?: RepoPlace[]
    /** From the workstation, for all repositories. The engines are for those that name none. */
    common?: Pick<ProjectConfig, 'allowed_engines' | 'hard_rules'>
  }
  storage: {db_path: string}
  jira: {base_url: string; email: string; api_token: string}
  ingest: {
    telegram: {api_id: number; api_hash: string; phone: string; session_file: string; media_download_dir: string}
    slack: {user_token: string; cursor_file: string; poll_interval_seconds: number; backfill_days: number; backfill_channels: string[]}
    feishu: {app_id: string; app_secret: string; host: string; me: string; backfill_days: number}
  }
}

export const ROLES = ['evaluator', 'challenger', 'test_writer', 'worker', 'reviewer'] as const

const str = (def = ''): Schema => ({type: 'string', default: def})
const int = (def = 0): Schema => ({type: 'integer', default: def})
const strs: Schema = {type: 'array', items: {type: 'string'}}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

const project = obj({
  base_branch: str(), aliases: strs, test_commands: strs, test_timeout_seconds: int(), allowed_engines: strs, agent_commands: strs,
  hard_rules: {type: 'array', items: obj({name: str(), paths: strs, keywords: strs, risk: str()})},
  hard_rules_confirmed: {type: 'boolean'}, mr_target: str(), remote: str(),
})

const schema = obj({
  flow: obj({engines: {type: 'object', additionalProperties: {type: 'string'}}, max_rework: int(3), step_timeout_minutes: int(30), max_writers: int(2)}),
  dispatcher: obj({
    workspace_root: str(), default_base_branch: str('main'),
    runners: obj({claude: obj({bin: str('claude')}), codex: obj({bin: str('codex')}), grok: obj({bin: str('grok')}), agy: obj({bin: str('agy')})}),
    projects: {type: 'object', additionalProperties: project},
  }),
  storage: obj({db_path: str('data/work_agent.db')}),
  jira: obj({base_url: str(), email: str(), api_token: str()}),
  ingest: obj({
    telegram: obj({api_id: int(), api_hash: str(), phone: str(), session_file: str(), media_download_dir: str()}),
    slack: obj({user_token: str(), cursor_file: str(), poll_interval_seconds: int(60), backfill_days: int(), backfill_channels: strs}),
    feishu: obj({app_id: str(), app_secret: str(), host: str(), me: str(), backfill_days: int()}),
  }),
})

/** Makes a config from what a file says. What the program does not know is left out, what is missing gets its default. */
export function configOf(data: unknown): Config {
  const c = decode<Config>(schema, data ?? {}, false)
  c.flow.engines = {...Object.fromEntries(ROLES.map(r => [r, 'claude'])), ...c.flow.engines}
  return c
}

export const configPath = (given?: string): string => given || process.env.WORK_AGENT_CONFIG || 'config/config.yaml'

/** Reads the config file. Without a file everything has its default. */
export function loadConfig(path?: string): Config {
  let file: string
  try {
    file = readFileSync(configPath(path), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return configOf({})
    throw e
  }
  try {
    return configOf(parse(file)) // refuses a key that is there twice, which could hide rules
  } catch (e) {
    throw wrap(`配置文件 ${configPath(path)} 有错`, e)
  }
}

export const emptyProject = (): ProjectConfig => decode<ProjectConfig>(project, {})

/** The settings of a repository. The case of the key does not matter, but an exact key wins. */
export function projectOf(c: Config, repo: string): ProjectConfig {
  const all = c.dispatcher.projects
  if (Object.hasOwn(all, repo)) return all[repo]!
  const name = Object.keys(all).sort().find(k => k.toLowerCase() === repo.toLowerCase())
  return name === undefined ? emptyProject() : all[name]!
}

export const workerCommands = (p: ProjectConfig): string[] => (p.agent_commands.length > 0 ? p.agent_commands : p.test_commands)

export const engineAllowed = (p: ProjectConfig, name: string): boolean => (p.allowed_engines.length === 0 ? name === 'claude' : p.allowed_engines.includes(name))
