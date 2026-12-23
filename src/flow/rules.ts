import {readFileSync, realpathSync, statSync} from 'node:fs'
import {isAbsolute, join, posix, relative} from 'node:path'
import type {ProjectConfig} from '../config.ts'
import {Fault} from '../errors.ts'
import {cleanPath, dirOf, matchAny, toBytes} from './repo.ts'
import {steers} from './settings.ts'
import type {Assessment, Evidence, Mode, Objection} from './types.ts'

export interface FileStat {
  path: string
  added: number
  deleted: number
}

export const sizes: readonly string[] = ['S', 'M', 'L']
export const risks: readonly string[] = ['low', 'medium', 'high']
export const types: readonly string[] = ['bugfix', 'feature', 'refactor', 'investigation', 'test', 'docs', 'migration']

/** Sorts by bytes, as git and the first version of the program do, and not by UTF-16 units. */
export const sorted = (texts: Iterable<string>): string[] => [...texts].sort((a, b) => Buffer.compare(toBytes(a), toBytes(b)))

/** Files that do not count towards size. */
export const isTestOrGenerated = (p: string): boolean => isTestFile(p) || isGenerated(p)

/** Hand-written tests and everything under testdata. */
export const isTestFile = (p: string): boolean =>
  underDir(p, 'testdata') || ((posix.basename(p).endsWith('_test.go') || isScriptTest(p)) && !isGenerated(p))

/** Limited to JavaScript and TypeScript: elsewhere a name like limits.test.go is ordinary code. */
const isScriptTest = (p: string): boolean => /\.(?:test|spec)\.(?:[jt]sx?|[cm][jt]s)$/.test(posix.basename(p))

export const isLockFile = (p: string): boolean =>
  /^(?:go\.sum|go\.work\.sum|npm-shrinkwrap\.json)$|(?:\.lockb?|-lock\.json|-lock\.yaml)$/.test(posix.basename(p))

export const isGenerated = (p: string): boolean =>
  underDir(p, 'dist') || /(?:_gen|\.pb)\.go$/.test(posix.basename(p)) ||
  (posix.basename(cleanPath(dirOf(p))) === 'docs' && /^(?:swagger\.|docs\.go$)/.test(posix.basename(p)))

const underDir = (p: string, name: string): boolean => cleanPath(dirOf(p)).split('/').includes(name)

/** S, M or L from non-test, non-generated files; lines are added plus deleted. */
export function sizeOf(files: readonly FileStat[]): string {
  const counted = files.filter(f => !isTestOrGenerated(f.path))
  const lines = counted.reduce((n, f) => n + f.added + f.deleted, 0)
  if (counted.length <= 3 && lines <= 100) return 'S'
  return counted.length <= 10 && lines <= 400 ? 'M' : 'L'
}

/** The position in order, or -1 when v is not a valid value. */
export const rank = (order: readonly string[], v: string): number => order.indexOf(v)

/** Treats an unknown or empty risk as high. */
export function riskRank(v: string): number {
  const r = rank(risks, v)
  return r >= 0 ? r : risks.length - 1
}

/** The risk after the repository's rules and the names of those that apply; it never lowers risk. */
export function applyHardRules(p: ProjectConfig, request: string, paths: readonly string[], risk: string): {risk: string; hits: string[]} {
  let cur = riskRank(risk)
  const hits: string[] = []
  if (!p.hard_rules_confirmed) {
    cur = risks.length - 1
    hits.push('该仓还没确认风险规则')
  }
  const req = request.toLowerCase()
  for (const r of p.hard_rules) {
    const hit = paths.some(f => matchAny(r.paths, cleanPath(f))) || r.keywords.some(k => k !== '' && req.includes(k.toLowerCase()))
    if (!hit) continue
    hits.push(r.name || '未命名规则')
    cur = Math.max(cur, riskRank(r.risk))
  }
  return {risk: risks[cur]!, hits}
}

/** Decides how a task is dispatched. For L the user chooses on the approval card whether it is split. */
export function chooseMode(a: Pick<Assessment, 'type' | 'size' | 'risk'>): Mode {
  if (a.type === 'investigation') return 'investigate'
  if (a.size === 'L') return 'split_advice'
  if (a.type === 'migration') return 'migration'
  return a.size === 'S' && a.risk === 'low' ? 'single' : 'write_review'
}

/** Raises size and risk to the highest value suggested by a blocking objection; it never lowers them. */
export function mergeDisputes(a: Assessment, open: readonly Objection[]): Assessment {
  const out = {...a}
  for (const o of open) {
    if (!o.blocking) continue
    if (o.field === 'size' && rank(sizes, o.suggest) > rank(sizes, out.size)) out.size = o.suggest
    if (o.field === 'risk' && rank(risks, o.suggest) > riskRank(out.risk)) out.risk = o.suggest
  }
  return out
}

/** A path that is empty, absolute or leaves the repository. */
export function escapes(p: string): boolean {
  const c = cleanPath(p)
  return p === '' || isAbsolute(c) || c === '..' || c.startsWith('../')
}

/** Returns '' when plan can split a task of size L. */
export function splitProblem(plan: readonly string[]): string {
  if (plan.length === 0) return '大小为 L 但缺少拆分方案'
  if (plan.length > 4) return `拆分方案最多 4 份，现有 ${plan.length} 份`
  return plan.some(s => s.trim() === '') ? '拆分方案有空的一份' : ''
}

function problemsOf(a: Assessment): string[] {
  const out: string[] = []
  const known = types.includes(a.type)
  if (!known) out.push(`未知类型 ${JSON.stringify(a.type)}`)
  if (!sizes.includes(a.size)) out.push(`未知大小 ${JSON.stringify(a.size)}`)
  if (a.questions.length > 3) out.push(`问题最多 3 个，现有 ${a.questions.length} 个`)
  if (known && a.type !== 'investigation') {
    if (a.files.length === 0) out.push('缺少会改的文件')
    if (a.criteria.length === 0) out.push('缺少完成标准')
  }
  if (a.evidence.length === 0) out.push('缺少依据')
  if (a.split_plan.length > 0 || (a.size === 'L' && a.type !== 'investigation')) {
    const p = splitProblem(a.split_plan)
    if (p !== '') out.push(p)
  }
  for (const {path} of a.files) {
    if (escapes(path)) out.push(`文件路径无效或越出仓库: ${JSON.stringify(path)}`)
    if (steers(path)) out.push(`任何任务都不能改 agent 的指令、设置和 git 的设置文件，要由人自己改，不能列为会改的文件: ${JSON.stringify(path)}`)
  }
  for (const p of [...a.allow, ...a.deny]) if (escapes(p)) out.push(`范围路径无效或越出仓库: ${JSON.stringify(p)}`)
  return out
}

/** Checks what needs no file system. */
export function validateAssessment(a: Assessment): void {
  const p = problemsOf(a)
  if (p.length > 0) throw new Fault(p.join('; '))
}

/** Whether p is base or below it. */
export function inside(base: string, p: string): boolean {
  const rel = relative(base, p)
  return rel !== '..' && !rel.startsWith('../')
}

/** fn, or undefined if it throws. */
function tried<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** Returns '' when the evidence exists inside root; symlinks that leave root do not count. */
function checkEvidence(root: string, e: Pick<Evidence, 'path' | 'line'>): string {
  if (escapes(e.path)) return '路径无效或越出仓库'
  const real = tried(() => realpathSync(join(root, cleanPath(e.path))))
  if (real === undefined) return '不存在'
  const base = tried(() => realpathSync(root))
  if (base === undefined) return '仓库路径无效'
  if (!inside(base, real)) return '符号链接指向仓库外'
  const st = tried(() => statSync(real))
  if (st === undefined) return '不存在'
  if (e.line < 0) return '行号无效'
  if (e.line === 0) return ''
  if (st.isDirectory()) return '目录没有行号'
  const data = tried(() => readFileSync(real))
  if (data === undefined) return '无法读取'
  let lines = 0
  for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, at + 1)) lines++
  if (data.length > 0 && data.at(-1) !== 10) lines++
  return e.line > lines ? `行号超过文件行数 ${lines}` : ''
}

/** Every problem found, including claims whose evidence does not exist. */
export function verifyAssessment(root: string, a: Assessment): string[] {
  const out = problemsOf(a)
  for (const f of a.files) {
    if (f.new || escapes(f.path)) continue
    let why = checkEvidence(root, {path: f.path, line: 0})
    if (why === '' && tried(() => statSync(join(root, cleanPath(f.path))))?.isDirectory()) why = '是目录'
    if (why !== '') out.push(`标为已有的文件有问题 ${f.path}: ${why}`)
  }
  for (const e of a.evidence) {
    const why = checkEvidence(root, e)
    if (why !== '') out.push(`依据有问题 ${e.path}:${e.line}: ${why}`)
  }
  return out
}

/** Drops objections without valid evidence and trims invalid entries from the rest. */
export const verifyObjections = (root: string, given: readonly Objection[]): Objection[] =>
  given.map(o => ({...o, evidence: o.evidence.filter(e => checkEvidence(root, e) === '')})).filter(o => o.evidence.length > 0)
