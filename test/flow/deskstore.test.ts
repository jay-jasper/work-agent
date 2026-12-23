import {Database} from 'bun:sqlite'
import {expect, onTestFinished, test} from 'bun:test'
import {statSync} from 'node:fs'
import {join} from 'node:path'
import {isKind} from '../../src/errors.ts'
import {DeskStore, local, newMessage, newTodo} from '../../src/flow/deskstore.ts'
import {tempDir} from './git.ts'

function open(path = join(tempDir(), 'sub', 'own.db')): DeskStore {
  const s = new DeskStore(path)
  onTestFinished(() => s.close())
  return s
}
const kindOf = (fn: () => unknown): boolean => {
  try {
    fn()
  } catch (e) {
    return isKind(e, 'notFound')
  }
  return false
}
const ago = (hours: number): Date => new Date(Math.floor(Date.now() / 1000) * 1000 - hours * 3_600_000)

test('messages are found by chat, text and time', () => {
  const s = open()
  expect(statSync(s.path).mode & 0o777).toBe(0o600)
  const first = newMessage({platform: 'a', chat_id: '1', chat_name: '技术群', sender_name: '张', message_id: 'm1', text: String.raw`100%_done \x`, is_mention_me: true, created_at: ago(1)})
  const row = s.saveMessage(first)
  expect(row).toBeGreaterThan(0)
  expect(s.saveMessage(first)).toBe(0)
  s.saveMessage(newMessage({platform: 'a', chat_id: '1', chat_name: '技术群', message_id: 'm2', text: 'later', is_self: true, created_at: ago(0)}))
  s.saveMessage(newMessage({platform: 'b', chat_id: '1', message_id: 'm1', text: 'old', created_at: ago(500)}))
  const ids = (f: Parameters<DeskStore['findMessages']>[0]) => s.findMessages(f).map(m => m.platform + m.message_id)
  expect(ids({})).toEqual(['am2', 'am1', 'bm1'])
  expect(ids({platform: 'a', chat: '1', message: 'm1'})).toEqual(['am1'])
  expect(ids({row})).toEqual(['am1'])
  expect(ids({text: '0%_'})).toEqual(['am1'])
  expect(ids({text: String.raw`\x`})).toEqual(['am1'])
  expect(ids({text: '%'})).toEqual(['am1'])
  expect(ids({words: ['技术', 'later']})).toEqual(['am2'])
  expect(ids({mentions: true})).toEqual(['am1'])
  expect(ids({since: ago(2)})).toEqual(['am2', 'am1'])
  expect(ids({limit: 1})).toEqual(['am2'])
  expect(s.findMessages({row})[0]).toEqual(first)
  expect(s.answeredSince('a', '1', ago(1))).toBe(true)
  expect(s.answeredSince('a', '1', ago(0))).toBe(false)
  expect(s.answeredSince('b', '1', ago(600))).toBe(false)
  expect(s.listChats('a', 10)).toEqual([{platform: 'a', chat_id: '1', chat_name: '技术群', message_count: 2, last_message_at: local(ago(0))}])
})

test('todos are kept with everything that belongs to them', () => {
  const s = open()
  const t = newTodo({
    task_key: 'K1', title: '写文档', action_items: ['a'], contexts: [{platform: 'a', chat_name: 'c', sender_name: 's', text: 't', timestamp: '2026-01-02T03:04:05Z'}],
    due: '2026-01-02', repeat: 'daily', flow_task: 3, created_at: ago(2), updated_at: ago(2),
  })
  const id = s.saveTodo(t)
  s.saveTodo(newTodo({task_key: 'K2', title: 'second', updated_at: ago(1)}))
  expect(s.getTodo(id)).toEqual(t)
  s.saveTodo({...t, status: 'DONE', updated_at: ago(0)})
  s.setReminded(id, '2026-01-02')
  expect(s.listTodos(10).map(x => [x.title, x.status, x.reminded])).toEqual([['写文档', 'DONE', '2026-01-02'], ['second', 'TODO', '']])
  expect(s.listTodos(1)).toHaveLength(1)
  s.deleteTodo(id)
  expect(kindOf(() => s.getTodo(id))).toBe(true)
})

test('notes and reports are replaced, not doubled', () => {
  const s = open()
  const n = {id: '', title: 'T', content: 'C', category: 'scratchpad', tags: ['x'], created_at: ago(1), updated_at: ago(1)}
  s.saveNote(n)
  expect(n.id).toStartWith('note-')
  s.saveNote({...n, content: 'D'})
  expect(s.listNotes().map(x => [x.id, x.content, x.tags])).toEqual([[n.id, 'D', ['x']]])
  s.deleteNote(n.id)
  expect(kindOf(() => s.getNote(n.id))).toBe(true)
  expect(kindOf(() => s.deleteNote(n.id))).toBe(true)
  expect(s.getReport('2026-01-02')).toBeUndefined()
  s.saveReport('2026-01-02', 'one')
  s.saveReport('2026-01-02', 'two')
  s.saveReport('2026-01-03', 'three')
  expect(s.listReports().map(r => r.content_markdown)).toEqual(['three', 'two'])
})

test('an item that comes again is unread again', () => {
  const s = open()
  const item = {Key: 'job|1', Kind: 'job', Title: 'T', Body: 'B', Link: '', TaskID: 0, CreatedAt: ago(1)}
  s.putInbox(item)
  expect(s.getInbox('job|1')).toEqual(item)
  expect(s.getInbox('job|2')).toBeUndefined()
  s.markInbox('job|1', {Done: true})
  s.markInbox('x', {Done: false, Until: ago(-1)})
  expect(s.inboxMarks()).toEqual(new Map([['job|1', {Done: true}], ['x', {Done: false, Until: ago(-1)}]]))
  s.putInbox({...item, Title: 'U'})
  s.markInbox('x', {Done: false})
  expect(s.inboxMarks().size).toBe(0)
  expect(s.listInbox(ago(2)).map(i => i.Title)).toEqual(['U'])
  expect(s.listInbox(ago(0))).toEqual([])
})

test('a database of the first release gets the new columns and keeps its data', () => {
  const path = join(tempDir(), 'old.db')
  const old = new Database(path)
  old.run(`CREATE TABLE work_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_key TEXT UNIQUE NOT NULL, project_name TEXT NOT NULL,
    issue_type TEXT NOT NULL, priority TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, affected_files TEXT NOT NULL DEFAULT '[]',
    action_items TEXT NOT NULL DEFAULT '[]', contexts TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'TODO', created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, external_jira_key TEXT NOT NULL DEFAULT '')`)
  old.run("INSERT INTO work_tasks(task_key, project_name, issue_type, priority, title, description, contexts, created_at, updated_at) VALUES('K','','Task','Low','旧的','','null','2026-01-02T03:04:05+08:00','x')")
  old.close()
  const [t] = open(path).listTodos(5)
  expect(t).toMatchObject({title: '旧的', due: '', flow_task: 0, contexts: [], created_at: new Date('2026-01-01T19:04:05Z')})
})

test('events say what a chat asked for', () => {
  const s = open()
  const row = s.saveMessage(newMessage({platform: 'a', chat_id: '1', chat_name: '群', message_id: 'm'}))
  const db = new Database(s.path)
  onTestFinished(() => db.close())
  const add = (category: string, resolved: number, at: string) => db.run(
    'INSERT INTO classified_events(raw_message_id, category, project_topic, action_items, key_summary, is_resolved, event_time) VALUES(?,?,?,?,?,?,?)',
    [row, category, 'p', '["做"]', at, resolved, at])
  add('my_task', 0, '2026-01-02T10:00:00Z')
  add('my_task', 1, '2026-01-03T23:59:59Z')
  add('noise', 0, '2026-01-04T00:00:00Z')
  expect(s.events('2026-01-02', '2026-01-03').map(e => e.is_resolved)).toEqual([false, true])
  expect(s.openEvents()).toMatchObject([{raw_message_id: row, action_items: ['做'], chat_name: '群', project_topic: 'p'}])
})
