import {attempt, Fault, text, wrap} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'
import {checkLength, cutBytes, maxFeedback} from './api.ts'
import type {Daemon} from './daemon.ts'
import {actions, type Card, type Decision} from './decide.ts'
import {outcome, ROLE} from './history.ts'
import {calibration} from './learn.ts'
import {partsDone} from './parts.ts'
import {reviewSchema, workSchema} from './prompts.ts'
import type {Finding, Review, WorkResult} from './steps.ts'
import {hashOf} from './store.ts'
import {newTask, newVersion, type Criterion, type Mode, type Outcome, type Part, type Step, type Task, type Version} from './types.ts'
import {diff, dirtyPaths, preflight} from './workspace.ts'

const maxDiff = 200 << 10

/** The texts for the values that agents and the state machine use. */
export const words: Record<string, string> = {
  S: '小', M: '中', L: '大', low: '低', medium: '中', high: '高',
  bugfix: '修复', feature: '功能', refactor: '重构', investigation: '调研', test: '测试', docs: '文档', migration: '迁移',

  title: '标题', type: '类型', size: '大小', risk: '风险', files: '要改的文件', allow: '允许的范围', deny: '禁止的范围',
  criteria: '完成标准', questions: '问题', out_of_scope: '不做的事', split_plan: '拆分方案', evidence: '依据', other: '其他',

  evaluator: '评估', challenger: '挑错', test_writer: '写测试', test_checker: '检查测试', test_judge: '核对原来的测试', splitter: '拆分', worker: '写代码',
  reviewer: '审查', investigator: '调研', push: '推送', override: '你的意见', reject: '你退回', rework: '返工', conflict: '更新基线有冲突',
  scope: '超出范围', scope_request: '申请扩大范围', gate: '跑测试',

  ASSESSING: '正在评估', WRITING_TESTS: '正在写验收测试', AWAITING_APPROVAL: '等你批准开工', IMPLEMENTING: '正在写代码', GATING: '正在跑测试',
  REVIEWING: '正在审查', UPDATING_BASE: '正在更新基线', AWAITING_MERGE: '等你决定合并', MERGING: '正在合并', PUSHING: '正在推送',
  NEEDS_YOU: '需要你处理', DONE: '已完成', CANCELLED: '已取消',
}

export const modes: Partial<Record<Mode, string>> = {
  investigate: '只调研，不改代码', migration: '1 个写脚本 + 1 个审，脚本由你执行', write_review: '1 个写 + 1 个审，不并行',
  single: '1 个写，程序跑测试把关，不另外审查', split_advice: '太大，拆开做还是一个人做由你定', split: '拆成几份同时做，合起来再检查和审查',
}

export interface Button {
  Label: string
  Hint: string
  /** The user's words go with it. */
  Feedback: boolean
  /** The rework count. */
  Resets: boolean
  /** For a second click, because others see the effect. */
  Asks: boolean
}

const button = (Label: string, Hint: string, given: Partial<Button> = {}): Button =>
  ({Label, Hint, Feedback: false, Resets: false, Asks: false, ...given})

/** Every action that actions can return. */
export const buttons = new Map<string, Button>(Object.entries({
  approve: button('批准', '按上面的内容开工。改过问题的回答时，会先重新评估，再请你批准。'),
  run_split: button('批准，拆开做', '按上面的拆法同时开工，合起来检查和审查一遍，再请你看一次结果。'),
  run_as_one: button('不拆，按一个任务做', '不采用拆分方案，直接开工。改过问题的回答时，会先重新评估。'),
  revise: button('改一下', '带着你的意见重新评估，之后再请你批准。', {Feedback: true, Resets: true}),
  retry: button('重试', '从停下的那一步重新来。', {Resets: true}),
  merge: button('合到本地', '先在临时目录里试合并并重跑测试，通过后才更新本地基线分支。'),
  push_mr: button('推送并建 MR', '把任务分支推到远端，请 GitLab 或 GitHub 建一个合并请求。本地基线不动。同事会看到，推上去后要自己去那边撤。', {Asks: true}),
  reject: button('退回', '带着你的意见继续改，改完重新检查。', {Feedback: true, Resets: true}),
  update_base: button('更新基线', '把基线分支的最新提交合进任务分支，重新检查后再请你决定。'),
  cancel: button('不做了', '结束这个任务。任务目录和分支会留着。'),
}))

/** push_mr for the repair of a branch that was pushed before. */
const pushRepair = button('推到原来的分支', '接在已经推上去的那个分支后面，它的合并请求会跟着更新，CI 会重跑。同事会看到。', {Asks: true})

export interface CriterionView extends Criterion { Verdict: string; Evidence: string }
/** A part of a split task. */
export interface PartView extends Part { Done: boolean }

/** What the workstation and the terminal show for a card. */
export interface View {
  Task: Task
  Version: Version
  Digest: string
  /** Hash of the draft shown, so that the decision settles this one. */
  Draft: string
  Feedback: string
  /** Feedback is an agent's draft. */
  Suggested: boolean
  Questions: {Text: string; Value: string}[]
  Choices: ({Action: string} & Button)[]
  Merge: boolean
  /** The worktree, so the changes are unknown. */
  Gone: boolean
  Warnings: string[]
  Criteria: CriterionView[]
  /** The worker's own. */
  Decisions: string[]
  Reminders: Finding[]
  Outcome: Outcome
  Files: {Path: string; Added: number; Deleted: number}[]
  Added: number
  Deleted: number
  /** The last one. */
  Gate: Step | null
  Steps: Step[]
  Parts: PartView[]
  /** How the assessments of similar tasks turned out. */
  Record: string
  Diff: string
  DiffCut: boolean
}

export const emptyView = (): View => ({
  Task: newTask(), Version: newVersion(0, 0), Digest: '', Draft: '', Feedback: '', Suggested: false, Questions: [], Choices: [], Merge: false,
  Gone: false, Warnings: [], Criteria: [], Decisions: [], Reminders: [],
  Outcome: {
    TaskID: 0, PredictedSize: '', ActualSize: '', PredictedRisk: '', ActualRisk: '', MissedFiles: [], UserOverrides: [], ReworkReasons: [], Rework: 0,
    MergedCommit: '',
  },
  Files: [], Added: 0, Deleted: 0, Gate: null, Steps: [], Parts: [], Record: '', Diff: '', DiffCut: false,
})

/** Undoes what a form does to line ends, and drops blank space around the text. */
export const clean = (s: string): string => s.replace(/\r\n?/g, '\n').trim()

/** What the user entered on a card, already clean. Draft is the hash that the card showed. */
export interface Entered { Draft: string; Feedback: string; Answers: string[] }

/** Turns what the user entered on the page into a decision. An error is for them to correct. */
export function decisionOf(c: Card, action: string, given: Entered): Decision {
  const d: Decision = {taskID: c.task.ID, digest: c.digest, action}
  if (hashOf(clean(c.task.Draft)) === given.Draft) d.draft = c.task.Draft
  if (action === 'cancel') return d // needs none of the fields
  checkLength('意见', given.Feedback, maxFeedback)
  const b = buttons.get(action)
  if (b?.Feedback) d.feedback = given.Feedback
  else if (given.Feedback !== '' && hashOf(given.Feedback) !== given.Draft) {
    throw new Fault(`你写了意见，但“${b?.Label}”不会采用它。要采用就点意见下面的按钮，不要就清空意见。`, 'input')
  }
  if (c.task.State !== 'AWAITING_APPROVAL') return d // the only card with questions
  d.answers = c.version.Assessment.questions.map((q, i) => {
    const std = clean(q.default)
    const a = given.Answers[i] ?? ''
    if (a === '' && std !== '') throw new Fault(`问题“${q.text}”没有回答。默认答案是“${std}”，同意就填上它。`, 'input')
    if (a === std) return '' // the word of decide for the default
    checkLength('每个回答', a, maxFeedback)
    return a
  })
  return d
}

export async function fill(d: Daemon, c: Card): Promise<View> {
  const {task: t, version} = c
  const a = version.Assessment
  const approval = t.State === 'AWAITING_APPROVAL'
  const repair = d.store.pref(`fix/${t.ID}`) !== undefined
  const Feedback = clean(t.Draft)
  const v: View = {
    ...emptyView(), Task: t, Version: version, Digest: c.digest, Merge: t.State === 'AWAITING_MERGE', Feedback, Draft: hashOf(Feedback),
      Suggested: Feedback !== '',
    Choices: actions(t, version, repair).map(name => ({Action: name, ...(repair && name === 'push_mr' ? pushRepair : buttons.get(name)!)})),
    Questions: approval ? a.questions.map(q => ({Text: q.text, Value: q.default})) : [],
    Steps: d.store.listSteps(t.ID), Record: approval ? calibration(d.store, t, a) : '',
  }
  try {
    v.Warnings = (await preflight(t.RepoPath, t.BaseBranch)).warnings.filter(s => !t.Reason.includes(s))
  } catch (e) {
    v.Warnings = [text(e)]
  }
  if (version.Parts?.length) {
    let done: boolean[] = []
    await attempt(async () => { done = await partsDone(t, version) }) // the worktree may be gone, which is said below
    v.Parts = version.Parts.map((p, i) => ({...p, Done: done[i] ?? false}))
  }
  addWork(v, t, version)
  v.Outcome = await outcome(d.runner, t)
  v.Gone = c.head === ''
  if (v.Gone) v.Warnings.push('任务目录用不了，改动显示不出来')
  else await addDiff(v, t)
  return v
}

/** Reads what an agent answered. The step was checked when it was made. */
export const read = <T>(output: string, schema: Schema): T => decode<T>(schema, JSON.parse(output), false)

/** Takes what the worker, the reviewer and the gate reported from the steps. */
function addWork(v: View, t: Task, ver: Version): void {
  let last: Review = {findings: [], criteria: []}
  for (const s of v.Steps) {
    if (s.Role === ROLE.gate) v.Gate = s
    if (s.Error !== '') continue
    if (s.Role === 'worker') {
      let w: WorkResult
      try {
        w = read(s.Output, workSchema)
      } catch (e) {
        throw wrap('实现者的记录读不懂', e)
      }
      v.Decisions = [...new Set([...v.Decisions, ...w.decisions])]
    } else if (s.Role === 'reviewer') {
      last = {findings: [], criteria: []}
      if (s.Version !== t.Version) continue
      try {
        last = read(s.Output, reviewSchema)
      } catch (e) {
        throw wrap('审查的记录读不懂', e)
      }
    }
  }
  v.Reminders = last.findings.filter(f => !f.blocking)
  v.Criteria = ver.Assessment.criteria.map(c => {
    const said = last.criteria.findLast(i => i.id === c.id)
    let Verdict = said ? (said.met ? '满足' : '不满足') : '没有单独审查，以程序跑的测试为准'
    if (c.manual_check.trim() !== '') Verdict = '要你自己检查'
    return {...c, Verdict, Evidence: said?.evidence ?? ''}
  })
}

async function addDiff(v: View, t: Task): Promise<void> {
  const {paths: dirty} = await dirtyPaths(t.Worktree)
  if (dirty.length > 0) v.Warnings.push(`任务目录里有 ${dirty.length} 个文件没提交，这些改动不在下面的 diff 里，也不会被合并`)
  const files = await diff(t.Worktree, t.BaseCommit)
  v.Files = files.map(f => ({Path: f.path, Added: f.added, Deleted: f.deleted}))
  v.Added = files.reduce((n, f) => n + f.added, 0)
  v.Deleted = files.reduce((n, f) => n + f.deleted, 0)
  // Bytes that are not UTF-8 are lone surrogates here, which no page can show.
  const all = files.map(f => f.patch).join('').replace(/\p{Cs}/gu, '')
  v.DiffCut = Buffer.byteLength(all) > maxDiff
  v.Diff = cutBytes(all, maxDiff)
}
