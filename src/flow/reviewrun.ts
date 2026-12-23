import {Fault, text, wrap} from '../errors.ts'
import {Mutex} from '../sync.ts'
import {shorten} from './api.ts'
import {gitlabClient, gitlabOf} from './code.ts'
import type {Daemon} from './daemon.ts'
import {runJSON} from './engine.ts'
import {oneLine} from './history.ts'
import {dropTree} from './parts.ts'
import {block, diffBlock, reviewSchema} from './prompts.ts'
import {gitRemote} from './push.ts'
import {repoPath} from './repos.ts'
import {checkLinks} from './settings.ts'
import {validateReview, type Finding, type Review} from './steps.ts'
import {NEVER} from './types.ts'
import {branchCommit, diff, gitLine, newWorktree} from './workspace.ts'

export const REVIEW = 'review'

export interface ReviewFinding extends Finding {
  /** As a comment. */
  Posted: boolean
}

/** A review of a branch or merge request that no task of this program made. Times are text, as they are stored. */
export interface CodeReview {
  Repo: string
  /** What to compare, also of a merge request. */
  Branch: string
  MR: number
  Title: string
  URL: string
  /** Commits. */
  Base: string
  Head: string
  State: 'running' | 'done' | 'failed'
  Findings: ReviewFinding[]
  Files: number
  Problem: string
  At: string
  Ended: string
}

export interface ReviewInput { Repo: string; Branch: string; MR: number }

export const branchReviewPrompt = `你是审查者。检查 diff 里的改动：它要合进基线。阅读当前目录里的代码核实，不要相信提交说明。你只能读，不能改任何文件。

findings：只报影响正确性、安全或造成回归的问题，不报风格和个人偏好。包括漏改的调用方、没处理的错误、并发问题、边界情况、被改弱的测试。
- blocking：合并前必须修的为 true；只是提醒的为 false。
- file、line：问题所在的位置，相对仓库根目录，行号按改动后的文件；指整个文件时行号写 0。
- input：怎样的输入或步骤会触发它。
- problem：会出什么错，为什么。

criteria 给空数组。找不到问题就给空的 findings，不要凑数。`

export const newReview = (given: Partial<CodeReview> = {}): CodeReview => ({
  Repo: '', Branch: '', MR: 0, Title: '', URL: '', Base: '', Head: '', State: 'running', Findings: [], Files: 0, Problem: '',
  At: NEVER.toISOString(), Ended: NEVER.toISOString(), ...given,
})

const notGitLab = '这个仓库的远端不是 GitLab'
export const reviewName = (id: number): string => `review-${id}`

/**
 * Checks the request, stores the review and works on it in the background. It only reads: the code, and for a merge
 * request the server.
 */
export async function startReview(d: Daemon, q: ReviewInput): Promise<{ID: number}> {
  const {name: repo, path} = repoPath(d.runner.cfg, q.Repo)
  const input = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      throw new Fault(text(e), 'input', e)
    }
  }
  await input(() => d.runner.engine({ID: 0, Repo: repo, BaseCommit: ''}, 'reviewer'))
  const c = newReview({Repo: repo, Branch: q.Branch, MR: q.MR, Title: q.Branch, At: new Date().toISOString()})
  if (q.MR === 0) {
    c.Head = await input(() => branchCommit(path, q.Branch))
    const base = await d.runner.baseBranch(repo)
    if (q.Branch === base) throw new Fault('这就是基线分支，没有可以比的', 'input')
    try {
      c.Base = await gitLine(path, 'merge-base', `refs/heads/${base}`, c.Head)
    } catch (e) {
      throw wrap(`和基线 ${base} 比不了`, e, 'input')
    }
  }
  const ID = d.store.putDoc(REVIEW, 0, c)
  d.work.go(async () => {
    c.State = 'done'
    try {
      await review(d, ID, path, c)
    } catch (e) {
      c.State = 'failed'
      c.Problem = text(e)
    }
    if (d.signal.aborted) return // dropReviews tells about it after the restart
    c.Ended = new Date().toISOString()
    try {
      d.store.putDoc(REVIEW, ID, c)
    } catch (e) {
      console.error(`[flow] 审查 ${ID} 没存下: ${text(e)}`)
    }
    const Title = c.State === 'done' ? `${c.Title} 审查完了，${c.Findings.length} 个问题` : `${c.Title} 的审查没做完`
    d.put({Key: `review|${ID}`, Kind: 'review', Title, Body: shorten(c.Problem, 2000), Link: `#review/${ID}`, TaskID: 0})
    await d.tell(0, Title)
  })
  return {ID}
}

async function review(d: Daemon, id: number, path: string, c: CodeReview): Promise<void> {
  if (c.MR !== 0) {
    const p = await d.runner.project(c.Repo)
    const g = await gitlabOf(path, p)
    if (!g) throw new Fault(notGitLab)
    const mr = await (await gitlabClient(g.host)).get(d.signal, g.path, c.MR)
    Object.assign(c, {Title: `!${mr.iid} ${mr.title}`, URL: mr.web_url, Branch: mr.source_branch})
    // Into refs of their own, so that nothing the user works with changes.
    const head = `refs/work-agent/mr-${c.MR}`
    const base = `${head}-base`
    await gitRemote(d.signal, path, 'fetch', '--no-tags', '--no-write-fetch-head', '--', p.remote || 'origin',
      `+refs/merge-requests/${c.MR}/head:${head}`, `+refs/heads/${mr.target_branch}:${base}`)
    c.Head = await gitLine(path, 'rev-parse', `${head}^{commit}`)
    c.Base = await gitLine(path, 'merge-base', base, c.Head)
  }
  await checkLinks(path, c.Head)
  const name = reviewName(id)
  const {path: dir} = await newWorktree(path, name, c.Head)
  try {
    const files = await diff(dir, c.Base)
    c.Files = files.length
    if (c.Files === 0) throw new Fault('和基线比没有改动')
    const e = await d.runner.engine({ID: 0, Repo: c.Repo, BaseCommit: c.Base}, 'reviewer')
    const prompt = branchReviewPrompt + block('title', '标题', c.Title) + diffBlock('diff', '改动', files)
    const {value} = await runJSON<Review>(d.signal, e, {role: 'reviewer', dir, prompt}, reviewSchema, validateReview)
    c.Findings = value.findings.map(f => ({...f, Posted: false})).sort((a, b) => Number(b.blocking) - Number(a.blocking))
  } finally {
    await dropTree(path, name)
  }
}

/** Ends the reviews that a daemon before this one did not finish. */
export async function dropReviews(d: Daemon): Promise<void> {
  for (const {ID, Value} of d.store.listDocs<CodeReview>(REVIEW)) {
    if (Value.State !== 'running') continue
    let path = ''
    try {
      path = repoPath(d.runner.cfg, Value.Repo).path
    } catch {
      // The repository is gone, and its worktrees with it.
    }
    if (path !== '') await dropTree(path, reviewName(ID))
    const ended: Partial<CodeReview> = {State: 'failed', Problem: '工作站中途停了，没有审查完。可以重新发起。', Ended: new Date().toISOString()}
    d.store.putDoc(REVIEW, ID, {...Value, ...ended})
  }
}

/** One at a time, so that a second click does not post the same findings again. */
const posting = new Mutex()

/** Posts the findings the user picked as one comment, which everybody at the merge request can read. */
export const commentReview = (d: Daemon, id: number, picked: readonly number[]): Promise<void> => posting.with(async () => {
  const c = d.store.getDoc<CodeReview>(REVIEW, id)
  if (c.MR === 0 || c.State !== 'done') throw new Fault('只有审查完的合并请求才能发评论', 'input')
  let said = ''
  for (const i of picked) {
    const f = c.Findings[i]
    if (!f) throw new Fault('没有这个问题', 'input')
    if (f.Posted) continue
    // A line that starts with "/" would be a command to GitLab.
    const at = oneLine(f.line > 0 ? `${f.file}:${f.line}` : f.file, 500).replaceAll('`', '')
    said += `- **${f.blocking ? '要修' : '提醒'}** \`${at}\`：${oneLine(f.problem, 2000)}\n  触发：${oneLine(f.input, 1000)}\n`
    f.Posted = true
  }
  if (said === '') throw new Fault('没有选中还没发过的问题', 'input')
  const g = await gitlabOf(repoPath(d.runner.cfg, c.Repo).path, await d.runner.project(c.Repo))
  if (!g) throw new Fault(notGitLab, 'input')
  await (await gitlabClient(g.host)).comment(d.signal, g.path, c.MR, `审查到 ${c.Head.slice(0, 8)}，下面的问题我看过：\n\n${said}`)
  d.store.putDoc(REVIEW, id, c)
})
