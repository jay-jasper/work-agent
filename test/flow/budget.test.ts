import {Database} from 'bun:sqlite'
import {expect, test} from 'bun:test'
import {join} from 'node:path'
import {Budget} from '../../src/flow/budget.ts'
import {ask} from '../../src/flow/ask.ts'
import {failed, newResult} from '../../src/flow/engine.ts'
import {Store} from '../../src/flow/store.ts'
import {Fault} from '../../src/errors.ts'
import {addDays} from '../../src/flow/todos.ts'
import {answer, contains, messageOf, newBench} from './bench.ts'
import {fakeEngine} from './fake.ts'
import {never, tempDir} from './git.ts'
import {deskDaemon, newOffice, say} from './office.ts'

const none = {DayUSD: 0, TaskUSD: 0, DayRuns: 0, TaskRuns: 0}
const req = {role: 'ask', dir: '', prompt: ''}

test('a task stops between two steps when it has used up its share, and a retry gives it another one', async () => {
  const b = newBench()
  b.runner.budget.setLimits({...none, TaskUSD: 0.2})
  const {ID} = await b.start('NEEDS_YOU') // the evaluator and the challenger cost 0.1 each
  const t = b.task(ID)
  expect([t.ResumeState, b.calls('evaluator'), b.calls('test_writer')]).toEqual(['WRITING_TESTS', 1, 0])
  contains(t.Reason, '用到上限了：这个任务已经用了 $0.20，上限是 $0.20', '重试')

  await b.decide(ID, 'retry', '', 'AWAITING_APPROVAL')
  expect(b.calls('evaluator')).toBe(1) // nothing that was done is done again
  await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  contains(b.task(ID).Reason, '上限是 $0.40')
  // Neither the gate nor a merge is held up.
  await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
  b.runner.budget.setLimits({...none, TaskUSD: 0.01})
  await b.decide(ID, 'merge', '', 'DONE')
})

test('a retry after another stop raises nothing', async () => {
  const b = newBench()
  b.on('evaluator', () => { throw new Fault('没有网', 'environment') })
  const {ID} = await b.start('NEEDS_YOU')
  b.on('evaluator')
  b.runner.budget.setLimits({...none, DayRuns: 1})
  b.store.addSpending(0, 'codex', 'reviewer', 0, false)
  await b.decide(ID, 'retry', '', 'NEEDS_YOU')
  contains(b.task(ID).Reason, '今天已经用了 1 次会话，上限是 1 次会话')
  expect(b.calls('evaluator')).toBe(1)
})

test('what counts', async () => {
  const store = new Store(join(tempDir(), 'flow.db'))
  const b = new Budget(store)
  await b.counted(fakeEngine(() => answer({}), 'claude'), 3).run(never, req)
  await messageOf(b.counted(fakeEngine(() => { throw failed(newResult({costUSD: 0.5, costKnown: true}), new Fault('超时', 'timeout')) }), 3).run(never, req))
  await messageOf(b.counted(fakeEngine(() => { throw new Fault('没有这个程序') }), 3).run(never, req))
  await b.spare(fakeEngine(() => newResult({text: 'x'}), 'codex')).run(never, req)
  expect(b.today()).toEqual({USD: 0.6, Runs: 3, Unknown: 1})
  expect(store.spent({task: 3})).toEqual({USD: 0.6, Runs: 2, Unknown: 0})
  expect(b.today(addDays(new Date(), 1))).toEqual({USD: 0, Runs: 0, Unknown: 0})

  b.setLimits({...none, DayRuns: 3})
  let ran = 0
  const spare = b.spare(fakeEngine(() => { ran++; return answer({}) }))
  contains(await messageOf(spare.run(never, req)), '今天已经用了 3 次会话')
  expect([ran, b.over(0, addDays(new Date(), 1))]).toEqual([0, ''])
  expect(() => b.setLimits({...none, DayUSD: -1})).toThrow('上限')
  expect(() => b.setLimits({...none, TaskRuns: 1.5})).toThrow('上限')
  store.close()
})

test('the sessions of tasks from before the limits count, once', () => {
  const path = join(tempDir(), 'flow.db')
  new Store(path).close()
  const db = new Database(path)
  db.run('DROP TABLE flow_spending')
  const step = `INSERT INTO flow_steps (task_id, version, round, state, role, engine, input_digest, output, error, cost_usd, cost_known, started_at, ended_at)`
  db.run(`${step} VALUES (7, 1, 0, 'REVIEWING', 'reviewer', 'claude', '', '', '', 2, 1, '2026-12-01T10:00:00.5Z', '2026-12-01T10:05:00.5Z')`)
  db.run(`${step} VALUES (7, 1, 0, 'GATING', 'gate', '', '', '', '', 0, 0, '2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z')`)
  db.close()
  for (let i = 0; i < 2; i++) {
    const s = new Store(path)
    expect(s.spent({task: 7})).toEqual({USD: 2, Runs: 1, Unknown: 0})
    expect(s.spent({since: new Date('2026-12-01T10:05:01Z')}).Runs).toBe(0)
    s.close()
  }
})

test('a question still gets what was found when the day is used up', async () => {
  const {d, k} = deskDaemon({claude: fakeEngine(() => { throw new Error('asked') }, 'claude')})
  say(k.store, '1', '7', '张工', '单注限额先定五千', new Date())
  d.runner.budget.setLimits({...none, DayRuns: 1})
  d.store.addSpending(0, 'claude', 'ask', 0.1, true)
  const a = await ask(d, never, {Q: '单注限额', Model: true})
  expect(a.Sources).toHaveLength(1)
  contains(a.Problem, '今天已经用了 1 次会话')
})

test('the settings page', async () => {
  const {call} = await newOffice()
  await call('POST', '/ui/settings/limits', {...none, DayUSD: 12.5, TaskRuns: 40})
  const {Limits, Today} = await call<{Limits: unknown; Today: unknown}>('GET', '/ui/settings')
  expect([Limits, Today]).toEqual([{...none, DayUSD: 12.5, TaskRuns: 40}, {USD: 0, Runs: 0, Unknown: 0}])
  await call('POST', '/ui/settings/limits', {...none, DayUSD: -1}, 400)
})
