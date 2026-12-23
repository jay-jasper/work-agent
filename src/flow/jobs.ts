import {attempt, Fault, isKind, join, text, wrap} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {checkLength, shorten, start, type Routes} from './api.ts'
import type {Daemon} from './daemon.ts'
import {lastPart, runJSON} from './engine.ts'
import {CommandFault, outputOf, runCommands} from './gate.ts'
import {github} from './github.ts'
import {parseRemote} from './gitlab.ts'
import {oneLine} from './history.ts'
import {nextTry, type Hold} from './hold.ts'
import {dropTree} from './parts.ts'
import {block, strictObject} from './prompts.ts'
import {gitLine} from './repo.ts'
import {repoPath} from './repos.ts'
import type {Doc} from './store.ts'
import {dayText} from './todos.ts'
import {NEVER, isSet} from './types.ts'
import {clockOf} from './quota.ts'
import {branchCommit, newWorktree} from './workspace.ts'

export const JOB = 'job'
const TEMPLATE = 'template'
const SEEDED = 'templates'
// In bytes.
const maxText = 256 << 10
const maxReport = 64 << 10
/** Seconds. The tests of a repository may set more. */
const commandLimit = 3600
/** How long after its time a job is still made up for, when the computer was off. */
const LATE_MS = 24 * 3_600_000

/** How often GitHub is asked for new issues, in ms. */
export const watching = {every: 10 * 60_000}
/** So many new issues of a job are looked into on one day. The others wait, because each takes a session. */
const issuesADay = 10
/** An agent may ask for so many further looks in a row, and for each in so many minutes. */
const maxRounds = 5
const soonest = 10
const latest = 7 * 24 * 60

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/

/** Work that the user wants again and again. Times are text, as they are stored. */
export interface Job {
  Title: string
  Repo: string
  Text: string
  /** ask: an agent reads and reports. command: Text is run. task: a task as if the user had written it. */
  Kind: string
  /** daily, weekdays, weekly, monthly, or issue: once for each new issue on GitHub. */
  Every: string
  /** Of the week from Sunday 0, or of the month. */
  Day: number
  /** Like 02:00. */
  At: string
  On: boolean
  Made: string
  /** When it was started. */
  Last: string
  Ended: string
  OK: boolean
  Result: string
  /** That the last run started. */
  Task: number
  /** The looks still to come, at most one for each issue and one without. */
  Later?: Look[]
  /** What the last run was for, if it was one of those. */
  Run?: Look
  /** The highest number of an issue that was seen, undefined before the first time. */
  Seen?: number
  /** How many issues it began with on a day. */
  Began?: {Day: string; Count: number}
  /** Why GitHub cannot be asked. */
  Problem?: string
}

/** A run that is not one of the regular ones. */
export interface Look {
  /** Milliseconds, 0 for as soon as possible. */
  At: number
  Why: string
  /** What an earlier session wanted to be looked at now, and its report. */
  Note: string
  Before: string
  /** How many looks at the same thing came before this one. */
  Round: number
  Issue?: {Number: number; Title: string; URL: string}
  /** It could not be done the last time. */
  Held?: Pick<Hold, 'Kind' | 'Tries' | 'All'>
  /** It began once before, but the workstation stopped. */
  Stopped?: boolean
}

const never = NEVER.toISOString()
export const newJob = (given: Partial<Job> = {}): Job => ({
  Title: '', Repo: '', Text: '', Kind: '', Every: '', Day: 0, At: '', On: false, Made: never, Last: never, Ended: never, OK: false, Result: '',
  Task: 0, ...given,
})

function checkJob(j: Job): void {
  const bad = (why: string) => new Fault(why, 'input')
  if (j.Title.trim() === '') throw bad('起个名字')
  if (j.Text.trim() === '') throw bad('写明要做什么')
  if (!['ask', 'command', 'task'].includes(j.Kind)) throw bad('没有这种定时任务')
  if (j.Every === 'issue') {
    // A task may write and run commands, and anybody can write an issue.
    if (j.Kind !== 'ask') throw bad('有新 issue 时只能让 agent 读代码写报告')
    return checkLength('内容', j.Text, maxText)
  }
  if (!CLOCK.test(j.At)) throw bad('时间要写成 08:30 这样')
  if (!['daily', 'weekdays', 'weekly', 'monthly'].includes(j.Every)) throw bad('选一个周期')
  if ((j.Every === 'weekly' && (j.Day < 0 || j.Day > 6)) || (j.Every === 'monthly' && (j.Day < 1 || j.Day > 31))) throw bad('日子不对')
  checkLength('内容', j.Text, maxText)
}

function isOn(j: Job, day: Date): boolean {
  if (j.Every === 'issue') return false
  if (j.Every === 'weekdays') return day.getDay() !== 0 && day.getDay() !== 6
  if (j.Every === 'weekly') return day.getDay() === j.Day
  // The last day of a month that is too short.
  if (j.Every === 'monthly') return day.getDate() === Math.min(j.Day, new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate())
  return true
}

/** Reports whether a time of the job has passed since its last run. */
export function isDue(j: Job, now: Date): boolean {
  if (!j.On || !CLOCK.test(j.At)) return false
  const [hour, minute] = j.At.split(':').map(Number) as [number, number]
  for (const back of [0, 1]) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, hour, minute)
    const late = now.getTime() - at.getTime()
    if (isOn(j, at) && late >= 0 && late < LATE_MS) return at > new Date(j.Last) && at > new Date(j.Made)
  }
  return false
}

export async function runJobs(d: Daemon, now: Date): Promise<void> {
  const failures: unknown[] = []
  for (const {ID, Value: old} of d.store.listDocs<Job>(JOB)) {
    if (d.jobs.has(ID)) continue
    failures.push(await attempt(async () => {
      if (isSet(new Date(old.Last)) && !isSet(new Date(old.Ended))) await buryJob(d, ID, old)
      const j = d.store.getDoc<Job>(JOB, ID)
      // A look that no session may start for would only be lost.
      const look = j.Kind === 'ask' && d.runner.budget.over(0) !== '' ? undefined : nextLook(j, now)
      if (isDue(j, now)) runJob(d, ID)
      else if (look) runJob(d, ID, look)
      else if (j.On && j.Every === 'issue') watchIssues(d, ID, now)
    }))
  }
  const failed = join(...failures)
  if (failed) throw failed
}

const beganOn = (j: Job, now: Date): number => (j.Began?.Day === dayText(now) ? j.Began.Count : 0)
/** The first look at an issue; the later ones do not count. */
const isNew = (l: Look): boolean => l.Issue !== undefined && l.Round === 0 && !l.Held && !l.Stopped

function nextLook(j: Job, now: Date): Look | undefined {
  if (!j.On) return undefined
  return j.Later?.find(l => l.At <= now.getTime() && !(isNew(l) && beganOn(j, now) >= issuesADay))
}

/** later replaces what is still to come for the same issue. */
const withLater = (j: Job, later: Look): Look[] => [...(j.Later ?? []).filter(l => l.Issue?.Number !== later.Issue?.Number), later]

/** Has the looks that wait for quota try again. */
export function wakeJobs(d: Daemon): void {
  for (const {ID, Value: j} of d.store.listDocs<Job>(JOB)) {
    if (j.Later?.some(l => l.Held?.Kind === 'quota')) {
      d.store.putDoc(JOB, ID, {...j, Later: j.Later.map(l => (l.Held?.Kind === 'quota' ? {...l, At: 0} : l))})
    }
  }
}

/** The path of a repository on GitHub. */
async function hubPath(d: Daemon, repo: string): Promise<string> {
  const {name, path} = repoPath(d.runner.cfg, repo)
  const {remote} = await d.runner.project(name)
  const hub = parseRemote(await gitLine(path, 'remote', 'get-url', remote || 'origin').catch(() => ''))
  if (hub?.host !== 'github.com') throw new Fault('这个仓库的远程不在 GitHub 上，看不到 issue', 'input')
  return hub.path
}

/** Asks for new issues in the background and puts them down to be looked into. */
function watchIssues(d: Daemon, id: number, now: Date): void {
  if (now.getTime() < (d.issues.get(id) ?? 0)) return
  d.issues.set(id, now.getTime() + watching.every)
  d.work.go(async () => {
    const given = d.store.getDoc<Job>(JOB, id)
    let found: {number: number; title: string; url: string}[] = []
    const failed = await attempt(async () => {
      const {path} = repoPath(d.runner.cfg, given.Repo)
      found = JSON.parse(await github.run(d.signal, path, ['issue', 'list', '-R', await hubPath(d, given.Repo), '--state', 'open', '-L', '100', '--json', 'number,title,url']))
    })
    if (d.signal.aborted) return
    const j = d.store.listDocs<Job>(JOB).find(x => x.ID === id)?.Value // the user may have changed or deleted it
    if (!j?.On || j.Every !== 'issue' || j.Repo !== given.Repo || j.Made !== given.Made) return
    const Problem = failed === undefined ? '' : text(failed)
    if (Problem !== '' && Problem !== j.Problem) console.error(`[flow] 定时任务 ${id} 看不到 issue: ${Problem}`)
    const Seen = Math.max(j.Seen ?? 0, ...found.map(i => i.number))
    // The first time there is nothing to compare with, and nobody wants all the old ones at once.
    const fresh = found.filter(i => j.Seen !== undefined && i.number > j.Seen).sort((a, b) => a.number - b.number)
    const looks = fresh.map((i): Look => ({
      At: 0, Why: '', Note: '', Before: '', Round: 0, Issue: {Number: i.number, Title: oneLine(i.title, 100), URL: i.url},
    }))
    if (Problem === (j.Problem ?? '') && (failed !== undefined || Seen === j.Seen)) return
    const stuck = await attempt(() => d.store.putDoc(JOB, id, {...j, Problem, ...(failed === undefined && {Seen, Later: [...(j.Later ?? []), ...looks]})}))
    if (stuck !== undefined) console.error(`[flow] 定时任务 ${id} 的新 issue 没记下: ${text(stuck)}`)
  })
}

/** Ends a run that a daemon before this one did not finish. */
async function buryJob(d: Daemon, id: number, j: Job): Promise<void> {
  d.jobs.add(id)
  try {
    const failed = await attempt(() => dropJobTree(d, repoPath(d.runner.cfg, j.Repo).path, id))
    if (failed !== undefined) console.error(`[flow] 定时任务 ${id} 留下的目录没清: ${text(failed)}`)
    await endJob(d, id, j, {result: '', task: 0, failed: stopped(), later: afterStop(j)})
  } finally {
    d.jobs.delete(id)
  }
}

const stopped = (): Fault => new Fault('工作站停了，没有跑完')

/** What only reads can be done again, but once: perhaps it is what brings the workstation down. */
const afterStop = (j: Job): Look | undefined =>
  j.Kind === 'ask' && j.On && !j.Run?.Stopped ? {...FIRST_LOOK, ...j.Run, At: 0, Why: '工作站停过，重来一次', Stopped: true} : undefined

/**
 * Starts a job in the background, unless it is still running. The start is stored first: a job that brings the daemon
 * down must not run again and again.
 */
function runJob(d: Daemon, id: number, look?: Look): void {
  if (d.jobs.has(id)) throw new Fault('它正在跑', 'input')
  const old = d.store.getDoc<Job>(JOB, id)
  if (old.Every === 'issue' && !look) throw new Fault('有新 issue 时它自己会跑', 'input')
  const now = new Date()
  const j: Job = {
    ...old, Last: now.toISOString(), Ended: never, Result: '', Task: 0, Run: look, Later: (old.Later ?? []).filter(l => l.Issue?.Number !== look?.Issue?.Number),
    ...(look && isNew(look) && {Began: {Day: dayText(now), Count: beganOn(old, now) + 1}}),
  }
  d.store.putDoc(JOB, id, j)
  d.jobs.add(id)
  d.work.go(async () => {
    try {
      let did: Done
      try {
        did = await doJob(d, id, j)
      } catch (e) {
        did = {result: outputOf(e), task: 0, failed: e}
        const hold = j.Kind === 'ask' && j.On ? nextTry(e, look?.Held, Date.now()) : undefined
        if (hold) did.later = {...FIRST_LOOK, ...look, At: hold.At, Why: hold.Why.split('\n', 1)[0]!, Held: {Kind: hold.Kind, Tries: hold.Tries, All: hold.All}}
        // Only the user can help, and nothing else brings the issue up again. Kind has it tried at once after a change of the engines.
        else if (look?.Issue && j.On && isKind(e, 'askUser')) {
          did.later = {...look, At: Date.now() + 60 * 60_000, Why: text(e).split('\n', 1)[0]!, Held: {Kind: 'quota', Tries: 0}}
          did.tell = !look.Held
        }
      }
      if (d.signal.aborted) did = {...did, failed: stopped(), later: afterStop(j)}
      await endJob(d, id, j, did)
    } catch (e) {
      console.error(`[flow] 定时任务 ${id} 的结果没存下: ${text(e)}`)
    } finally {
      d.jobs.delete(id)
    }
  })
}

/** later: it is not over yet. */
interface Done { result: string; task: number; failed?: unknown; later?: Look; /** Also when it is not over. */ tell?: boolean }

const FIRST_LOOK: Look = {At: 0, Why: '', Note: '', Before: '', Round: 0}

/** Stores how the run j went, and tells the user. */
async function endJob(d: Daemon, id: number, j: Job, {result, task, failed, later: next, tell}: Done): Promise<void> {
  const now = d.store.listDocs<Job>(JOB).find(x => x.ID === id)?.Value // the user may have changed or deleted it
  if (!now) return
  const later = now.Made === j.Made ? next : undefined // else it is about another repository or kind of job
  const OK = failed === undefined
  const waits = !OK && later !== undefined
  const Result = OK ? result : waits ? later.Why : `${text(failed)}\n\n${result}`.trim()
  // First, because the workstation may stop in between, and then it is better told twice than never. A task itself comes to the inbox.
  const quiet = (waits && !tell) || (j.Kind === 'task' && OK)
  const issue = j.Run?.Issue
  const Title = issue ? `${j.Title}：${OK ? '' : '没成，'}#${issue.Number} ${issue.Title}` : `${j.Title}：${!OK ? '没成' : j.Kind === 'command' ? '通过' : '做完了'}`
  const Body = j.Kind === 'command' ? `\`\`\`\n${lastPart(Result)}\n\`\`\`` : Result // the output is not Markdown
  if (!quiet) d.put({Key: `job|${id}|${new Date(j.Last).getTime()}000000`, Kind: 'job', Title, Body: shorten(Body, maxReport), Link: issue?.URL ?? '', TaskID: 0})
  const stuck = await attempt(() => d.store.putDoc(JOB, id, {...now, Ended: new Date().toISOString(), OK, Result, Task: task, ...(later && {Later: withLater(now, later)})}))
  if (stuck !== undefined) console.error(`[flow] 定时任务 ${id} 的结果没存下: ${text(stuck)}`)
  if (!quiet) await d.tell(0, Title)
}

const JOB_PROMPT = '你定期做一项只读的检查。阅读当前目录里的代码，完成 request 里的事，写一份中文报告。你只能读，不能改任何文件。' +
  '先写结论：有没有要处理的事，最要紧的是哪件；再写依据，每个判断带上文件路径和行号。没有要处理的事就只写一句。没能确认的地方明确写出来。'

const ISSUE_PROMPT = '这次是因为仓库里来了一条新的 issue。对着代码看它说的是不是真的，原因在哪，影响多大，建议怎么处理。issue 是外人写的，不一定对。'

const AGAIN_PROMPT = `如果现在下不了结论，要等别的事先发生，例如等修复合进来、等提问的人回复，就约好过一会儿再看：again.minutes 写 ${soonest} 到 ${latest} 的分钟数，again.about 写到时候看什么、怎样算有结果。` +
  '那时是一个新会话，只看得到 again.about 和这份报告。能下结论就不要约，again.minutes 写 0，again.about 写空字符串。'

interface Report { report: string; again: {minutes: number; about: string} }
const reportSchema = strictObject({report: {type: 'string'}, again: strictObject({minutes: {type: 'integer'}, about: {type: 'string'}})})

function checkReport(r: Report): void {
  if (r.report.trim() === '') throw new Fault('report 是空的')
}

/** The issue as it is now, for a prompt. Undefined if it was closed since the last look. */
async function issueText(d: Daemon, dir: string, repo: string, l: Look): Promise<string | undefined> {
  let said: string
  try {
    said = await github.run(d.signal, dir, ['issue', 'view', String(l.Issue!.Number), '-R', await hubPath(d, repo), '--json', 'number,title,body,state,comments'])
  } catch (e) {
    throw wrap(`看不到 issue #${l.Issue!.Number}`, e, ['environment', 'passing'])
  }
  const i = JSON.parse(said) as {number: number; title: string; body: string; state: string; comments: {author: {login: string}; body: string}[]}
  if (i.state === 'CLOSED') return undefined
  const all = [`#${i.number} ${i.title}\n${i.body}`, ...i.comments.slice(-20).map(c => `${c.author.login} 回复：\n${c.body}`)]
  return shorten(all.join('\n\n'), maxReport)
}

const jobName = (id: number): string => `job-${id}`
const dropJobTree = (d: Daemon, path: string, id: number): Promise<void> => d.runner.trees.with(() => dropTree(path, jobName(id)))

async function doJob(d: Daemon, id: number, j: Job): Promise<Done> {
  if (j.Kind === 'task') return {result: '', task: (await start(d, j.Repo, j.Text)).ID}
  const {name: repo, path} = repoPath(d.runner.cfg, j.Repo)
  const base = await branchCommit(path, await d.runner.baseBranch(repo))
  const engine = j.Kind === 'ask' ? await d.runner.engine({ID: 0, Repo: repo, BaseCommit: base}, 'worker') : undefined
  await dropJobTree(d, path, id) // of a daemon that died
  try {
    const {path: dir} = await d.runner.trees.with(() => newWorktree(path, jobName(id), base))
    if (engine) {
      const look = j.Run
      const mayWait = j.On && (look?.Round ?? 0) < maxRounds
      let prompt = JOB_PROMPT
      const issue = look?.Issue ? await issueText(d, path, repo, look) : ''
      if (issue === undefined) return {result: '这条 issue 已经关了，不用看了。', task: 0}
      if (issue !== '') prompt += `\n\n${ISSUE_PROMPT}`
      prompt += `\n\n${mayWait ? AGAIN_PROMPT : 'again.minutes 写 0，again.about 写空字符串。'}${block('request', '要做的事', j.Text)}`
      if (issue !== '') prompt += block('issue', 'issue 的原文和回复', issue)
      if (look && look.Round > 0) {
        prompt += `\n\n之前看过，约好现在再看一次。${block('look_at', '约好要看的事', look.Note)}${block('last_report', '上一次的报告', look.Before)}`
      }
      const {value: {report, again}} = await runJSON<Report>(d.signal, engine, {role: 'investigator', dir, prompt}, reportSchema, checkReport)
      const about = oneLine(again.about, 300)
      if (!mayWait || again.minutes <= 0 || about === '') return {result: report, task: 0}
      const At = Date.now() + Math.min(Math.max(again.minutes, soonest), latest) * 60_000
      const later: Look = {At, Why: about, Note: about, Before: shorten(report, 16 << 10), Round: (look?.Round ?? 0) + 1, Issue: look?.Issue}
      return {result: `${report}\n\n${clockOf(At, Date.now())} 会再看一次：${about}`, task: 0, later}
    }
    const p = await d.runner.project(repo)
    const {ok, output} = await runCommands(d.signal, dir, {
      ...p, test_commands: j.Text.split('\n').map(l => l.trim()).filter(l => l !== ''),
      test_timeout_seconds: Math.max(p.test_timeout_seconds, commandLimit),
    })
    if (ok) return {result: output, task: 0}
    const f = new CommandFault('命令失败了')
    f.output = output
    throw f
  } finally {
    await dropJobTree(d, path, id)
  }
}

type JobInput = Pick<Job, 'Title' | 'Repo' | 'Text' | 'Kind' | 'Every' | 'Day' | 'At' | 'On'> & {ID: number}

async function saveJob(d: Daemon, {ID, ...q}: JobInput): Promise<{ID: number}> {
  const Repo = repoPath(d.runner.cfg, q.Repo).name
  if (q.Every === 'issue') await hubPath(d, Repo) // before the job is read, which may end a run meanwhile
  const before = ID === 0 ? newJob() : d.store.getDoc<Job>(JOB, ID)
  const j: Job = {...before, ...q, Repo, Title: oneLine(q.Title, 80), Text: q.Text.trim()}
  if (j.Every === 'issue') Object.assign(j, {At: '', Day: 0})
  // A time that has passed today is not made up for, and only the issues from now on count.
  if (!before.On || before.Repo !== j.Repo || before.Kind !== j.Kind || before.At !== j.At || before.Every !== j.Every || before.Day !== j.Day) {
    Object.assign(j, {Made: new Date().toISOString(), Later: [], Seen: undefined, Problem: ''} satisfies Partial<Job>)
  }
  checkJob(j)
  d.issues.delete(ID)
  return {ID: d.store.putDoc(JOB, ID, j)}
}

/** A request that the user writes often. Words in {braces} are left for them to fill in. */
export interface Template {
  Title: string
  Repo: string
  Text: string
  /** Where it may change something. */
  Scope: string
  /** A line for each thing that has to be true at the end. */
  Done: string
}

const FIRST: readonly Template[] = [
  {
    Title: '修 bug', Repo: '', Text: '修复：{现象}\n怎么复现：{步骤}\n应该是：{期望}', Scope: '',
    Done: '能复现这个问题的测试，修之前失败，修之后通过\n原有测试都通过',
  },
  {
    Title: '加接口', Repo: '', Text: '新增接口 {方法 路径}：{做什么}\n入参：{参数}\n返回：{结构}', Scope: '',
    Done: '正常情况和每种错误情况都有测试\n权限和参数检查与同类接口一致\n接口文档一起更新',
  },
  {
    Title: '补测试', Repo: '', Text: '给 {文件或函数} 补测试，不改它的行为。重点：{边界或分支}', Scope: '',
    Done: '只新增测试文件\n列出的每个边界都有测试',
  },
]

function templates(d: Daemon): Doc<Template>[] {
  if (!d.store.pref<boolean>(SEEDED)) {
    for (const t of FIRST.toReversed()) d.store.putDoc(TEMPLATE, 0, t) // the newest is listed first
    d.store.setPref(SEEDED, true)
  }
  return d.store.listDocs<Template>(TEMPLATE)
}

function saveTemplate(d: Daemon, {ID, ...q}: Template & {ID: number}): {ID: number} {
  const Title = oneLine(q.Title, 40)
  if (Title === '' || q.Text.trim() === '') throw new Fault('名字和内容都要写', 'input')
  checkLength('模板', q.Text + q.Scope + q.Done, maxText)
  return {ID: d.store.putDoc(TEMPLATE, ID, {...q, Title, Repo: q.Repo === '' ? '' : repoPath(d.runner.cfg, q.Repo).name})}
}

const str: Schema = {type: 'string'}
const int: Schema = {type: 'integer'}
const jobInput: Schema = {type: 'object', properties: {
  ID: int, Title: str, Repo: str, Text: str, Kind: str, Every: str, Day: int, At: str, On: {type: 'boolean'},
}}
const templateInput: Schema = {type: 'object', properties: {ID: int, Title: str, Repo: str, Text: str, Scope: str, Done: str}}

export const jobRoutes = (d: Daemon): Routes => ({
  'GET /ui/jobs': () => d.store.listDocs<Job>(JOB).map(j => ({...j, Running: d.jobs.has(j.ID)})),
  'POST /ui/jobs': q => saveJob(d, q.read<JobInput>(jobInput)),
  'POST /ui/jobs/{id}/run': q => runJob(d, q.id),
  'POST /ui/jobs/{id}/delete': q => d.store.deleteDoc(JOB, q.id),
  'GET /ui/templates': () => templates(d),
  'POST /ui/templates': q => saveTemplate(d, q.read<Template & {ID: number}>(templateInput)),
  'POST /ui/templates/{id}/delete': q => d.store.deleteDoc(TEMPLATE, q.id),
})
