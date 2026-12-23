import {Database} from 'bun:sqlite'
import {expect, test} from 'bun:test'
import {daily, link, setDailyPlan} from '../../src/flow/brief.ts'
import {newTodo} from '../../src/flow/deskstore.ts'
import {inbox} from '../../src/flow/inbox.ts'
import {newTask} from '../../src/flow/types.ts'
import {messageOf} from './bench.ts'
import {deskDaemon, HOUR, say} from './office.ts'

const eight = new Date(2026, 11, 22, 8) // a Tuesday
const later = (hours: number, days = 0): Date => new Date(2026, 11, 22 + days, 8 + hours)
const plan = {Morning: '08:30', Evening: '18:30', Weekend: false}

test('the brief in the morning and the report in the evening', async () => {
  const {d, k, told} = deskDaemon()
  k.store.saveTodo(newTodo({task_key: 'A', title: '改 [限额]', due: '2026-12-21'}))
  k.store.saveTodo(newTodo({task_key: 'B', title: '开会', due: '2026-12-22T15:00'}))
  k.store.saveTodo(newTodo({task_key: 'C', title: '明天的', due: '2026-12-23'}))
  k.flow.createTask(newTask({Repo: 'repo', Title: '等人', State: 'AWAITING_MERGE'}))
  k.flow.createTask(newTask({Repo: 'repo', Title: '做完', State: 'DONE', UpdatedAt: later(-1)}))
  k.flow.createTask(newTask({Repo: 'repo', Title: '早做完了', State: 'DONE', UpdatedAt: later(0, -3)}))
  const kinds = async (at: Date) => {
    await daily(d, at)
    return inbox(k, at).Items.map(i => i.Kind).filter(i => i === 'brief' || i === 'report').sort()
  }
  expect(await kinds(eight)).toEqual([])
  for (let i = 0; i < 2; i++) expect(await kinds(later(1))).toEqual(['brief'])
  expect(told).toEqual(['早报：4 件事'])
  const made = inbox(k, later(1)).Items.find(i => i.Kind === 'brief')!
  expect(made.Title).toBe('早报：4 件事')
  const [due, wait, done, ...rest] = made.Body.split('\n\n')
  expect(due!.split('\n').sort()).toEqual(['### 今天到期', '- [开会](#todo/2)，15:00', '- [改 ［限额］](#todo/1)，2026-12-21 就到期了'])
  expect(wait).toBe('### agent 等你拍板\n- [等人](#task/1)，repo，等你决定合并')
  expect(done).toBe('### 昨晚到现在 agent 做完的\n- [做完](#task/2)，repo')
  expect(rest).toEqual([])
  expect(await kinds(later(11))).toEqual(['brief', 'report'])
  expect(inbox(k, later(11)).Items.find(i => i.Kind === 'report')).toMatchObject({Link: '#report/2026-12-22', Title: '今天的日报成稿了，看一眼就能用'})
  expect(await kinds(later(1, 4))).toHaveLength(2) // a Saturday adds nothing
  expect(() => setDailyPlan(d, {...plan, Morning: '8:30'})).toThrow('08:30')
  setDailyPlan(d, {...plan, Morning: '', Evening: ''})
  expect(await kinds(later(1, 1))).toHaveLength(2)
  setDailyPlan(d, {...plan, Weekend: true})
  expect(await kinds(later(1, 4))).toHaveLength(3)
})

test('nobody is told of nothing', async () => {
  const {d, k, told} = deskDaemon()
  k.store.saveReport('2026-12-22', '写好了')
  await daily(d, later(5)) // after noon there is no brief
  expect(k.store.getInbox('brief|2026-12-22')).toBeUndefined()
  await daily(d, later(1))
  await daily(d, later(11))
  expect(k.store.getInbox('brief|2026-12-22')?.Title).toBe('早报：0 件事')
  expect(k.store.getInbox('report|2026-12-22')?.Title).toBe('今天的日报已经写好')
  expect(inbox(k, later(11)).Items).toEqual([])
  expect(told).toEqual([])
})

test('the brief has the meetings and the messages without an answer', async () => {
  const {d, k} = deskDaemon()
  const meeting = (Title: string, Where: string, Start: Date, AllDay = false) =>
    ({Title, Where, Start, End: new Date(Start.getTime() + HOUR), AllDay, Calendar: '工作', From: 1})
  k.flow.setPref('events', [
    meeting('假日 [x](https://a.example)', '', new Date(2026, 11, 22), true), meeting('周会\n### 假标题', '3 楼', later(2)), meeting('明天', '', later(2, 1)),
  ])
  const me = {is_mention_me: true}
  say(k.store, '1', '7', '张', '看下\n日志 (急)', later(-2), me)
  say(k.store, '2', '8', '李', '回过了', later(-2), me)
  say(k.store, '3', '8', '我', '好', later(-1), {is_self: true})
  say(k.store, 'a (b)', '9', '[王](https://a.example)', '', later(-1), {...me, chat_name: ''})
  await daily(d, later(1))
  expect(k.store.getInbox('brief|2026-12-22')?.Body).toBe(`### 今天的日程
- 全天 假日 ［x］(https://a.example)
- 10:00 周会 ### 假标题，3 楼

### 还没回的消息
- [没有文字](#msg/telegram|9|a%20%28b%29)，［王］(https://a.example)
- [看下 日志 (急)](#msg/telegram|7|1)，张 群7`)
})

test('a brief that fails is no reason to leave out the report', async () => {
  const {d, k} = deskDaemon()
  setDailyPlan(d, {...plan, Morning: '08:30', Evening: '08:30'})
  const db = new Database(k.store.path)
  db.run(`CREATE TRIGGER broken BEFORE INSERT ON inbox_items WHEN NEW.kind = 'brief' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
  expect(await messageOf(daily(d, later(1)))).toContain('disk full')
  expect(k.store.getInbox('report|2026-12-22')).toBeDefined()
  db.run('DROP TRIGGER broken')
  db.close()
  await daily(d, later(1)) // is made up for
  expect(k.store.getInbox('brief|2026-12-22')).toBeDefined()
})

test('a link stays one link', () => {
  expect(link(' a [b]\nc ', 'msg/x|y (z)')).toBe('[a ［b］ c](#msg/x|y%20%28z%29)')
  expect(link(' \n', 'todo/1')).toBe('[没有文字](#todo/1)')
})
