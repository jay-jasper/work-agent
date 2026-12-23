import {lstatSync, readdirSync, readlinkSync, realpathSync} from 'node:fs'
import {basename, dirname} from 'node:path'
import type {ProjectConfig} from '../config.ts'
import {attempt, chain, Fault, isKind, join as joinErrors, text, wrap} from '../errors.ts'
import {runGroup} from '../proc.ts'
import {within} from '../sync.ts'
import {cleanEnv} from './engine.ts'
import {cleanPath, detectTestCommand, dirOf, fromBytes, joined, matchAny, parseTestCommand, pathIn} from './repo.ts'
import {applyHardRules, inside, isTestFile, riskRank, sorted} from './rules.ts'
import {steers} from './settings.ts'
import type {Task, Version} from './types.ts'
import {blob, changes, dirtyPaths, gitLine, resetTo, type Change} from './workspace.ts'

/** scope needs a new assessment and approval. */
export type GateKind = 'ok' | 'rework' | 'scope' | 'environment'

/** The gate's decision. reason can also be set for ok, as a remark. */
export interface GateResult {
  kind: GateKind
  reason: string
  output: string
}

/** The test commands could not give an answer. output is what they wrote up to then. */
export class CommandFault extends Fault {
  output = ''
}

export function outputOf(e: unknown): string {
  for (const x of chain(e)) if (x instanceof CommandFault) return x.output
  return ''
}

/** A time as Go writes it, such as 3m0s. */
export function duration(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds / 60) % 60
  return `${h > 0 ? `${h}h` : ''}${h > 0 || m > 0 ? `${m}m` : ''}${seconds % 60}s`
}

/**
 * Runs the repository's test commands in dir and stops at the first that fails. Throws a CommandFault if they could not
 * give an answer; it is of kind environment unless signal ended. What they leave in dir stays there.
 */
export async function runCommands(signal: AbortSignal, dir: string, p: ProjectConfig): Promise<{ok: boolean; output: string}> {
  let commands = p.test_commands
  if (commands.length === 0) {
    const detected = detectTestCommand(dir)
    if (detected === '') throw new CommandFault('没有找到测试命令，请在配置里给这个仓库设置 test_commands', 'environment')
    commands = [detected]
  }
  const seconds = p.test_timeout_seconds > 0 ? p.test_timeout_seconds : 180
  const out: string[] = []
  const run = async (line: string): Promise<Fault | undefined> => {
    let argv: string[]
    try {
      argv = parseTestCommand(line)
    } catch (e) {
      throw wrap('test_commands 里的命令无效', e, 'environment')
    }
    const ran = await runGroup(within(signal, seconds * 1000), {argv, cwd: dir, env: cleanEnv(''), merge: true, what: `测试命令 ${line} `})
    out.push(ran.stdout)
    if (isKind(ran.error, 'timeout')) {
      const repo = basename(dirname(dirname(dir))) // dir is <repo>/.worktrees/<name>
      const hint = `如果它本来就要这么久，在配置里调大 dispatcher.projects.${repo}.test_timeout_seconds`
      throw new Fault(`${text(ran.error)}（限 ${duration(seconds)}）。${hint}`, 'environment') // not as a timeout, which has the sessions of the step done again
    }
    if (ran.error) throw ran.error
    return ran.exit
  }
  for (const line of commands) {
    out.push(`$ ${line}\n`)
    try {
      const exit = await run(line)
      if (exit) {
        out.push(`\n${exit.message}\n`)
        return {ok: false, output: capped(out)}
      }
    } catch (e) {
      const f = new CommandFault(text(e), [], e)
      f.output = capped(out)
      throw f
    }
  }
  return {ok: true, output: capped(out)}
}

/** Leaves room for the notice, so that both halves and the notice stay within 200 KB. */
const HALF_OUTPUT = (100 << 10) - 50

/** Keeps the first and the last part, without the characters that are cut in two or were no UTF-8. */
function capped(out: readonly string[]): string {
  const all = Buffer.from(out.join(''))
  const cut = all.length - 2 * HALF_OUTPUT
  const kept = cut > 0 ? `${all.subarray(0, HALF_OUTPUT)}\n…（中间省略 ${cut} 字节）…\n${all.subarray(-HALF_OUTPUT)}` : all.toString()
  return kept.replaceAll('\ufffd', '')
}

/** runCommands on the committed state of a task worktree, which it restores afterwards. */
export async function runClean(signal: AbortSignal, wt: string, p: ProjectConfig): Promise<{ok: boolean; output: string}> {
  const head = await gitLine(wt, 'rev-parse', 'HEAD')
  let ran = {ok: false, output: ''}
  const failed = await attempt(async () => {
    ran = await runCommands(signal, wt, p)
  })
  const stuck = await attempt(() => resetTo(wt, head))
  const e = joinErrors(failed, stuck && wrap('运行测试后没能还原 worktree', stuck))
  if (e) throw e
  return ran
}

/** Whether a file is locked. A plain lookup would also find what every object has, such as constructor. */
export const isLocked = (locked: Record<string, string>, f: string): boolean => Object.hasOwn(locked, f) && locked[f] !== ''

/** Decides whether the committed result of a task may go on. It never deletes uncommitted files and never throws. */
export async function runGate(signal: AbortSignal, wt: string, t: Task, v: Version, p: ProjectConfig): Promise<GateResult> {
  try {
    return await check(signal, wt, t, v, p)
  } catch (e) {
    return {kind: 'environment', reason: `程序无法检查: ${text(e)}`, output: outputOf(e)}
  }
}

async function check(signal: AbortSignal, wt: string, t: Task, v: Version, p: ProjectConfig): Promise<GateResult> {
  const fail = (kind: GateKind, what: string, items: readonly string[]): GateResult => ({kind, reason: `${what}: ${items.join(', ')}`, output: ''})

  const {paths: dirty} = await dirtyPaths(wt)
  if (dirty.length > 0) return fail('rework', '有改动没有提交', dirty)
  const tampered: string[] = []
  for (const f of sorted(Object.keys(v.LockedTests))) if ((await blob(wt, f)) !== v.LockedTests[f]) tampered.push(f)
  // Before the next check, which cannot name the file.
  if (tampered.length > 0) return fail('rework', '锁定的验收测试被改动或删除', tampered)
  const files = await changes(wt, `${t.BaseCommit}...HEAD`)
  const settings = files.map(c => c.path).filter(steers)
  if (settings.length > 0) return fail('rework', '改了任何任务都不能改的 agent 指令、设置或 git 设置文件，它们要由人自己改，请还原', settings)
  // The locked tests are the whole job of a test task, but not of any other.
  if (files.length === 0 || (v.Assessment.type !== 'test' && files.every(c => isLocked(v.LockedTests, c.path))))
    return {kind: 'rework', reason: '除了验收测试没有任何改动', output: ''}

  const outside = outOfScope(wt, v, files)
  if (outside.length > 0) return fail('scope', '改动超出批准的范围', outside)
  const paths = files.map(c => c.path)
  const approved = v.Assessment.risk
  const actual = applyHardRules(p, t.Request, paths, approved)
  const hits = actual.hits.filter(h => !v.RuleHits.includes(h))
  const higher = (risk: string) => riskRank(risk) > riskRank(approved)
  if (higher(actual.risk)) {
    const raising = paths.filter(f => higher(applyHardRules(p, '', [f], approved).risk))
    return fail('scope', `实际风险 ${actual.risk} 高于批准的 ${approved}，命中 ${hits.join('、')}`, raising)
  }

  const {ok, output} = await runClean(signal, wt, p)
  if (!ok) return {kind: 'rework', reason: '测试命令没有全部通过', output}
  return {kind: 'ok', reason: hits.length > 0 ? `新命中的规则（风险没有升高）: ${hits.join('、')}` : '', output}
}

/** What is changed on the task's branch without v covering it. */
export async function outgrownFiles(t: Task, v: Version): Promise<string[]> {
  const files = await changes(t.Worktree, `${t.BaseCommit}...HEAD`)
  return files.filter(c => outOfScope(t.Worktree, v, [c]).length > 0).map(c => c.path)
}

/** The changed files the approved assessment does not cover. Paths are compared as git reports them. */
export function outOfScope(wt: string, v: Version, files: readonly Change[]): string[] {
  const a = v.Assessment
  const listed = new Set(a.files.map(f => cleanPath(f.path)))
  const allowed = (f: string) => listed.has(f) || allows(a.allow, f)
  const denied = (f: string) => matchAny(a.deny, f)
  const nextToAllowed = (f: string, dir: string): boolean => {
    try {
      return readdirSync(pathIn(wt, dir), {encoding: 'buffer'}).some(name => {
        const sibling = joined(dir, fromBytes(name))
        return sibling !== f && allowed(sibling) && !denied(sibling) && !lstatSync(pathIn(wt, sibling)).isDirectory()
      })
    } catch {
      return false
    }
  }
  const out: string[] = []
  for (const {status, path} of files) {
    const data = `/${path}`.indexOf('/testdata/')
    const extraTest = status === 'A' && (
      (isTestFile(path) && nextToAllowed(path, cleanPath(dirOf(path)))) ||
      (data >= 0 && nextToAllowed(path, cleanPath(`.${`/${path}`.slice(0, data)}`))))
    if (linkEscapes(wt, path)) out.push(`${path}（符号链接没有指向仓库内的现有文件）`)
    else if (denied(path) || (!allowed(path) && !isLocked(v.LockedTests, path) && !extraTest)) out.push(path)
  }
  return out
}

/** matchAny, except that a plain name means only that path at the repository root. */
export const allows = (patterns: readonly string[], f: string): boolean =>
  patterns.some(given => {
    const p = given.startsWith('./') ? given.slice(2) : given
    return /[/*?[\\]/.test(p) ? matchAny([p], f) : p === f
  })

/** A symlink that does not resolve to something inside wt. */
export function linkEscapes(wt: string, p: string): boolean {
  const full = pathIn(wt, p)
  try {
    readlinkSync(full)
  } catch { // no link, or deleted
    return false
  }
  try {
    return !inside(realpathSync(wt), fromBytes(realpathSync(full, {encoding: 'buffer'})))
  } catch {
    return true
  }
}
