import {expect, setDefaultTimeout, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {maxFile, maxFiles} from '../../src/flow/attach.ts'
import {DeskStore, newMessage, newTodo} from '../../src/flow/deskstore.ts'
import type {Task} from '../../src/flow/types.ts'
import {eventually, newRig, send, split, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

const base64 = (s: string | Buffer): string => Buffer.from(s).toString('base64')
const png = Buffer.from('\x89PNG\r\n\x1a\n0000', 'latin1')

test('a task takes the messages and the todo along', async () => {
  const r = await newRig()
  const own = r.own()
  const now = new Date()
  const said = newMessage({
    platform: 'telegram', chat_id: '7', chat_name: '群7', sender_name: '张', message_id: '1', text: '超过一万要拒绝', created_at: now, is_mention_me: true,
  })
  own.saveMessage(said)
  const key = 'msg|telegram|7|1'
  const due = `${now.getFullYear() + 1}-01-01`
  const todo = own.saveTodo(newTodo({
    task_key: 'k1', title: '改限额', due, contexts: [{platform: 'telegram', chat_name: '群7', sender_name: '张', text: '超过一万要拒绝', timestamp: now}],
  }))
  await r.c.open()
  const link = await r.page()
  const {base} = split(link)
  const hand = async (code: number, body: object) => wantCode(JSON.stringify(body).slice(0, 200), await r.ask(link, 'POST', '/ui/tasks', body), code)

  const bad = {Repo: 'repo', Request: '加限流', Inbox: [key], Todo: todo}
  await hand(400, {...bad, Files: [{Name: 'a.zip', Data: base64('PK\x03\x04 0000')}]})
  await hand(400, {...bad, Files: Array.from({length: maxFiles + 1}, () => ({Name: 'a.png', Data: base64(png)}))})
  await hand(413, {...bad, Files: [{Name: 'a.txt', Data: base64('a'.repeat(maxFile + 1))}]})
  await hand(400, {...bad, Files: [{Name: 'a.png', Data: '%'}]})
  expect((await hand(400, {Repo: 'repo', Request: 'x', Todo: 99})).body).toContain('没有这个待办')
  await hand(400, {Repo: 'repo', Request: ' ', Todo: todo})
  await hand(400, {Repo: 'repo', Request: 'x', Inbox: ['msg|telegram|7|99']})
  expect(r.store.listTasks()).toEqual([])
  expect(own.inboxMarks().has(key)).toBe(false)
  expect(own.getTodo(todo).status).toBe('TODO')

  const res = await hand(200, {
    Repo: 'repo', Request: ' 加限流 ', Todo: todo, Inbox: [key, 'job|1|2'],
    Files: [{Name: '../../x.png', Data: base64(png)}, {Name: 'err.log', Data: base64('panic: 空指针')}],
  })
  const task = JSON.parse(res.body) as Task
  const two = (n: number) => String(n).padStart(2, '0')
  const when = `${now.getMonth() + 1}月${now.getDate()}日 ${two(now.getHours())}:${two(now.getMinutes())}`
  expect(task.Request).toBe(`加限流\n\n这件事来自下面的聊天，原文：\n- 群7 张 ${when}：超过一万要拒绝`) // once, although it has two sources
  for (const k of [key, 'job|1|2']) expect(own.inboxMarks().get(k)).toEqual({Done: true})
  await r.reach(task.ID, 'AWAITING_APPROVAL')
  const [asked] = r.asked('evaluator')
  const dir = join(r.home, 'files', '1')
  expect(asked!.files).toEqual([join(dir, '1.png'), join(dir, '2.txt')])
  expect(asked!.prompt).toContain(join(dir, '2.txt'))
  expect(readFileSync(join(dir, '1.png'))).toEqual(png)
  const page = JSON.parse(wantCode('page', await r.ask(link, 'GET', '/ui/tasks/1'), 200).body) as {Attached: string[]}
  expect(page.Attached).toEqual(['1.png', '2.txt'])
  const file = wantCode('file', await r.ask(link, 'GET', '/ui/tasks/1/files/1.png'), 200)
  expect(file.headers['content-type']).toBe('image/png')
  wantCode('a path', await r.ask(link, 'GET', '/ui/tasks/1/files/..%2f..%2fflow.db'), 404)
  wantCode('without a session', await send('GET', `${base}/ui/tasks/1/files/1.png`), 401)
  expect(own.getTodo(todo)).toMatchObject({status: 'IN_PROGRESS', flow_task: 1, due})

  const decide = async (action: string) => {
    const f = JSON.parse(wantCode('page', await r.ask(link, 'GET', '/ui/tasks/1'), 200).body) as {Digest: string; Draft: string}
    wantCode(action, await r.ask(link, 'POST', '/ui/tasks/1/decide', {Action: action, Digest: f.Digest, Draft: f.Draft}), 200)
  }
  await decide('approve')
  await r.reach(1, 'AWAITING_MERGE')
  await decide('merge')
  await eventually('the todo is ticked off', () => own.getTodo(todo).status === 'DONE')
})

test('what is not a chat is settled and not quoted', async () => {
  const r = await newRig()
  await r.c.open()
  const link = await r.page()
  const ask = async (body: object) => JSON.parse(wantCode('start', await r.ask(link, 'POST', '/ui/tasks', body), 200).body) as Task
  expect((await ask({Repo: 'repo', Request: '加限流', Inbox: ['review|3', 'todo|1|x']})).Request).toBe('加限流')
  expect([...r.own().inboxMarks().keys()]).toEqual(expect.arrayContaining(['review|3', 'todo|1|x']))
})

test('a todo that changes while the task starts keeps the change', async () => {
  const r = await newRig()
  const own = r.own()
  const todo = own.saveTodo(newTodo({task_key: 'k1', title: '改限额'}))
  await r.c.open()
  const link = await r.page()
  const read = DeskStore.prototype.getTodo
  DeskStore.prototype.getTodo = function (this: DeskStore, id) { // the user is quick
    DeskStore.prototype.getTodo = read
    const before = this.getTodo(id)
    this.saveTodo({...before, title: '改过的限额'})
    return before
  }
  try {
    wantCode('start', await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '加限流', Todo: todo}), 200)
  } finally {
    DeskStore.prototype.getTodo = read
  }
  expect(own.getTodo(todo)).toMatchObject({flow_task: 1, status: 'IN_PROGRESS', title: '改过的限额'})

  // One that is deleted while the task starts leaves the task, and the answer says so.
  DeskStore.prototype.getTodo = function (this: DeskStore, id) {
    DeskStore.prototype.getTodo = read
    const before = this.getTodo(id)
    this.deleteTodo(id)
    return before
  }
  try {
    const res = wantCode('start', await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '加限流', Todo: todo}), 500)
    expect(res.body).toContain('2 号任务已经开始，但待办没能连上它')
  } finally {
    DeskStore.prototype.getTodo = read
  }
})
