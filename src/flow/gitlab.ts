import {attempt, Fault, join, text} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'
import {Semaphore, within} from '../sync.ts'

/** A repository on a server, taken from the URL of a git remote. */
export interface GitLabProject { host: string; path: string }

const URL_REMOTE = /^(https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::(\d+))?\/(.+?)(?:\.git)?\/?$/
const SCP_REMOTE = /^[^@/:]+@([^/:]+):(.+?)(?:\.git)?\/?$/

/** Understands the https, ssh and scp forms. */
export function parseRemote(remote: string): GitLabProject | undefined {
  let host: string
  let path: string
  const url = URL_REMOTE.exec(remote)
  if (url) {
    host = url[2]! + (url[3] && url[1]!.startsWith('http') ? `:${url[3]}` : '')
    path = url[4]!
  } else {
    const scp = SCP_REMOTE.exec(remote)
    if (!scp) return undefined
    host = scp[1]!
    path = scp[2]!
  }
  return path.includes('/') ? {host: host.toLowerCase(), path} : undefined
}

export interface User { username: string; name: string }

/** With the names that GitLab uses, which the page reads. */
export interface MergeRequest {
  iid: number
  title: string
  state: string
  draft: boolean
  source_branch: string
  target_branch: string
  web_url: string
  author: User
  reviewers: User[]
  updated_at: string
  has_conflicts: boolean
  detailed_merge_status: string
  /** Only of a single merge request. */
  head_pipeline: {id: number; status: string; web_url: string} | null
}

const str: Schema = {type: 'string'}
const bool: Schema = {type: 'boolean'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const user = obj({username: str, name: str})
const job = obj({id: {type: 'integer'}, name: str, allow_failure: bool})
const mergeRequest = obj({
  iid: {type: 'integer'}, title: str, state: str, draft: bool, source_branch: str, target_branch: str, web_url: str, author: user,
  reviewers: {type: 'array', items: user}, updated_at: {type: 'string', default: '0001-01-01T00:00:00Z'}, has_conflicts: bool,
  detailed_merge_status: str, head_pipeline: obj({id: {type: 'integer'}, status: str, web_url: str}),
})

function mergeRequestOf(v: unknown): MergeRequest {
  const m = decode<MergeRequest>(mergeRequest, v, false)
  return {...m, head_pipeline: (v as Partial<MergeRequest>).head_pipeline ? m.head_pipeline : null}
}

/** The token is not valid or not allowed to do this. */
export class Denied extends Fault {}

/** Milliseconds, for a whole answer. */
const TIMEOUT = 20_000
const MAX_ANSWER = 10 << 20

/** The first MAX_ANSWER bytes of an answer. */
async function bodyOf(res: Response): Promise<string> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of res.body ?? []) {
    parts.push(part)
    size += part.length
    if (size >= MAX_ANSWER) break
  }
  return Buffer.concat(parts).subarray(0, MAX_ANSWER).toString()
}

const mergeRequests = (project: string): string => `/projects/${encodeURIComponent(project)}/merge_requests`

/** Talks to one server. base is "https://host" in use; only tests have another scheme. */
export class GitLab {
  readonly #token: string // private, so that no log shows it
  constructor(readonly base: string, token: string) {
    this.#token = token
  }

  async #call(signal: AbortSignal, method: string, path: string, body?: unknown): Promise<string> {
    // Without the cause, whose text can have the token: an invalid header is quoted in the error about it.
    const hidden = (s: string) => (this.#token === '' ? s : s.replaceAll(this.#token, '…'))
    let res: Response
    let answer: string
    try {
      res = await fetch(`${this.base}/api/v4${path}`, {
        method, headers: {'PRIVATE-TOKEN': this.#token, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
        body: body === undefined ? undefined : JSON.stringify(body), signal: within(signal, TIMEOUT),
        redirect: 'manual', // a redirect could take the token to another server
      })
      answer = await bodyOf(res)
    } catch (e) {
      throw new Fault(`连不上 GitLab: ${hidden(text(e))}`)
    }
    const status = `${res.status} ${res.statusText}`.trim()
    if (res.status === 401 || res.status === 403) throw new Denied(`GitLab 不接受这个 token（${method} ${path}: ${status}）`)
    if (res.status >= 300) throw new Fault(`GitLab ${method} ${path}: ${status} ${[...hidden(answer).slice(0, 600)].slice(0, 300).join('')}`)
    return answer
  }

  async me(signal: AbortSignal): Promise<User> {
    return decode<User>(user, JSON.parse(await this.#call(signal, 'GET', '/user')), false)
  }

  /** Lists the open merge requests of a project, the last changed first, with their pipelines. */
  async open(signal: AbortSignal, project: string): Promise<MergeRequest[]> {
    const listed = await this.#call(signal, 'GET', `${mergeRequests(project)}?state=opened&order_by=updated_at&per_page=30`)
    const all = (JSON.parse(listed) as unknown[]).map(mergeRequestOf)
    const slots = new Semaphore(6)
    const failed = join(...await Promise.all(all.map(({iid}, i) => attempt(async () => {
      const leave = await slots.acquire()
      try {
        all[i] = await this.get(signal, project, iid)
      } finally {
        leave()
      }
    }))))
    if (failed) throw failed
    return all
  }

  async get(signal: AbortSignal, project: string, iid: number): Promise<MergeRequest> {
    return mergeRequestOf(JSON.parse(await this.#call(signal, 'GET', `${mergeRequests(project)}/${iid}`)))
  }

  /** The jobs that made a pipeline fail, at most five, each with what short makes of its log. */
  async failedJobs(signal: AbortSignal, project: string, pipeline: number, short: (log: string) => string): Promise<{Name: string; Log: string}[]> {
    const path = `/projects/${encodeURIComponent(project)}`
    const listed = JSON.parse(await this.#call(signal, 'GET', `${path}/pipelines/${pipeline}/jobs?scope[]=failed&per_page=50`)) as unknown[]
    const jobs = listed.map(j => decode<{id: number; name: string; allow_failure: boolean}>(job, j, false)).filter(j => !j.allow_failure).slice(0, 5)
    return Promise.all(jobs.map(async ({id, name}) => {
      let log: string
      try {
        log = await this.#call(signal, 'GET', `${path}/jobs/${id}/trace`)
      } catch (e) {
        log = `日志读不到: ${text(e)}`
      }
      return {Name: name, Log: short(log)}
    }))
  }

  /** Adds a comment that everybody who sees the merge request can read. */
  async comment(signal: AbortSignal, project: string, iid: number, body: string): Promise<void> {
    await this.#call(signal, 'POST', `${mergeRequests(project)}/${iid}/notes`, {body})
  }
}
