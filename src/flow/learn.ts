import {existsSync} from 'node:fs'
import {join as path, posix} from 'node:path'
import {attempt, Fault, isKind, join, text} from '../errors.ts'
import {allows} from './gate.ts'
import {oneLine} from './history.ts'
import {cleanPath, matchAny} from './repo.ts'
import {escapes, isTestOrGenerated, rank, riskRank, risks, sizes, sorted} from './rules.ts'
import type {Doc, Store} from './store.ts'
import {NEVER, type Assessment, type Outcome, type Task} from './types.ts'
import {git, literal, splitZ} from './workspace.ts'

const RULE = 'rule'
const CLUE = 'clue'
/** How long the base branch is watched after a merge. */
const FOLLOW_MS = 14 * 24 * 3_600_000
const HOUR = 3_600_000
/** Days after which a rule that did nothing is worth a question. */
export const IDLE_DAYS = 90

const now = (): string => new Date().toISOString()

/**
 * A rule made of misjudged tasks. It can only raise an assessment or name files to look at, and it counts only after
 * the user has switched it on. Times are text, as they are stored.
 */
export interface Learned {
  Repo: string
  Why: string
  /** It applies when one of these matches the files or the request. */
  Paths: string[]
  Keywords: string[]
  /** At least this, '' for no say. */
  Risk: string
  Size: string
  /** What the evaluator must have looked at. */
  Files: string[]
  State: 'draft' | 'on' | 'off' // a draft waits for the user
  /** Of a draft, so that it is made only once. */
  Key?: string
  /** Tasks. */
  From: number[]
  /** If it had applied to the tasks so far. */
  Fixes: number
  Harms: number
  Hits: number
  LastHit: string
  At: string
  Decided: string
}

export const newLearned = (given: Partial<Learned> = {}): Learned => ({
  Repo: '', Why: '', Paths: [], Keywords: [], Risk: '', Size: '', Files: [], State: 'draft', From: [], Fixes: 0, Harms: 0, Hits: 0,
  LastHit: NEVER.toISOString(), At: NEVER.toISOString(), Decided: NEVER.toISOString(), ...given,
})

/** Lists that Go stored as null are empty ones here. */
const known = (l: Learned): Learned => ({...l, Paths: l.Paths ?? [], Keywords: l.Keywords ?? [], Files: l.Files ?? [], From: l.From ?? []})
const getRule = (s: Store, id: number): Learned => known(s.getDoc<Learned>(RULE, id))
const allRules = (s: Store): Doc<Learned>[] => s.listDocs<Learned>(RULE).map(d => ({ID: d.ID, Value: known(d.Value)}))

export function matches(l: Learned, request: string, paths: readonly string[]): boolean {
  const said = request.toLowerCase()
  return paths.some(p => allows(l.Paths, cleanPath(p))) || l.Keywords.some(k => said.includes(k.toLowerCase()))
}

/** What path.Match of Go accepts as a pattern. */
const PATTERN = /^(?:[^\\[]|\\.|\[\^?(?:(?:\\.|[^\\\]-])(?:-(?:\\.|[^\\\]-]))?)+\])*$/su

export function checkRule(l: Learned): void {
  const bad = (why: string) => new Fault(why, 'input')
  if (l.Why.trim() === '') throw bad('写一句为什么要这条规则')
  if (l.Paths.length + l.Keywords.length === 0) throw bad('至少写一个路径或关键词')
  if (l.Risk === '' && l.Size === '' && l.Files.length === 0) throw bad('至少选一样：风险、大小或必须检查的文件')
  if (!['', 'medium', 'high'].includes(l.Risk) || !['', 'M', 'L'].includes(l.Size)) throw bad('风险只能提到中或高，大小只能提到中或大')
  if ([...l.Paths, ...l.Files].some(escapes)) throw bad('路径要写成仓库里的相对路径')
  if (l.Keywords.some(k => k.trim() === '')) throw bad('有一个关键词是空的')
  const wrong = l.Paths.find(p => !PATTERN.test(p))
  if (wrong !== undefined) throw bad(`路径写法不对: ${wrong}`)
}

const filesOf = (a: Assessment): string[] => a.files.map(f => f.path)

/** Applies the rules to an assessment. The hits are those that matched. */
export function raise(rules: readonly Doc<Learned>[], request: string, given: Assessment): {assessment: Assessment; hits: Doc<Learned>[]} {
  const assessment = {...given}
  const hits = rules.filter(r => matches(r.Value, request, [...filesOf(given), ...given.allow]))
  for (const {Value: l} of hits) {
    if (rank(sizes, l.Size) > rank(sizes, assessment.size)) assessment.size = l.Size
    if (l.Risk !== '' && riskRank(l.Risk) > riskRank(assessment.risk)) assessment.risk = l.Risk
  }
  return {assessment, hits}
}

/** Lists files the rules name that a neither changes nor cites. */
export function overlooked(rules: readonly Doc<Learned>[], root: string, request: string, a: Assessment): string[] {
  const seen = new Set([...filesOf(a), ...a.evidence.map(e => e.path)].map(cleanPath))
  return rules
    .filter(r => matches(r.Value, request, [...filesOf(a), ...a.allow]))
    .flatMap(r => r.Value.Files)
    .filter(f => !seen.has(cleanPath(f)) && existsSync(path(root, f)))
    .map(f => `以前改这里时漏掉过 ${f}。打开看过再定：要改就列进 files，不用改就在 evidence 里写明理由`)
}

/** The rules of a repository that the user has switched on. */
export const rulesOf = (s: Store, repo: string): Doc<Learned>[] => allRules(s).filter(l => l.Value.Repo === repo && l.Value.State === 'on')

export function countHits(s: Store, hits: readonly Doc<Learned>[]): void {
  for (const h of hits) {
    let l: Learned
    try {
      l = getRule(s, h.ID) // the user may have changed it meanwhile
    } catch (e) {
      if (isKind(e, 'notFound')) continue
      throw e
    }
    s.putDoc(RULE, h.ID, {...l, Hits: l.Hits + 1, LastHit: now()})
  }
}

/** A finished task with what was predicted of it. */
export interface Judged {
  task: Task
  /** The one that was approved first. */
  first: Assessment
  out: Outcome
  /** The user said that a later commit repaired it. */
  wrong: boolean
}

const misjudged = ({out, wrong}: Judged): boolean =>
  wrong || rank(sizes, out.ActualSize) > rank(sizes, out.PredictedSize) || out.MissedFiles.length > 0 ||
  (out.ActualRisk !== '' && riskRank(out.ActualRisk) > riskRank(out.PredictedRisk))

/** The finished tasks that changed something, oldest first. */
export function judgedTasks(s: Store): Judged[] {
  const clues = s.listDocs<Clue>(CLUE)
  const found: Judged[] = []
  for (const task of s.listTasks().reverse()) {
    if (task.State !== 'DONE') continue
    try {
      const out = s.getOutcome(task.ID)
      if (out.ActualSize === '') continue
      const wrong = clues.some(c => c.Value.Task === task.ID && c.Value.State === 'wrong')
      const first = approvedFirst(s, task)
      if (first) found.push({task, first, out, wrong})
    } catch (e) {
      if (!isKind(e, 'notFound')) throw e
    }
  }
  return found
}

function approvedFirst(s: Store, t: Task): Assessment | undefined {
  for (let n = 1; n <= t.Version; n++) {
    try {
      const v = s.getVersion(t.ID, n)
      if (v.ApprovedDigest !== '') return v.Assessment
    } catch (e) {
      if (!isKind(e, 'notFound')) throw e
    }
  }
}

/** The directories of code files as patterns. A file at the top stands for itself. */
function dirsOf(files: readonly string[]): string[] {
  const code = files.filter(f => !isTestOrGenerated(f)).map(cleanPath)
  return sorted(new Set(code.map(p => (posix.dirname(p) === '.' ? p : `${posix.dirname(p)}/**`))))
}

/** Proposes rules for one repository: after one underestimated risk, and after two of the other mistakes. */
export function draftRules(repo: string, tasks: readonly Judged[]): Learned[] {
  const drafts: Learned[] = []
  const add = (given: Partial<Learned>, Key: string, From: number[]) => {
    const l = newLearned({...given, Repo: repo, Key, From})
    drafts.push({...l, ...replay(l, tasks)})
  }
  const bySize = new Map<string, {from: number[]; size: string}>() // the smallest size that would have been right
  const byFile = new Map<string, Map<string, number[]>>() // file, then the directory it was missed with
  for (const j of tasks) {
    const dirs = dirsOf(filesOf(j.first))
    if (dirs.length === 0) continue
    let risk = j.out.ActualRisk
    // It had to be repaired, so one step more than was thought.
    if (j.wrong) risk = risks[Math.max(riskRank(risk), Math.min(riskRank(j.first.risk) + 1, risks.length - 1))]!
    if (risk !== '' && riskRank(risk) > riskRank(j.first.risk)) {
      add({Paths: dirs, Risk: risk, Why: `${j.task.ID} 号任务在这里低估了风险`}, `risk|${dirs.join(',')}`, [j.task.ID])
    }
    for (const d of dirs) {
      if (rank(sizes, j.out.ActualSize) > rank(sizes, j.first.size)) {
        const t = bySize.get(d) ?? {from: [], size: j.out.ActualSize}
        t.from.push(j.task.ID)
        t.size = sizes[Math.min(rank(sizes, t.size), rank(sizes, j.out.ActualSize))]!
        bySize.set(d, t)
      }
      for (const f of j.out.MissedFiles.filter(f => !isTestOrGenerated(f))) {
        const at = byFile.get(f) ?? new Map<string, number[]>()
        at.set(d, [...(at.get(d) ?? []), j.task.ID])
        byFile.set(f, at)
      }
    }
  }
  for (const d of sorted(bySize.keys())) {
    const t = bySize.get(d)!
    if (t.from.length >= 2) add({Paths: [d], Size: t.size, Why: `这里的活有 ${t.from.length} 次比估计的大`}, `size|${d}`, t.from)
  }
  for (const f of sorted(byFile.keys())) {
    const at = byFile.get(f)!
    const most = Math.max(...[...at.values()].map(from => from.length))
    const d = sorted(at.keys()).find(k => at.get(k)!.length === most)!
    if (most >= 2) add({Paths: [d], Files: [f], Why: `改这里时有 ${most} 次漏掉了 ${f}`}, `file|${f}|${d}`, at.get(d)!)
  }
  return drafts
}

/**
 * Counts for how many of the tasks l would have corrected the first assessment, and for how many it would have raised
 * one that was right.
 */
export function replay(l: Learned, tasks: readonly Judged[]): {Fixes: number; Harms: number} {
  let Fixes = 0
  let Harms = 0
  for (const j of tasks) {
    if (!matches(l, j.task.Request, filesOf(j.first))) continue
    let fix = false
    let harm = false
    const count = (ok: boolean) => {
      if (ok) fix = true
      else harm = true
    }
    if (l.Risk !== '' && riskRank(j.first.risk) < riskRank(l.Risk)) count(j.wrong || riskRank(j.out.ActualRisk || 'low') >= riskRank(l.Risk))
    if (l.Size !== '' && rank(sizes, j.first.size) < rank(sizes, l.Size)) count(rank(sizes, j.out.ActualSize) >= rank(sizes, l.Size))
    for (const f of l.Files) {
      if (j.out.MissedFiles.includes(f)) fix = true
      else if (!filesOf(j.first).includes(f)) harm = true
    }
    if (fix) Fixes++
    else if (harm) Harms++
  }
  return {Fixes, Harms}
}

/** Drafts the rules that the finished tasks suggest. Without an await, so that two calls cannot draft the same one. */
export function learn(s: Store): void {
  const have = allRules(s)
  const repos = Map.groupBy(judgedTasks(s), j => j.task.Repo)
  for (const repo of sorted(repos.keys())) {
    for (const l of draftRules(repo, repos.get(repo)!)) {
      if (!have.some(h => h.Value.Repo === repo && h.Value.Key === l.Key)) s.putDoc(RULE, 0, {...l, At: now()})
    }
  }
}

/** Learns from finished tasks, once an hour. d.learnt is when it last did; NEVER makes the next call do it. */
export async function lookBack(d: {readonly store: Store; learnt: Date}, at: Date): Promise<void> {
  if (at.getTime() - d.learnt.getTime() < HOUR) return
  d.learnt = at
  const failed = join(await attempt(() => followMerged(d.store, at)), await attempt(() => learn(d.store)))
  if (failed) throw failed
}

/** What the user can say about a rule. */
export interface RuleInput {
  ID: number
  Repo: string
  Why: string
  Paths: string[]
  Keywords: string[]
  Risk: string
  Size: string
  Files: string[]
  On: boolean
}

/** Stores what the user says about a rule. q.Repo has to be the name that resolveRepo gives. */
export function saveRule(s: Store, q: RuleInput): {ID: number} {
  const before = q.ID === 0 ? newLearned({At: now()}) : getRule(s, q.ID)
  const l: Learned = {
    ...before, Repo: q.Repo, Why: oneLine(q.Why, 200), Paths: q.Paths, Keywords: q.Keywords, Risk: q.Risk, Size: q.Size, Files: q.Files,
    State: q.On ? 'on' : 'off', Decided: now(),
  }
  checkRule(l)
  return {ID: s.putDoc(RULE, q.ID, {...l, ...replay(l, judgedTasks(s).filter(j => j.task.Repo === q.Repo))})}
}

export function deleteRule(s: Store, id: number): void {
  if (getRule(s, id).Key) throw new Fault('程序起草的规则只能停用，删了还会再起草一次', 'input')
  s.deleteDoc(RULE, id)
}

/** What the page shows: all rules, and the clues that the user has not judged. */
export const rulesPage = (s: Store): {Rules: Doc<Learned>[]; Clues: Doc<Clue>[]; IdleDays: number} => ({
  Rules: allRules(s), Clues: s.listDocs<Clue>(CLUE).filter(c => c.Value.State === 'open'), IdleDays: IDLE_DAYS,
})

/** A commit on the base branch that seems to repair what a task merged. Only the user can tell whether it does. */
export interface Clue {
  Task: number
  Title: string
  Repo: string
  Commit: string
  Subject: string
  Reason: string
  At: string
  State: 'open' | 'wrong' | 'fine' // wrong: the user agrees
}

const FIX = /\b(?:fix|hotfix|bugfix)|修复|修正|修一?下|回滚/i

/** Looks for commits that undo or repair what tasks merged in the last days. */
export async function followMerged(s: Store, at: Date): Promise<void> {
  for (const t of s.listTasks()) {
    if (t.State !== 'DONE' || t.MergedCommit === '' || at.getTime() - t.UpdatedAt.getTime() > FOLLOW_MS) continue
    let found: Found[]
    try {
      found = await repairs(t)
    } catch (e) {
      console.error(`[flow] 任务 ${t.ID} 合并之后的提交看不了: ${text(e)}`) // the branch may be gone or rewritten
      continue
    }
    const have = s.listDocs<Clue>(CLUE) // now, because another call may have stored some while git ran
    for (const c of found) {
      if (have.some(h => h.Value.Task === t.ID && h.Value.Commit === c.Commit)) continue
      s.putDoc(CLUE, 0, {...c, Task: t.ID, Title: t.Title, Repo: t.Repo, State: 'open'} satisfies Clue)
    }
  }
}

type Found = Pick<Clue, 'Commit' | 'Subject' | 'Reason' | 'At'>

/** The commits after the merge of t that revert it, or that call themselves a fix and change its lines. */
async function repairs(t: Task): Promise<Found[]> {
  const own = new Set((await git(t.RepoPath, 'rev-list', `${t.MergedCommit}^1..${t.MergedCommit}`)).split('\n').filter(c => c !== ''))
  const files = splitZ(await git(t.RepoPath, 'diff', '--name-only', '-z', `${t.MergedCommit}^1`, t.MergedCommit))
  const later = await git(t.RepoPath, 'log', '--no-merges', '-n', '200', '--format=%H%x1f%ct%x1f%s%x1f%b%x1e',
    `${t.MergedCommit}..refs/heads/${t.BaseBranch}`, '--', ...literal(files))
  const clues: Found[] = []
  for (const entry of later.split('\x1e')) {
    const f = entry.trim().split('\x1f')
    if (f.length !== 4) continue
    const [Commit, seconds, Subject, body] = f as [string, string, string, string]
    let Reason = ''
    if ([...own].some(sha => body.includes(`This reverts commit ${sha}`))) Reason = '它撤销了这个任务的提交'
    else if (FIX.test(Subject)) {
      const file = await rewrites(t.RepoPath, Commit, own)
      if (file !== '') Reason = `它改了这个任务写的代码: ${file}`
    }
    if (Reason !== '') clues.push({Commit, Subject, Reason, At: new Date(Number(seconds) * 1000).toISOString()})
  }
  return clues
}

/** A file in which commit removes or replaces lines that one of own wrote, '' if there is none. */
async function rewrites(repo: string, commit: string, own: ReadonlySet<string>): Promise<string> {
  const parent = `${commit}^`
  for (const f of splitZ(await git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=MD', '-z', parent, commit))) {
    const patch = await git(repo, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', parent, commit, '--', ...literal([f]))
    const ranges: string[] = []
    for (const [, line, count = '1'] of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)) if (count !== '0') ranges.push('-L', `${line},+${count}`)
    if (ranges.length === 0) continue // only new lines
    const blame = await git(repo, 'blame', '-l', '-s', ...ranges, parent, '--', f)
    if (blame.split('\n').some(l => own.has(l.split(' ', 1)[0]!))) return f
  }
  return ''
}

export function decideClue(s: Store, id: number, wrong: boolean): void {
  s.putDoc(CLUE, id, {...s.getDoc<Clue>(CLUE, id), State: wrong ? 'wrong' : 'fine'})
  learn(s)
}

/** Says how the assessments of similar tasks turned out: same repository, type and one directory. */
export function calibration(s: Store, t: Task, a: Assessment): string {
  const dirs = dirsOf(filesOf(a))
  const alike = judgedTasks(s).filter(j =>
    j.task.Repo === t.Repo && j.first.type === a.type && filesOf(j.first).some(f => matchAny(dirs, cleanPath(f))))
  if (alike.length < 5) return `同类任务只做过 ${alike.length} 个，样本不足，看不出估得准不准。`
  return `同类任务做过 ${alike.length} 个，其中 ${alike.filter(misjudged).length} 个估错过大小、风险或要改的文件。`
}

/** The numbers that tell whether the flow gets better. */
export interface Stats {
  Merged: number
  /** Finished without rework. */
  FirstTry: number
  Rework: number
  Judged: number
  Wrong: number
  /** Of a merged task, among those whose cost is known. */
  Cost: number
  CostOf: number
  /** Within the days after the merge, as confirmed by the user. */
  Repaired: number
}

export function stats(s: Store): Stats {
  const tasks = judgedTasks(s)
  const mean = (all: number[]) => (all.length > 0 ? all.reduce((a, b) => a + b, 0) / all.length : 0)
  const costs = tasks
    .map(j => s.listSteps(j.task.ID).filter(x => x.Engine !== ''))
    .filter(steps => steps.every(x => x.CostKnown))
    .map(steps => steps.reduce((sum, x) => sum + x.CostUSD, 0))
  return {
    Merged: tasks.length, FirstTry: tasks.filter(j => j.out.Rework === 0).length, Rework: mean(tasks.map(j => j.out.Rework)),
    Judged: tasks.length, Wrong: tasks.filter(misjudged).length, Cost: mean(costs), CostOf: costs.length, Repaired: tasks.filter(j => j.wrong).length,
  }
}
