import {stripVTControlCharacters} from 'node:util'
import {attempt, Fault, text} from '../errors.ts'
import type {Routes} from './api.ts'
import {gitlabClient, gitlabOf} from './code.ts'
import type {Daemon} from './daemon.ts'
import {github} from './github.ts'
import {parseRemote} from './gitlab.ts'
import {mark} from './inbox.ts'
import {gitLine} from './repo.ts'
import type {Task} from './types.ts'

// What became of the checks on the server after a task was pushed. It only reads there.

/** How long after the push it looks, and how often in ms. Tests shorten it. */
export const checking = {days: 7, every: 3 * 60_000}
/** So many repairs of one task may start by themselves; after that something else is wrong. */
const maxAuto = 2
const AUTO = 'cifix'

/** One run of the checks. */
export interface Checked {
  /** Names the run; the next one has another. */
  Run: string
  State: 'running' | 'ok' | 'failed'
  URL: string
  /** What went wrong, for a failed one. */
  Jobs: {Name: string; Log: string}[]
}
/** What is stored of a pushed task. Told is the run that the user was told about. */
interface Watch { Told: string; Auto: number }
/** Of a task that repairs a pushed one: that one. It is pushed to the same branch. */
export const fixOf = (d: {store: Daemon['store']}, id: number): number => d.store.pref<number>(`fix/${id}`) ?? 0

/** The end of a log, where the reason is. */
function tail(log: string): string {
  const plain = stripVTControlCharacters(log).replace(/section_(?:start|end):\d+:\S*\r?/g, '').replace(/\r(?!\n)/g, '\n')
  return plain.trim().split('\n').slice(-150).join('\n').slice(-12_000)
}

const RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'waiting_for_callback'])

async function askGitLab(d: Daemon, t: Task, host: string, project: string): Promise<Checked | undefined> {
  const iid = Number(/\/merge_requests\/(\d+)$/.exec(t.MR)?.[1])
  if (!iid) return undefined
  const c = await gitlabClient(host)
  const {state, head_pipeline: p} = await c.get(d.signal, project, iid)
  if (state !== 'opened' || !p?.id) return undefined
  const State = p.status === 'failed' ? 'failed' : RUNNING.has(p.status) ? 'running' : 'ok'
  return {Run: String(p.id), State, URL: p.web_url, Jobs: State === 'failed' ? await c.failedJobs(d.signal, project, p.id, tail) : []}
}

interface Run { databaseId: number; attempt: number; status: string; conclusion: string; url: string; headSha: string; workflowName: string }

async function askGitHub(d: Daemon, t: Task, branch: string, path: string): Promise<Checked | undefined> {
  const list = await github.run(d.signal, t.RepoPath, ['run', 'list', '-R', path, '-b', branch, '-L', '20', '--json',
    'databaseId,attempt,status,conclusion,url,headSha,workflowName'])
  const all = JSON.parse(list) as Run[]
  const runs = all.filter(r => r.headSha === all[0]!.headSha)
  if (runs.length === 0) return undefined
  const bad = runs.filter(r => ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion))
  const State = runs.some(r => r.status !== 'completed') ? 'running' : bad.length > 0 ? 'failed' : 'ok'
  const Jobs = State !== 'failed' ? [] : await Promise.all(bad.slice(0, 5).map(async r => ({
    Name: r.workflowName, Log: tail(await github.run(d.signal, t.RepoPath, ['run', 'view', String(r.databaseId), '-R', path, '--log-failed'])),
  })))
  return {Run: runs.map(r => `${r.databaseId}.${r.attempt}`).sort().join('-'), State, URL: (bad[0] ?? runs[0]!).url, Jobs}
}

/** The last run for the pushed branch of t, undefined if there is none or the server is unknown. */
async function look(d: Daemon, t: Task): Promise<Checked | undefined> {
  const p = await d.runner.project(t.Repo)
  const lab = await gitlabOf(t.RepoPath, p)
  if (lab) return askGitLab(d, t, lab.host, lab.path)
  const hub = parseRemote(await gitLine(t.RepoPath, 'remote', 'get-url', p.remote || 'origin'))
  return hub?.host === 'github.com' ? askGitHub(d, t, t.Branch, hub.path) : undefined
}

/** The tasks whose branch was pushed as a new one and may still be looked after. */
const pushed = (d: Daemon, now: Date): Task[] => d.store.listTasks()
  .filter(t => t.State === 'DONE' && t.MR !== '' && fixOf(d, t.ID) === 0 && now.getTime() - lastPush(d, t).getTime() < checking.days * 86_400_000)

/** Those that repaired t, the last one at the end. */
const repairs = (d: Daemon, t: Task): Task[] => d.store.listTasks().filter(x => fixOf(d, x.ID) === t.ID).sort((a, b) => a.ID - b.ID)
const lastPush = (d: Daemon, t: Task): Date => (repairs(d, t).findLast(x => x.State === 'DONE' && x.MR !== '') ?? t).UpdatedAt

const watchOf = (d: Daemon, id: number): Watch => ({Told: '', Auto: 0, ...d.store.pref<Watch>(`ci/${id}`)})

/** Looks at what was pushed, in the background, and tells the user what failed. */
export function checkCI(d: Daemon, now: Date): void {
  const c = d.pipelines
  if (c.busy || now < c.again || pushed(d, now).length === 0) return
  c.busy = true
  d.work.go(async () => {
    try {
      for (const t of pushed(d, now)) {
        if (d.signal.aborted) return
        const failed = await attempt(() => checkOne(d, t))
        if (failed === undefined) c.problems.delete(t.ID)
        else if (c.problems.get(t.ID) !== text(failed)) { // once, not every few minutes
          c.problems.set(t.ID, text(failed))
          console.error(`[flow] ${t.ID} 号任务的 CI 查不到: ${text(failed)}`)
        }
      }
    } finally {
      c.again = new Date(Date.now() + checking.every)
      c.busy = false
    }
  })
}

async function checkOne(d: Daemon, t: Task): Promise<void> {
  const r = await look(d, t)
  if (!r) return
  d.pipelines.last.set(t.ID, r)
  const w = watchOf(d, t.ID)
  if (r.State !== 'failed' || w.Told === r.Run) return
  const auto = autoFix(d) && w.Auto < maxAuto && !repairs(d, t).some(x => x.State !== 'DONE' && x.State !== 'CANCELLED')
  // Stored first: better not told once than started again and again.
  d.store.setPref(`ci/${t.ID}`, {Told: r.Run, Auto: w.Auto + (auto ? 1 : 0)} satisfies Watch)
  const names = r.Jobs.map(j => j.Name).join('、')
  let started = ''
  if (auto) {
    const failed = await attempt(async () => { started = `已经起草修复：${(await startFix(d, t, r)).ID} 号任务，写好方案会来找你批准。` })
    if (failed !== undefined) started = `没能自动起草修复：${text(failed)}`
  }
  d.put({
    Key: ciKey(t, r), Kind: 'ci', Title: `CI 没过：${t.Title}`, Link: r.URL, TaskID: t.ID,
    Body: [`没过的：${names || '看不到是哪一步'}`, started, ...r.Jobs.slice(0, 3).map(j => `\`\`\`\n${j.Log.split('\n').slice(-15).join('\n').replaceAll('```', "'''")}\n\`\`\``)]
      .filter(Boolean).join('\n\n'),
  })
  await d.tell(t.ID, `任务 #${t.ID} 的 CI 没过`)
}

const ciKey = (t: Task, r: Checked): string => `ci|${t.ID}|${r.Run}`

/** Starts a task that repairs what failed. It builds on what was pushed last, and like every other one waits for approval. */
async function startFix(d: Daemon, t: Task, r: Checked): Promise<Task> {
  const all = repairs(d, t)
  const open = all.find(x => x.State !== 'DONE' && x.State !== 'CANCELLED')
  if (open) throw new Fault(`${open.ID} 号任务已经在修了`, 'notWaiting')
  const base = all.findLast(x => x.State === 'DONE' && x.MR !== '') ?? t
  const request = `修好 CI：${t.Title}\n\n分支 ${t.Branch} 推上去以后，CI 没过：${r.Jobs.map(j => j.Name).join('、') || r.URL}。` +
    '日志的结尾在附件里。先从日志找到根因，只改让它通过需要改的；不要跳过、删掉或放宽检查。如果失败和代码无关（网络、环境、权限），就只说明原因，不改代码。\n\n' +
    `这个分支原来的需求：\n${t.Request}`
  const files = r.Jobs.slice(0, 5).map(j => ({Name: `${j.Name}.log`, Data: new TextEncoder().encode(`${j.Name}\n\n${j.Log}`)}))
  return d.runner.start(d.signal, t.Repo, request, files, {Branch: base.Branch, Fixes: t.ID})
}

export const autoFix = (d: Daemon): boolean => d.store.pref<boolean>(AUTO) ?? false

export const ciRoutes = (d: Daemon): Routes => ({
  'POST /ui/tasks/{id}/fix': async q => {
    const t = d.store.getTask(q.id)
    const r = await look(d, t)
    if (r?.State !== 'failed') throw new Fault(r ? 'CI 现在不是失败的，可能有人重跑过了' : '查不到这个分支的 CI', 'notWaiting')
    const made = await startFix(d, t, r)
    if (d.desk) mark(d.desk, [ciKey(t, r)], {Done: true})
    return made
  },
  'POST /ui/settings/cifix': q => { d.store.setPref(AUTO, q.read<{On: boolean}>({type: 'object', properties: {On: {type: 'boolean'}}}).On) },
})
