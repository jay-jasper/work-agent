import {Database} from 'bun:sqlite'
import {expect, setDefaultTimeout, test} from 'bun:test'
import {join} from 'node:path'
import {isKind} from '../../src/errors.ts'
import {day, openDesk, report} from '../../src/flow/desk.ts'
import {newMessage, newTodo, type Message, type Note, type WorkTask} from '../../src/flow/deskstore.ts'
import {addDays, dayText} from '../../src/flow/todos.ts'
import {newTask} from '../../src/flow/types.ts'
import {configOf} from '../../src/config.ts'
import {exists} from './bench.ts'
import {put, tempDir} from './git.ts'
import {ago, deskDaemon, inZone, newOffice, say} from './office.ts'
import {captureLog, newRig, send, split, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

interface Report { Content: string; Saved: boolean }

test('messages, todos, notes and reports on the page', async () => {
  const o = await newOffice()
  const now = new Date()
  const add = (given: Partial<Message>) => o.own.saveMessage(newMessage(given))
  add({platform: 'telegram', chat_id: '1', chat_name: '技术群', sender_name: '张', message_id: 'a', text: '100%_完成 <b>',
    is_mention_me: true, created_at: now})
  add({platform: 'slack', chat_id: '2', chat_name: '运营', sender_name: '李', message_id: 'b', text: '普通消息', created_at: ago(1)})
  add({platform: 'slack', chat_id: '2', chat_name: '运营', sender_name: '李', message_id: 'c', text: '很久以前', is_mention_me: true, created_at: ago(720)})
  const {base} = split(o.link)
  for (const p of ['GET /ui/desk', 'GET /ui/inbox', 'GET /ui/search', 'POST /ui/inbox', 'POST /ui/collect', 'GET /ui/connectors', 'POST /ui/connectors/slack', 'POST /ui/todos', 'POST /ui/todos/delete',
    'GET /ui/messages', 'GET /ui/chats', 'GET /ui/notes', 'POST /ui/notes', 'POST /ui/notes/delete', 'GET /ui/report', 'POST /ui/report',
    'GET /ui/daily', 'POST /ui/daily']) {
    const [method = '', path = ''] = p.split(' ')
    wantCode(p, await send(method, base + path, method === 'GET' ? '' : '{}', {Authorization: `Bearer ${o.r.c.info.token}`}), 401)
  }

  const meeting = {Title: '周会', Where: '3 楼', Start: now, End: ago(-1), AllDay: false, Calendar: '工作', From: 1}
  o.r.store.setPref('events', [meeting, {...meeting, Start: ago(-48), End: ago(-49)}])
  const over = await o.call<{Mentions: Message[]; Reported: boolean; LastMessage: string}>('GET', '/ui/desk')
  expect(over).toMatchObject({
    Todos: [], Reported: false, Notes: [], Inbox: 1, Collect: {On: false, Sources: []}, Events: [JSON.parse(JSON.stringify(meeting))],
  })
  expect(over.Mentions).toHaveLength(1)
  expect(now.getTime() - Date.parse(over.LastMessage)).toBeLessThan(60_000)
  for (const [q, want] of [['', 3], ['?q=100%25_', 1], ['?q=%25', 1], ['?q=%E6%9D%8E', 2], ['?mentions=1', 2],
    ['?platform=slack&chat=2', 2], ['?q=none', 0]] as const) expect(await o.call<Message[]>('GET', `/ui/messages${q}`), q).toHaveLength(want)
  expect((await o.call<{chat_name: string}[]>('GET', '/ui/chats')).map(c => c.chat_name)).toEqual(['技术群', '运营'])

  await o.call('POST', '/ui/todos', {Title: ' '}, 400)
  await o.call('POST', '/ui/todos', {Title: 'x', Status: 'GONE'}, 400)
  await o.call('POST', '/ui/todos', {Title: 'x', Priority: 'Huge'}, 400)
  await o.call('POST', '/ui/todos', {Title: 'x'.repeat(3000)}, 413)
  const todo = await o.call<WorkTask>('POST', '/ui/todos', {Title: '回复张工', Detail: '今天内', Priority: 'High', From: '技术群 张: 100%'})
  expect(todo).not.toHaveProperty('reminded')
  expect(todo).toMatchObject({id: 1, status: 'TODO', due: '', repeat: '', contexts: [{text: '技术群 张: 100%'}]})
  await o.call('POST', '/ui/todos', {ID: todo.id, Status: 'DONE'})
  expect(o.own.getTodo(todo.id)).toMatchObject({status: 'DONE', title: '回复张工', description: '今天内', priority: 'High', contexts: [{}]})
  await o.call('POST', '/ui/todos', {ID: 99, Status: 'DONE'}, 400)

  const note = await o.call<Note>('POST', '/ui/notes', {Title: '想法', Content: '第一行\n第二行'})
  await o.call('POST', '/ui/notes', {ID: note.id, Title: '想法', Content: '改了'})
  expect(await o.call<Note[]>('GET', '/ui/notes')).toMatchObject([{id: note.id, content: '改了', category: 'scratchpad', tags: []}])
  await o.call('POST', '/ui/notes/delete', {ID: note.id})
  expect(await o.call('POST', '/ui/notes/delete', {ID: note.id}, 400)).toEqual({error: '这条笔记已经不在了'})
  await o.call('POST', '/ui/notes', {ID: note.id, Content: 'x'}, 400)

  // The report has the user's work and that of the agents.
  o.r.store.createTask(newTask({Repo: 'repo', Title: '加限流', State: 'DONE', CreatedAt: now, UpdatedAt: now}))
  const date = dayText(now)
  for (const kind of ['daily', 'weekly']) {
    const rep = await o.call<Report>('GET', `/ui/report?kind=${kind}&date=${date}`)
    expect(rep.Saved).toBe(false)
    expect(rep.Content).toEndWith('\n\n### 做完的待办\n- [回复张工](#todo/1)\n\n### agent 完成的任务\n- [加限流](#task/1)，repo')
  }
  expect((await o.call<Report>('GET', `/ui/report?date=${dayText(addDays(now, -1))}`)).Content).not.toContain('回复张工')
  await o.call('POST', '/ui/report', {Date: date, Content: '我改过的'})
  expect(await o.call<Report>('GET', `/ui/report?date=${date}`)).toEqual({Content: '我改过的', Saved: true})
  expect((await o.call<Report>('GET', `/ui/report?kind=weekly&date=${date}`)).Saved).toBe(false)
  const fresh = await o.call<Report>('GET', `/ui/report?fresh=1&date=${date}`)
  expect([fresh.Saved, fresh.Content.includes('回复张工')]).toEqual([false, true])
  await o.call('GET', '/ui/report?date=x', {}, 400)
  await o.call('GET', '/ui/report', {}, 400)
  await o.call('POST', '/ui/report', {Date: '../x', Content: 'x'}, 400)
  expect((await o.call<{Reported: boolean}>('GET', '/ui/desk')).Reported).toBe(true)
})

test('the plan of the day is kept', async () => {
  const o = await newOffice()
  await o.call('POST', '/ui/daily', {Morning: '8:30'}, 400)
  await o.call('POST', '/ui/daily', {Morning: '09:00', Evening: '', Weekend: true})
  expect(await o.call('GET', '/ui/daily')).toEqual({Morning: '09:00', Evening: '', Weekend: true})
})

test('without personal data the agent tasks go on', async () => {
  const r = await newRig()
  await r.stop()
  r.cfg.storage.db_path = 'own.db' // not absolute
  await r.serve()
  const {link} = await r.begin()
  for (const [method, path] of [['GET', '/ui/desk'], ['POST', '/ui/todos']] as const) {
    wantCode(path, await r.ask(link, method, path), 404, '没有接上个人数据')
  }
  wantCode('agent tasks', await r.get(link), 200)
})

test('data that cannot be used is no reason to stop', () => {
  const {k} = deskDaemon()
  const logged = captureLog()
  const open = (db_path: string) => openDesk(configOf({storage: {db_path}}), k.flow)
  expect(open('data/own.db')).toBeUndefined()
  expect(exists('data/own.db')).toBe(false)
  const dir = tempDir()
  put(dir, 'own.db', 'no database at all, only a text that is long enough to be read as one'.repeat(20))
  expect(open(join(dir, 'own.db'))).toBeUndefined()
  expect(logged.join('\n')).toContain('个人数据打不开')
})

test('a report leads to the messages that it is made of', () => {
  const {k} = deskDaemon()
  say(k.store, '5 (a)', '7', '张', 'x', ago(1))
  say(k.store, '6', '7', '张', 'y', ago(1))
  const db = new Database(k.store.path)
  const add = (row: number, category: string, summary: string, resolved: number, at: string) =>
    db.run(`INSERT INTO classified_events(raw_message_id, category, project_topic, key_summary, importance, is_resolved, event_time)
      VALUES(?,?,?,?,5,?,?)`,
      [row, category, '导出', summary, resolved, at])
  add(1, 'my_task', '修 [登录] $& <b>', 1, '2026-10-22T10:00:00Z')
  add(1, 'collaboration', '对齐协议', 1, '2026-10-22T11:00:00Z')
  add(2, 'collaboration', '对齐协议', 1, '2026-10-22T12:00:00Z')
  add(9, 'collaboration', '消息没了', 1, '2026-10-22T13:00:00Z')
  add(0, 'my_task', '上周的事', 0, '2026-10-16T10:00:00Z')
  db.close()
  const {Content} = report(k, '2026-10-22', false, false)
  expect(Content).toContain('- **[导出]**：[修 ［登录］ $& <b>](#msg/telegram|7|5%20%28a%29)\n')
  expect(Content).toContain('- **[导出]**：[对齐协议](#msg/telegram|7|5%20%28a%29)\n\n- **[导出]**：[对齐协议](#msg/telegram|7|6)\n')
  expect(Content).toContain('- **[导出]**：消息没了\n')
  expect(Content).toContain('- [ ] [导出] 上周的事') // still open
  expect(Content).toContain('暂无风险') // but not a risk of today
  expect(report(k, '2026-10-22', true, false).Content).toStartWith('# 📊 本周工作周报 (2026-10-16 ~ 2026-10-22)')
})

test('a report covers whole days of the local calendar', () => {
  const {k} = deskDaemon()
  inZone('America/New_York', () => { // 2026-03-08 has 23 hours there
    for (const [title, at] of [
      ['前一天', '2026-03-07T23:59'], ['凌晨', '2026-03-08T00:00'], ['深夜', '2026-03-08T23:59'], ['后一天', '2026-03-09T00:00'],
    ] as const) {
      k.store.saveTodo(newTodo({task_key: title, title, status: 'DONE', updated_at: new Date(at)}))
    }
    const done = (weekly: boolean) => [...report(k, '2026-03-08', weekly, false).Content.matchAll(/\[([^\]]+)\]\(#todo/g)].map(m => m[1]!).sort()
    expect(done(false)).toEqual(['凌晨', '深夜'].sort())
    expect(done(true)).toEqual(['凌晨', '前一天', '深夜'].sort())
  })
})

test('only a date is a day', () => {
  expect(dayText(day('2028-02-29'))).toBe('2028-02-29')
  for (const s of ['', 'x', '2026-02-29', '2026-13-01', '2026-1-1', '2026-01-01T10:00', '../../../x1']) {
    let e: unknown
    try {
      day(s)
    } catch (x) {
      e = x
    }
    expect(isKind(e, 'input'), s).toBe(true)
  }
})
