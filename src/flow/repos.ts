import {existsSync, readdirSync, realpathSync, statSync} from 'node:fs'
import {isAbsolute, join, resolve, sep} from 'node:path'
import {YAML} from 'bun'
import {projectOf, type Config, type HardRule, type RepoPlace} from '../config.ts'
import {Fault} from '../errors.ts'
import {fold} from './settings.ts'
import {sorted} from './rules.ts'

/** Reports whether dir is a git repository, also a bare one. */
export const isRepo = (dir: string): boolean =>
  existsSync(join(dir, '.git')) || (existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects')))

/** The repositories that the user put on the list. */
export const repoPlaces = (c: Config): RepoPlace[] => c.dispatcher.repos ?? []

/** The repositories that can get work. */
export const repoNames = (c: Config): string[] => sorted(repoPlaces(c).filter(r => !r.out).map(r => r.name))

/** Where the repository called name is, whether it is on the list or not. */
export const repoDir = (c: Config, name: string): string =>
  c.dispatcher.repos?.find(r => r.name === name)?.path ?? resolve(c.dispatcher.workspace_root, name)

/** What the user calls a repository. */
export const repoTitle = (c: Config, name: string): string => c.dispatcher.repos?.find(r => r.name === name)?.title || name

export function sameDir(a: string, b: string): boolean {
  const [x, y] = [a, b].map(p => statSync(p, {throwIfNoEntry: false}))
  return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino
}

/** Returns the name of a repository. given is that name, its title or an alias, all in any case, or its absolute path. */
export function resolveRepo(c: Config, given: string): string {
  const repos = repoPlaces(c).filter(r => !r.out)
  const asked = given.trim()
  const same = (s: string) => fold(s) === fold(asked)
  let hits: RepoPlace[] = []
  if (isAbsolute(asked)) {
    hits = repos.filter(r => sameDir(r.path, asked))
  } else if (asked !== '') {
    if (repos.some(r => r.name === asked)) return asked
    hits = repos.filter(r => same(r.name))
    if (hits.length === 0) hits = repos.filter(r => same(r.title) || projectOf(c, r.name).aliases.some(same))
  }
  if (hits.length === 1) return hits[0]!.name
  if (hits.length > 1) throw new Fault(`仓库 ${JSON.stringify(asked)} 不唯一，可能是: ${hits.map(r => r.name).join('、')}`, 'input')
  if (repos.length === 0) throw new Fault('仓库名单还是空的，先在工作站的“设置”、“仓库名单”里加', 'input')
  const known = repos.map(r => {
    const others = [r.title, ...projectOf(c, r.name).aliases].filter(s => s !== '')
    return r.name + (others.length > 0 ? `（别名 ${others.join(' ')}）` : '')
  })
  throw new Fault(`没有仓库 ${JSON.stringify(asked)}。可以用的: ${known.join('、')}`, 'input')
}

/** The name of a repository and its absolute path. */
export function repoPath(c: Config, given: string): {name: string; path: string} {
  const name = resolveRepo(c, given)
  return {name, path: repoDir(c, name)}
}

/** The repository of places that dir is in, the innermost one. */
export function placeOf(places: readonly RepoPlace[], dir: string): RepoPlace | undefined {
  const within = (r: RepoPlace) => dir === r.path || dir.startsWith(r.path + sep)
  return places.filter(within).sort((a, b) => b.path.length - a.path.length)[0]
}

/** Returns the path of the repository that here is in, also from a task's worktree. */
export function repoHere(c: Config, here: string): string {
  const real = repoPlaces(c).filter(r => !r.out && existsSync(r.path)).map(r => ({...r, path: realpathSync(r.path)}))
  const place = placeOf(real, realpathSync(here))
  if (!place) throw new Fault('当前目录不在工作站的仓库名单里，请用 -r 指定仓库，或者先在“设置”里把它加进名单')
  return place.path
}

/**
 * Guesses for draftRules. A word matches anywhere in a directory's name, because a rule too many only costs a review,
 * while a missing one hides a risk. dirs are too common for a keyword.
 */
const DRAFTS: {name: string; dirs?: string[]; keywords: string[]}[] = [
  {name: '钱包和支付', keywords: ['wallet', 'pay', '钱包', '支付']},
  {name: '结算', keywords: ['settle', '结算']},
  {name: '订单', keywords: ['order', '订单']},
  {name: '认证和权限', keywords: ['auth', 'perm', 'role', '认证', '登录', '权限', '角色']},
  {name: '数据库结构', keywords: ['migration', 'schema', 'sql', '迁移', '表结构']},
  {name: '配置和密钥', dirs: ['config'], keywords: ['secret', 'credential', '密钥', '密码', '凭证']},
]
const SKIPPED = ['.git', 'vendor', 'node_modules', '.worktrees']

/** Suggests rules for a repository from the names of its directories. closed are those it cannot read. */
export function draftHardRules(c: Config, given: string): {rules: HardRule[]; closed: string[]} {
  const root = realpathSync(repoPath(c, given).path)
  const found = DRAFTS.map((): string[] => [])
  const closed: string[] = []
  const walk = (rel: string) => {
    let entries
    try {
      entries = readdirSync(join(root, rel), {withFileTypes: true})
    } catch (e) {
      if (rel === '') throw e
      closed.push(JSON.stringify(rel)) // quoted, so that it stays in the comment
      return
    }
    for (const e of entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))) {
      if (!e.isDirectory() || SKIPPED.includes(e.name)) continue
      const dir = join(rel, e.name)
      DRAFTS.forEach((r, i) => {
        if ([...(r.dirs ?? []), ...r.keywords].some(w => e.name.toLowerCase().includes(w))) found[i]!.push(`${dir}/**`)
      })
      walk(dir)
    }
  }
  walk('')
  const rules = DRAFTS.flatMap((r, i) => (found[i]!.length > 0 ? [{name: r.name, paths: found[i]!, keywords: r.keywords, risk: 'high'}] : []))
  return {rules, closed}
}

/** Returns the draft of draftHardRules as YAML. It changes nothing. */
export function draftRules(c: Config, given: string): string {
  const {rules, closed} = draftHardRules(c, given)
  const note = closed.length > 0 ? `# 读不到、没有检查的目录: ${closed.join('、')}\n` : ''
  return `${note}# 放到配置的 dispatcher.projects 下面。逐条检查、补上漏掉的，确认后把 hard_rules_confirmed 改成 true；改之前所有任务都按高风险处理。\n${
    YAML.stringify({[resolveRepo(c, given)]: {hard_rules: rules, hard_rules_confirmed: false}}, null, 2)}\n`
}
