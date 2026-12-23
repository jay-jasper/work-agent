import {expect, setDefaultTimeout, test} from 'bun:test'
import {text} from '../../src/errors.ts'
import type {WorkTask} from '../../src/flow/deskstore.ts'
import {inbox, mark, messageOf, search, type Hits, type Inbox} from '../../src/flow/inbox.ts'
import {newTask} from '../../src/flow/types.ts'
import {ago, deskDaemon, newOffice, say} from './office.ts'

setDefaultTimeout(60_000)

const titles = (all: {Title: string}[]) => all.map(i => i.Title)

test('messages wait until they are handled, by chat', async () => {
  const o = await newOffice()
  const box = () => o.call<Inbox>('GET', '/ui/inbox')
  const me = {is_mention_me: true}
  say(o.own, '1', '7', '张', '限额要改', ago(3), me)
  say(o.own, '2', '7', '张', '按单注算 <b>', ago(2), me)
  say(o.own, '3', '7', '我', '好', ago(1), {is_self: true})
  say(o.own, '1', '8', '李', '看下日志', ago(1.5), me) // the same number in another chat
  say(o.own, '4', '8', '李', '闲聊', new Date())
  say(o.own, '5', '8', '李', '很久以前', ago(480), me)
  const {Items, Later} = await box()
  expect(Items.map(i => [i.Title, i.Kind, i.Answered, i.Messages!.map(m => m.text)])).toEqual([
    ['群8', 'message', false, ['看下日志']], ['群7', 'message', true, ['限额要改', '按单注算 <b>']],
  ])
  expect(Later).toEqual([])
  expect(Items[0]).toMatchObject({Keys: ['msg|telegram|8|1'], Body: '', Link: '', Until: '0001-01-01T00:00:00.000Z', TaskID: 0, TodoID: 0})

  // Putting off, and back again.
  const Keys = Items[0]!.Keys
  await o.call('POST', '/ui/inbox', {Keys, Until: ago(-1).toISOString()})
  let now = await box()
  expect([titles(now.Items), titles(now.Later)]).toEqual([['群7'], ['群8']])
  await o.call('POST', '/ui/inbox', {Keys, Until: ago(1).toISOString()}, 400)
  await o.call('POST', '/ui/inbox', {Keys, Until: 'soon'}, 400)
  await o.call('POST', '/ui/inbox', {Done: true}, 400)
  await o.call('POST', '/ui/inbox', {Keys: Array(501).fill('x'), Done: true}, 400)
  await o.call('POST', '/ui/inbox', {Keys})
  expect((await box()).Items).toHaveLength(2)

  // A todo takes the messages along and settles them.
  const todo = await o.call<WorkTask>('POST', '/ui/todos', {Title: '改限额', Inbox: Items[1]!.Keys})
  expect(todo.contexts).toHaveLength(2)
  expect(todo.contexts[1]).toMatchObject({platform: 'telegram', sender_name: '张', chat_name: '群7', text: '按单注算 <b>'})
  expect((await box()).Items).toHaveLength(1)
  await o.call('POST', '/ui/todos', {Title: 'x', Inbox: ['msg|telegram|7|99']}, 400)
  expect(o.own.listTodos(9)).toHaveLength(1)

  // New messages come back even after the chat was settled.
  say(o.own, '9', '7', '张', '还有一件', new Date(), me)
  now = await box()
  expect(now.Items).toHaveLength(2)
  expect(now.Items[0]!.Messages).toHaveLength(1)

  // An item of the workstation itself.
  for (let i = 0; i < 2; i++) {
    o.own.putInbox({Key: 'job|1', Kind: 'job', Title: '慢测试', Body: '通过', Link: '', TaskID: 0, CreatedAt: new Date()})
    now = await box()
    expect(now.Items).toHaveLength(3)
    expect(now.Items.find(x => x.Kind === 'job')).not.toHaveProperty('Messages')
    await o.call('POST', '/ui/inbox', {Keys: ['job|1'], Done: true})
    expect((await box()).Items).toHaveLength(2)
  }
  expect(await o.call('GET', '/ui/desk')).toMatchObject({Inbox: 2, Collect: {On: false, Sources: []}})
})

test('messages of one chat that were put off until different times', () => {
  const {k} = deskDaemon()
  const now = new Date()
  for (const id of ['1', '2', '3', '4']) say(k.store, id, '7', '张', id, ago(10 - Number(id)), {is_mention_me: true})
  mark(k, ['msg|telegram|7|1'], {Done: false, Until: ago(-5)})
  mark(k, ['msg|telegram|7|2'], {Done: false, Until: ago(-2)})
  mark(k, ['msg|telegram|7|3'], {Done: false, Until: ago(1)}) // over
  const box = inbox(k, now)
  expect(box.Later.map(i => i.Messages!.map(m => m.text))).toEqual([['2'], ['1']])
  expect(box.Items.map(i => i.Messages!.map(m => m.text))).toEqual([['3', '4']])
})

test('each stop of a task is an item of its own', () => {
  const {k} = deskDaemon()
  k.flow.createTask(newTask({Title: '等人', State: 'AWAITING_MERGE', UpdatedAt: new Date('2026-12-22T08:00:00.123Z')}))
  k.flow.createTask(newTask({Title: '在做', State: 'IMPLEMENTING'}))
  const [item, ...rest] = inbox(k, new Date()).Items
  expect(rest).toEqual([])
  expect(item).toMatchObject({Keys: [`task|1|${Date.UTC(2026, 11, 22, 8) / 1000}123000000`], Kind: 'task', TaskID: 1, Body: '等你决定合并'})
  mark(k, item!.Keys, {Done: true})
  expect(inbox(k, new Date()).Items).toEqual([])
  k.flow.save(k.flow.getTask(1))
  expect(inbox(k, new Date()).Items).toHaveLength(1)
})

test('a key names one message', () => {
  const {k} = deskDaemon()
  say(k.store, 'a|b', '7', '张', 'with a bar', new Date())
  expect(messageOf(k, 'msg|telegram|7|a|b').text).toBe('with a bar')
  for (const [key, why] of [
    ['msg|telegram|7|a', '不在了'], ['msg|telegram|7|', '没有这条消息'], ['msg|telegram', '没有这条消息'], ['job|1|2|3', '没有这条消息'],
  ] as const) {
    let said = ''
    try {
      messageOf(k, key)
    } catch (e) {
      said = text(e)
    }
    expect(said, key).toContain(why)
  }
})

test('the palette finds all words in any order', async () => {
  const o = await newOffice()
  say(o.own, '1', '7', '张工', '限额 要按单注', new Date())
  await o.call('POST', '/ui/todos', {Title: '改限额', Detail: 'Redis'})
  await o.call('POST', '/ui/notes', {Title: '想法', Content: '限额存 redis'})
  o.r.store.createTask(newTask({Repo: 'repo', Title: '加限额', State: 'DONE'}))
  for (const [q, want] of [['限额', [1, 1, 1, 1]], ['REDIS 限额', [1, 0, 1, 0]], ['单注 张工', [0, 1, 0, 0]], ['#1', [0, 0, 0, 1]], ['%', [0, 0, 0, 0]],
    ['_', [0, 0, 0, 0]], [' ', [0, 0, 0, 0]]] as const) {
    const h = await o.call<Hits>('GET', `/ui/search?${new URLSearchParams({q})}`)
    expect([h.Todos.length, h.Messages.length, h.Notes.length, h.Tasks.length], q).toEqual([...want])
  }
  const h = await o.call<Hits>('GET', '/ui/search?q=%E9%99%90%E9%A2%9D')
  expect(h.Tasks).toEqual([{ID: 1, Title: '加限额', Repo: 'repo', State: 'DONE'}])
  expect(h.Todos[0]).not.toHaveProperty('reminded')
})

test('the palette takes signs of a pattern as they are, and only so many hits', () => {
  const {k} = deskDaemon()
  say(k.store, '1', '7', '张', String.raw`C:\temp 100%_done`, new Date())
  for (let i = 0; i < 12; i++) say(k.store, `x${i}`, '7', '李', `plain ${i}`, new Date())
  for (const q of ['100%', '%_d', String.raw`c:\t`]) expect(search(k, q).Messages.map(m => m.message_id), q).toEqual(['1'])
  expect(search(k, 'p_ain').Messages).toEqual([])
  expect(search(k, 'plain').Messages).toHaveLength(8)
})

test('what the first version marked stays marked, although it counted in nanoseconds', async () => {
  const {k} = deskDaemon()
  const t = newTask({State: 'AWAITING_APPROVAL', Title: '等批准'})
  k.flow.createTask(t)
  const {ID: id, UpdatedAt: at} = k.flow.getTask(t.ID)
  const key = `task|${id}|${at.getTime()}456789`
  mark(k, [key], {Done: true})
  expect(inbox(k, new Date()).Items).toEqual([])
  mark(k, [key], {Done: false, Until: ago(-1)})
  const [later] = inbox(k, new Date()).Later
  expect(later!.Keys).toEqual([key])
  mark(k, later!.Keys, {Done: false}) // and it can be brought back
  expect(inbox(k, new Date()).Items[0]!.Keys).toEqual([`task|${id}|${at.getTime()}000000`])
})
