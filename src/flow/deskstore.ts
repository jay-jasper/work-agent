import {Database, type SQLQueryBindings} from 'bun:sqlite'
import {chmodSync, closeSync, existsSync, mkdirSync, openSync} from 'node:fs'
import {dirname} from 'node:path'
import {Fault, wrap} from '../errors.ts'
import {NEVER} from './types.ts'

// The first version of the program, in Go, reads and writes the same file and has more tables in it, which stay as
// they are. Do not change a table without a way back.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS raw_messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	platform TEXT NOT NULL, chat_id TEXT NOT NULL, chat_name TEXT, sender_id TEXT NOT NULL, sender_name TEXT,
	message_id TEXT NOT NULL, thread_id TEXT, text TEXT NOT NULL,
	is_self BOOLEAN DEFAULT 0, is_mention_me BOOLEAN DEFAULT 0,
	created_at TEXT NOT NULL, status TEXT DEFAULT 'pending', processed_at TEXT,
	UNIQUE(platform, chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS classified_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	raw_message_id INTEGER, category TEXT NOT NULL, project_topic TEXT, action_items TEXT, key_summary TEXT,
	importance INTEGER DEFAULT 1, is_resolved BOOLEAN DEFAULT 0, event_time TEXT NOT NULL,
	FOREIGN KEY(raw_message_id) REFERENCES raw_messages(id)
);
CREATE TABLE IF NOT EXISTS daily_reports (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	report_date TEXT NOT NULL UNIQUE, content_markdown TEXT NOT NULL, generated_at TEXT NOT NULL, model_used TEXT
);
CREATE TABLE IF NOT EXISTS work_tasks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	task_key TEXT UNIQUE NOT NULL, project_name TEXT NOT NULL, issue_type TEXT NOT NULL, priority TEXT NOT NULL,
	title TEXT NOT NULL, description TEXT NOT NULL,
	affected_files TEXT NOT NULL DEFAULT '[]', action_items TEXT NOT NULL DEFAULT '[]', contexts TEXT NOT NULL DEFAULT '[]',
	status TEXT NOT NULL DEFAULT 'TODO', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, external_jira_key TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_work_tasks_status ON work_tasks(status);
CREATE INDEX IF NOT EXISTS idx_work_tasks_project ON work_tasks(project_name);
CREATE INDEX IF NOT EXISTS idx_work_tasks_updated ON work_tasks(updated_at);
CREATE TABLE IF NOT EXISTS notes (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL,
	category TEXT NOT NULL DEFAULT 'scratchpad', tags TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_category ON notes(category);
CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at);
CREATE TABLE IF NOT EXISTS inbox_items (
	key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, link TEXT NOT NULL,
	task_id INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_marks (key TEXT PRIMARY KEY, done INTEGER NOT NULL, until TEXT NOT NULL, marked_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS message_views (message INTEGER PRIMARY KEY, need TEXT NOT NULL, project TEXT NOT NULL, gist TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS raw_messages_mentions ON raw_messages(is_mention_me, created_at);`

/** Columns that came after the first release of a table. */
const ADDED = [
  ['raw_messages', 'media_type', "TEXT DEFAULT ''"],
  ['raw_messages', 'media_name', "TEXT DEFAULT ''"],
  ['raw_messages', 'media_size', 'INTEGER DEFAULT 0'],
  ['raw_messages', 'media_path', "TEXT DEFAULT ''"],
  // What a downloaded file says: wait (nobody has read it), done or failed. The text is then what it says or why not.
  ['raw_messages', 'media_state', "TEXT DEFAULT ''"],
  ['raw_messages', 'media_text', "TEXT DEFAULT ''"],
  ['work_tasks', 'due', "TEXT NOT NULL DEFAULT ''"],
  ['work_tasks', 'repeat', "TEXT NOT NULL DEFAULT ''"],
  ['work_tasks', 'flow_task', 'INTEGER NOT NULL DEFAULT 0'],
  ['work_tasks', 'reminded', "TEXT NOT NULL DEFAULT ''"],
] as const

/** A chat message. The names are those of the page and of the first version. */
export interface Message {
  platform: string
  chat_id: string
  chat_name: string
  sender_id: string
  sender_name: string
  message_id: string
  thread_id: string
  text: string
  is_self: boolean
  is_mention_me: boolean
  created_at: Date
  /** photo, document, video, … or '' */
  media_type: string
  media_name: string
  media_size: number
  /** Of the downloaded file. */
  media_path: string
  media_state: '' | 'wait' | 'done' | 'failed'
  media_text: string
}

/** Selects messages. What is not given does not restrict. */
export interface MessageFilter {
  platform?: string
  chat?: string
  row?: number
  message?: string
  /** Part of the text or of a name. */
  text?: string
  /** Like text, but all of them somewhere in the message or its names. */
  words?: string[]
  /** Only those that mention the user. */
  mentions?: boolean
  since?: Date
  limit?: number
}

/** What the model makes of a message. need '': it did not say, so the rules decide. */
export interface View { need: '' | 'act' | 'reply' | 'know' | 'none'; project: string; gist: string }
export interface Stored { row: number; message: Message }

export interface ChatSummary { platform: string; chat_id: string; chat_name: string; message_count: number; last_message_at: string }

/** What somebody said that led to a todo. */
export interface Snippet { platform: string; chat_name: string; sender_name: string; text: string; timestamp: Date | string }

/** A todo of the user. */
export interface WorkTask {
  /** 0 for a new one. */
  id: number
  task_key: string
  project_name: string
  issue_type: string
  priority: string
  title: string
  description: string
  affected_files: string[]
  action_items: string[]
  contexts: Snippet[]
  /** TODO, IN_PROGRESS, DONE or BLOCKED */
  status: string
  created_at: Date
  updated_at: Date
  external_jira_key: string
  /** 2006-01-02 or 2006-01-02T15:04 in local time, '' for none. */
  due: string
  /** '', daily, weekdays, weekly or monthly */
  repeat: string
  /** The agent task that does it, 0 for none. */
  flow_task: number
  /** The due date the user was reminded of. Not for the page. */
  reminded: string
}

export interface Note { id: string; title: string; content: string; category: string; tags: string[]; created_at: Date; updated_at: Date }

export interface Report { report_date: string; content_markdown: string; generated_at: Date; model_used: string }

/** What a message was understood as. Reports are made from it. */
export interface Event {
  /** 0 without a message. */
  raw_message_id: number
  category: string
  project_topic: string
  action_items: string[]
  key_summary: string
  importance: number
  is_resolved: boolean
  event_time: Date
}

/**
 * Something the workstation itself puts in front of the user, such as the result of a scheduled task. Messages and
 * waiting agent tasks are not stored here; only the marks on them are.
 */
export interface InboxItem {
  /** The same key again replaces the item and brings it back. */
  Key: string
  Kind: string
  Title: string
  Body: string
  Link: string
  TaskID: number
  CreatedAt: Date
}

/** What the user did with an item of any kind. */
export interface InboxMark {
  Done: boolean
  /** Hidden until then. */
  Until?: Date
}

type Row = Record<string, string | number | null>
type Values = Record<string, SQLQueryBindings>

const str = (v: unknown): string => String(v ?? '')
const list = <T>(v: unknown): T[] => {
  try {
    return (JSON.parse(str(v)) as T[] | null) ?? []
  } catch {
    return []
  }
}
const time = (v: unknown): Date => {
  const t = new Date(str(v))
  return Number.isNaN(t.getTime()) ? NEVER : t
}
const seconds = (d: Date): number => Math.floor(d.getTime() / 1000)
const two = (n: number): string => String(n).padStart(2, '0')

/** In UTC and without fractions, as the first version writes it. The texts are compared, so both have to look alike. */
const utc = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, 'Z')

/** Like utc, but in local time with its offset. */
export function local(d: Date): string {
  const off = -d.getTimezoneOffset()
  if (off === 0) return utc(d)
  const shifted = new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19)
  return `${shifted}${off < 0 ? '-' : '+'}${two(Math.trunc(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`
}

const messageOf = (r: Row): Message => ({
  platform: str(r.platform), chat_id: str(r.chat_id), chat_name: str(r.chat_name), sender_id: str(r.sender_id), sender_name: str(r.sender_name),
  message_id: str(r.message_id), thread_id: str(r.thread_id), text: str(r.text), is_self: r.is_self === 1, is_mention_me: r.is_mention_me === 1,
  created_at: time(r.created_at), media_type: str(r.media_type), media_name: str(r.media_name), media_size: Number(r.media_size ?? 0),
  media_path: str(r.media_path), media_state: str(r.media_state) as Message['media_state'], media_text: str(r.media_text),
})

const todoOf = (r: Row): WorkTask => ({
  id: Number(r.id), task_key: str(r.task_key), project_name: str(r.project_name), issue_type: str(r.issue_type), priority: str(r.priority),
  title: str(r.title), description: str(r.description), affected_files: list(r.affected_files), action_items: list(r.action_items),
  contexts: list(r.contexts), status: str(r.status), created_at: time(r.created_at), updated_at: time(r.updated_at),
  external_jira_key: str(r.external_jira_key), due: str(r.due), repeat: str(r.repeat), flow_task: Number(r.flow_task), reminded: str(r.reminded),
})

const noteOf = (r: Row): Note => ({
  id: str(r.id), title: str(r.title), content: str(r.content), category: str(r.category), tags: list(r.tags), created_at: time(r.created_at),
  updated_at: time(r.updated_at),
})

const reportOf = (r: Row): Report => ({
  report_date: str(r.report_date), content_markdown: str(r.content_markdown), generated_at: time(r.generated_at), model_used: str(r.model_used),
})

const eventOf = (r: Row): Event => ({
  raw_message_id: Number(r.raw_message_id ?? 0),
  category: str(r.category), project_topic: str(r.project_topic), action_items: list(r.action_items), key_summary: str(r.key_summary),
  importance: Number(r.importance ?? 0), is_resolved: r.is_resolved === 1, event_time: time(r.event_time),
})

const itemOf = (r: Row): InboxItem => ({
  Key: str(r.key), Kind: str(r.kind), Title: str(r.title), Body: str(r.body), Link: str(r.link), TaskID: Number(r.task_id), CreatedAt: time(r.created_at),
})

const notFound = (what: string) => new Fault(`没有找到 ${what}`, 'notFound')

export const newTodo = (given: Partial<WorkTask>): WorkTask => ({
  id: 0, task_key: '', project_name: '', issue_type: '', priority: '', title: '', description: '', affected_files: [], action_items: [], contexts: [],
  status: 'TODO', created_at: new Date(), updated_at: new Date(), external_jira_key: '', due: '', repeat: '', flow_task: 0, reminded: '', ...given,
})

export const newMessage = (given: Partial<Message>): Message => ({
  platform: '', chat_id: '', chat_name: '', sender_id: '', sender_name: '', message_id: '', thread_id: '', text: '', is_self: false, is_mention_me: false,
  created_at: new Date(), media_type: '', media_name: '', media_size: 0, media_path: '',
  media_state: '', media_text: '', ...given,
})

/** The user's own data: messages, todos, notes, reports and what is in the inbox. */
export class DeskStore {
  readonly #db: Database

  constructor(readonly path: string) {
    try {
      mkdirSync(dirname(path), {recursive: true, mode: 0o700})
      closeSync(openSync(path, 'a', 0o600)) // first, so that the file never exists with a looser mode
      this.#db = new Database(path)
      this.#db.run('PRAGMA busy_timeout=5000')
      this.#db.run('PRAGMA journal_mode=WAL')
      this.#db.run('PRAGMA synchronous=NORMAL')
      this.#db.run(SCHEMA)
      for (const [table, column, type] of ADDED) {
        const known = this.#db.query<{name: string}, []>(`PRAGMA table_info(${table})`).all()
        if (!known.some(c => c.name === column)) this.#db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
      }
      for (const p of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(p)) chmodSync(p, 0o600)
    } catch (e) {
      throw wrap('打开个人数据失败', e)
    }
  }

  close(): void {
    this.#db.close()
  }

  /** Runs fn so that all or nothing of what it stores is kept. */
  together(fn: () => void): void {
    this.#db.transaction(fn).immediate()
  }

  #all(sql: string, ...args: SQLQueryBindings[]): Row[] {
    return this.#db.query<Row, SQLQueryBindings[]>(sql).all(...args)
  }

  #one(sql: string, ...args: SQLQueryBindings[]): Row | undefined {
    return this.#db.query<Row, SQLQueryBindings[]>(sql).get(...args) ?? undefined
  }

  /** Returns how many rows changed and the id of a new one. */
  #run(sql: string, ...args: SQLQueryBindings[]): {changes: number; id: number} {
    const r = this.#db.query<Row, SQLQueryBindings[]>(sql).run(...args)
    return {changes: r.changes, id: Number(r.lastInsertRowid)}
  }

  #insert(table: string, v: Values, rest = ''): {changes: number; id: number} {
    const names = Object.keys(v)
    return this.#run(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')}) ${rest}`, ...Object.values(v))
  }

  // Messages.

  /** Stores a message and returns its row, or 0 if it is known. */
  saveMessage(m: Message): number {
    const {changes, id} = this.#insert('raw_messages', {
      platform: m.platform, chat_id: m.chat_id, chat_name: m.chat_name, sender_id: m.sender_id, sender_name: m.sender_name, message_id: m.message_id,
      thread_id: m.thread_id, text: m.text, is_self: m.is_self ? 1 : 0, is_mention_me: m.is_mention_me ? 1 : 0, created_at: local(m.created_at),
      status: 'pending', media_type: m.media_type, media_name: m.media_name, media_size: m.media_size, media_path: m.media_path,
      media_state: m.media_state, media_text: m.media_text,
    }, 'ON CONFLICT(platform, chat_id, message_id) DO NOTHING')
    return changes === 0 ? 0 : id
  }

  /** Matching messages, newest first. */
  findMessages(f: MessageFilter): Message[] {
    const where = ['1=1']
    const args: SQLQueryBindings[] = []
    const add = (cond: string, ...vals: SQLQueryBindings[]) => { where.push(cond); args.push(...vals) }
    if (f.platform) add('platform = ?', f.platform)
    if (f.chat) add('chat_id = ?', f.chat)
    if (f.row) add('id = ?', f.row)
    if (f.message) add('message_id = ?', f.message)
    if (f.mentions) add('is_mention_me = 1 AND is_self = 0')
    for (const t of f.text ? [f.text] : f.words ?? []) {
      const like = `%${t.replace(/[\\%_]/g, '\\$&')}%`
      add(String.raw`(text LIKE ? ESCAPE '\' OR media_text LIKE ? ESCAPE '\' OR sender_name LIKE ? ESCAPE '\' OR chat_name LIKE ? ESCAPE '\')`, like, like, like, like)
    }
    if (f.since) add('unixepoch(created_at) >= ?', seconds(f.since))
    const limit = f.limit && f.limit > 0 && f.limit <= 20_000 ? f.limit : 100
    return this.#all(`SELECT * FROM raw_messages WHERE ${where.join(' AND ')} ORDER BY unixepoch(created_at) DESC, id DESC LIMIT ?`, ...args, limit)
      .map(messageOf)
  }

  /** Reports whether the user wrote in a chat after t. */
  answeredSince(platform: string, chat: string, t: Date): boolean {
    return this.#one('SELECT 1 FROM raw_messages WHERE platform = ? AND chat_id = ? AND is_self = 1 AND unixepoch(created_at) > ? LIMIT 1',
      platform, chat, seconds(t)) !== undefined
  }

  /** Where messages came from. */
  platforms(): string[] {
    return this.#all('SELECT DISTINCT platform FROM raw_messages').map(r => str(r.platform))
  }

  /** When the latest message of a platform was written. */
  latest(platform: string): Date | undefined {
    return this.findMessages({platform, limit: 1})[0]?.created_at
  }

  /** The chats of a platform, the most recently active first. */
  listChats(platform: string, limit: number): ChatSummary[] {
    return this.#all(`SELECT platform, chat_id, MAX(chat_name) AS name, COUNT(*) AS n, MAX(created_at) AS last FROM raw_messages
      WHERE platform = ? GROUP BY platform, chat_id ORDER BY MAX(created_at) DESC LIMIT ?`, platform, limit)
      .map(r => ({platform: str(r.platform), chat_id: str(r.chat_id), chat_name: str(r.name), message_count: Number(r.n), last_message_at: str(r.last)}))
  }

  /** Messages with a file that nobody has read yet, the oldest first. */
  unread(limit: number): Stored[] {
    return this.#all("SELECT * FROM raw_messages WHERE media_state = 'wait' ORDER BY id LIMIT ?", limit).map(r => ({row: Number(r.id), message: messageOf(r)}))
  }

  setMedia(row: number, m: Pick<Message, 'media_state' | 'media_text' | 'media_path'>): void {
    this.#run('UPDATE raw_messages SET media_state = ?, media_text = ?, media_path = ? WHERE id = ?', m.media_state, m.media_text, m.media_path, row)
  }

  /** Messages from before a time whose file is still here. */
  oldFiles(before: Date): Stored[] {
    return this.#all("SELECT * FROM raw_messages WHERE media_path <> '' AND unixepoch(created_at) < ? LIMIT 500", seconds(before))
      .map(r => ({row: Number(r.id), message: messageOf(r)}))
  }

  // What messages were understood as.

  /** Messages that nobody has sorted yet with their rows, the oldest first. */
  unsorted(limit: number): Stored[] {
    return this.#all("SELECT * FROM raw_messages WHERE status = 'pending' ORDER BY id LIMIT ?", limit).map(r => ({row: Number(r.id), message: messageOf(r)}))
  }

  /** Stores what the message of a row was understood as. */
  sorted(row: number, e: Omit<Event, 'raw_message_id'>): void {
    this.#insert('classified_events', {
      raw_message_id: row, category: e.category, project_topic: e.project_topic, action_items: JSON.stringify(e.action_items), key_summary: e.key_summary,
      importance: e.importance, is_resolved: e.is_resolved ? 1 : 0, event_time: local(e.event_time),
    })
    this.#run('UPDATE raw_messages SET status = ?, processed_at = ? WHERE id = ?', e.category === 'noise' ? 'noise' : 'processed', utc(new Date()), row)
  }

  /** Events of the days from start to end, both like 2006-01-02, the oldest first. */
  events(start: string, end: string): Event[] {
    return this.#all('SELECT * FROM classified_events WHERE event_time BETWEEN ? AND ? ORDER BY event_time', `${start}T00:00:00Z`, `${end}T23:59:59Z`)
      .map(eventOf)
  }

  /** What chats asked the user to do and is not done yet, the latest first. */
  openEvents(): (Event & {chat_name: string})[] {
    return this.#all(`SELECT e.*, r.chat_name FROM classified_events e LEFT JOIN raw_messages r ON e.raw_message_id = r.id
      WHERE e.category = 'my_task' AND e.is_resolved = 0 ORDER BY e.event_time DESC`).map(r => ({...eventOf(r), chat_name: str(r.chat_name)}))
  }

  /** Messages of platforms since a time that the model has not seen yet, the oldest first. Noise is left out. */
  unseen(platforms: readonly string[], since: Date): Stored[] {
    return this.#all(`SELECT m.* FROM raw_messages m LEFT JOIN message_views v ON v.message = m.id
      WHERE v.message IS NULL AND m.status = 'processed' AND m.media_state <> 'wait' AND m.platform IN (${platforms.map(() => '?').join(', ')}) AND unixepoch(m.created_at) >= ?
      ORDER BY unixepoch(m.created_at), m.id LIMIT 1000`, ...platforms, seconds(since)).map(r => ({row: Number(r.id), message: messageOf(r)}))
  }

  /** Stores what the model makes of the message of a row. The reports go by it too. */
  setView(row: number, v: View): void {
    this.#run('INSERT OR REPLACE INTO message_views (message, need, project, gist) VALUES (?, ?, ?, ?)', row, v.need, v.project, v.gist)
    if (v.need === '') return
    const mine = v.need === 'act' || v.need === 'reply'
    this.#run(`UPDATE classified_events SET category = ?, importance = ?, is_resolved = ?, project_topic = CASE WHEN ? THEN ? ELSE project_topic END,
      key_summary = CASE WHEN ? THEN ? ELSE key_summary END WHERE raw_message_id = ?`,
    mine ? 'my_task' : 'collaboration', mine ? 4 : v.need === 'know' ? 2 : 1, mine ? 0 : 1, v.project !== '', v.project, v.gist !== '', v.gist, row)
  }

  /** What others wrote since a time that is for the user, by the rules or for the model, the oldest first. */
  forUser(since: Date): {message: Message; view?: View}[] {
    return this.#all(`SELECT m.*, v.need, v.project, v.gist FROM raw_messages m LEFT JOIN message_views v ON v.message = m.id
      WHERE m.is_self = 0 AND (m.is_mention_me = 1 OR v.need IN ('act', 'reply')) AND unixepoch(m.created_at) >= ?
      ORDER BY unixepoch(m.created_at) DESC, m.id DESC LIMIT 500`, seconds(since)).reverse()
      .map(r => ({message: messageOf(r), ...(r.need && {view: {need: str(r.need) as View['need'], project: str(r.project), gist: str(r.gist)}})}))
  }

  // Todos.

  /** Inserts t if its id is 0, else replaces it. Returns the id. */
  saveTodo(t: WorkTask): number {
    const v: Values = {
      task_key: t.task_key, project_name: t.project_name, issue_type: t.issue_type, priority: t.priority, title: t.title, description: t.description,
      affected_files: JSON.stringify(t.affected_files), action_items: JSON.stringify(t.action_items), contexts: JSON.stringify(t.contexts),
      status: t.status, updated_at: local(t.updated_at), external_jira_key: t.external_jira_key, due: t.due, repeat: t.repeat, flow_task: t.flow_task,
      reminded: t.reminded,
    }
    if (t.id === 0) return (t.id = this.#insert('work_tasks', {...v, created_at: local(t.created_at)}).id)
    this.#run(`UPDATE work_tasks SET ${Object.keys(v).map(k => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(v), t.id)
    return t.id
  }

  getTodo(id: number): WorkTask {
    const r = this.#one('SELECT * FROM work_tasks WHERE id = ?', id)
    if (!r) throw notFound(`待办 ${id}`)
    return todoOf(r)
  }

  /** The todos that were changed last come first. */
  listTodos(limit: number): WorkTask[] {
    return this.#all('SELECT * FROM work_tasks ORDER BY updated_at DESC LIMIT ?', limit).map(todoOf)
  }

  deleteTodo(id: number): void {
    this.#run('DELETE FROM work_tasks WHERE id = ?', id)
  }

  /** Records the due date that the user was reminded of. */
  setReminded(id: number, due: string): void {
    this.#run('UPDATE work_tasks SET reminded = ? WHERE id = ?', due, id)
  }

  // Notes.

  /** Stores n, giving it an id if it has none. */
  saveNote(n: Note): void {
    n.id ||= `note-${BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000))}`
    n.updated_at = new Date()
    this.#insert('notes', {
      id: n.id, title: n.title, content: n.content, category: n.category, tags: JSON.stringify(n.tags), created_at: local(n.created_at),
      updated_at: local(n.updated_at),
    }, `ON CONFLICT(id) DO UPDATE SET title = excluded.title, content = excluded.content, category = excluded.category, tags = excluded.tags,
      updated_at = excluded.updated_at`)
  }

  getNote(id: string): Note {
    const r = this.#one('SELECT * FROM notes WHERE id = ?', id)
    if (!r) throw notFound(`笔记 ${id}`)
    return noteOf(r)
  }

  /** The notes that were changed last come first. */
  listNotes(): Note[] {
    return this.#all('SELECT * FROM notes ORDER BY updated_at DESC').map(noteOf)
  }

  deleteNote(id: string): void {
    if (this.#run('DELETE FROM notes WHERE id = ?', id).changes === 0) throw notFound(`笔记 ${id}`)
  }

  // Daily reports.

  saveReport(day: string, content: string, model = ''): void {
    this.#insert('daily_reports', {report_date: day, content_markdown: content, generated_at: utc(new Date()), model_used: model},
      `ON CONFLICT(report_date) DO UPDATE SET content_markdown = excluded.content_markdown, generated_at = excluded.generated_at,
      model_used = excluded.model_used`)
  }

  getReport(day: string): Report | undefined {
    const r = this.#one('SELECT * FROM daily_reports WHERE report_date = ?', day)
    return r && reportOf(r)
  }

  /** All reports, the latest first. */
  listReports(): Report[] {
    return this.#all('SELECT * FROM daily_reports ORDER BY report_date DESC').map(reportOf)
  }

  // The inbox.

  /** Adds an item or replaces the one with its key, which then is unread again. */
  putInbox(i: InboxItem): void {
    this.#db.transaction(() => {
      this.#insert('inbox_items', {key: i.Key, kind: i.Kind, title: i.Title, body: i.Body, link: i.Link, task_id: i.TaskID, created_at: utc(i.CreatedAt)},
        `ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, title = excluded.title, body = excluded.body, link = excluded.link,
        task_id = excluded.task_id, created_at = excluded.created_at`)
      this.#run('DELETE FROM inbox_marks WHERE key = ?', i.Key)
    }).immediate()
  }

  /** The stored items since a time, newest first. */
  listInbox(since: Date): InboxItem[] {
    return this.#all('SELECT * FROM inbox_items WHERE created_at >= ? ORDER BY created_at DESC LIMIT 500', utc(since)).map(itemOf)
  }

  getInbox(key: string): InboxItem | undefined {
    const r = this.#one('SELECT * FROM inbox_items WHERE key = ?', key)
    return r && itemOf(r)
  }

  /** Records what the user did with an item. An empty mark undoes that. */
  markInbox(key: string, m: InboxMark): void {
    if (!m.Done && !m.Until) {
      this.#run('DELETE FROM inbox_marks WHERE key = ?', key)
      return
    }
    this.#insert('inbox_marks', {key, done: m.Done ? 1 : 0, until: m.Until ? utc(m.Until) : '', marked_at: utc(new Date())},
      'ON CONFLICT(key) DO UPDATE SET done = excluded.done, until = excluded.until, marked_at = excluded.marked_at')
  }

  inboxMarks(): Map<string, InboxMark> {
    return new Map(this.#all('SELECT key, done, until FROM inbox_marks').map(r =>
      [str(r.key), {Done: r.done === 1, ...(r.until ? {Until: time(r.until)} : {})}] as const))
  }
}
