import {existsSync, readFileSync} from 'node:fs'
import {basename} from 'node:path'
import appCSS from '../ui/app.css' with {type: 'text'}
import appJS from '../ui/app.js' with {type: 'text'}
import deskJS from '../ui/desk.js' with {type: 'text'}
import findJS from '../ui/find.js' with {type: 'text'}
import indexHTML from '../ui/index.html' with {type: 'text'}
import manageJS from '../ui/manage.js' with {type: 'text'}
import pagesJS from '../ui/pages.js' with {type: 'text'}
import storyJS from '../ui/story.js' with {type: 'text'}
import workJS from '../ui/work.js' with {type: 'text'}
import {engineAllowed, projectOf} from '../config.ts'
import {attempt, Fault, isKind, text} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {list, maxOutput, maxStepError, noAction, Refusal, shorten, start, status, type Handler, type Routes} from './api.ts'
import {attachment, attachmentOf, extension, maxFile, maxFiles, maxUpload} from './attach.ts'
import {backupRoutes} from './backup.ts'
import {careRoutes} from './care.ts'
import {repoChoice, ruleChoice, settingsRoutes, type CommonChoice, type RepoChoice, type RuleChoice} from './choices.ts'
import {rand256, type Daemon} from './daemon.ts'
import {workRoutes} from './code.ts'
import {stale} from './decide.ts'
import {connectorRoutes} from './connectors.ts'
import {deskRoutes, needDesk} from './desk.ts'
import {local} from './deskstore.ts'
import {goNow} from './hold.ts'
import {mark, messageOf} from './inbox.ts'
import {jobRoutes} from './jobs.ts'
import {decideClue, deleteRule, rulesPage, saveRule, stats, type RuleInput} from './learn.ts'
import {ciRoutes, fixOf, type Checked} from './ci.ts'
import {leakRoutes, shownLeaks, type Leak} from './leaks.ts'
import {saidIn} from './media.ts'
import {phoneRoutes} from './phone.ts'
import {buttons, clean, decisionOf, emptyView, fill, modes, words, type View} from './page.ts'
import {readyRoutes} from './ready.ts'
import {ownFile, type OwnFile} from './repofile.ts'
import {repoListRoutes} from './repolist.ts'
import {isRepo, repoNames, repoPath, repoPlaces} from './repos.ts'
import {sorted} from './rules.ts'
import {sourceRoutes} from './sources.ts'
import {hashOf} from './store.ts'
import {tell, type Story} from './story.ts'
import {studyRoutes} from './study.ts'
import {track, type Leg} from './track.ts'
import {undoOf, undoRoutes, type Undo} from './undo.ts'
import {isFinal, isWaiting, type Mode, type Outcome, type State, type Task, type Version} from './types.ts'

const loginLifetime = 5 * 60_000
const sessionLifetime = 7 * 24 * 3_600_000

const str: Schema = {type: 'string'}
const int: Schema = {type: 'integer'}
const bool: Schema = {type: 'boolean'}
const strs: Schema = {type: 'array', items: str}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

/**
 * Opens the workstation in the user's browser, at a task unless id is 0. The link works once. Only the page it opens
 * gets a session, and only a session can decide, so agents, who reach the daemon through /api/, cannot.
 */
export async function openUI(d: Daemon, id: number): Promise<void> {
  const key = rand256()
  d.store.addKey('login', key, new Date(Date.now() + loginLifetime))
  // The browser does not send a fragment to any server.
  const failed = await attempt(() => d.open(`${d.url}/#k=${key}&t=${id}`))
  if (failed !== undefined) throw new Fault(`打开浏览器失败: ${text(failed).replaceAll(key, '…')}`)
}

const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'"

/** Serves a file of the workstation. The files hold no secrets, so they need no session. */
const file = (content: string, type: string): Handler => () =>
  new Response(content, {headers: {'Content-Type': `${type}; charset=utf-8`, 'Content-Security-Policy': POLICY}})

/** The routes that need no session. */
export const publicRoutes = (d: Daemon): Routes => ({
  'GET /': file(indexHTML, 'text/html'),
  'GET /app.js': file(appJS, 'text/javascript'),
  'GET /desk.js': file(deskJS, 'text/javascript'),
  'GET /find.js': file(findJS, 'text/javascript'),
  'GET /work.js': file(workJS, 'text/javascript'),
  'GET /manage.js': file(manageJS, 'text/javascript'),
  'GET /pages.js': file(pagesJS, 'text/javascript'),
  'GET /story.js': file(storyJS, 'text/javascript'),
  'GET /app.css': file(appCSS, 'text/css'),
  'POST /ui/login': q => login(d, q.read<{Key: string}>(obj({Key: str})).Key),
})

/** Exchanges the key of a link for a session. */
function login(d: Daemon, key: string): {Session: string} {
  if (!d.store.useKey('login', key)) throw new Refusal(403, '链接无效或已用过，请重新打开工作站')
  const Session = rand256()
  d.store.addKey('session', Session, new Date(Date.now() + sessionLifetime))
  return {Session}
}


/**
 * The routes for holders of a session. It is a header and not a cookie, because cookies also go to every other server
 * on 127.0.0.1, whatever its port.
 */
export const sessionRoutes = (d: Daemon): Routes => ({
  ...settingsRoutes(d),
  ...readyRoutes(d),
  ...repoListRoutes(d),
  ...learnRoutes(d),
  ...deskRoutes(d),
  ...workRoutes(d),
  ...studyRoutes(d),
  ...jobRoutes(d),
  ...sourceRoutes(d),
  ...connectorRoutes(d),
  ...backupRoutes(d),
  ...careRoutes(d),
  ...undoRoutes(d),
  ...leakRoutes(d),
  ...ciRoutes(d),
  ...phoneRoutes(d),
  'GET /ui/state': () => {
    d.seen = Date.now()
    return board(d)
  },
  'GET /ui/history': () => finished(d),
  'GET /ui/tasks/{id}': q => detail(d, q.id),
  'POST /ui/tasks': {limit: maxUpload, run: q => handOver(d, q.read<Handover>(handover))},
  'GET /ui/tasks/{id}/files/{name}': q => {
    const path = attachment(d.runner.files, q.id, q.params.name ?? '')
    return path === undefined ? new Response('没有这个文件', {status: 404}) : new Response(Bun.file(path))
  },
  'POST /ui/tasks/{id}/pause': q => d.requestCancel(q.id),
  'POST /ui/tasks/{id}/now': q => goNow(d, q.id),
  'POST /ui/tasks/{id}/urgent': q => {
    const {On} = q.read<{On: boolean}>(obj({On: bool}))
    d.runner.setUrgent(d.store.getTask(q.id).ID, On)
  },
  'POST /ui/tasks/{id}/decide': q => submit(d, q.id, q.read<Submission>(obj({
    Action: str, Digest: str, Draft: str, Feedback: str, Answers: strs, CancelSeen: bool,
  }))),
  'GET /ui/repos': () => repos(d),
})

const learnRoutes = (d: Daemon): Routes => ({
  'GET /ui/rules': () => rulesPage(d.store),
  'POST /ui/rules': q => {
    const given = q.read<RuleInput>(obj({ID: int, Repo: str, Why: str, Paths: strs, Keywords: strs, Risk: str, Size: str, Files: strs, On: bool}))
    const saved = saveRule(d.store, {...given, Repo: repoPath(d.runner.cfg, given.Repo).name})
    if (d.desk) mark(d.desk, [`rule|${saved.ID}`], {Done: true})
    return saved
  },
  'POST /ui/rules/{id}/delete': q => deleteRule(d.store, q.id),
  'POST /ui/clues/{id}': q => {
    decideClue(d.store, q.id, q.read<{Wrong: boolean}>(obj({Wrong: bool})).Wrong)
    if (d.desk) mark(d.desk, [`clue|${q.id}`], {Done: true})
  },
  'GET /ui/stats': () => stats(d.store),
})

interface Handover { Repo: string; Request: string; After: number; Urgent: boolean; Inbox: string[]; Todo: number; Files: {Name: string; Data: string}[] }
const handover = obj({Repo: str, Request: str, After: int, Urgent: bool, Inbox: strs, Todo: int, Files: {type: 'array', items: obj({Name: str, Data: str})}})

/** Starts a task with the messages and the todo that it comes from. The user has seen the quoted messages in the dialog. */
async function handOver(d: Daemon, q: Handover): Promise<Task> {
  const k = q.Inbox.length > 0 || q.Todo !== 0 ? needDesk(d) : undefined
  const quoted = new Set<string>()
  const files = q.Files.map(attachmentOf)
  const quote = (chat: string, who: string, said: string, given: Date | string) => {
    const at = new Date(given)
    const when = `${at.getMonth() + 1}月${at.getDate()}日 ${local(at).slice(11, 16)}`
    quoted.add(`- ${[chat, who, when].join(' ').trim()}：${said}`)
  }
  if (k && q.Todo !== 0) {
    const todo = ifFound(() => k.store.getTodo(q.Todo))
    if (!todo) throw new Fault('没有这个待办', 'input')
    for (const c of todo.contexts) quote(c.chat_name, c.sender_name, c.text, c.timestamp)
  }
  for (const key of k ? q.Inbox.filter(x => x.startsWith('msg|')) : []) {
    const m = messageOf(k!, key)
    quote(m.chat_name, m.sender_name, saidIn(m), m.created_at)
    const file = m.media_path !== '' && existsSync(m.media_path) ? {Name: m.media_name || m.media_type, Data: readFileSync(m.media_path)} : undefined
    if (file && files.length < maxFiles && file.Data.length <= maxFile && extension(file.Data) !== '') files.push(file)
  }
  let request = q.Request.trim()
  if (request !== '' && quoted.size > 0) request += `\n\n这件事来自下面的聊天，原文：\n${[...quoted].join('\n')}`
  const t = await start(d, q.Repo, request, files, {After: q.After, Urgent: q.Urgent})
  const after = (what: string, fn: () => void) => {
    try {
      fn()
    } catch (e) {
      throw new Fault(`${t.ID} 号任务已经开始，但${what}: ${text(e)}`) // without the cause, which could turn it into a 404
    }
  }
  if (k && q.Todo !== 0) {
    after('待办没能连上它', () => { // read again, because the user may have changed it meanwhile
      k.store.saveTodo({...k.store.getTodo(q.Todo), flow_task: t.ID, status: 'IN_PROGRESS', updated_at: new Date()})
    })
  }
  if (k) after('收件箱没更新', () => mark(k, q.Inbox, {Done: true}))
  return t
}

/** What the user entered on a card. Digest and Draft name what the card showed. */
interface Submission { Action: string; Digest: string; Draft: string; Feedback: string; Answers: string[]; CancelSeen: boolean }

async function submit(d: Daemon, id: number, q: Submission): Promise<Task> {
  if (!buttons.has(q.Action)) throw noAction()
  const c = await d.runner.shown(id)
  if (q.Digest !== c.digest) throw stale()
  const decision = decisionOf(c, q.Action, {Draft: q.Draft, Feedback: clean(q.Feedback), Answers: q.Answers.map(clean)})
  return d.runner.decide(d.signal, {...decision, cancelRequested: q.CancelSeen})
}

/** A task in the lists and on the graph. */
interface Row {
  ID: number
  Repo: string
  Title: string
  State: State
  Mode: Mode
  Rework: number
  Stalled: boolean
  /** Why nothing works on it for now. */
  Held: string
  Urgent: boolean
  /** What became of taking its merge back, '' if nobody asked for that. */
  Undo: Undo['State'] | ''
  CancelRequested: boolean
  /** Hash, so that the page notices a new one. */
  Draft: string
  UpdatedAt: Date
  MR: string
  Track: Leg[]
  /** Of a finished task. */
  Outcome?: Outcome
}

/** Runs fn, and returns undefined for what the store does not have. */
function ifFound<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch (e) {
    if (isKind(e, 'notFound')) return undefined
    throw e
  }
}

function rowOf(d: Daemon, t: Task): Row {
  const mode = ifFound(() => d.store.getVersion(t.ID, t.Version))?.Mode ?? ''
  return {
    ID: t.ID, Repo: t.Repo, Title: t.Title, State: t.State, Mode: mode, Rework: t.Rework, Stalled: t.Stalled ?? false,
    Held: t.Held ?? '', Urgent: d.runner.urgent(t.ID), Undo: undoOf(d, t.ID)?.State ?? '',
    CancelRequested: t.CancelRequested,
    Draft: hashOf(clean(t.Draft)), UpdatedAt: t.UpdatedAt, MR: t.MR, Track: track(t, mode, d.store.listSteps(t.ID)),
  }
}

/** Has the tasks that are not finished or were finished in the last day. */
function board(d: Daemon): {Now: Date; Tasks: Row[]; Repos: string[]; Titles: Record<string, string>; Words: typeof words; Modes: typeof modes} {
  const Now = new Date()
  const Titles = Object.fromEntries((d.runner.cfg.dispatcher.repos ?? []).filter(r => r.title !== '').map(r => [r.name, r.title]))
  const shown = list(d).filter(t => !isFinal(t.State) || Now.getTime() - t.UpdatedAt.getTime() <= 24 * 3_600_000)
  return {Now, Tasks: shown.map(t => rowOf(d, t)), Repos: repoNames(d.runner.cfg), Titles, Words: words, Modes: modes}
}

const finished = (d: Daemon): Row[] => d.store.listTasks()
  .filter(t => isFinal(t.State))
  .sort((a, b) => b.UpdatedAt.getTime() - a.UpdatedAt.getTime())
  .map(t => ({...rowOf(d, t), Outcome: ifFound(() => d.store.getOutcome(t.ID))}))

/** Everything about one task. Attached are names. */
async function detail(d: Daemon, id: number): Promise<View & {Report: string; Attached: string[]; Story: Story; CI: Pick<Checked, 'State' | 'URL'> | null; Fixes: number; Undo: Undo | null; Leaks: Leak[]; Urgent: boolean}> {
  const s = await status(d, id)
  const c = await d.runner.shown(id)
  let v: View
  if (isWaiting(c.task.State)) v = await fill(d, c)
  else {
    v = {...emptyView(), Task: c.task, Version: c.version, Digest: c.digest, Steps: d.store.listSteps(id)}
    if (isFinal(c.task.State)) v.Outcome = ifFound(() => d.store.getOutcome(id)) ?? v.Outcome
  }
  const task = {...v.Task, Stalled: s.Task.Stalled, Held: s.Task.Held ?? ''}
  const ci = d.pipelines.last.get(id)
  const versions = new Map<number, Version>()
  for (let n = 1; n <= task.Version; n++) {
    const known = ifFound(() => d.store.getVersion(id, n))
    if (known) versions.set(n, known)
  }
  return {
    CI: ci ? {State: ci.State, URL: ci.URL} : null, Fixes: fixOf(d, id),
    Undo: undoOf(d, id), Leaks: task.State === 'AWAITING_MERGE' ? shownLeaks(d, id) : [], Urgent: d.runner.urgent(id),
    ...v, Task: task, Report: s.Report, Attached: d.runner.attached(id).map(p => basename(p)), Story: tell(task, versions, v.Steps),
    // What an engine answered is JSON for the program; the view has what matters.
    Steps: v.Steps.map(x => ({...x, Error: shorten(x.Error, maxStepError), Output: x.Engine === '' ? shorten(x.Output, maxOutput) : ''})),
  }
}

/** What the config says about a repository. */
interface RepoInfo {
  Name: string
  BaseBranch: string
  Tests: string[]
  Engines: string[]
  Rules: RuleChoice[]
  Confirmed: boolean
  Configured: boolean
  /** What the repository brings. */
  File: Omit<OwnFile, 'HardRules'> & {HardRules: RuleChoice[]}
  /** What the user has set for it. */
  Mine: RepoChoice
  Title: string
  Path: string
  /** There is no repository at Path any more. */
  Lost: boolean
}

interface ReposPage {
  Repos: RepoInfo[]
  Engines: EngineInfo[]
  Out: {Name: string; Title: string; Path: string}[]
  Common: CommonChoice
}

/** Read and Write say why it cannot be used for that, '' if it can. Checking is what the doctor does now. */
interface EngineInfo { Name: string; Read: string; Write: string; Checking: string }

async function repos(d: Daemon): Promise<ReposPage> {
  const {cfg, engines} = d.runner
  const places = repoPlaces(cfg).sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name, 'zh'))
  const all = sorted(Object.keys(engines))
  const unfit = async (name: string, write: boolean): Promise<string> => {
    const why = await attempt(() => d.runner.qualified?.(name, write))
    return why === undefined ? '' : text(why)
  }
  const Repos = await Promise.all(places.filter(r => !r.out).map(async ({name: n, title: Title, path: Path}): Promise<RepoInfo> => {
    const [p, own, brought, base] = [await d.runner.project(n), projectOf(cfg, n), await ownFile(d.runner, n), await d.runner.baseBranch(n)]
    return {
      Name: n, Title, Path, Lost: !isRepo(Path), BaseBranch: base, Tests: p.test_commands, Engines: all.filter(e => engineAllowed(p, e)), Rules: p.hard_rules.map(ruleChoice),
      Confirmed: p.hard_rules_confirmed, File: {...brought, HardRules: brought.HardRules.map(ruleChoice)}, Mine: repoChoice(own),
      Configured: p.test_commands.length > 0 || own.hard_rules.length > 0 || brought.Hash !== '' || own.base_branch !== '',
    }
  }))
  const Engines = await Promise.all(all.map(async (e): Promise<EngineInfo> =>
    ({Name: e, Read: await unfit(e, false), Write: await unfit(e, true), Checking: d.checks.get(e) ?? ''})))
  const common = cfg.dispatcher.common ?? {allowed_engines: [], hard_rules: []}
  return {
    Repos, Engines, Out: places.filter(r => r.out).map(r => ({Name: r.name, Title: r.title, Path: r.path})),
    Common: {Engines: common.allowed_engines, Rules: common.hard_rules.map(ruleChoice)},
  }
}
