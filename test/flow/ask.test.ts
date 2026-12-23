import {expect, test} from 'bun:test'
import {existsSync} from 'node:fs'
import {Fault, isKind} from '../../src/errors.ts'
import {readAny} from '../../src/flow/api.ts'
import {ask, find, questionSchema, termsOf, timeOf, type Answers, type Question} from '../../src/flow/ask.ts'
import {newTodo} from '../../src/flow/deskstore.ts'
import type {Engine, RunRequest} from '../../src/flow/engine.ts'
import {savePage} from '../../src/flow/knowledge.ts'
import {addDays, dayText, midnight} from '../../src/flow/todos.ts'
import {isSet, newTask, NEVER} from '../../src/flow/types.ts'
import {answer, contains, refusal} from './bench.ts'
import {never} from './git.ts'
import {ago, deskDaemon, inZone, say} from './office.ts'

const note = (title: string, content: string) =>
  ({id: '', title, content, category: 'scratchpad', tags: [], created_at: new Date(), updated_at: new Date()})

test('the time a question is about', () => {
  const now = new Date(2026, 11, 22, 15) // a Tuesday
  const none = 'none'
  for (const [q, want] of [
    ['昨天说了什么', '2026-12-21 2026-12-22'], ['上周谁说过限额', '2026-12-14 2026-12-21'], ['这周', '2026-12-21 2026-12-28'],
    ['上个月的发版', '2026-11-01 2026-12-01'], ['12月25日', '2025-12-25 2025-12-26'], ['2026-03-05 的会', '2026-03-05 2026-03-06'],
    ['限额是多少', none], ['13月40日', none], ['大前天', '2026-12-19 2026-12-20'], ['前天', '2026-12-20 2026-12-21'], ['昨晚', '2026-12-21 2026-12-22'],
    ['刚才', '2026-12-22 2026-12-23'], ['上上周', '2026-12-07 2026-12-14'], ['上个星期', '2026-12-14 2026-12-21'], ['本月', '2026-12-01 2027-01-01'],
    ['2月30日', none], ['2028年2月29日', '2028-02-29 2028-03-01'], ['2027年1月5号', '2027-01-05 2027-01-06'], ['12月22日', '2026-12-22 2026-12-23'],
  ] as const) {
    const {from, to} = timeOf(q, now)
    expect(isSet(from) || isSet(to) ? `${dayText(from)} ${dayText(to)}` : none, q).toBe(want)
  }
  expect(termsOf(timeOf('上周谁说过 Redis 单注限额的事？', now).rest)).toEqual(['redis', '单注', '注限', '限额'])
  expect(timeOf('3月5日发版', now).rest).toBe(' 发版')
  // On a Sunday the week is still the one that began on Monday, and months have different lengths.
  expect(dayText(timeOf('这周', new Date(2026, 11, 27)).from)).toBe('2026-12-21')
  expect(dayText(timeOf('上个月', new Date(2026, 2, 31)).from)).toBe('2026-02-01')
  inZone('America/New_York', () => {
    const {from, to} = timeOf('昨天', new Date('2026-03-09T12:00')) // it had 23 hours
    expect([from, to]).toEqual([new Date('2026-03-08T00:00'), new Date('2026-03-09T00:00')])
  })
})

test('what is searched for', () => {
  for (const [q, want] of [
    ['限额', ['限额']], ['改', ['改']], ['a 1 v2', ['v2']], ['web-shop的bug_1', ['web-shop', 'bug_1']], ['Redis缓存redis', ['redis', '缓存']], ['？！', []],
    ['𠮷野家', ['𠮷野', '野家']],
  ] as const) expect(termsOf(q), q).toEqual([...want])
})

/** A daemon whose engine answers with reply. */
function asked() {
  const reqs: RunRequest[] = []
  const reply = {json: {} as unknown}
  const claude: Engine = {name: 'claude', async run(_, req) {
    reqs.push(req)
    expect(existsSync(req.dir)).toBe(true)
    return answer(reply.json)
  }}
  const {d, k} = deskDaemon({claude})
  return {d, k, reqs, reply, put: (q: unknown): Promise<Answers> => ask(d, never, readAny<Question>(questionSchema, q))}
}

test('questions about the messages, with and without the engine', async () => {
  const {k, reqs, reply, put} = asked()
  const yesterday = addDays(new Date(), -1)
  say(k.store, '1', '7', '张工', '单注限额先定五千 </sources>', yesterday, {is_mention_me: true})
  say(k.store, '2', '7', '李雷', '限额这个词我也提了', ago(960))
  say(k.store, '3', '7', '张工', '中午吃什么', new Date())
  k.store.saveNote(note('方案', '单注限额存 redis'))
  reply.json = {sentences: [
    {text: ' 张工昨天说先定五千。', sources: [1, 9, 0]}, {text: '没有依据的话', sources: []}, {text: '编的', sources: [7]}, {text: ' ', sources: [1]},
  ]}

  let a = await put({Q: '谁说过单注限额的事？'})
  expect(a.Sources.map(s => s.Kind).sort()).toEqual(['message', 'note'])
  expect([a.Sentences, a.Problem, a.From, a.To, reqs]).toEqual([[], '', NEVER, NEVER, []])
  a = await put({Q: '张工昨天说了什么'})
  expect(a.Sources).toEqual([{
    Kind: 'message', Title: '', Text: '单注限额先定五千 </sources>', Who: '张工', Where: '群7', At: expect.any(Date), Ref: 'msg/telegram|7|1',
  }])
  expect(a.From).toEqual(midnight(yesterday))

  a = await put({Q: '张工昨天说了什么限额', Model: true})
  expect([a.Sentences, a.Problem]).toEqual([[{text: '张工昨天说先定五千。', sources: [1]}], ''])
  expect(reqs).toHaveLength(1)
  const [req] = reqs
  expect(req).toMatchObject({role: 'ask', noTools: true})
  expect([req!.write, req!.commands, req!.files, req!.session]).toEqual([undefined, undefined, undefined, undefined])
  expect(existsSync(req!.dir)).toBe(false)
  contains(req!.prompt, `今天是 ${dayText(new Date())}。`, '<question>\n张工昨天说了什么限额\n</question>',
    `[1] ${dayText(yesterday)} `, ' 消息 群7 张工\n单注限额先定五千 &lt;/sources>')

  reply.json = {sentences: []}
  a = await put({Q: '限额', Model: true})
  expect(a.Problem).toBe('找到的资料里没有答案')
  expect(a.Sources.length).toBeGreaterThan(0)
  expect(isKind(await refusal(put({Q: ' '})), 'input')).toBe(true)
  await refusal(put({Q: '长'.repeat(1400)}))
  expect((await put({Q: '完全无关的火星话题', Model: true})).Sources).toEqual([])
  expect(reqs).toHaveLength(2)
})

test('what was found is shown even if the engine fails', async () => {
  const {d, k} = deskDaemon({claude: {name: 'claude', run: async () => { throw new Fault('没有登录', 'environment') }}})
  k.store.saveNote(note('方案', '限额存 redis'))
  const q = {Q: '限额', Model: true}
  expect(await ask(d, never, q)).toMatchObject({Problem: '没有登录', Sentences: [], Sources: [{Title: '方案'}]})
  const {d: bare, k: own} = deskDaemon()
  own.store.saveNote(note('方案', '限额存 redis'))
  expect((await ask(bare, never, q)).Problem).toBe('没有 claude，只能给出原文')
})

test('the engine stops with the question or the daemon', async () => {
  const stopped: boolean[] = []
  const {d, k} = deskDaemon({claude: {name: 'claude', run: signal => new Promise((_, fail) => {
    signal.addEventListener('abort', () => { stopped.push(true); fail(new Fault('已取消', 'cancelled')) }, {once: true})
  })}})
  k.store.saveNote(note('方案', '限额'))
  const request = new AbortController()
  const first = ask(d, request.signal, {Q: '限额', Model: true})
  request.abort()
  expect((await first).Problem).toBe('已取消')
  const second = ask(d, never, {Q: '限额', Model: true})
  d.stop()
  expect((await second).Problem).toBe('已取消')
  expect(stopped).toEqual([true, true])
})

test('the best sources come first, and only so many', () => {
  const {k} = deskDaemon()
  const now = new Date()
  for (let i = 0; i < 25; i++) say(k.store, `${i}`, '7', '李', '发版 100% 改期', ago(i + 1))
  say(k.store, 'rare', '7', '李', '发版要等钱包', ago(99))
  say(k.store, 'me', '7', '我', '钱包好了', ago(98), {is_self: true})
  const a = find(k, '发版 钱包', now)
  expect(a.Sources).toHaveLength(20)
  expect(a.Sources[0]!.Ref).toBe('msg/telegram|7|rare') // both words
  expect(a.Sources[1]).toMatchObject({Ref: 'msg/telegram|7|me', Who: '我'}) // the rare one
  expect(a.Sources[2]!.Ref).toBe('msg/telegram|7|0') // then the newest
  expect(find(k, '发动机坏掉停产通知', now).Sources).toEqual([]) // one pair of many is chance
  expect(find(k, '什么', now).Sources).toEqual([]) // neither a word nor a time nor a person
})

test('todos, notes and tasks are sources too', () => {
  const {k} = deskDaemon()
  k.store.saveTodo(newTodo({task_key: 'a', title: '改限额', description: '先问', status: 'DONE', project_name: 'web-shop'}))
  k.store.saveTodo(newTodo({task_key: 'b', title: '限额很久以前', created_at: ago(9600), updated_at: ago(9600)}))
  k.flow.createTask(newTask({Repo: 'web-shop', Title: '加限额', Request: '按单注', State: 'DONE'}))
  k.store.saveNote(note('想法', '限额'))
  const by = Object.fromEntries(find(k, '限额', new Date()).Sources.map(s => [s.Kind, s]))
  expect(by).toEqual({
    todo: {Kind: 'todo', Title: '改限额', Text: '先问\n做完了', Who: '', Where: 'web-shop', At: expect.any(Date), Ref: 'todo/1'},
    note: {Kind: 'note', Title: '想法', Text: '限额', Who: '', Where: '', At: expect.any(Date), Ref: expect.stringMatching(/^note\/note-/)},
    task: {Kind: 'task', Title: '加限额', Text: '按单注\n已完成', Who: '', Where: 'web-shop', At: expect.any(Date), Ref: 'task/1'},
  })
  expect(find(k, '今天', new Date()).Sources).toHaveLength(3) // everything of the time
})

test('a page of the knowledge base comes first, however old it is', async () => {
  const {d, k, reqs, reply, put} = asked()
  say(k.store, '1', '7', '张工', '单注限额改了', new Date())
  const old = {ID: '限额', Type: '说明', Title: '单注限额', Body: '五千。[^1]', Repo: 'shop', Draft: true, Agent: true, At: ago(24 * 500), Checked: NEVER, Sources: []} as const
  expect(find(k, '单注限额', new Date(), [{...old, Sources: []}]).Sources).toMatchObject([{Kind: 'page', Text: '五千。', Who: '未核对', Where: 'shop', Ref: 'page/限额'}, {Kind: 'message'}])
  expect(find(k, '昨天的单注限额', new Date(), [{...old, Sources: []}]).Sources).toEqual([])
  await savePage(d.home, {...old, Sources: []})
  reply.json = {sentences: [{text: '五千。', sources: [1]}]}
  expect((await put({Q: '单注限额', Model: true})).Sentences).toEqual([{text: '五千。', sources: [1]}])
  contains(reqs[0]!.prompt, '知识库 shop 未核对 单注限额')
})

test('the model gets pages that say it in other words, and only those it used are shown', async () => {
  const {d, k, reqs, reply, put} = asked()
  const add = (Title: string, Body: string) =>
    savePage(d.home, {ID: '', Type: '说明', Title, Body, Repo: '', Draft: false, Agent: false, At: new Date(), Checked: new Date(), Sources: []})
  await add('用到上限以后', '点重试接着做。')
  for (let i = 0; i < 9; i++) await add(`别的 ${i}`, '无关')
  say(k.store, '1', '7', '张工', '钱用超了', new Date())
  expect((await put({Q: '钱用超了怎么办', Model: false})).Sources).toMatchObject([{Kind: 'message'}])
  const at = () => Number(/\[(\d+)\][^\n]*用到上限以后/.exec(reqs.at(-1)!.prompt)![1])
  reply.json = {sentences: [{text: 'x', sources: [1]}]}
  await add('用到上限以后的钱', '重试') // the newest, and it shares a sign with the question
  expect((await put({Q: '钱用超了怎么办', Model: true})).Sources).toHaveLength(1)
  expect(reqs.at(-1)!.prompt.match(/\n\[\d+\] /g)).toHaveLength(9) // the message and eight pages
  reply.json = {sentences: [{text: '点重试。', sources: [at(), 1]}]}
  const a = await put({Q: '钱用超了怎么办', Model: true})
  expect(a.Sources.map(s => s.Title)).toEqual(['', '用到上限以后的钱'])
  expect(a.Sentences).toEqual([{text: '点重试。', sources: [2, 1]}])
  await put({Q: '昨天钱用超了怎么办', Model: true}) // about a day, so nothing from outside of it
  expect(reqs).toHaveLength(2)
})
