import {parse as parseYAML, stringify} from 'yaml'
import {projectOf, type Config, type HardRule, type ProjectConfig} from '../config.ts'
import {Fault, text} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'
import {parseTestCommand, pathMatch, REPO_FILE} from './repo.ts'
import {repoDir} from './repos.ts'
import {hashOf, type Store} from './store.ts'
import {branchCommit, git, gitLine} from './workspace.ts'

/**
 * The file with which a repository brings its own settings, so that not everybody has to copy them. It is read from
 * the base branch, never from a worktree. No task may change it.
 */
export const repoFile = REPO_FILE

/** What this file needs of a Runner. */
export interface Settings { readonly cfg: Config; readonly store: Store }

interface RepoSettings {
  base_branch: string
  mr_target: string
  test_commands: string[]
  test_timeout_seconds: number
  agent_commands: string[]
  hard_rules: HardRule[]
}

const strs: Schema = {type: 'array', items: {type: 'string'}}
const schema: Schema = {type: 'object', properties: {
  base_branch: {type: 'string'}, mr_target: {type: 'string'}, test_commands: strs, test_timeout_seconds: {type: 'integer'}, agent_commands: strs,
  hard_rules: {type: 'array', items: {type: 'object', properties: {name: {type: 'string'}, paths: strs, keywords: strs, risk: {type: 'string'}}}},
}}

/**
 * The repoFile as it is now. Its commands run on the user's computer, so they count only after the user has seen them,
 * and again after each change. The page shows it.
 */
export interface OwnFile {
  /** Empty without a file. */
  Hash: string
  Confirmed: boolean
  Problem: string
  BaseBranch: string
  MRTarget: string
  TestCommands: string[]
  TestTimeoutSeconds: number
  AgentCommands: string[]
  HardRules: HardRule[]
}

function parse(content: string): RepoSettings {
  if (!content.isWellFormed()) throw new Fault('不是 UTF-8')
  return decode<RepoSettings>(schema, parseYAML(content) ?? {}) // strict: a rule with a spelling mistake must not go unnoticed
}

export async function ownFile(r: Settings, repo: string): Promise<OwnFile> {
  const f: OwnFile = {
    Hash: '', Confirmed: false, Problem: '', BaseBranch: '', MRTarget: '', TestCommands: [], TestTimeoutSeconds: 0, AgentCommands: [], HardRules: [],
  }
  const d = r.cfg.dispatcher
  const dir = repoDir(r.cfg, repo)
  let commit: string
  try {
    commit = await branchCommit(dir, projectOf(r.cfg, repo).base_branch || d.default_base_branch)
  } catch {
    try {
      commit = await gitLine(dir, 'rev-parse', '--verify', '-q', 'HEAD^{commit}')
    } catch {
      return f
    }
  }
  let content = ''
  try {
    const listed = await git(dir, 'ls-tree', '--name-only', commit, '--', repoFile).catch(() => '')
    if (listed !== '') content = await git(dir, 'show', `${commit}:${repoFile}`)
  } catch (e) {
    return {...f, Problem: text(e)}
  }
  if (content === '') return f
  f.Hash = hashOf(content)
  let s: RepoSettings
  try {
    s = parse(content)
  } catch (e) {
    return {...f, Problem: `读不懂: ${text(e)}`}
  }
  try {
    checkRepoSettings(s)
  } catch (e) {
    return {...f, Problem: text(e)}
  }
  Object.assign(f, {
    BaseBranch: s.base_branch, MRTarget: s.mr_target, TestCommands: s.test_commands, TestTimeoutSeconds: s.test_timeout_seconds,
    AgentCommands: s.agent_commands, HardRules: s.hard_rules,
  })
  try {
    f.Confirmed = r.store.pref<string>(repoFilePref(repo)) === f.Hash
  } catch (e) {
    f.Problem = text(e)
  }
  return f
}

/** Throws if the settings of a repository make no sense. */
export function checkRepoSettings(s: RepoSettings): void {
  for (const b of [s.base_branch, s.mr_target])
    if (b !== '' && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(b)) throw new Fault(`分支名不对: ${JSON.stringify(b)}`)
  for (const c of [...s.test_commands, ...s.agent_commands]) {
    try {
      parseTestCommand(c)
    } catch (e) {
      throw new Fault(`命令 ${JSON.stringify(c)} 不能用。一行一条命令，不能有管道、引号、重定向这类符号`, [], e)
    }
  }
  if (s.test_timeout_seconds < 0 || s.test_timeout_seconds > 7200) throw new Fault('测试时限最多 7200 秒')
  checkHardRules(s.hard_rules)
}

export function checkHardRules(rules: readonly HardRule[]): void {
  for (const l of rules) {
    if (l.name.trim() === '') throw new Fault('每条规则都要有名字')
    if (l.paths.length === 0 && l.keywords.length === 0) throw new Fault(`规则“${l.name}”要有路径或关键词`)
    if (l.risk !== 'medium' && l.risk !== 'high') throw new Fault(`规则“${l.name}”的风险只能是 medium 或 high`)
    for (const p of l.paths) {
      const bad = new Fault(`规则“${l.name}”的路径写法不对: ${JSON.stringify(p)}`)
      if (p === '') throw bad
      try {
        pathMatch(p, '')
      } catch {
        throw bad
      }
    }
  }
}

export const repoFilePref = (repo: string): string => `repofile|${repo}`

/**
 * The settings of a repository: those of the user, and for what the user has not set, those for all repositories and
 * those of the repository. Their rules come on top, because a rule only makes the flow more careful.
 */
export async function project(r: Settings, repo: string): Promise<ProjectConfig> {
  const p = {...projectOf(r.cfg, repo)}
  const {common} = r.cfg.dispatcher
  if (common) {
    p.hard_rules = [...p.hard_rules, ...common.hard_rules]
    if (p.allowed_engines.length === 0) p.allowed_engines = common.allowed_engines
  }
  const f = await ownFile(r, repo)
  if (f.Hash === '' && f.Problem === '') return p
  if (f.Problem !== '') {
    console.error(`[flow] ${repo} 的 ${repoFile} 没有用上: ${f.Problem}`)
    p.hard_rules_confirmed = false
    return p
  }
  p.hard_rules_confirmed = f.Confirmed && (p.hard_rules_confirmed || projectOf(r.cfg, repo).hard_rules.length === 0)
  p.hard_rules = [...p.hard_rules, ...f.HardRules]
  p.mr_target ||= f.MRTarget
  if (f.Confirmed && p.test_commands.length === 0) {
    p.test_commands = f.TestCommands
    p.test_timeout_seconds ||= f.TestTimeoutSeconds
    if (p.agent_commands.length === 0) p.agent_commands = f.AgentCommands
  }
  return p
}

export async function baseBranch(r: Settings, repo: string): Promise<string> {
  const d = r.cfg.dispatcher
  const set = projectOf(r.cfg, repo).base_branch || (await ownFile(r, repo)).BaseBranch
  if (set !== '') return set
  for (const name of [d.default_base_branch, 'main', 'master']) {
    try {
      await branchCommit(repoDir(r.cfg, repo), name)
      return name
    } catch {
      // The next one.
    }
  }
  return d.default_base_branch // the caller reports that it is missing
}

/** Lets the file of a repository count. repo is its name, hash is of what the user has seen. */
export async function confirmRepoFile(r: Settings, repo: string, hash: string): Promise<void> {
  const f = await ownFile(r, repo)
  if (f.Problem !== '') throw new Fault(`${repoFile} 有问题: ${f.Problem}`, 'input')
  if (hash === '' || f.Hash !== hash) throw new Fault('这次操作已失效，请按最新的内容重新决定', 'notWaiting')
  r.store.setPref(repoFilePref(repo), hash)
}

/** What a repository would need to bring the settings that the user has for it. */
export async function repoFileText(r: Settings, repo: string): Promise<{Name: string; Text: string}> {
  const p = await project(r, repo)
  const s: RepoSettings = {
    base_branch: await baseBranch(r, repo), mr_target: p.mr_target, test_commands: p.test_commands, test_timeout_seconds: p.test_timeout_seconds,
    agent_commands: p.agent_commands, hard_rules: p.hard_rules,
  }
  const set = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== '' && v !== 0 && !(Array.isArray(v) && v.length === 0)))
  return {Name: repoFile, Text: `# 工作站的仓库设置。每个人第一次用、以后每次改动，都要在设置页确认一遍。\n${stringify(set)}`}
}
