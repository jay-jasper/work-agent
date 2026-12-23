import {randomUUID} from 'node:crypto'
import {isAbsolute} from 'node:path'
import type {Config} from '../config.ts'
import {Fault, isKind, text} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {checkLength, maxFeedback, Refusal, type Asked, type Handler, type Routes} from './api.ts'
import {dailyPlan, link, setDailyPlan, type DailyPlan} from './brief.ts'
import {answering, collecting, titles, type Collecting} from './connectors.ts'
import type {Daemon} from './daemon.ts'
import {DeskStore, newTodo, type ChatSummary, type Message, type Note, type WorkTask} from './deskstore.ts'
import {searchPages} from './knowledge.ts'
import {inbox, mark, markInbox, messageOf, messageRef, search} from './inbox.ts'
import {repoTitle} from './repos.ts'
import {reportText} from './reporter.ts'
import {saidIn} from './media.ts'
import {replyRoutes} from './reply.ts'
import {events, type Happening} from './sources.ts'
import type {Store} from './store.ts'
import {addDays, complete, dayText, midnight, parseDue, repeats} from './todos.ts'
import {NEVER} from './types.ts'

const maxTitle = 2 << 10 // bytes
const maxText = 256 << 10

/** The user's own side of the workstation: todos, messages, reports and notes. */
export interface Desk { readonly store: DeskStore; readonly flow: Store }

export const noDesk = (): Fault => new Refusal(404, '没有接上个人数据，daemon.log 里有原因')

export function needDesk(d: Daemon): Desk {
  if (!d.desk) throw noDesk()
  return d.desk
}

/**
 * Returns undefined when the data cannot be used; coding tasks go on without it. A relative path is not used, because
 * the daemon does not run in the directory it is meant for.
 */
export function openDesk(cfg: Config, flow: Store): Desk | undefined {
  if (!isAbsolute(cfg.storage.db_path)) return undefined
  try {
    return {store: new DeskStore(cfg.storage.db_path), flow}
  } catch (e) {
    console.error(`[flow] 个人数据打不开: ${text(e)}`)
    return undefined
  }
}

const str: Schema = {type: 'string'}
const int: Schema = {type: 'integer'}
const bool: Schema = {type: 'boolean'}
const strs: Schema = {type: 'array', items: str}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

/** What Due and Repeat of a request are when it does not have them: the todo keeps its own. '' takes them away. */
const KEEP = '\0'
const kept: Schema = {type: 'string', default: KEEP}
const todoInput = obj({
  ID: int, Title: str, Detail: str, Project: str, Priority: str, From: str, Status: str, Due: kept, Repeat: kept, Inbox: strs,
})
interface TodoInput {
  /** 0 for a new one. */
  ID: number
  Title: string
  Detail: string
  Project: string
  Priority: string
  From: string
  Status: string
  Due: string
  Repeat: string
  /** Items that the todo settles. Messages among them become its source. */
  Inbox: string[]
}

export function deskRoutes(d: Daemon): Routes {
  const on = (fn: (k: Desk, q: Asked) => unknown): Handler => q => fn(needDesk(d), q)
  return {
    ...replyRoutes(d),
    'GET /ui/desk': on(k => overview(d, k)),
    'GET /ui/inbox': on(k => inbox(k, new Date())),
    'POST /ui/inbox': on((k, q) => markInbox(k, q.read(obj({Keys: strs, Done: bool, Until: str})))),
    'GET /ui/search': on((k, q) => {
      const asked = q.query.get('q') ?? ''
      const hits = search(k, asked, repo => repoTitle(d.runner.cfg, repo))
      return {...hits, Pages: searchPages(d.home, asked), Todos: hits.Todos.map(forPage)}
    }),
    'GET /ui/messages': on((k, {query}) => k.store.findMessages({
      platform: query.get('platform') ?? '', chat: query.get('chat') ?? '', text: (query.get('q') ?? '').trim(), mentions: !!query.get('mentions'),
      limit: 200,
    })),
    'GET /ui/chats': on(chats),
    'GET /ui/report': on((k, {query}) => report(k, query.get('date') ?? '', query.get('kind') === 'weekly', !!query.get('fresh'))),
    'POST /ui/report': on((k, q) => {
      const {Date: date, Content} = q.read<{Date: string; Content: string}>(obj({Date: str, Content: str}))
      day(date)
      checkLength('日报', Content, maxText)
      k.store.saveReport(date, Content)
    }),
    'GET /ui/daily': on(() => dailyPlan(d)),
    'POST /ui/daily': on((_, q) => setDailyPlan(d, q.read<DailyPlan>(obj({Morning: str, Evening: str, Weekend: bool})))),
    'GET /ui/notes': on(k => k.store.listNotes()),
    'POST /ui/notes': on((k, q) => saveNote(k, q.read(obj({ID: str, Title: str, Content: str})))),
    'POST /ui/notes/delete': on((k, q) => {
      const {ID} = q.read<{ID: string}>(obj({ID: str}))
      found('这条笔记已经不在了', () => k.store.deleteNote(ID))
    }),
    'POST /ui/todos': on((k, q) => forPage(saveTodo(k, q.read<TodoInput>(todoInput)))),
    'POST /ui/todos/delete': on((k, q) => k.store.deleteTodo(q.read<{ID: number}>(obj({ID: int})).ID)),
  }
}

/** Without what only the program needs. */
const forPage = (t: WorkTask) => ({...t, reminded: undefined})

/** Runs fn, and says what is missing in words for the user: the general answer for that speaks of agent tasks. */
function found<T>(missing: string, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    throw isKind(e, 'notFound') ? new Fault(missing, 'input') : e
  }
}

interface Overview {
  /** Open ones, and those done in the last 3 days. */
  Todos: ReturnType<typeof forPage>[]
  Mentions: Message[]
  /** NEVER without any. */
  LastMessage: Date
  /** Today's report is saved. */
  Reported: boolean
  Notes: Note[]
  /** Items that wait. */
  Inbox: number
  Collect: Collecting
  /** What the page calls the chat services. */
  Platforms: Record<string, string>
  Answering: ReturnType<typeof answering>
  /** Of today. */
  Events: Happening[]
}

function overview(d: Daemon, k: Desk): Overview {
  const now = new Date()
  const today = midnight(now)
  return {
    Todos: k.store.listTodos(500).filter(t => t.status !== 'DONE' || now.getTime() - t.updated_at.getTime() <= 72 * 3_600_000).map(forPage),
    Mentions: k.store.findMessages({mentions: true, since: addDays(now, -7), limit: 30}),
    LastMessage: k.store.findMessages({limit: 1})[0]?.created_at ?? NEVER,
    Reported: !!k.store.getReport(dayText(now))?.content_markdown,
    Notes: k.store.listNotes().slice(0, 5),
    Inbox: inbox(k, now).Items.length,
    Collect: collecting(d),
    Platforms: titles(d), Answering: answering(d),
    Events: events(k.flow, today, addDays(today, 1)),
  }
}

const chats = (k: Desk): ChatSummary[] => k.store.platforms()
  .flatMap(p => k.store.listChats(p, 200))
  .sort((a, b) => Date.parse(b.last_message_at) - Date.parse(a.last_message_at))

/** Creates a todo or changes one. Empty fields of an existing one stay as they are, except Detail. */
function saveTodo(k: Desk, q: TodoInput): WorkTask {
  const bad = (why: string) => new Fault(why, 'input')
  const title = q.Title.trim()
  if (!['', 'TODO', 'IN_PROGRESS', 'BLOCKED', 'DONE'].includes(q.Status) || !['', 'High', 'Medium', 'Low'].includes(q.Priority)) {
    throw bad('待办的状态或优先级不对')
  }
  checkLength('标题', title, maxTitle)
  checkLength('说明', q.Detail, maxFeedback)
  const now = new Date()
  const old = q.ID === 0 ? undefined : found('没有这个待办', () => k.store.getTodo(q.ID))
  const t = old ?? newTodo({task_key: `DESK-${now.getTime()}-${randomUUID().slice(0, 8)}`, issue_type: 'Task', priority: 'Medium', created_at: now})
  if (!old || title !== '') { // a change of only the status sends no title
    if (title === '') throw bad('待办要有一句话')
    t.title = title
    t.description = q.Detail.trim()
  }
  if (q.Due !== KEEP) t.due = q.Due
  if (q.Repeat !== KEEP) t.repeat = q.Repeat
  if (t.repeat !== '' && t.due === '') t.due = dayText(now)
  if (!repeats.includes(t.repeat)) throw bad('没有这种重复方式')
  if (t.due !== '') parseDue(t.due)
  const finish = q.Status === 'DONE' && t.status !== 'DONE'
  if (q.Status !== '' && !finish) t.status = q.Status
  if (q.Priority !== '') t.priority = q.Priority
  if (q.Project !== '') t.project_name = q.Project
  if (q.From !== '' && !old) t.contexts = [{platform: '', chat_name: '', sender_name: '', text: q.From, timestamp: now}]
  for (const key of q.Inbox.filter(key => key.startsWith('msg|'))) {
    const m = messageOf(k, key)
    t.contexts.push({platform: m.platform, chat_name: m.chat_name, sender_name: m.sender_name, text: saidIn(m), timestamp: m.created_at})
  }
  t.updated_at = now
  if (finish) complete(k, t, now)
  else k.store.saveTodo(t)
  mark(k, q.Inbox, {Done: true})
  return t
}

function saveNote(k: Desk, q: {ID: string; Title: string; Content: string}): Note {
  checkLength('标题', q.Title, maxTitle)
  checkLength('笔记', q.Content, maxText)
  const now = new Date()
  const n = q.ID === ''
    ? {id: '', title: '', content: '', category: 'scratchpad', tags: [], created_at: now, updated_at: now}
    : found('这条笔记已经不在了', () => k.store.getNote(q.ID))
  n.title = q.Title.trim()
  n.content = q.Content
  k.store.saveNote(n)
  return n
}

/** The start of a day given as 2006-01-02. */
export function day(s: string): Date {
  const {at, timed} = parseDue(s)
  if (timed) throw new Fault(`日期不对: ${JSON.stringify(s)}`, 'input')
  return midnight(at)
}

/**
 * Returns the saved report of a day or, without one or when fresh is asked for, a new draft that is not saved. A weekly
 * one covers the 7 days up to date and is never saved, because the table has one report a day.
 */
export function report(k: Desk, date: string, weekly: boolean, fresh: boolean): {Content: string; Saved: boolean} {
  const end = day(date)
  const start = weekly ? addDays(end, -6) : end
  const saved = weekly || fresh ? '' : k.store.getReport(date)?.content_markdown
  if (saved) return {Content: saved, Saved: true}

  const found = k.store.events(dayText(start), date)
  let content = reportText(weekly, dayText(start), date, found, k.store.openEvents())
  for (const e of found) {
    if (e.raw_message_id === 0 || e.key_summary === '' || !content.includes(e.key_summary)) continue
    const [m] = k.store.findMessages({row: e.raw_message_id, limit: 1})
    if (m) content = linkFirst(content, e.key_summary, messageRef(m))
  }
  const during = (t: Date) => t >= start && t < addDays(end, 1)
  const done = k.store.listTodos(5000).filter(t => t.status === 'DONE' && during(t.updated_at)).map(t => `- ${link(t.title, `todo/${t.id}`)}`)
  const coded = k.flow.listTasks().filter(t => t.State === 'DONE' && during(t.UpdatedAt)).map(t => `- ${link(t.Title, `task/${t.ID}`)}，${t.Repo}`)
  if (done.length > 0) content += `\n\n### 做完的待办\n${done.join('\n')}`
  if (coded.length > 0) content += `\n\n### agent 完成的任务\n${coded.join('\n')}`
  return {Content: content, Saved: false}
}

/** Makes the first s in content a link, but not inside a link that is already there. */
function linkFirst(content: string, s: string, ref: string): string {
  let done = false
  return content.replace(new RegExp(`\\[[^\\]]*\\]\\(#msg/[^)]*\\)|${RegExp.escape(s)}`, 'g'), m => {
    if (done || m !== s) return m
    done = true
    return link(s, ref)
  })
}
