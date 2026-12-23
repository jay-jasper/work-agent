import {expect, setDefaultTimeout, test} from 'bun:test'
import {Database} from 'bun:sqlite'
import {join} from 'node:path'
import {isKind} from '../../src/errors.ts'
import {newTodo, type WorkTask} from '../../src/flow/deskstore.ts'
import type {Inbox} from '../../src/flow/inbox.ts'
import {addDays, clockText, dayText, nextDue, parseDue} from '../../src/flow/todos.ts'
import {newTask} from '../../src/flow/types.ts'
import {deskDaemon, HOUR, inZone, newOffice} from './office.ts'
import {captureLog} from './rig.ts'

setDefaultTimeout(60_000)

const tuesday = new Date(2026, 11, 22, 10)

test('the next date of a repetition', () => {
  for (const [due, repeat, want] of [
    ['2026-12-22', 'daily', '2026-12-23'],
    ['2026-12-30', 'daily', '2026-12-31'], // done early
    ['2026-12-01T18:30', 'daily', '2026-12-23T18:30'],
    ['2026-12-25', 'weekdays', '2026-12-28'],
    ['2026-12-08', 'weekly', '2026-12-29'],
    ['2026-12-31', 'monthly', '2027-01-31'],
    ['2026-01-31', 'monthly', '2026-12-31'],
    ['2027-01-31', 'monthly', '2027-02-28'], // short month
    ['2028-01-31', 'monthly', '2028-02-29'],
    ['2027-01-30T08:00', 'monthly', '2027-02-28T08:00'],
    ['2026-11-30', 'monthly', '2026-12-30'],
    ['2027-03-31', 'monthly', '2027-04-30'],
    ['2026-12-26', 'weekdays', '2026-12-28'], // from a Saturday
    ['2026-12-31', 'weekly', '2027-01-07'],
  ] as const) expect(nextDue(due, repeat, tuesday), `${due} ${repeat}`).toBe(want)
  for (const [due, repeat] of [['morgen', 'daily'], ['2026-12-22', 'yearly'], ['', 'daily']] as const) {
    expect(() => nextDue(due, repeat, tuesday), `${due} ${repeat}`).toThrow()
  }
})

test('days and times are local, also when the clocks change', () => {
  inZone('America/New_York', () => { // 02:00 to 03:00 is missing on 2026-03-08, and there twice on 2026-11-01
    const now = new Date('2026-03-07T12:00')
    expect(nextDue('2026-03-07T02:30', 'daily', now)).toBe('2026-03-08T02:30')
    expect(nextDue('2026-03-08T02:30', 'daily', new Date('2026-03-08T12:00'))).toBe('2026-03-09T02:30')
    expect(nextDue('2026-03-07', 'daily', new Date('2026-03-07T23:30'))).toBe('2026-03-08')
    expect(nextDue('2026-10-31T01:30', 'daily', new Date('2026-10-31T12:00'))).toBe('2026-11-01T01:30')
    expect(clockText(addDays(now, 1))).toBe('12:00')
    expect(parseDue('2026-03-08').at.toISOString()).toBe('2026-03-08T13:00:00.000Z')
    expect(parseDue('2026-03-08T02:30').timed).toBe(true) // the user may write it
  })
})

test('a date is written in one way', () => {
  expect(parseDue('2026-12-22')).toEqual({at: new Date(2026, 11, 22, 9), timed: false})
  expect(parseDue('2026-12-22T18:30')).toEqual({at: new Date(2026, 11, 22, 18, 30), timed: true})
  for (const s of [
    '', '2026-02-30', '2026-13-01', '2026-12-22T24:00', '2026-12-22T', '2026-12-22 10:00', '2026-12-22T10:00:00', '2026-12-22T10:00Z', '22.12.2026',
  ]) {
    let e: unknown
    try {
      parseDue(s)
    } catch (x) {
      e = x
    }
    expect(isKind(e, 'input'), s).toBe(true)
  }
})

test('a todo that repeats comes again', async () => {
  const o = await newOffice()
  const today = dayText(new Date())
  const open = () => o.own.listTodos(10).filter(t => t.status === 'TODO')
  const todo = await o.call<WorkTask>('POST', '/ui/todos', {Title: '站会', Detail: '十分钟', Due: dayText(addDays(new Date(), -1)), Repeat: 'daily'})
  await o.call('POST', '/ui/todos', {Title: 'x', Due: '2026-13-01'}, 400)
  await o.call('POST', '/ui/todos', {Title: 'x', Repeat: '2026-13-01'}, 400)
  const {Items} = await o.call<Inbox>('GET', '/ui/inbox')
  expect(Items).toMatchObject([{Kind: 'todo', TodoID: todo.id, Title: '站会', Body: '十分钟'}])
  await o.call('POST', '/ui/todos', {ID: todo.id, Status: 'DONE'})
  expect(o.own.getTodo(todo.id)).toMatchObject({status: 'DONE', repeat: ''})
  const [next, ...rest] = open()
  expect(rest).toEqual([])
  expect(next).toMatchObject({title: '站会', description: '十分钟', repeat: 'daily'})
  expect(next!.due > today).toBe(true)
  expect((await o.call<Inbox>('GET', '/ui/inbox')).Items).toEqual([])

  // What a request does not have stays, and an empty text takes it away.
  const ID = next!.id
  expect(await o.call('POST', '/ui/todos', {ID, Status: 'IN_PROGRESS'})).toMatchObject({due: next!.due, repeat: 'daily', status: 'IN_PROGRESS'})
  expect(await o.call('POST', '/ui/todos', {ID, Status: 'TODO', Due: null, Repeat: null})).toMatchObject({due: next!.due, repeat: 'daily'})
  expect(await o.call('POST', '/ui/todos', {ID, Due: ''})).toMatchObject({due: today, repeat: 'daily'}) // a repetition needs a date
  expect(await o.call('POST', '/ui/todos', {ID, Due: '', Repeat: ''})).toMatchObject({due: '', repeat: '', title: '站会', description: '十分钟'})
  expect(await o.call('POST', '/ui/todos', {ID, Title: '例会'})).toMatchObject({title: '例会', description: ''})
  await o.call('POST', '/ui/todos/delete', {ID})
  expect(open()).toEqual([])
})

test('the user is reminded once', async () => {
  const {d, k, told} = deskDaemon()
  d.store.setPref('daily', {Morning: '', Evening: '', Weekend: false})
  for (const due of ['2026-12-22', '2026-12-22T07:30', '2026-12-23', '', 'morgen'])
    k.store.saveTodo(newTodo({task_key: `K${due}`, title: `到${due}`, due}))
  k.store.saveTodo(newTodo({task_key: 'done', title: 'done', due: '2026-12-22T07:00', status: 'DONE'}))
  const at = (hour: number) => d.tick(new Date(2026, 11, 22, hour))
  await at(8)
  await at(8)
  expect(told).toEqual(['到时间了：到2026-12-22T07:30'])
  await at(9)
  expect(told.slice(1)).toEqual(['到时间了：到2026-12-22'])
  expect(k.store.listTodos(10).filter(t => t.reminded !== '').map(t => t.due).sort()).toEqual(['2026-12-22', '2026-12-22T07:30'])
  // A new date is a new reminder.
  const [t] = k.store.listTodos(10).filter(x => x.due === '2026-12-22')
  k.store.saveTodo({...t!, due: '2026-12-22T10:00'})
  await at(10)
  expect(told).toHaveLength(3)
})

test('many todos are one notification', async () => {
  const {d, k, told} = deskDaemon()
  d.store.setPref('daily', {Morning: '', Evening: '', Weekend: false})
  for (const n of [1, 2, 3, 4]) k.store.saveTodo(newTodo({task_key: `${n}`, title: `第${n}件`, due: '2026-12-20', updated_at: new Date(2026, 0, n)}))
  await d.tick(tuesday)
  expect(told).toEqual(['4 件待办到时间了：第4件，第3件……'])
})

test('a todo is done when its agent task is', async () => {
  const {d, k} = deskDaemon()
  d.store.setPref('daily', {Morning: '', Evening: '', Weekend: false})
  k.flow.createTask(newTask({State: 'DONE'}))
  k.flow.createTask(newTask({State: 'IMPLEMENTING'}))
  k.flow.createTask(newTask({State: 'CANCELLED'}))
  for (const flow_task of [0, 1, 2, 3, 99]) {
    const name = `${flow_task}`
    k.store.saveTodo(newTodo({task_key: name, title: name, flow_task, due: '2026-12-24', repeat: 'weekly', status: 'IN_PROGRESS'}))
  }
  await d.tick(tuesday)
  await d.tick(new Date(tuesday.getTime() + HOUR))
  const all = k.store.listTodos(10)
  expect(all.filter(t => t.status === 'DONE').map(t => t.title)).toEqual(['1'])
  expect(all.filter(t => t.status === 'TODO')).toMatchObject([{title: '1', flow_task: 0, due: '2026-12-31', repeat: 'weekly', reminded: ''}])
  expect(all).toHaveLength(6)
})

test('one part of the tick that fails does not stop the others', async () => {
  const {d, k, told} = deskDaemon()
  const logged = captureLog()
  k.flow.createTask(newTask({State: 'DONE'}))
  k.store.saveTodo(newTodo({task_key: 'a', title: '勾不掉', flow_task: 1}))
  k.store.saveTodo(newTodo({task_key: 'b', title: '该做了', due: '2026-12-22'}))
  const db = new Database(join(d.home, 'own.db'))
  db.run(`CREATE TRIGGER broken BEFORE UPDATE ON work_tasks WHEN NEW.status = 'DONE' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
  db.close()
  await d.tick(tuesday)
  expect(told).toEqual(['到时间了：该做了', expect.stringMatching(/^早报：\d 件事$/)])
  expect(logged.join('\n')).toMatch(/到点的事没处理好: .*disk full/)
})
