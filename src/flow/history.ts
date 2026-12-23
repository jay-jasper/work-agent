import {isKind, text, wrap} from '../errors.ts'
import {isLocked} from './gate.ts'
import {applyHardRules, sizeOf, type FileStat} from './rules.ts'
import type {Runner} from './runner.ts'
import {newStep, type Outcome, type Step, type Task, type Version} from './types.ts'
import {diffStat, git} from './workspace.ts'

/** The roles of steps that no engine ran. They are the task's history, which outcomes and later prompts are made of. */
export const ROLE = {
  override: 'override', // the user changed a judgment
  reject: 'reject', // the user sent the result back
  rework: 'rework',
  conflict: 'conflict', // files the worker had to resolve in UPDATING_BASE
  scope: 'scope', // the gate found that the changes outgrew the version
  scopeRequest: 'scope_request', // the worker asked for more
  gate: 'gate',
} as const

/** Joins the lines of s and cuts it after max characters. */
export function oneLine(s: string, max: number): string {
  const line = [...s.split(/\s+/u).filter(w => w !== '').join(' ')]
  return line.length > max ? `${line.slice(0, max).join('')}…` : line.join('')
}

/** Stores steps in the task's history. */
export function record(r: Runner, steps: readonly Step[]): void {
  for (const s of steps) {
    try {
      r.store.addStep(s)
    } catch (e) {
      throw wrap('保存步骤失败', e)
    }
  }
}

/** A step that no engine ran. */
export function noteOf(t: Task, role: string, output: string, problem: string): Step {
  const now = new Date()
  return newStep({
    TaskID: t.ID, Version: t.Version, Round: t.Rework, State: t.State, Role: role, Output: output, Error: problem, StartedAt: now, EndedAt: now,
  })
}

export const note = (r: Runner, t: Task, role: string, output: string, problem: string): void => record(r, [noteOf(t, role, output, problem)])

/** The texts of the task's steps with the given roles, oldest first. */
export const history = (r: Runner, id: number, ...roles: string[]): string[] =>
  r.store.listSteps(id).filter(s => roles.includes(s.Role)).map(s => s.Output)

/** The commit up to tip that merged head, or tip if there is none. */
export async function mergeOf(repo: string, head: string, tip: string): Promise<string> {
  let out = ''
  try {
    out = await git(repo, 'rev-list', '--merges', '--parents', `${head}..${tip}`)
  } catch {
    return tip
  }
  for (const line of out.split('\n')) { // "<commit> <parent> <parent>"
    const [commit = '', ...parents] = line.split(' ')
    if (parents.includes(head)) return commit
  }
  return tip
}

export async function saveOutcome(r: Runner, t: Task): Promise<void> {
  r.store.saveOutcome(await outcome(r, t))
}

/** Compares what was predicted with what the task became. */
export async function outcome(r: Runner, t: Task): Promise<Outcome> {
  const o: Outcome = {
    TaskID: t.ID, PredictedSize: '', ActualSize: '', PredictedRisk: '', ActualRisk: '', MissedFiles: [], UserOverrides: [], ReworkReasons: [],
    Rework: 0, MergedCommit: t.MergedCommit,
  }
  for (const s of r.store.listSteps(t.ID)) {
    const said = oneLine(s.Output, 300)
    if (s.Role === ROLE.override) o.UserOverrides.push(said)
    else if (s.Role === ROLE.rework) o.ReworkReasons.push(said)
    else if (s.Role === ROLE.reject) o.ReworkReasons.push(`用户退回: ${said}`)
    else if (s.Role === ROLE.conflict) o.ReworkReasons.push(`更新基线有冲突: ${said}`)
  }
  o.Rework = o.ReworkReasons.length // Task.Rework starts again when the user steps in

  // The first approved version is the prediction; later ones already know the real changes.
  let predicted: Version | undefined
  let latest: Version | undefined
  for (let n = 1; n <= t.Version; n++) {
    try {
      latest = r.store.getVersion(t.ID, n)
    } catch (e) {
      if (isKind(e, 'notFound')) continue
      throw e
    }
    if (!predicted?.ApprovedDigest) predicted = latest
  }
  if (!predicted || !latest) return o
  const a = predicted.Assessment
  o.PredictedSize = a.size
  o.PredictedRisk = a.risk
  let files: FileStat[] = []
  try {
    files = await diffStat(t.Worktree, t.BaseCommit)
  } catch (e) {
    console.error(`[flow] 任务 ${t.ID} 的实际改动读不到: ${text(e)}`)
  }
  const locked = latest.LockedTests
  const paths = files.map(f => f.path).filter(p => !isLocked(locked, p))
  o.MissedFiles = paths.filter(p => !a.files.some(c => c.path === p))
  if (paths.length > 0 || (files.length > 0 && t.State === 'DONE')) {
    o.ActualSize = sizeOf(files)
    o.ActualRisk = applyHardRules(await r.project(t.Repo), t.Request, paths, a.risk).risk
  }
  return o
}
