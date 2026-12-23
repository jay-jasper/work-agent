import {existsSync} from 'node:fs'
import {join as path} from 'node:path'
import type {ProjectConfig} from '../config.ts'
import {attempt, Fault, join, text} from '../errors.ts'
import {recorder} from './assess.ts'
import {cutOff, enc, lastPart, runJSON, type Engine} from './engine.ts'
import {allows, outOfScope, runCommands} from './gate.ts'
import {note, oneLine, ROLE} from './history.ts'
import {block, diffBlock, listOf, migrationPrompt, strictObject, stringSchema, stringsSchema, workerPrompt, workSchema} from './prompts.ts'
import {cleanPath} from './repo.ts'
import {escapes, sorted} from './rules.ts'
import {needsYou, type Runner} from './runner.ts'
import {commandsFor, outgrown, readOnly, recorded, sheet, type WorkResult} from './steps.ts'
import {emptyAssessment, newVersion, type Assessment, type Part, type Task, type Version} from './types.ts'
import {branchCommit, changes, commit, diff, git, gitLine, literal, newWorktree, removeAll, resetTo, splitZ, tempWorktree} from './workspace.ts'

const MAX_PARTS = 4

/** The splitter's answer. */
export interface Splitting { parts: Part[] }

export function validateSplitting(s: Splitting): void {
  if (s.parts.some(p => p.title.trim() === '' || p.task.trim() === '')) throw new Fault('有一份没有标题或说明')
}

const splitterPrompt = `你负责拆分。下面这个任务太大，要分给最多 4 个实现者，他们各自在自己的目录里同时做，看不到对方的改动。阅读当前目录里的代码，给出拆法。你只能读，不能改任何文件。

规则：
- parts 有 2 到 4 份。每份的 task 写清做什么、对外给出什么、可以依赖什么，让没看过其他部分的人也能独立完成。
- assessment 里 files 的每个文件恰好属于一份，写在那一份的 files 里，路径照抄。不要写 assessment 里没有的文件。
- allow 只能取 assessment 里 allow 的路径或其中更窄的范围；各份之间不能重叠。用不着就给空数组。
- 几份都要用到的接口、类型、数据库结构和共享文件，单独放进一份，first 为 true：它先做完，其他份才开始，并能看到它的结果。最多一份。
- 每一份单独合进去之后，仓库都要能编译，原有的测试都要能通过。
- 分不开就只给一份，不要硬拆。`

const partPrompt = `任务已经拆成几份，你只做 part 里的这一份。其他份由别人同时在做，你看不到；不要替他们做，也不要等他们。assessment 是整个任务的，你能改的只有 part 里 files 和 allow 列出的路径。
验收测试验证整个任务，全部合起来之后才运行，所以现在不在目录里；acceptance_tests 是它们的内容，供你对照要用的名字和行为，不要自己建这些文件。`

export const splittingSchema = strictObject({
  parts: listOf({title: stringSchema, task: stringSchema, files: stringsSchema, allow: stringsSchema, first: {type: 'boolean'}}),
})

/** '' when every file of a belongs to exactly one part and no part reaches beyond a. */
export function partsProblem(a: Assessment, parts: readonly Part[]): string {
  const out: string[] = []
  if (parts.length > MAX_PARTS) out.push(`最多 ${MAX_PARTS} 份，现有 ${parts.length} 份`)
  const known = new Set(a.files.map(f => cleanPath(f.path)))
  const owned = parts.flatMap(p => p.files.map(cleanPath))
  for (const p of parts) {
    if (partPaths(p).length === 0) out.push(`“${p.title}”没有可以改的路径`)
    for (const f of p.files.map(cleanPath)) if (!known.has(f)) out.push(`评估里没有这个文件: ${f}`)
    for (const w of p.allow) if (escapes(w) || !a.allow.some(all => covers(all, w))) out.push(`评估没有允许这个范围: ${w}`)
  }
  if (parts.filter(p => p.first).length > 1) out.push('只能有一份先做')
  for (const f of sorted(known)) {
    const n = owned.filter(o => o === f).length
    if (n !== 1) out.push(`${f} 属于 ${n} 份，应该恰好属于一份`)
  }
  return out.join('\n')
}

const WILD = /[*?[\\]/

/** What comes before the first wildcard of a pattern. */
function fixedPart(given: string): {prefix: string; whole: boolean} {
  const pattern = cleanPath(given)
  const i = pattern.search(WILD)
  return i < 0 ? {prefix: pattern, whole: true} : {prefix: pattern.slice(0, i), whole: false}
}

/** Reports that everything w matches is matched by all, as far as that is certain. */
function covers(all: string, w: string): boolean {
  const wide = cleanPath(all)
  if (wide === cleanPath(w)) return true
  const dir = wide.slice(0, -3)
  return wide.endsWith('/**') && !WILD.test(dir) && fixedPart(w).prefix.startsWith(`${dir}/`)
}

/** Reports that a and b may match the same file. A pattern that starts with a wildcard overlaps with everything. */
function overlap(a: string, b: string): boolean {
  const x = fixedPart(a)
  const y = fixedPart(b)
  if (x.whole && y.whole) return x.prefix === y.prefix || x.prefix.startsWith(`${y.prefix}/`) || y.prefix.startsWith(`${x.prefix}/`)
  if (x.whole) return allows([b], x.prefix)
  if (y.whole) return allows([a], y.prefix)
  return x.prefix.startsWith(y.prefix) || y.prefix.startsWith(x.prefix)
}

/** Everything a part may change. */
export const partPaths = (p: Pick<Part, 'files' | 'allow'>): string[] => [...p.files, ...p.allow]

const meet = (a: Part, b: Part): boolean => !a.first && !b.first && partPaths(a).some(x => partPaths(b).some(y => overlap(x, y)))

/** Joins the parts that could touch the same file at the same time. The first part is alone anyway. */
export function apart(given: readonly Part[]): Part[] {
  const parts = [...given]
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i]!
    const j = parts.findIndex((b, k) => k > i && meet(a, b))
    if (j < 0) continue
    const [b] = parts.splice(j, 1) as [Part]
    parts[i] = {
      title: `${a.title}；${b.title}`, task: `${a.task}\n\n${b.task}`, files: [...a.files, ...b.files], allow: [...a.allow, ...b.allow], first: false,
    }
    i = -1 // from the start: the joined one may touch others
  }
  return [...parts.filter(p => p.first), ...parts.filter(p => !p.first)]
}

/** Asks how to divide a large task. Without a usable answer the user decides as if there were none. */
export async function plan(r: Runner, signal: AbortSignal, t: Task, v: Version, e: Engine): Promise<void> {
  const base = splitterPrompt + block('request', '用户的需求', t.Request) + block('assessment', '评估', enc(v.Assessment))
  try {
    const found = await readOnly(r, t.Worktree, async steps => {
      let prompt = base
      for (const Round of [1, 2]) {
        const rec = recorder(e, {schema: splittingSchema, validate: validateSplitting}, {TaskID: t.ID, Version: v.N, Round, State: t.State}, steps)
        const {value: s} = await runJSON<Splitting>(signal, rec, {role: 'splitter', dir: t.Worktree, prompt}, splittingSchema, validateSplitting)
        const problem = partsProblem(v.Assessment, s.parts)
        if (problem === '') return apart(s.parts)
        steps.at(-1)!.Error = `拆法没有通过程序核对: ${problem}`
        prompt = `${base}\n\n你上一次给出的拆法没有通过程序核对，请修正后重新给出全部。${block('rejected', '没有通过的拆法', enc(s))}` +
          block('problems', '程序发现的问题', problem)
      }
      return []
    })
    if (found.length > 1) v.Parts = found
  } catch (failed) {
    if (signal.aborted) throw failed
    console.error(`[flow] 任务 ${t.ID} 没有拆成: ${text(failed)}`)
  }
}

const TRAILER = 'Flow-Part'

/** Which parts of v are on the task's branch. The commits say so, because they are what survives a crash. */
export async function partsDone(t: Task, v: Version): Promise<boolean[]> {
  const out = await git(t.Worktree, 'log', `--format=%(trailers:key=${TRAILER},valueonly)`, `${t.BaseCommit}..HEAD`)
  const marks = new Set(out.split('\n').map(line => line.trim()))
  return (v.Parts ?? []).map((_, i) => marks.has(`${v.N}.${i}`))
}

const partName = (t: Task, i: number): string => `part-${t.ID}-${i}`
const partMark = (v: Version, i: number): string => `${TRAILER}: ${v.N}.${i}`

interface PartResult {
  res?: WorkResult
  /** One commit on top of where the part began, '' when nothing was changed. */
  commit: string
  error?: unknown
}

/**
 * Does the parts that can start now, at the same time, and puts them on the task's branch one after the other. It leaves
 * the state as it is until all are done.
 */
export async function implementParts(r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig): Promise<void> {
  const parts = v.Parts ?? []
  const done = await partsDone(t, v)
  let todo = parts.map((_, i) => i).filter(i => !done[i])
  if (todo.length === 0) {
    t.State = 'GATING'
    return
  }
  if (parts[todo[0]!]!.first) todo = todo.slice(0, 1)
  const wants: string[] = []
  const stuck: string[] = []
  const cut: unknown[] = [] // what stopped those that can go on by themselves
  let landed = false
  try {
    for (const i of todo) await dropTree(t.RepoPath, partName(t, i)) // of a daemon that died
    const results = await Promise.all(todo.map(i => doPart(r, signal, t, v, p, i, '')))
    throwIfStopped(signal)
    for (const [k, i] of todo.entries()) {
      const {title} = parts[i]!
      let got = results[k]!
      for (let again = false; got.res && got.res.needs_scope.length === 0 && got.res.blocked === ''; again = true) {
        const problem = await landPart(r, signal, t, v, p, i, got.commit)
        if (problem === '') {
          landed = true
          break
        }
        if (again) {
          got = {commit: '', error: new Fault(`改了一次仍然合不进去: ${problem}`)}
          break
        }
        note(r, t, ROLE.rework, `“${title}”合不进去: ${problem}`, '')
        await dropTree(t.RepoPath, partName(t, i))
        got = await doPart(r, signal, t, v, p, i, problem) // on top of what has landed by now
      }
      throwIfStopped(signal)
      wants.push(...(got.res?.needs_scope ?? []).map(s => `${title}：${s}`))
      if (!got.res) {
        stuck.push(`“${title}”没做成: ${text(got.error)}`)
        if (cutOff(got.error)) cut.push(got.error)
      } else if (got.res.blocked !== '') stuck.push(`“${title}”无法继续: ${got.res.blocked}`)
    }
  } finally {
    for (const i of todo) await dropTree(t.RepoPath, partName(t, i))
  }
  // What landed stays, and a retry does only the rest.
  if (wants.length > 0) outgrown(r, t, ROLE.scopeRequest, `实现者申请扩大范围:\n${[...wants, ...stuck].join('\n')}`)
  else if (stuck.length > 0 && stuck.length === cut.length) {
    if (!landed) throw cut[0] // else this step ends here, and the next one has only the rest to do
  } else if (stuck.length > 0) needsYou(t, `${stuck.join('\n')}\n其他部分已经合进任务分支。“重试”只重做没成的。`)
}

function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw new Fault('已取消', 'cancelled', signal.reason)
}

/**
 * Has a worker do part i in a worktree of its own, which starts from the task's branch without the acceptance tests.
 * Never throws, because the other parts go on.
 */
async function doPart(
  r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig, i: number, problem: string,
): Promise<PartResult> {
  try {
    const part = v.Parts![i]!
    const worker = await r.engine(t, 'worker')
    const {wt, start} = await partTree(r, t, v, i)
    let prompt = `${workerPrompt}\n\n${partPrompt}`
    if (v.Assessment.type === 'migration') prompt += `\n\n${migrationPrompt}`
    prompt += sheet(r, t, v) + block('part', '你要做的这一份', enc(part))
    const locked = sorted(Object.keys(v.LockedTests))
    if (locked.length > 0) prompt += diffBlock('acceptance_tests', '验收测试', await diff(t.Worktree, t.BaseCommit, ...locked))
    if (problem !== '') prompt += block('problem', '你上一次做的这一份没能合进去，原因在这里；那次的改动已经撤销，请重做', problem)
    const allowed = commandsFor(p, wt)
    prompt += allowed.prompt
    const {value: res} = await recorded(r, steps => {
      const rec = recorder(worker, {schema: workSchema}, {TaskID: t.ID, Version: t.Version, Round: t.Rework, State: t.State}, steps)
      return runJSON<WorkResult>(signal, rec, {role: 'worker', dir: wt, prompt, write: true, commands: allowed.commands}, workSchema)
    })
    const {commit: head} = await commit(wt, 'part')
    if (head === start) return {res, commit: ''}
    // One commit, whatever the worker did, and with a message that says which part it is.
    const message = `feat(flow): #${t.ID} ${oneLine(part.title, 80)}\n\n${partMark(v, i)}`
    return {res, commit: await gitLine(wt, 'commit-tree', `${head}^{tree}`, '-p', start, '-m', message)}
  } catch (error) {
    return {commit: '', error}
  }
}

/** Makes the worktree of part i. */
const partTree = (r: Runner, t: Task, v: Version, i: number): Promise<{wt: string; start: string}> =>
  r.trees.with(async () => {
    const {path: wt} = await newWorktree(t.RepoPath, partName(t, i), `refs/heads/${t.Branch}`)
    return {wt, start: await withoutTests(wt, v)}
  })

/** Removes the acceptance tests in wt, which cannot pass before everything is there. Returns the commit without them. */
async function withoutTests(wt: string, v: Version): Promise<string> {
  const locked = sorted(Object.keys(v.LockedTests))
  if (locked.length > 0) {
    await git(wt, 'rm', '-q', '-f', '--', ...literal(locked))
    await git(wt, 'commit', '-q', '-m', '验收测试最后才运行')
  }
  return gitLine(wt, 'rev-parse', 'HEAD')
}

/**
 * Puts a part on the task's branch if it stays in its scope, fits and breaks nothing. Otherwise it returns the problem,
 * for the part's worker.
 */
async function landPart(
  r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig, i: number, made: string,
): Promise<string> {
  const part = v.Parts![i]!
  if (made === '') {
    await git(t.Worktree, 'commit', '-q', '--allow-empty', '-m', `chore(flow): #${t.ID} ${oneLine(part.title, 80)} 没有要改的\n\n${partMark(v, i)}`)
    return ''
  }
  const wt = path(t.RepoPath, '.worktrees', partName(t, i))
  const own = newVersion(t.ID, v.N)
  own.Assessment = {...emptyAssessment(), allow: part.allow, deny: v.Assessment.deny, files: part.files.map(f => ({path: f, new: false}))}
  const outside = outOfScope(wt, own, await changes(wt, `${made}^..${made}`))
  if (outside.length > 0) return `改了不属于这一份的文件: ${outside.join(', ')}`

  const before = await gitLine(t.Worktree, 'rev-parse', 'HEAD')
  const unfit = await attempt(() => git(t.Worktree, 'cherry-pick', '--allow-empty', made))
  if (unfit !== undefined) {
    let files = ''
    await attempt(async () => {
      files = await git(t.Worktree, 'diff', '--name-only', '--diff-filter=U', '-z')
    })
    await resetTo(t.Worktree, before)
    return `和已经合进去的部分冲突: ${splitZ(files).join(', ')}\n${text(unfit)}`
  }
  // The acceptance tests need all parts, so this only shows that nothing broke. The gate runs them at the end.
  const {dir, remove} = await tempWorktree(t.RepoPath, 'proof-', `refs/heads/${t.Branch}`)
  try {
    await withoutTests(dir, v)
    let ran: {ok: boolean; output: string}
    try {
      ran = await runCommands(signal, dir, p)
    } catch (e) {
      throw join(e, await attempt(() => resetTo(t.Worktree, before)))
    }
    const title = `“${part.title}”`
    if (ran.ok) {
      note(r, t, ROLE.gate, `${title}合进去了，原有的测试通过\n${ran.output}`, '')
      return ''
    }
    const failed = join(
      await attempt(() => resetTo(t.Worktree, before)), await attempt(() => note(r, t, ROLE.gate, ran.output, `${title}合进去之后测试没有通过`)))
    if (failed) throw failed
    return `合进去之后测试没有通过\n${lastPart(ran.output)}`
  } finally {
    await remove()
  }
}

/** Removes a worktree made by newWorktree and its branch, if they are there. Problems are only logged. */
export async function dropTree(repo: string, name: string): Promise<void> {
  const dir = path(repo, '.worktrees', name)
  if (!existsSync(dir) && (await attempt(() => branchCommit(repo, `agent/${name}`))) !== undefined) return
  const log = async (what: string, fn: () => unknown) => {
    const e = await attempt(fn)
    if (e !== undefined) console.error(`[flow] ${what}: ${text(e)}`)
  }
  if (existsSync(dir)) await log(`${dir} 没清干净`, () => removeAll(dir))
  await log('worktree 记录没清', () => git(repo, 'worktree', 'prune'))
  await log(`分支 agent/${name} 没删`, () => git(repo, 'branch', '-q', '-D', '--', `agent/${name}`))
}
