import {attempt, Fault, isKind, text, wrap} from '../errors.ts'
import type {Daemon} from './daemon.ts'
import {wakeJobs} from './jobs.ts'
import {clockOf, limitFrom, limitOf} from './quota.ts'
import {git} from './repo.ts'
import {needsYou} from './runner.ts'
import {isFinal, isWaiting, type Task} from './types.ts'

// A task that is held keeps its state, but nothing works on it for now. It goes on by itself.

/** Why a task is held, and until when. */
export interface Hold {
  /** Milliseconds of the time to go on; 0 while it waits for After. */
  At: number
  /** The task that has to be done first, 0 for none. */
  After: number
  Why: string
  Kind: 'quota' | 'passing' | 'timeout' | 'after'
  /** How often it was held for this in a row. */
  Tries: number
  /** How often it was held for anything but quota since a step succeeded. */
  All?: number
  /** The task goes on. The record stays until a step succeeds, for its count. */
  Off?: boolean
}

const MINUTE = 60_000
/** The pauses before each new try, in ms. After the last one the user is asked. */
export const pauses = {passing: [MINUTE, 5 * MINUTE, 15 * MINUTE], timeout: [MINUTE]}
const maxAll = 8
const quotaTries = 12 // half an hour apart, so a little longer than the five hours of a session limit

/** How work goes on by itself after a session failed, or undefined if only the user can help. */
export function nextTry(failed: unknown, before: Pick<Hold, 'Kind' | 'Tries' | 'All'> | undefined, now: number): Hold | undefined {
  const kind = (['quota', 'passing', 'timeout'] as const).find(k => isKind(failed, k))
  if (kind === undefined) return undefined
  const tries = before?.Kind === kind ? before.Tries : 0
  const All = (before?.All ?? 0) + (kind === 'quota' ? 0 : 1)
  const hold = (At: number, why: string): Hold => ({At, After: 0, Kind: kind, Tries: tries + 1, All, Why: `${why}，${clockOf(At, now)} 自动接着做。\n${text(failed)}`})
  if (kind !== 'quota') {
    const pause = pauses[kind][tries]
    return pause === undefined || All > maxAll ? undefined : hold(now + pause, kind === 'timeout' ? '超时了' : '连不上，或者对方太忙')
  }
  const l = limitOf(failed)?.limit ?? limitFrom(text(failed), now)
  if (!l.Guess) return hold(l.Until, '额度用完了')
  return tries < quotaTries ? hold(l.Until, '额度用完了，不知道什么时候恢复，先隔一会儿试一次') : undefined
}

/** Goes on with the held tasks whose time has come. */
export async function goOn(d: Daemon, now: Date): Promise<void> {
  if (d.respawn !== undefined) return // the next daemon does it
  for (const t of d.store.listTasks()) {
    if (isWaiting(t.State) || isFinal(t.State) || d.runner.working(t.ID)) continue
    const h = d.runner.held(t.ID)
    if (!h) continue
    if (t.CancelRequested) d.runner.launch(d.signal, t.ID, true)
    else if (h.After !== 0) await follow(d, t, h)
    else if (now.getTime() >= h.At) d.runner.launch(d.signal, t.ID, true)
  }
}

/** Starts t if the task before it is done, on top of what that one brought. */
async function follow(d: Daemon, t: Task, h: Hold): Promise<void> {
  const after = h.After
  const before = d.store.getTask(after)
  const {State} = before
  if (State === 'DONE') {
    if (before.MR !== '' && !(await landed(before))) {
      if (h.Tries > 0) return // it was told
      const Why = `${after} 号任务推送出去了，但还没进本地的 ${before.BaseBranch}。合并并拉下来以后会自动开始；用压缩提交合并的认不出来，要自己点“现在就做”。`
      d.store.setPref(`hold/${t.ID}`, {...h, Tries: 1, Why} satisfies Hold)
      d.put({Key: `care|after|${t.ID}`, Kind: 'care', Title: `${t.ID} 号任务在等 ${after} 号合并`, Body: Why, Link: '', TaskID: t.ID})
      return d.tell(t.ID, `${t.ID} 号任务在等 ${after} 号合并`)
    }
    const failed = await rebased(d, t)
    if (failed === undefined) return d.runner.launch(d.signal, t.ID, true)
    needsYou(t, `${after} 号任务做完了，但这个任务没能从最新的代码开始: ${text(failed)}`)
  } else if (State === 'CANCELLED') needsYou(t, `要先做完的 ${after} 号任务取消了。这个还要做就点“重试”，不要了就点“不做了”。`)
  else return
  d.store.save(t)
  d.runner.release(t.ID)
  d.work.go(async () => { // not awaited: it may call for the next tick, which waits for this one
    const quiet = await attempt(() => d.waiting(t))
    if (quiet !== undefined) console.error(`[flow] 任务 ${t.ID} 的提醒出错: ${text(quiet)}`)
  })
}

/** Reports whether the local base branch has what a pushed task made. */
const landed = async (t: Task): Promise<boolean> =>
  (await attempt(() => git(t.RepoPath, 'merge-base', '--is-ancestor', t.CheckedCommit, `refs/heads/${t.BaseBranch}`))) === undefined

/** Has t begin with the newest code. Nothing else can start it meanwhile. */
async function rebased(d: Daemon, t: Task): Promise<unknown> {
  const done = d.runner.busy(t.ID)
  const failed = await attempt(() => d.runner.rebase(t))
  done()
  return failed
}

/** Goes on with a held task now, because the user says so. */
export async function goNow(d: Daemon, id: number): Promise<void> {
  const h = d.runner.held(id)
  if (!h || d.runner.working(id)) throw new Fault('这个任务没有在等', 'notWaiting')
  if (h.After !== 0) {
    const failed = await rebased(d, d.store.getTask(id))
    if (failed !== undefined) throw wrap('没能从最新的代码开始', failed)
    d.runner.release(id)
  }
  if (h.Kind === 'quota') for (const name of Object.keys(d.runner.engines)) d.runner.quotas.clear(name)
  d.runner.launch(d.signal, id, true)
}

/** Has what waits for quota try again at the next tick, because the user bought some or chose another engine. */
export function wake(d: Daemon): void {
  wakeJobs(d)
  for (const {ID} of d.store.listTasks()) {
    const h = d.runner.held(ID)
    if (h?.Kind === 'quota') d.store.setPref(`hold/${ID}`, {...h, At: 0} satisfies Hold)
  }
}
