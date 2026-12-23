import {Fault, isKind, text} from '../errors.ts'
import {enc} from './engine.ts'
import {outgrownFiles} from './gate.ts'
import {noteOf, ROLE, saveOutcome} from './history.ts'
import {sorted} from './rules.ts'
import {stopping, type Runner} from './runner.ts'
import {flowWorktree, gitLine} from './workspace.ts'
import {hashOf} from './store.ts'
import {isFinal, newVersion, type State, type Step, type Task, type Version} from './types.ts'

/** A decision does not fit what is waiting now. Nothing was changed. */
export const stale = (why = ''): Fault => new Fault(`这次操作已失效，请按最新的内容重新决定${why && `: ${why}`}`, 'notWaiting')

/** What the user chose. */
export interface Decision {
  taskID: number
  digest: string
  action: string
  /** For revise and reject. */
  feedback?: string
  /** Belong to Assessment.questions; '' means the default. */
  answers?: string[]
  /** The draft and the cancel request the page showed. The decision settles these, not what arrived since. */
  draft?: string
  cancelRequested?: boolean
}

/** A time as Go writes it: without zeros at the end of the fraction. */
const goTime = (d: Date): string => d.toISOString().replace(/\.?0+Z$/, 'Z')

/** An assessment that does not exist yet, as Go has it. */
const NO_VERSION = {
  Assessment: {
    title: '', type: '', size: '', risk: '', files: null, allow: null, deny: null, criteria: null, questions: null, out_of_scope: null,
    split_plan: null, evidence: null,
  },
  LockedTests: null,
  Parts: null,
}

/**
 * Identifies what the user decides on, with the same result as in the first version of the program. UpdatedAt makes
 * each stop unique, so that an old page cannot repeat a decision after the task came back to the same place.
 */
export function digest(t: Task, v: Version | undefined, head: string): string {
  const {Assessment, LockedTests: locked, Parts} = v ?? NO_VERSION
  // By hand, because an object would put names that are numbers first.
  const tests = locked && `{${sorted(Object.keys(locked)).map(f => `${enc(f)}:${enc(locked[f])}`).join(',')}}`
  const task = [t.ID, t.State, t.Version, t.Rework, goTime(t.UpdatedAt), Assessment].map(enc)
  return hashOf(`[${[...task, tests ?? 'null', enc(Parts), enc(head)].join(',')}]`)
}

/** What the user is shown for a task. */
export interface Card {
  task: Task
  /** An empty one until the assessment is done. */
  version: Version
  /** '' when the worktree is gone; the user can still cancel. */
  head: string
  digest: string
}

function versionOf(r: Runner, id: number, n: number): Version | undefined {
  try {
    return r.store.getVersion(id, n)
  } catch (e) {
    if (isKind(e, 'notFound')) return undefined
    throw e
  }
}

export async function shown(r: Runner, id: number): Promise<Card> {
  const task = r.store.getTask(id)
  const version = versionOf(r, id, task.Version)
  let head = ''
  try {
    await flowWorktree(task.Worktree)
    head = await gitLine(task.Worktree, 'rev-parse', 'HEAD')
  } catch {
    // The next step reports it.
  }
  return {task, version: version ?? newVersion(0, 0), head, digest: digest(task, version, head)}
}

/** What the user can choose for a waiting task. repair: its place is the pushed branch that it repairs. */
export function actions(t: Pick<Task, 'State'>, v: Version, repair = false): string[] {
  switch (t.State) {
    case 'AWAITING_APPROVAL':
      if (v.Mode !== 'split_advice') return ['approve', 'revise', 'cancel']
      return [...((v.Parts?.length ?? 0) > 1 ? ['run_split'] : []), 'run_as_one', 'revise', 'cancel']
    case 'AWAITING_MERGE':
      if (repair) return ['push_mr', 'reject', 'cancel']
      return ['merge', 'push_mr', 'reject', 'update_base', 'cancel']
    case 'NEEDS_YOU':
      return ['retry', 'revise', 'cancel']
    default:
      return []
  }
}

/**
 * Carries out what the user chose. It is the only way to approve, merge, reset the rework count or confirm feedback,
 * so nothing an agent can call may lead here. The caller holds the task's lock for decisions from before the card is
 * read until the task is stored: a second decision then finds another digest. Nobody else writes a task that waits.
 */
export async function decide(r: Runner, signal: AbortSignal, d: Decision): Promise<Task> {
  if (signal.aborted) throw stopping()
  const c = await shown(r, d.taskID)
  const t = {...c.task}
  const v = c.version
  if (!actions(t, v, r.store.pref(`fix/${t.ID}`) !== undefined).includes(d.action)) throw stale(`状态 ${t.State} 现在不能执行 ${JSON.stringify(d.action)}`)
  if (d.digest !== c.digest) throw stale()

  let {action} = d
  let feedback = (d.feedback ?? '').trim()
  const answers = d.answers ?? []
  const {questions} = v.Assessment
  if (answers.length > questions.length) throw new Fault(`有 ${answers.length} 个回答，但只有 ${questions.length} 个问题`, 'input')
  if (['approve', 'run_as_one', 'run_split', 'revise'].includes(action)) {
    answers.forEach((given, i) => {
      const a = given.trim()
      const q = questions[i]!
      if (a === '' || a === q.default.trim()) return
      action = 'revise'
      feedback = `${feedback}\n问题：${q.text} 用户的回答：${a}`.trim()
    })
  }
  if (feedback === '' && (action === 'revise' || action === 'reject')) throw new Fault('请写明意见', 'input')

  t.Reason = ''
  if (c.head !== '') t.StepCommit = c.head
  let changed: Version | undefined
  const notes: Step[] = []
  switch (action) {
    case 'approve':
    case 'run_as_one':
    case 'run_split':
      t.State = await afterApproval(r, t, v)
      if (action === 'run_as_one') {
        notes.push(noteOf(c.task, ROLE.override, '按一个任务做，不拆分', ''))
        v.Mode = 'write_review'
      } else if (action === 'run_split') v.Mode = 'split'
      v.ApprovedDigest = c.digest
      t.Feedback = ''
      changed = v
      break
    case 'revise':
      notes.push(noteOf(c.task, ROLE.override, feedback, ''))
      t.Rework = 0
      reassess(r, t)
      break
    case 'reject':
      notes.push(noteOf(c.task, ROLE.reject, feedback, ''))
      Object.assign(t, {State: 'IMPLEMENTING', Rework: 0, Feedback: feedback} satisfies Partial<Task>)
      break
    case 'retry':
      r.budget.allowMore(t.ID, c.task.Reason)
      t.State = t.ResumeState as State
      t.Rework = 0
      break
    case 'update_base':
      t.State = 'UPDATING_BASE'
      break
    case 'merge':
      t.State = 'MERGING'
      break
    case 'push_mr':
      t.State = 'PUSHING'
      break
    case 'cancel':
      t.State = 'CANCELLED'
      t.Reason = `${feedback && `原因：${feedback}\n`}已取消。任务目录和分支没有删除，不需要时执行: ` + // only the terminal sends feedback here
        `git -C '${t.RepoPath}' worktree remove --force '${t.Worktree}' && git -C '${t.RepoPath}' branch -D ${t.Branch}`
      await saveOutcome(r, t)
      break
  }
  r.store.save(t, changed, notes)
  // No await from here on, so that the work starts from what was stored.
  let saved = t
  try {
    r.store.clearRequests(t.ID, d.draft ?? '', d.cancelRequested ?? false)
    saved = r.store.getTask(t.ID) // with a draft that came in later
  } catch (e) {
    console.error(`[flow] 任务 ${t.ID} 的草稿没清掉: ${text(e)}`)
  }
  if (!isFinal(saved.State) && !r.waitAgain(t.ID)) r.launch(signal, t.ID, false)
  return saved
}

/**
 * The state after approval. Only work that the gate stopped for its scope or risk, that nobody has asked anything more
 * of since and that v covers now is finished and goes back to the gate.
 */
async function afterApproval(r: Runner, t: Task, v: Version): Promise<State> {
  const roles: string[] = [ROLE.scope, ROLE.scopeRequest, ROLE.override, ROLE.reject]
  const last = r.store.listSteps(t.ID).findLast(s => roles.includes(s.Role))
  if (last?.Role !== ROLE.scope || v.Mode === 'investigate') return 'IMPLEMENTING'
  const before = r.store.getVersion(t.ID, last.Version).LockedTests
  const files = Object.keys(before)
  if (files.length !== Object.keys(v.LockedTests).length || files.some(f => before[f] !== v.LockedTests[f])) return 'IMPLEMENTING'
  try {
    return (await outgrownFiles(t, v)).length > 0 ? 'IMPLEMENTING' : 'GATING'
  } catch {
    return 'IMPLEMENTING' // the worktree is unusable, which the next step reports
  }
}

/** Sends t to a new assessment, as a new version if the current one was finished. The reasons are in the history. */
export function reassess(r: Runner, t: Task): void {
  if (versionOf(r, t.ID, t.Version)) t.Version++
  t.State = 'ASSESSING'
  t.Feedback = ''
}
