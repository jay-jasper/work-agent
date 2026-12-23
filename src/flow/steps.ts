import type {ProjectConfig} from '../config.ts'
import {workerCommands} from '../config.ts'
import {attempt, Fault, join, text, wrap} from '../errors.ts'
import {writeTests} from './accept.ts'
import {assess, recorder} from './assess.ts'
import {reassess} from './decide.ts'
import {cutOff, enc, lastPart, lostSession, resultOf, runJSON, type Engine} from './engine.ts'
import {isLocked, outgrownFiles, outputOf, runClean, runCommands, runGate} from './gate.ts'
import {history, mergeOf, note, oneLine, record, ROLE, saveOutcome} from './history.ts'
import {countHits, rulesOf} from './learn.ts'
import {stopLeaks} from './leaks.ts'
import {implementParts, plan} from './parts.ts'
import {
  block, diffBlock, investigatorPrompt, judgeSchema, migrationPrompt, reviewerConflictPrompt, reviewerPrompt, reviewSchema, testJudgePrompt,
  workerAgainPrompt, workerConflictPrompt, workerContinuePrompt, workerCutPrompt, workerPrompt, workerPutBackPrompt, workSchema,
} from './prompts.ts'
import {push} from './push.ts'
import {detectTestCommand} from './repo.ts'
import {sorted} from './rules.ts'
import {askUser, needsYou, orDefault, type Runner} from './runner.ts'
import type {ReplacedTest, Step, Task, Version} from './types.ts'
import {branchCommit, changes, commit, diff, dirtyPaths, git, gitLine, literal, mergeLocal, snapshot, updateBase, type FileDiff} from './workspace.ts'

/** The worker's answer. */
export interface WorkResult { summary: string; decisions: string[]; needs_scope: string[]; blocked: string }

/** The checker's answer about locked tests. */
export interface Judgement { wrong: ReplacedTest[] }

export interface Finding { blocking: boolean; file: string; line: number; input: string; problem: string }
export interface VerdictItem { id: string; met: boolean; evidence: string }

/** The reviewer's answer. */
export interface Review { findings: Finding[]; criteria: VerdictItem[] }

export function validateJudgement(j: Judgement): void {
  if (j.wrong.some(w => w.why.trim() === '')) throw new Fault('有一个测试没有说明哪里写错了')
}

export function validateReview(r: Review): void {
  if (r.findings.some(f => f.problem.trim() === '')) throw new Fault('有一条问题没有说明')
}

/**
 * Does the work of t.State and moves t on. After an error the caller drops t and resets the worktree. last is the error
 * of the try before this one. A returned version has to be saved together with t: if only one of them were, a repeated
 * step would start from its own dropped result.
 */
export async function step(r: Runner, signal: AbortSignal, t: Task, last: unknown): Promise<Version | undefined> {
  const p = await r.project(t.Repo)
  if (t.State === 'ASSESSING') return assessTask(r, signal, t, p)
  const v = r.store.getVersion(t.ID, t.Version)
  switch (t.State) {
    case 'WRITING_TESTS':
      await acceptanceTests(r, signal, t, v, p)
      return v
    // The states after approval do not change the version.
    case 'IMPLEMENTING':
      await implement(r, signal, t, v, p, last)
      return
    case 'UPDATING_BASE':
      await update(r, signal, t, v, p, last)
      return
    case 'GATING':
      await gate(r, signal, t, v, p)
      return
    case 'REVIEWING':
      await review(r, signal, t, v)
      return
    case 'MERGING':
      await merge(r, signal, t, p)
      return
    case 'PUSHING':
      await push(signal, r, t, v, p)
      return
    default:
      throw askUser(`未知状态 ${t.State}`)
  }
}

async function assessTask(r: Runner, signal: AbortSignal, t: Task, p: ProjectConfig): Promise<Version> {
  const evaluator = await r.engine(t, 'evaluator')
  const challenger = await r.engine(t, 'challenger')
  const prev = t.Version > 1 ? r.store.getVersion(t.ID, t.Version - 1) : undefined
  const given = {
    task: t, project: p, dir: t.Worktree, stepTimeout: r.stepTimeout(), rules: rulesOf(r.store, t.Repo), previous: prev?.Assessment,
    feedback: history(r, t.ID, ROLE.override, ROLE.reject).join('\n\n'),
    reason: history(r, t.ID, ROLE.scope, ROLE.scopeRequest).join('\n\n'),
    actualDiff: prev ? await workDiff(t, prev) : [],
    actualPaths: prev ? (await changes(t.Worktree, `${t.BaseCommit}...HEAD`)).map(c => c.path) : [],
  }
  const {version: v, applied} = await readOnly(r, t.Worktree, steps => assess(signal, evaluator, challenger, given, steps))
  countHits(r.store, applied)
  if (v.Mode === 'split_advice') await plan(r, signal, t, v, evaluator)
  if (prev) {
    // Now and not when tests are written, which may fail: the tests are on the branch and stay locked.
    v.TestsCommit = prev.TestsCommit
    v.LockedTests = prev.LockedTests
    // The note of an investigation would tell writeTests that the base has been checked.
    if (prev.Assessment.type !== 'investigation') v.TestNote = prev.TestNote
  }
  t.Title = oneLine(v.Assessment.title, 80) || t.Title
  t.State = 'WRITING_TESTS'
  return v
}

/** The diff of everything on the branch except the acceptance tests. */
async function workDiff(t: Task, v: Version): Promise<FileDiff[]> {
  const paths = (await changes(t.Worktree, `${t.BaseCommit}...HEAD`)).map(c => c.path).filter(p => !isLocked(v.LockedTests, p))
  return paths.length > 0 ? diff(t.Worktree, t.BaseCommit, ...paths) : []
}

async function acceptanceTests(r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig): Promise<void> {
  const writer = await r.engine(t, 'test_writer')
  const checker = await r.engine(t, 'challenger')
  const {paths: dirty} = await dirtyPaths(t.Worktree)
  if (dirty.length > 0) { // left by somebody while the task waited; an error would have them deleted
    needsYou(t, `任务目录里有没提交的文件，没有动它们。请移走、删掉或提交后重试: ${dirty.join(', ')}`)
    return
  }
  if (Object.keys(v.LockedTests).length > 0) {
    await restoreTests(t, v)
    if (revisedByUser(r, t.ID)) await judgeTests(r, signal, checker, t, v)
  }
  await recorded(r, steps => writeTests(signal, writer, checker, t, v, p, steps))
  t.State = 'AWAITING_APPROVAL'
}

/**
 * Reports whether the user, and not the gate or the worker, asked for the current assessment. Each of them leaves a
 * note before a new one starts.
 */
function revisedByUser(r: Runner, id: number): boolean {
  const roles: string[] = [ROLE.override, ROLE.scope, ROLE.scopeRequest]
  return r.store.listSteps(id).findLast(s => roles.includes(s.Role))?.Role === ROLE.override
}

/**
 * Commits the locked tests as they were locked. A worker may have changed or deleted them, and only the gate would have
 * noticed. Nothing else gets into the commit.
 */
export async function restoreTests(t: Task, v: Version): Promise<void> {
  const files = literal(sorted(Object.keys(v.LockedTests)))
  await git(t.Worktree, 'checkout', '-q', v.TestsCommit, '--', ...files)
  if ((await git(t.Worktree, 'diff', '--cached', '--name-only', 'HEAD', '--', ...files)) === '') return
  await git(t.Worktree, 'commit', '-q', '-m', `test: 恢复锁定的验收测试 #${t.ID}`, '--', ...files)
}

/** Removes files from the lists "（a, b）" at the ends of the lines of a test note, and lines about nothing else. */
export function withoutFiles(given: string, gone: readonly string[]): string {
  const kept: string[] = []
  for (let line of given.split('\n')) {
    let drop = false
    for (const f of gone) {
      drop ||= line.endsWith(`（${f}）`)
      const name = RegExp.escape(f)
      line = line.replace(new RegExp(`(?<=（)${name}, |, ${name}(?=, |）)`, 'g'), '')
    }
    if (!drop) kept.push(line)
  }
  return kept.join('\n')
}

/**
 * Has the locked tests checked against the user's words and removes the wrong ones, so that writeTests can replace them.
 * Nothing else may unlock a test.
 */
async function judgeTests(r: Runner, signal: AbortSignal, checker: Engine, t: Task, v: Version): Promise<void> {
  const locked = sorted(Object.keys(v.LockedTests))
  const prompt = testJudgePrompt + block('request', '用户的需求', t.Request) + block('criteria', '完成标准', enc(v.Assessment.criteria)) +
    block('feedback', '用户的意见', history(r, t.ID, ROLE.override, ROLE.reject).join('\n\n')) +
    diffBlock('tests_diff', '锁定的验收测试', await diff(t.Worktree, t.BaseCommit, ...locked))
  let wrong: ReplacedTest[]
  try {
    const {value} = await readOnly(r, t.Worktree, steps => {
      const rec = recorder(checker, {schema: judgeSchema, validate: validateJudgement}, {TaskID: t.ID, Version: t.Version, State: t.State}, steps)
      return runJSON<Judgement>(signal, rec, {role: 'test_judge', dir: t.Worktree, prompt}, judgeSchema, validateJudgement)
    })
    wrong = value.wrong
  } catch (e) {
    throw wrap('核对锁定的测试失败', e)
  }
  if (wrong.length === 0) return
  const other = wrong.find(w => !isLocked(v.LockedTests, w.file))
  if (other) throw new Fault(`核对锁定的测试时指出了不在其中的文件 ${JSON.stringify(other.file)}`)
  const gone = locked.filter(f => wrong.some(w => w.file === f))
  await git(t.Worktree, 'rm', '-q', '--', ...literal(gone))
  v.TestsCommit = (await commit(t.Worktree, `test: 撤掉写错的验收测试 #${t.ID}`)).commit
  v.LockedTests = Object.fromEntries(Object.entries(v.LockedTests).filter(([f]) => !gone.includes(f)))
  v.Replaced = wrong
  v.TestNote = withoutFiles(v.TestNote, gone)
}

async function implement(r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig, last: unknown): Promise<void> {
  if (v.Mode === 'investigate') return investigate(r, signal, t)
  // What comes back from the gate, the review or the user is about the whole.
  if (v.Mode === 'split' && t.Feedback === '') return implementParts(r, signal, t, v, p)
  const half = r.takeHalf(t)
  if (!half && v.Assessment.type === 'test' && Object.keys(v.LockedTests).length > 0 && t.WorkerSession === '' && t.Feedback === '' &&
    (await outgrownFiles(t, v)).length === 0 && (await runClean(signal, t.Worktree, p)).ok) {
    t.State = 'GATING' // the acceptance tests were the whole job
    return
  }
  const res = await work(r, signal, t, v, p, [], last, half)
  if (res.needs_scope.length === 0 && res.blocked !== '') needsYou(t, blockedReason(v, res))
  else worked(r, t, v, res)
}

function blockedReason(v: Version, res: WorkResult): string {
  const reason = `实现者无法继续: ${res.blocked}`
  if (Object.keys(v.LockedTests).length === 0) return reason
  return `${reason}\n如果是验收测试写错了，点“改一下”写明哪里不对：锁定的测试会重新核对，写错的会换掉。“重试”不会换测试。`
}

/** Moves t on after a session of the worker. */
function worked(r: Runner, t: Task, v: Version, res: WorkResult | undefined): void {
  t.Feedback = ''
  if (res && res.needs_scope.length > 0) {
    const blocked = res.blocked === '' ? '' : `\n${blockedReason(v, res)}`
    outgrown(r, t, ROLE.scopeRequest, `实现者申请扩大范围:\n${res.needs_scope.join('\n')}${blocked}`)
  } else t.State = 'GATING'
}

/** The commands a worker may run in dir, as part of its prompt too. */
export function commandsFor(p: ProjectConfig, dir: string): {commands: string[]; prompt: string} {
  let commands = workerCommands(p)
  if (commands.length === 0) commands = [detectTestCommand(dir)].filter(c => c !== '')
  return {commands, prompt: block('commands', '可以运行的命令，每行一个', commands.join('\n'))}
}

/** Has the worker change the worktree and commits the result. */
async function work(
  r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig, conflicts: readonly string[], last: unknown,
  half?: ReturnType<Runner['takeHalf']>,
): Promise<WorkResult> {
  const worker = await r.engine(t, 'worker')
  let prompt = workerPrompt
  if (v.Assessment.type === 'migration') prompt += `\n\n${migrationPrompt}`
  // The whole sheet also goes to a resumed session, because the version may have changed since.
  prompt += sheet(r, t, v) + block('locked_tests', '锁定的验收测试', sorted(Object.keys(v.LockedTests)).join('\n'))
  if (t.Feedback !== '') prompt += `\n\n${workerAgainPrompt}${block('problem', '失败的原文和意见', t.Feedback)}`
  else if (conflicts.length === 0 && (await workDiff(t, v)).length > 0) prompt += `\n\n${workerContinuePrompt}`
  const outside = await outgrownFiles(t, v)
  if (outside.length > 0) {
    prompt += `\n\n${workerPutBackPrompt}${diffBlock('put_back', '范围外的改动', await diff(t.Worktree, t.BaseCommit, ...outside))}`
  }
  if (conflicts.length > 0) prompt += `\n\n${workerConflictPrompt}${block('conflicts', '有冲突的文件', conflicts.join('\n'))}`
  const left = half ? (await dirtyPaths(t.Worktree)).paths : []
  if (left.length > 0) prompt += `\n\n${workerCutPrompt}${block('unfinished', '断掉的会话改过的文件，每行一个', left.join('\n'))}`
  // Only the engine that has a session can go on with it, and the user or a used up quota may have changed the engine.
  const before = half ?? {Session: t.WorkerSession, Engine: r.store.listSteps(t.ID).findLast(s => s.Role === 'worker' && s.Error === '')?.Engine ?? worker.name}
  let session = before.Engine === worker.name ? before.Session : ''
  if (last !== undefined) { // perhaps the session itself was the problem
    session = ''
    prompt += block('last_error', '上一次尝试失败的原因，那次的改动已经撤销', text(last))
  }
  const allowed = commandsFor(p, t.Worktree)
  prompt += allowed.prompt
  let res: WorkResult
  try {
    const once = (session: string) => recorded(r, steps => {
      const rec = recorder(worker, {schema: workSchema}, {TaskID: t.ID, Version: t.Version, Round: t.Rework, State: t.State}, steps)
      return runJSON<WorkResult>(signal, rec, {role: 'worker', dir: t.Worktree, prompt, session, write: true, commands: allowed.commands}, workSchema)
    })
    const run = await once(session).catch(e => {
      if (!half || session === '' || signal.aborted || !lostSession(e)) throw e
      return once(session = '') // it was cut off before it was stored, but its files are there
    })
    res = run.value
    t.WorkerSession = run.result.session
  } catch (e) {
    const Session = resultOf(e)?.session || session
    // Not with conflicts: that step begins with the merge.
    if (conflicts.length === 0 && (Session !== '' || half) && (signal.aborted || cutOff(e))) {
      r.keepHalf(t, {Session, Engine: worker.name})
    }
    throw wrap('实现失败', e)
  }
  // The merge cannot be concluded, so nothing can be kept.
  if (conflicts.length > 0 && res.blocked !== '') throw askUser(`实现者无法解决冲突: ${res.blocked}`)
  await commit(t.Worktree, `feat(flow): #${t.ID} ${t.Title}${t.Rework > 0 ? ` (返工 ${t.Rework})` : ''}`)
  return res
}

/** The task as the worker and the reviewer see it. */
export function sheet(r: Runner, t: Task, v: Version): string {
  const words = history(r, t.ID, ROLE.override, ROLE.reject)
  return block('request', '用户的需求', t.Request) + block('assessment', '用户批准的评估', enc(v.Assessment)) +
    (words.length > 0 ? block('feedback', '用户后来的意见，与需求冲突时以后面的为准', words.join('\n\n')) : '')
}

async function update(r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig, last: unknown): Promise<void> {
  const {base, conflicts} = await updateBase(t.Worktree, t.RepoPath, t.BaseBranch)
  t.BaseCommit = base
  let res: WorkResult | undefined
  if (conflicts.length > 0) {
    t.Rework++ // the user asked for it, so the limit does not apply
    res = await work(r, signal, t, v, p, conflicts, last)
    note(r, t, ROLE.conflict, conflicts.join('\n'), '')
  }
  worked(r, t, v, res)
}

async function gate(r: Runner, signal: AbortSignal, t: Task, v: Version, p: ProjectConfig): Promise<void> {
  const head = await gitLine(t.Worktree, 'rev-parse', 'HEAD')
  const g = await runGate(signal, t.Worktree, t, v, p)
  if (signal.aborted) throw new Fault('已取消', 'cancelled', signal.reason)
  note(r, t, ROLE.gate, `${g.reason}\n${g.output}`.trim(), g.kind === 'ok' ? '' : g.reason)
  switch (g.kind) {
    case 'ok':
      t.State = v.Mode === 'single' ? 'AWAITING_MERGE' : 'REVIEWING'
      t.CheckedCommit = head
      return
    case 'rework':
      return rework(r, t, `测试没过: ${g.reason}`, g.output)
    case 'scope':
      return outgrown(r, t, ROLE.scope, g.reason)
    case 'environment':
      throw new Fault(g.reason, 'environment')
  }
}

/** Sends t back to the worker, or to the user when the limit is reached. */
function rework(r: Runner, t: Task, why: string, detail: string): void {
  t.Feedback = `${why}\n${detail}`.trim()
  const reached = t.Rework >= orDefault(r.cfg.flow.max_rework, 3)
  if (!reached) note(r, t, ROLE.rework, why, '')
  t.State = 'IMPLEMENTING' // also where a retry goes on
  if (reached) needsYou(t, `返工 ${t.Rework} 次后仍然没有通过。${why}\n${lastPart(detail)}`)
  else t.Rework++
}

/** Asks for a new assessment and approval because the work does not fit the approved version. Commits stay. */
export function outgrown(r: Runner, t: Task, role: string, reason: string): void {
  note(r, t, role, reason, '')
  t.Reason = reason
  reassess(r, t)
}

async function review(r: Runner, signal: AbortSignal, t: Task, v: Version): Promise<void> {
  if ((await gitLine(t.Worktree, 'rev-parse', 'HEAD')) !== t.CheckedCommit) { // somebody committed while the task was stopped
    t.State = 'GATING'
    return
  }
  const reviewer = await r.engine(t, 'reviewer')
  const conflicts = history(r, t.ID, ROLE.conflict)
  let prompt = reviewerPrompt + sheet(r, t, v)
  if (conflicts.length > 0) prompt += `\n\n${reviewerConflictPrompt}${block('conflicts', '有过冲突的文件', conflicts.join('\n'))}`
  prompt += diffBlock('diff', '改动', await diff(t.Worktree, t.BaseCommit))

  let a: Review
  try {
    const run = await readOnly(r, t.Worktree, steps => {
      const of = {TaskID: t.ID, Version: t.Version, Round: t.Rework, State: t.State}
      const rec = recorder(reviewer, {schema: reviewSchema, validate: validateReview}, of, steps)
      return runJSON<Review>(signal, rec, {role: 'reviewer', dir: t.Worktree, prompt}, reviewSchema, validateReview)
    })
    a = run.value
  } catch (e) {
    throw wrap('审查失败', e)
  }
  const problems = a.findings.filter(f => f.blocking).map(f => `- ${f.file}:${f.line} ${f.problem}（触发: ${f.input}）`)
  for (const c of v.Assessment.criteria.filter(c => c.manual_check.trim() === '')) {
    const verdicts = a.criteria.filter(i => i.id === c.id)
    if (verdicts.length === 0) throw new Fault(`审查没有给出完成标准 ${c.id} 的结论`)
    problems.push(...verdicts.filter(i => !i.met).map(i => `- 完成标准 ${c.id} 没有满足（${c.text}）: ${i.evidence}`))
  }
  if (problems.length > 0) rework(r, t, `审查没过: ${problems.join('\n')}`, '')
  else t.State = 'AWAITING_MERGE'
}

async function investigate(r: Runner, signal: AbortSignal, t: Task): Promise<void> {
  const e = await r.engine(t, 'worker')
  const words = history(r, t.ID, ROLE.override)
  let prompt = investigatorPrompt + block('request', '用户的需求', t.Request)
  if (words.length > 0) prompt += block('feedback', '用户后来的意见', words.join('\n\n'))
  try {
    await readOnly(r, t.Worktree, steps =>
      recorder(e, undefined, {TaskID: t.ID, Version: t.Version, State: t.State}, steps).run(signal, {role: 'investigator', dir: t.Worktree, prompt}))
  } catch (failed) {
    throw wrap('调研失败', failed)
  }
  t.State = 'DONE'
  await saveOutcome(r, t)
}

/** Runs sessions that add their steps to a list, and stores those, also after an error. */
export async function recorded<T>(r: Runner, sessions: (steps: Step[]) => Promise<T>): Promise<T> {
  const steps: Step[] = []
  let result: {value: T} | undefined
  const failed = await attempt(async () => {
    result = {value: await sessions(steps)}
  })
  const e = join(failed, await attempt(() => record(r, steps)))
  if (e || !result) throw e
  return result.value
}

/** Runs and records sessions that must not change the worktree. A change voids their result. */
export async function readOnly<T>(r: Runner, wt: string, sessions: (steps: Step[]) => Promise<T>): Promise<T> {
  const before = await snapshot(wt)
  return recorded(r, async steps => {
    const value = await sessions(steps)
    if ((await snapshot(wt)) === before) return value
    const e = new Fault('只读会话改动了任务目录，结果作废')
    const last = steps.at(-1)
    if (last) last.Error = e.message
    throw e
  })
}

async function merge(r: Runner, signal: AbortSignal, t: Task, p: ProjectConfig): Promise<void> {
  const head = await branchCommit(t.RepoPath, t.Branch)
  // AWAITING_MERGE is reached only when CheckedCommit has passed the review too, where the mode needs one.
  if (head !== t.CheckedCommit) {
    t.State = 'GATING'
    t.Reason = '任务分支上有没检查过的新提交，所以先重新检查，没有合并。请再决定一次。'
    return
  }
  if (await stopLeaks(r, t, head)) return
  let merged: string
  try {
    // If the base has the branch already, because the daemon died right after merging, this changes nothing.
    merged = await mergeLocal(signal, t.RepoPath, t.BaseBranch, t.Branch, async dir => {
      let second = ''
      const unread = await attempt(async () => {
        second = await gitLine(dir, 'rev-parse', 'HEAD^2')
      })
      if (second !== head) throw join(new Fault('任务分支刚有了新提交'), unread)
      let output = ''
      const failed = await attempt(async () => {
        const ran = await runCommands(signal, dir, p)
        output = ran.output
        if (!ran.ok) throw new Fault(`测试命令没有全部通过\n${lastPart(output)}`)
      })
      const e = join(failed, await attempt(() => note(r, t, ROLE.gate, output || outputOf(failed), failed === undefined ? '' : text(failed))))
      if (e) throw e
    })
  } catch (e) {
    if (signal.aborted) throw e
    t.State = 'AWAITING_MERGE'
    t.Reason = text(e)
    return
  }
  t.MergedCommit = await mergeOf(t.RepoPath, head, merged)
  t.State = 'DONE'
  await saveOutcome(r, t)
}
