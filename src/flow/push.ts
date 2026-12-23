import type {ProjectConfig} from '../config.ts'
import {attempt, Fault, text} from '../errors.ts'
import {runGroup} from '../proc.ts'
import {timedOut, within} from '../sync.ts'
import {lastPart} from './engine.ts'
import {note, oneLine, saveOutcome} from './history.ts'
import {pullRequest} from './github.ts'
import {parseRemote} from './gitlab.ts'
import {stopLeaks} from './leaks.ts'
import {gitConfig, gitEnv, gitLine} from './repo.ts'
import type {Runner} from './runner.ts'
import type {Task, Version} from './types.ts'
import {branchCommit} from './workspace.ts'

/** Milliseconds. Tests shorten it. */
export const pushTimeout = {ms: 3 * 60_000}

/** A git command that talks to a remote and failed. out is all it wrote. */
export class RemoteFault extends Fault {
  out = ''
}

/**
 * Sends the task branch to the remote and asks GitLab or GitHub for a merge request. It never forces. The task is done only when
 * the branch has arrived.
 */
export async function push(signal: AbortSignal, r: Runner, t: Task, v: Version, p: ProjectConfig): Promise<void> {
  const head = await branchCommit(t.RepoPath, t.Branch)
  if (head !== t.CheckedCommit) {
    t.State = 'GATING'
    t.Reason = '任务分支上有没检查过的新提交，所以先重新检查，没有推送。请再决定一次。'
    return
  }
  const remote = p.remote || 'origin'
  if (await stopLeaks(r, t, head, remote)) return
  const fixes = r.store.pref<number>(`fix/${t.ID}`)
  const first = fixes === undefined ? undefined : r.store.getTask(fixes) // its merge request is there already
  const options = [
    'merge_request.create', `merge_request.target=${p.mr_target || t.BaseBranch}`,
    `merge_request.title=${oneLine(v.Assessment.title || t.Title, 200)}`,
  ]
  const send = async (given: string[]): Promise<{out: string; e?: RemoteFault}> => {
    try {
      return {out: await pushBranch(signal, t.RepoPath, remote, head, (first ?? t).Branch, given)}
    } catch (e) {
      if (e instanceof RemoteFault) return {out: e.out, e}
      throw e
    }
  }
  let asked = !first
  let sent = await send(first ? [] : options)
  if (sent.e && sent.out.includes('does not support push options')) {
    asked = false
    sent = await send([])
  }
  note(r, t, 'push', sent.out, sent.e ? text(sent.e) : '')
  if (sent.e) {
    if (signal.aborted) throw new Fault('已取消', 'cancelled', signal.reason)
    t.State = 'AWAITING_MERGE'
    t.Reason = `没有推上去，任务还没完成。\n${text(sent.e)}`
    return
  }
  if (first) {
    t.MR = first.MR
    t.State = 'DONE'
    return saveOutcome(r, t)
  }
  const {url, made} = mergeRequestURL(sent.out, asked)
  t.MR = url || `${remote}/${t.Branch}`
  t.State = 'DONE'
  if (!made) {
    const hub = await onGitHub(t.RepoPath, remote)
    const failed = await attempt(async () => {
      if (hub === undefined) throw new Fault('GitLab 没有建合并请求')
      t.MR = await pullRequest(signal, t.RepoPath, {path: hub, branch: t.Branch, base: p.mr_target || t.BaseBranch, title: oneLine(v.Assessment.title || t.Title, 200)})
    })
    if (failed !== undefined) t.Reason = `分支推上去了，但${hub === undefined ? ' GitLab 没有建合并请求' : `没能在 GitHub 上建合并请求（${text(failed)}）`}，要自己建：${t.MR}`
  }
  await saveOutcome(r, t)
}

/** The owner and name of the repository if remote is on GitHub. */
async function onGitHub(repo: string, remote: string): Promise<string | undefined> {
  let url: string
  try {
    url = await gitLine(repo, 'remote', 'get-url', '--push', remote)
  } catch {
    return undefined
  }
  const at = parseRemote(url)
  return at?.host === 'github.com' ? at.path : undefined
}

/** Finds in the answer of the server the merge request or, if none was made, the page to make one. */
export function mergeRequestURL(out: string, asked: boolean): {url: string; made: boolean} {
  const urls = out.match(/https?:\/\/[^\t\n\f\r ]+/g) ?? []
  const made = urls.find(u => u.includes('/merge_requests/') && !u.includes('/new'))
  return made !== undefined ? {url: made, made: asked} : {url: urls[0] ?? '', made: false}
}

/** Returns all output. Unlike git it stops with signal: it changes nothing here, only on the remote. */
export async function pushBranch(
  signal: AbortSignal, repo: string, remote: string, commit: string, branch: string, options: readonly string[],
): Promise<string> {
  if (remote.startsWith('-')) throw new RemoteFault(`远端名称不对: ${JSON.stringify(remote)}`)
  return gitRemote(signal, repo, 'push', ...options.map(o => `--push-option=${o}`), '--', remote, `${commit}:refs/heads/${branch}`)
}

/** Runs a git command that talks to a remote and returns all output. Throws a RemoteFault. */
export async function gitRemote(signal: AbortSignal, repo: string, ...args: string[]): Promise<string> {
  const limit = within(signal, pushTimeout.ms)
  const ran = await runGroup(limit, {argv: ['git', ...gitConfig, ...args], cwd: repo, env: gitEnv(), merge: true})
  const problem = ran.error ?? ran.exit
  if (!problem) return ran.stdout
  const e = new RemoteFault(`git ${args[0]}: ${timedOut(limit) ? '超过 3m0s 没有结束' : text(problem)}\n${lastPart(ran.stdout)}`, [], problem)
  e.out = ran.stdout
  throw e
}
