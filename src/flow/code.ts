import {realpathSync} from 'node:fs'
import type {ProjectConfig} from '../config.ts'
import {Fault, text} from '../errors.ts'
import type {Schema} from '../schema.ts'
import type {Routes} from './api.ts'
import {ask, questionSchema} from './ask.ts'
import type {Daemon} from './daemon.ts'
import {GitLab, parseRemote, type GitLabProject, type MergeRequest} from './gitlab.ts'
import {repoDir, repoNames, repoPath} from './repos.ts'
import {commentReview, REVIEW, startReview, type ReviewInput} from './reviewrun.ts'
import {getSecret} from './secret.ts'
import {sessionPage} from './sessions.ts'
import {NEVER} from './types.ts'
import {dirtyPaths, git, gitLine} from './workspace.ts'

export interface BranchInfo {
  Name: string
  Upstream: string
  Subject: string
  Ahead: number
  Behind: number
  /** The upstream was deleted. */
  Gone: boolean
  Current: boolean
  /** Where it is checked out, unless that is the main checkout. */
  Worktree: string
  Task: number
  At: Date
}

export interface CodeRepo {
  Name: string
  Branch: string
  Base: string
  /** Changed files, at most 50. */
  Dirty: string[]
  DirtyCount: number
  /** The last changed first. */
  Branches: BranchInfo[]
  /** Of a GitLab server, '' for none. */
  Host: string
  /** There is one for Host. */
  Token: boolean
  Problem: string
}

/** gitLine for what may not be there. */
const lineOf = (dir: string, ...args: string[]): Promise<string> => gitLine(dir, ...args).catch(() => '')

/** The GitLab project of a repository, if it has one. */
export async function gitlabOf(dir: string, p: ProjectConfig): Promise<GitLabProject | undefined> {
  const name = p.remote || 'origin'
  const g = parseRemote(await lineOf(dir, 'config', '--get', `remote.${name}.url`)) ??
    parseRemote(await lineOf(dir, 'remote', 'get-url', name)) // a short form that url.<base>.insteadOf explains
  return g?.host === 'github.com' ? undefined : g
}

/** The token for host. The one in the environment belongs to GITLAB_HOST and goes nowhere else. */
export function gitlabToken(host: string): Promise<string> {
  const named = (process.env.GITLAB_HOST ?? '').replace(/^https:\/\//, '').replace(/\/$/, '')
  return getSecret(named === host ? 'GITLAB_TOKEN' : '', `gitlab@${host}`)
}

/** Where a server is. Tests replace it. */
export const gitlabBase = {of: (host: string): string => `https://${host}`}

export async function gitlabClient(host: string): Promise<GitLab> {
  const token = await gitlabToken(host)
  if (token === '') throw new Fault(`还没有 ${host} 的 token，在设置里填一个`, 'input')
  return new GitLab(gitlabBase.of(host), token)
}

async function code(d: Daemon): Promise<CodeRepo[]> {
  const {cfg} = d.runner
  const all = await Promise.all(repoNames(cfg).map(async (n): Promise<CodeRepo> => {
    const dir = repoDir(cfg, n)
    const r = {...await codeOf(dir), Name: n, Base: await d.runner.baseBranch(n)}
    const g = await gitlabOf(dir, await d.runner.project(n))
    if (!g) return r
    r.Host = g.host
    try {
      r.Token = (await gitlabToken(g.host)) !== ''
    } catch (e) {
      r.Problem = text(e)
    }
    return r
  }))
  const newest = (r: CodeRepo) => (r.Branches[0]?.At ?? NEVER).getTime()
  return all.sort((a, b) => newest(b) - newest(a))
}

const FORMAT = '%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(contents:subject)%00%(worktreepath)'

function real(p: string): string {
  try {
    return p && realpathSync(p)
  } catch {
    return ''
  }
}

export async function codeOf(dir: string): Promise<CodeRepo> {
  const r: CodeRepo = {Name: '', Branch: '', Base: '', Dirty: [], DirtyCount: 0, Branches: [], Host: '', Token: false, Problem: ''}
  r.Branch = await lineOf(dir, 'symbolic-ref', '--short', '-q', 'HEAD')
  let refs: string
  try {
    refs = await git(dir, 'for-each-ref', '--sort=-committerdate', `--format=${FORMAT}`, 'refs/heads')
  } catch (e) {
    r.Problem = text(e)
    return r
  }
  const main = real(dir)
  for (const line of refs.split('\n')) {
    const f = line.split('\0')
    if (f.length !== 6) continue
    const [Name, Upstream, track, seconds, Subject, tree] = f as [string, string, string, string, string, string]
    const count = (what: string) => Number(new RegExp(`(?:^|, )${what} (\\d+)`).exec(track)?.[1] ?? 0)
    const at = real(tree)
    r.Branches.push({
      Name, Upstream, Subject, Ahead: count('ahead'), Behind: count('behind'), Gone: track === 'gone', Current: Name === r.Branch,
      Worktree: at !== '' && at !== main ? tree : '', Task: Number(/^agent\/flow-(\d+)$/.exec(Name)?.[1] ?? 0),
      At: /^-?\d+$/.test(seconds) ? new Date(Number(seconds) * 1000) : NEVER,
    })
  }
  if ((await lineOf(dir, 'rev-parse', '--is-bare-repository')) === 'true') return r
  try {
    const {paths} = await dirtyPaths(dir)
    r.DirtyCount = paths.length
    r.Dirty = paths.slice(0, 50)
  } catch (e) {
    r.Problem = text(e)
  }
  return r
}

async function mergeRequests(d: Daemon, repo: string): Promise<{Me: string; MRs: MergeRequest[]}> {
  const {name, path: dir} = repoPath(d.runner.cfg, repo)
  const g = await gitlabOf(dir, await d.runner.project(name))
  if (!g) throw new Fault('这个仓库的远端不是 GitLab', 'input')
  const c = await gitlabClient(g.host)
  const {username} = await c.me(d.signal)
  return {Me: username, MRs: await c.open(d.signal, g.path)}
}

const str: Schema = {type: 'string'}
const int: Schema = {type: 'integer'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

/** What the user sees of code, sessions and reviews, and the questions. */
export const workRoutes = (d: Daemon): Routes => ({
  'GET /ui/sessions': () => sessionPage(d),
  'GET /ui/code': () => code(d),
  'GET /ui/code/mrs': q => mergeRequests(d, q.query.get('repo') ?? ''),
  'POST /ui/ask': q => ask(d, d.signal, q.read(questionSchema)),
  'GET /ui/reviews': () => d.store.listDocs(REVIEW),
  'POST /ui/reviews': q => startReview(d, q.read<ReviewInput>(obj({Repo: str, Branch: str, MR: int}))),
  'POST /ui/reviews/{id}/comment': q => commentReview(d, q.id, q.read<{Findings: number[]}>(obj({Findings: {type: 'array', items: int}})).Findings),
  'POST /ui/reviews/{id}/delete': q => d.store.deleteDoc(REVIEW, q.id),
})
