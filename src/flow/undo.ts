import {attempt, Fault, isKind, text, wrap} from '../errors.ts'
import {sleep} from '../sync.ts'
import type {Routes} from './api.ts'
import type {Daemon} from './daemon.ts'
import {lastPart} from './engine.ts'
import {runCommands} from './gate.ts'
import {git, gitLine} from './repo.ts'
import type {Task} from './types.ts'
import {revertLocal} from './workspace.ts'

/** What became of taking back the merge of a task. */
export interface Undo { State: 'running' | 'done' | 'failed'; Commit: string; Problem: string }

const UNDO = (id: number): string => `undo/${id}`

export function undoOf(d: Daemon, id: number): Undo | null {
  const u = d.store.pref<Undo>(UNDO(id))
  if (u?.State === 'running' && !d.runner.working(id)) return {...u, State: 'failed', Problem: '做到一半工作站停了。再点一次：撤好了就会告诉你，没撤完就接着撤。'}
  return u ?? null
}

/** Throws unless the base branch still has the merge that t.MergedCommit names. */
async function check(t: Task): Promise<void> {
  if (t.State !== 'DONE' || t.MergedCommit === '') throw new Fault('这个任务没有合到本地，没有可以撤销的', 'notWaiting')
  const [, , second] = (await gitLine(t.RepoPath, 'rev-list', '--parents', '-n', '1', t.MergedCommit, '--')).split(' ')
  if (second !== t.CheckedCommit) throw new Fault('找不到当时那次合并的提交，要自己用 git revert', 'notWaiting')
  const gone = await attempt(() => git(t.RepoPath, 'merge-base', '--is-ancestor', t.MergedCommit, `refs/heads/${t.BaseBranch}`))
  if (gone !== undefined) throw new Fault(`${t.BaseBranch} 上已经没有那次合并了`, 'notWaiting')
}

/** The commit that took the merge back before the daemon died without storing it, '' if there is none. */
const reverted = (t: Task): Promise<string> =>
  gitLine(t.RepoPath, 'log', '-1', '--format=%H', '-F', `--grep=This reverts commit ${t.MergedCommit}`, `${t.MergedCommit}..refs/heads/${t.BaseBranch}`, '--')

/** Takes the merge of a task back with a new commit, in the background. Only the user may ask for it. */
async function undo(d: Daemon, id: number): Promise<void> {
  const t = d.store.getTask(id)
  // The page shows the task as done a moment before its last step has ended.
  for (let i = 0; i < 200 && undoOf(d, id)?.State !== 'running' && d.runner.working(id) && !d.signal.aborted; i++) await sleep(50, d.signal)
  const before = undoOf(d, id)
  if (before?.State === 'running' || d.runner.working(id)) throw new Fault('正在撤销', 'notWaiting')
  if (before?.State === 'done') throw new Fault('已经撤销过了', 'notWaiting')
  const done = d.runner.busy(id) // in the same turn as the check above
  try {
    await check(t)
    const p = await d.runner.project(t.Repo)
    const cut = d.store.pref<Undo>(UNDO(id))?.State === 'running'
    d.store.setPref(UNDO(id), {State: 'running', Commit: '', Problem: ''} satisfies Undo)
    d.work.go(async () => {
      let end: Undo
      try {
        const Commit = (cut && await reverted(t)) || await revertLocal(d.signal, t.RepoPath, t.BaseBranch, t.MergedCommit, async dir => {
          const ran = await runCommands(d.signal, dir, p)
          if (!ran.ok) throw new Fault(`撤掉以后测试没有全部通过，后来的改动可能要用到它\n${lastPart(ran.output)}`)
        })
        end = {State: 'done', Commit, Problem: ''}
      } catch (e) {
        end = {State: 'failed', Commit: '', Problem: isKind(e, 'cancelled') ? '工作站停了，基线没有动。再点一次就行。' : text(wrap('没有撤销，基线没有动', e))}
      }
      const lost = await attempt(() => d.store.setPref(UNDO(id), end))
      done()
      if (lost !== undefined) console.error(`[flow] 撤销的结果没记下: ${text(lost)}`)
      if (lost !== undefined || d.signal.aborted) return
      const Title = end.State === 'done' ? `撤销了：${t.Title}` : `没能撤销：${t.Title}`
      d.put({Key: `care|undo|${id}|${Date.now()}`, Kind: 'care', Title, Link: '', TaskID: id,
        Body: end.Problem || `${t.BaseBranch} 上多了一个撤销的提交 ${end.Commit.slice(0, 8)}，原来的历史没有动，还没有推送。`})
      await d.tell(id, `任务 #${id} 的合并${end.State === 'done' ? '撤销了' : '没能撤销'}`)
    })
  } catch (e) {
    done()
    throw e
  }
}

export const undoRoutes = (d: Daemon): Routes => ({'POST /ui/tasks/{id}/undo': q => undo(d, q.id)})
