import type {Status} from './api.ts'
import {oneLine} from './history.ts'
import {modes, words, type CriterionView, type PartView, type View} from './page.ts'
import {partPaths} from './parts.ts'
import {sorted} from './rules.ts'
import type {Assessment, Criterion, FileChange, Mode, Objection, Question, State, Step, Task} from './types.ts'

// An OSC or similar string counts only if it ends on its line, so that nothing can swallow the text behind it.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b\n]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu

/** Makes text of agents and repositories safe for a terminal. Newlines and tabs stay. */
export const plain = (s: string): string => s.replace(ESCAPES, '').replace(UNSEEN, '')

/** Collects text for the terminal. */
export class Printer {
  text = ''

  /**
   * A template tag. Strings put into it are made plain, and their further lines indented so that they cannot pose as
   * other parts of the text.
   */
  f(parts: TemplateStringsArray, ...args: (string | number)[]): void {
    this.text += parts.reduce((all, part, i) => {
      const a = args[i - 1]!
      return all + (typeof a === 'string' ? plain(a).replaceAll('\n', '\n    ') : String(a)) + part
    })
  }

  /** Prints a title and its items, or nothing without items. */
  list(title: string, items: readonly string[]): void {
    if (items.length === 0) return
    this.f`${title}:\n`
    for (const s of items) this.f`  - ${s}\n`
  }

  assessment(a: Assessment, mode: Mode, hits: readonly string[], disputes: readonly Objection[], criteria: readonly CriterionView[]): void {
    this.f`类型 ${zh(a.type)}，大小 ${zh(a.size)}，风险 ${zh(a.risk)}\n`
    this.f`派法：${modes[mode] ?? mode}\n`
    this.list('命中的风险规则', hits)
    this.list('完成标准', criteria.map(criterionText))
    this.list('问题', a.questions.map(questionText))
    this.list('分歧（大小和风险按较高的算）', disputes.map(objectionText))
    this.list('会改的文件', a.files.map(fileText))
    this.list('也可以改', a.allow)
    this.list('禁止改', a.deny)
    this.list('不做的事', a.out_of_scope)
    this.list('拆分方案', a.split_plan)
  }

  /** Prints what agents left for the user. */
  requests(t: Task): void {
    if (t.CancelRequested) this.f`有 agent 或终端命令请求取消这个任务。它不会自己生效：正在进行的任务做完当前这一步后停下，等你确认。\n`
    if (t.Stalled) {
      this.f`任务停住了：状态是“${zh(t.State)}”，但 daemon 没有在做它，多半是之前没能保存状态。运行 work-agent flow stop，再运行任意 flow 命令，它会从这一步继续。\n`
    }
    if (t.Held) this.f`先放着：${t.Held}\n`
    if (t.Draft !== '') this.f`agent 留下的意见草稿（不是用户写的，只有用户在页面上确认才算数）：\n    ${t.Draft}\n`
  }

  /** Prints what agents, repositories and the user's rules say about a task. */
  details(s: Status): void {
    this.f`标题：${s.Task.Title}\n`
    if (s.Task.Reason !== '') this.f`说明：${s.Task.Reason}\n`
    if (s.Assessment) this.assessment(s.Assessment, s.Mode, s.RuleHits, s.Disputes, s.Assessment.criteria.map(unjudged))
    this.list('最近的错误', s.Errors)
    this.requests(s.Task)
    if (s.Report !== '') this.f`\n调研报告：\n    ${s.Report}\n`
  }
}

export const zh = (s: string): string => words[s] || s || '—'

const unjudged = (c: Criterion): CriterionView => ({...c, Verdict: '', Evidence: ''})

const objectionText = (o: Objection): string =>
  `${zh(o.field)}${o.blocking ? '' : '（仅提醒）'}：${o.claim}${o.suggest === '' ? '' : `（建议：${zh(o.suggest)}）`}`

const criterionText = (c: CriterionView): string =>
  [(c.Verdict === '' ? '' : `${c.Verdict}：`) + c.text,
    ...([['依据', c.Evidence], ['测试', c.test], ['人工检查', c.manual_check]] as const).filter(p => p[1] !== '').map(p => `${p[0]}：${p[1]}`)].join('\n')

const questionText = (q: Question): string => q.text + (q.default.trim() === '' ? '（没有默认答案）' : `（默认：${q.default}）`)
const fileText = (f: FileChange): string => (f.new ? `${f.path}（新建）` : f.path)
const partText = (p: PartView): string => `${p.title}（${partPaths(p).join('，')}）${p.first ? '，先做' : ''}${p.Done ? '，已合进任务分支' : ''}`

/** The approval page as text. Unlike the page it has no diff. */
export function cardText(v: View): string {
  const p = new Printer()
  const {Task: t, Version: ver} = v
  p.f`任务 #${t.ID}  ${t.Title}\n${t.RepoTitle || t.Repo}，${zh(t.State)}\n`
  p.f`需求：${t.Request}\n`
  if (t.Reason !== '') p.f`注意：${t.Reason}\n`
  for (const w of v.Warnings) p.f`注意：${w}\n`
  if (ver.N > 0) {
    p.f`\n【评估】\n`
    const criteria = v.Merge ? v.Criteria : v.Criteria.map(c => ({...c, Verdict: ''})) // nothing was judged yet
    p.assessment(ver.Assessment, ver.Mode, ver.RuleHits, ver.Disputes, criteria)
    ver.Rounds.forEach((round, i) => p.list(`第 ${i + 1} 轮纠错`, round.map(objectionText)))
    p.list('验收测试文件', sorted(Object.keys(ver.LockedTests)))
    p.list('撤掉的验收测试（按你的意见重新核对，写错了）', ver.Replaced.map(r => `${r.file}：${r.why}`))
    if (ver.TestNote !== '') p.f`测试说明：${ver.TestNote}\n`
    p.list('评估的依据', ver.Assessment.evidence.map(e => `${e.path}:${e.line} ${e.note}`))
  }
  p.list('拆成几份同时做', v.Parts.map(partText))
  if (v.Merge) printResult(p, v)
  p.f`\n`
  p.requests(t)
  return p.text
}

/** Prints what the merge card has in addition. */
function printResult(p: Printer, v: View): void {
  const {Task: t, Outcome: o} = v
  p.f`\n【结果】合并到 ${t.BaseBranch}\n`
  if (v.Decisions.length === 0) p.f`agent 没有报告自己做的决定\n`
  p.list('agent 自己做的决定', v.Decisions)
  p.list('审查的提醒', v.Reminders.map(f => `${f.file}:${f.line} ${f.problem} ${f.input}`))
  p.f`大小：预计 ${zh(o.PredictedSize)}，实际 ${zh(o.ActualSize)}；风险：预计 ${zh(o.PredictedRisk)}，实际 ${zh(o.ActualRisk)}；返工 ${o.Rework} 次\n`
  if (v.Gate) p.f`跑测试：${v.Gate.Error || '通过'}\n`
  if (v.Gone) return // a warning says so
  p.list('没预计到的文件', o.MissedFiles)
  p.list(`改动 ${v.Files.length} 个文件，+${v.Added} −${v.Deleted}（包括测试）`, v.Files.map(f => `${f.Path} +${f.Added} −${f.Deleted}`))
  p.f`看完整的 diff：git -C '${t.Worktree}' diff ${t.BaseCommit}...${t.Branch}\n`
}

/** Says what the user can do when the browser shows nothing. */
export function fallback(id: number, s: State): string {
  if (s === 'AWAITING_APPROVAL') return `如果没有出现页面，由用户本人在自己的终端运行 work-agent flow approve ${id}。`
  if (s === 'AWAITING_MERGE') return `如果没有出现页面，由用户本人在自己的终端运行 work-agent flow merge ${id}。`
  return `如果没有出现页面，由用户本人在自己的终端运行 work-agent flow status ${id} 看原因；重试只能在页面上点。`
}

/** Describes a task to the user. */
export function statusText(s: Status): string {
  const p = new Printer()
  const t = s.Task
  p.f`任务 #${t.ID}（${t.RepoTitle || t.Repo}）：${zh(t.State)}\n`
  if (s.Todo !== '') p.f`${s.Todo}：work-agent flow open ${t.ID} 打开页面\n`
  p.details(s)
  return p.text
}

/** Has a line for each task. */
export function listText(tasks: readonly Task[]): string {
  const p = new Printer()
  for (const t of tasks) p.f`#${t.ID}  ${zh(t.State) + (t.Stalled ? '（停住了，见 flow status）' : t.Held ? '（先放着，见 flow status）' : '')}  ${t.RepoTitle || t.Repo}  ${oneLine(t.Title, 80)}\n`
  return p.text
}

/** Has a line for each step. The numbers are those of Client.logStep. */
export function logText(steps: readonly Step[]): string {
  const p = new Printer()
  steps.forEach((s, i) => {
    p.f`${i + 1}  ${headOf(s)}`
    if (s.Error !== '') p.f`  出错：${oneLine(plain(s.Error), 200)}`
    p.f`\n`
  })
  return p.text
}

/** One step with its output. */
export const stepText = (s: Step): string =>
  `${plain(headOf(s))}\n${s.Error === '' ? '' : `出错：${plain(s.Error)}\n`}\n${plain(s.Output)}\n`

const two = (n: number): string => String(n).padStart(2, '0')

function headOf(s: Step): string {
  const d = s.StartedAt
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}` +
    `  ${zh(s.State)}（${zh(s.Role)}）` +
    (s.Engine === '' ? '' : `  ${s.Engine}`) +
    `  版本 ${s.Version} 轮次 ${s.Round}  用时 ${lasted(s.EndedAt.getTime() - d.getTime())}` + (s.CostKnown ? `  ${s.CostUSD.toFixed(2)} 美元` : '')
}

/** A duration to a tenth of a second, such as 1h2m3.4s. */
function lasted(ms: number): string {
  const tenths = Math.round(ms / 100)
  if (tenths > 0 && tenths < 10) return `${tenths * 100}ms`
  const h = Math.floor(tenths / 36000)
  const m = Math.floor(tenths / 600) % 60
  return `${h > 0 ? `${h}h` : ''}${h > 0 || m > 0 ? `${m}m` : ''}${(tenths % 600) / 10}s`
}
