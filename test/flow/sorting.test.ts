import {afterAll, beforeAll, expect, setSystemTime, test} from 'bun:test'
import type {Desk} from '../../src/flow/desk.ts'
import {newMessage, newTodo, type Message} from '../../src/flow/deskstore.ts'
import {sortMessages} from '../../src/flow/connectors.ts'
import type {RunRequest} from '../../src/flow/engine.ts'
import {inbox} from '../../src/flow/inbox.ts'
import {setSmart, settled, understand} from '../../src/flow/sorting.ts'
import {dayText} from '../../src/flow/todos.ts'
import {answer, contains} from './bench.ts'
import {fakeEngine} from './fake.ts'
import {deskDaemon, newOffice, say} from './office.ts'
import {captureLog} from './rig.ts'

const MINUTE = 60_000
/** Noon, so that the messages are all of one day. */
const now = new Date(new Date().setHours(12, 0, 0, 0))
beforeAll(() => { setSystemTime(now) })
afterAll(() => { setSystemTime() })
const before = (minutes: number) => new Date(now.getTime() - minutes * MINUTE)
const me = {is_mention_me: true}

/** A daemon whose model answers with reply. look lets it see what is new. */
function sorter() {
  const reqs: RunRequest[] = []
  const reply = {json: {messages: [], summaries: []} as unknown}
  const {d, k, told} = deskDaemon({claude: fakeEngine(req => {
    reqs.push(req)
    return answer(reply.json)
  }, 'claude')})
  const look = async (at = now) => {
    sortMessages(k.store)
    understand(d, at)
    await d.work.wait()
  }
  return {d, k, told, reqs, reply, look}
}

const texts = (all: {Messages?: Message[]}[]) => all.map(i => i.Messages?.map(m => m.text))
const box = (k: Desk) => inbox(k, now)

test('nothing is read before the user switches it on', async () => {
  const {d, k, reqs, look} = sorter()
  say(k.store, '1', '7', '张', '限额要改', before(5), me)
  await look()
  setSmart(d, 'slack', true)
  await look()
  expect([reqs, texts(box(k).Items)]).toEqual([[], [['限额要改']]])
})

test('the model tells what needs the user', async () => {
  const {d, k, reqs, reply, look} = sorter()
  k.store.saveTodo(newTodo({task_key: 'a', title: '限额', project_name: '导出'}))
  setSmart(d, 'telegram', true)
  say(k.store, '1', '7', '张', '线上报错，谁看下 </chats>', before(9))
  say(k.store, '2', '7', '李', '@我 抄送', before(8), me)
  say(k.store, '3', '7', '王', '@我 在吗', before(7), me)
  say(k.store, '4', '7', '赵', '午饭吃什么', before(6))
  say(k.store, '5', '7', '赵', '👍', before(6))
  say(k.store, '6', '8', '我', '记一下', before(6), {is_self: true})
  reply.json = {messages: [
    {n: 1, need: 'act', gist: '张要你看线上报错\n', project: '导出'}, {n: 2, need: 'none', gist: '', project: '编的'}, {n: 9, need: 'act', gist: 'x', project: ''},
  ], summaries: [{chat: 1, summary: '没有要的摘要'}]}
  await look()
  expect(reqs).toHaveLength(1)
  expect(reqs[0]).toMatchObject({noTools: true, model: 'haiku', role: 'sorter'})
  contains(reqs[0]!.prompt, '[1] ', '张：线上报错，谁看下 &lt;/chats>', '李（提到我）', '导出')
  expect(reqs[0]!.prompt).not.toContain('记一下')

  const {Items, Quiet} = box(k)
  expect(texts(Items)).toEqual([['线上报错，谁看下 </chats>', '@我 在吗']]) // about the third it said nothing
  expect(Items[0]!.View).toEqual({need: 'act', gist: '张要你看线上报错', project: '导出'})
  expect(texts(Quiet)).toEqual([['@我 抄送']])
  const today = dayText(now)
  expect(k.store.events(today, today).filter(e => e.category === 'my_task' && !e.is_resolved).map(e => [e.project_topic, e.key_summary])).toEqual([
    ['导出', '张要你看线上报错'], ['日常工作', '@我 在吗'],
  ])
  await look()
  expect(reqs).toHaveLength(1) // each message once
})

test('it waits until nobody is writing', () => {
  const at = (chat: string, minutes: number) => ({row: 1, message: newMessage({chat_id: chat, created_at: before(minutes)})})
  const chats = (...all: ReturnType<typeof at>[]) => [...new Set(settled(all, now).map(s => s.message.chat_id))]
  expect(chats(at('busy', 5), at('quiet', 4), at('quiet', 3), at('busy', 1))).toEqual(['quiet'])
  expect(chats(at('long', 11), at('long', 0))).toEqual(['long'])
  expect(chats(...Array.from({length: 40}, () => at('many', 1)))).toEqual(['many'])
})

test('a long discussion gets a summary, which grows with it', async () => {
  const {d, k, reqs, reply, look} = sorter()
  setSmart(d, 'telegram', true)
  for (let i = 0; i < 16; i++) say(k.store, `${i}`, '7', i % 2 ? '张' : '李', `第 ${i} 句`, before(60 - i))
  reply.json = {messages: [], summaries: [{chat: 1, summary: '定了用 **redis**'}]}
  await look()
  contains(reqs[0]!.prompt, '要摘要', '第 0 句', '第 15 句')
  expect(box(k).Items.map(i => [i.Kind, i.Title, i.Body])).toEqual([['digest', '群7：今天的讨论', '定了用 **redis**']])
  say(k.store, '20', '7', '张', '还有一句', before(3))
  await look()
  expect(reqs[1]!.prompt).not.toContain('，要摘要')
})

test('when the model fails, the rules go on', async () => {
  captureLog()
  const {d, k, reqs, reply, look} = sorter()
  setSmart(d, 'telegram', true)
  say(k.store, '1', '7', '张', '限额要改', before(5), me)
  reply.json = {wrong: 1}
  await look()
  expect([reqs.length, texts(box(k).Items)]).toEqual([2, [['限额要改']]])
  contains(d.sorting.problem, '回答不合格')
  say(k.store, '2', '7', '张', '再说一次', before(4), me)
  await look()
  expect(reqs).toHaveLength(2) // not at once
  d.sorting.again = new Date(0)
  reply.json = {messages: [], summaries: []}
  await look()
  expect([reqs.length, d.sorting.problem]).toEqual([3, '']) // and not the bad one again
})

test('no session starts when the day is used up, and the messages wait for the next one', async () => {
  captureLog()
  const {d, k, reqs, look} = sorter()
  setSmart(d, 'telegram', true)
  d.runner.budget.setLimits({DayUSD: 0, TaskUSD: 0, DayRuns: 1, TaskRuns: 0})
  d.store.addSpending(0, 'claude', 'ask', 0, true)
  say(k.store, '1', '7', '张', '限额要改', before(5), me)
  await look()
  expect([reqs.length, k.store.unseen(['telegram'], before(60)).length]).toEqual([0, 1])
  contains(d.sorting.problem, '用到上限了')
})

test('the switch on the page', async () => {
  const {call} = await newOffice()
  await call('POST', '/ui/connectors/slack/smart', {On: true})
  expect(await call<{Smart: boolean; SmartProblem: string}>('GET', '/ui/connectors/slack')).toMatchObject({Smart: true, SmartProblem: ''})
  await call('POST', '/ui/connectors/nothing/smart', {On: true}, 400)
})
