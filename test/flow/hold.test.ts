import {expect, setDefaultTimeout, test} from 'bun:test'
import {Fault} from '../../src/errors.ts'
import {sessionError} from '../../src/flow/engine.ts'
import {nextTry, type Hold} from '../../src/flow/hold.ts'
import {resetTime} from '../../src/flow/quota.ts'
import {Semaphore} from '../../src/sync.ts'
import {newBench} from './bench.ts'
import {commitAll, gitRun, never, put} from './git.ts'
import {eventually, newRig, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

const at = (s: string): number => new Date(s).getTime()
const now = at('2026-12-23T10:30:00')

test('when a limit ends', () => {
  const cases: [string, number | undefined][] = [
    ['Claude AI usage limit reached|1798012800', 1798012800_000],
    ["You've hit your session limit · resets 3pm (No/Where)", at('2026-12-23T15:00:00')],
    ["You've hit your limit · resets 9:30am", at('2026-12-24T09:30:00')],
    ["You've hit your limit · resets 10:21am", at('2026-12-23T10:21:00')], // it is just over
    ["You've hit your limit · resets 10:20am", at('2026-12-24T10:20:00')],
    ['weekly limit reached, resets Dec 26, 3pm', at('2026-12-26T15:00:00')],
    ['usage limit, resets Jan 2 at 12am', at('2027-01-02T00:00:00')],
    ["You've hit your usage limit. Try again in 2 days 3 hours 5 minutes.", now + ((2 * 24 + 3) * 60 + 5) * 60_000],
    ['try again in 45m', now + 45 * 60_000],
    ['usage limit reached', undefined],
  ]
  for (const [said, want] of cases) expect(resetTime(said, now), said).toBe(want)
  // The clock of the message, wherever this computer is.
  const said = "You've hit your 5-hour limit · resets 1:50pm (Asia/Shanghai)"
  for (const [then, want] of [['13:49:00', '23T13:50'], ['13:50:20', '23T13:50'], ['14:01:00', '24T13:50']] as const) {
    expect(resetTime(said, at(`2026-12-23T${then}+08:00`)), then).toBe(at(`2026-12-${want}:00+08:00`))
  }
})

test('what is tried again, and how often', () => {
  const tries = (failed: unknown): number[] => {
    const waits: number[] = []
    for (let h: Hold | undefined, t = now; waits.length < 99; t = h.At) {
      h = nextTry(failed, h, t)
      if (!h) break
      waits.push((h.At - t) / 60_000)
    }
    return waits
  }
  const said = (cause: string, status = 0) => sessionError('claude', status, cause, '')
  expect(tries(said('fetch failed: ECONNRESET'))).toEqual([1, 5, 15])
  expect(tries(said('API Error', 529))).toEqual([1, 5, 15])
  expect(tries(new Fault('会话超时', ['environment', 'timeout']))).toEqual([1])
  expect(tries(said('usage limit reached'))).toEqual(Array(12).fill(30))
  // Nothing comes back by itself here.
  for (const cause of ['not logged in, run /login', 'invalid api key', 'some bug']) expect(tries(said(cause)), cause).toEqual([])
  expect(tries(new Fault('测试没过'))).toEqual([])
  expect(nextTry(said("hit your limit, resets 3pm"), undefined, now)).toMatchObject({At: at('2026-12-23T15:01:00'), Kind: 'quota', Why: expect.stringContaining('15:01')})
  // Another kind of failure begins to count anew.
  const third = {...nextTry(said('fetch failed'), undefined, now)!, Tries: 3}
  expect(nextTry(said('fetch failed'), third, now)).toBeUndefined()
  expect(nextTry(said('usage limit reached'), third, now)?.Tries).toBe(1)
  // But not for ever.
  let h: Hold | undefined
  let n = 0
  const slow = new Fault('会话超时', ['environment', 'timeout'])
  while (n < 99 && (h = nextTry(n % 2 ? slow : said('fetch failed'), h, now))) n++
  expect(n).toBe(8)
})

test('one that comes first', async () => {
  const s = new Semaphore(1)
  const order: string[] = []
  const free = await s.acquire()
  let urgent = false
  const take = async (name: string, first?: () => boolean) => {
    const leave = await s.acquire(never, first)
    order.push(name)
    leave()
  }
  const all = [take('a'), take('b'), take('c', () => urgent)]
  urgent = true // later than it began to wait
  free()
  await Promise.all(all)
  expect(order).toEqual(['c', 'a', 'b'])
})

test('a task goes on by itself after the network failed, also after a restart', async () => {
  const r = await newRig()
  let broken = true
  r.on('evaluator', req => {
    if (broken) throw sessionError('claude', 0, 'fetch failed: ECONNRESET', '')
    return r.answer(req)
  })
  const {ID} = await r.c.start('repo', '加限流')
  const held = () => r.store.pref<Hold>(`hold/${ID}`)
  await eventually('it is held', () => held()?.Tries === 1)
  expect(await r.c.status(ID)).toMatchObject({Task: {State: 'ASSESSING', Stalled: false, Held: expect.stringContaining('自动接着做')}})
  expect(r.pages).toEqual([]) // nobody was asked
  await r.stop()
  await r.serve()
  expect(r.task(ID).State).toBe('ASSESSING')
  expect(r.calls('evaluator')).toBe(1) // the restart is no reason to try

  await r.c.open()
  const link = await r.page()
  broken = false
  wantCode('now', await r.ask(link, 'POST', `/ui/tasks/${ID}/now`), 200)
  await r.reach(ID, 'AWAITING_APPROVAL')
  expect(held()).toBeNull()
  wantCode('not held', await r.ask(link, 'POST', `/ui/tasks/${ID}/now`), 409)
})

test('a held task stops at once when the user wants that', async () => {
  const r = await newRig()
  r.on('evaluator', () => { throw sessionError('claude', 0, 'usage limit reached', '') })
  const {ID} = await r.c.start('repo', '加限流')
  await eventually('it is held', () => r.store.pref<Hold>(`hold/${ID}`)?.Kind === 'quota')
  await r.c.cancel(ID)
  expect((await r.reach(ID, 'NEEDS_YOU')).Reason).toContain('请求取消')
  expect(r.calls('evaluator')).toBe(1)
})

test('a task waits for another one and begins with what that brought', async () => {
  const r = await newRig()
  await r.c.open()
  const link = await r.page()
  const start = async (After: number, Urgent = false, code = 200) =>
    JSON.parse(wantCode('start', await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '加限流', Inbox: [], Todo: 0, Files: [], After, Urgent}), code).body)
  const first = (await start(0)).ID as number
  await r.reach(first, 'AWAITING_APPROVAL')
  const second = (await start(first, true)).ID as number
  const third = (await start(first)).ID as number
  await start(99, false, 400)
  const row = async (id: number) => (await JSON.parse((await r.ask(link, 'GET', '/ui/state')).body)).Tasks.find((t: {ID: number}) => t.ID === id)
  expect(await row(second)).toMatchObject({State: 'ASSESSING', Stalled: false, Urgent: true, Held: expect.stringContaining(`等 ${first} 号任务`)})
  expect(r.calls('evaluator')).toBe(1)

  // Done, and the base has moved. The daemon looks when a task ends.
  put(r.repo, 'new.txt', 'new\n')
  const tip = commitAll(r.repo, 'more')
  r.store.save({...r.task(first), State: 'DONE'})
  await r.c.requestDecision(second).catch(() => {})
  const d = r.store.pref<Hold>(`hold/${second}`)
  expect(d?.After).toBe(first)
  await r.stop()
  await r.serve()
  await r.reach(second, 'AWAITING_APPROVAL')
  expect(r.task(second).BaseCommit).toBe(tip)
  expect(gitRun(r.task(second).Worktree, 'show', 'HEAD:new.txt')).toBe('new')
  await r.reach(third, 'AWAITING_APPROVAL')
})

test('a task that was stopped while it waited waits again', async () => {
  const b = newBench()
  const one = (await b.start('AWAITING_APPROVAL')).ID
  const two = (await b.runner.start(never, 'repo', '再加', [], undefined, {After: one})).ID
  b.runner.requestCancel(two)
  b.runner.launch(never, two, true) // as the next look does
  await b.settle(two, 'NEEDS_YOU')
  await b.send(two, 'retry', {cancelRequested: true})
  await b.runner.wait()
  expect(b.task(two).State).toBe('ASSESSING')
  expect(b.runner.held(two)?.After).toBe(one)
})

test('the task before was pushed, not merged', async () => {
  const r = await newRig()
  await r.c.open()
  const link = await r.page()
  const start = async (After: number) =>
    JSON.parse((await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '加限流', Inbox: [], Todo: 0, Files: [], After, Urgent: false})).body).ID as number
  const first = await start(0)
  await r.reach(first, 'AWAITING_APPROVAL')
  const [second, third] = [await start(first), await start(first)]
  await r.stop()
  gitRun(r.repo, 'checkout', '-q', '-b', 'pushed')
  put(r.repo, 'new.txt', 'new\n')
  const CheckedCommit = commitAll(r.repo, 'new')
  gitRun(r.repo, 'checkout', '-q', 'main')
  r.store.save({...r.task(first), State: 'DONE', MR: 'https://git.example/1', CheckedCommit})
  await r.serve()
  const why = (id: number) => r.store.pref<Hold>(`hold/${id}`)?.Why ?? ''
  await eventually('it says why', () => why(second).includes('还没进本地的 main') && why(third).includes('还没进本地的 main'))
  expect(r.calls('evaluator')).toBe(1)

  // The user knows better, as after a squash merge.
  const again = await (async () => { await r.c.open(); return r.page() })()
  put(r.repo, 'other.txt', 'x\n')
  const tip = commitAll(r.repo, 'other')
  wantCode('now', await r.ask(again, 'POST', `/ui/tasks/${second}/now`), 200)
  await r.reach(second, 'AWAITING_APPROVAL')
  expect(r.task(second).BaseCommit).toBe(tip)
  expect(r.task(third).State).toBe('ASSESSING')

  gitRun(r.repo, 'merge', '-q', '--no-edit', 'pushed')
  await r.stop()
  await r.serve()
  await r.reach(third, 'AWAITING_APPROVAL')
  expect(gitRun(r.task(third).Worktree, 'show', 'HEAD:new.txt')).toBe('new')
})

test('the task before was cancelled', async () => {
  const r = await newRig()
  const first = (await r.c.start('repo', '加限流')).ID
  await r.reach(first, 'AWAITING_APPROVAL')
  await r.c.open()
  await r.page()
  const link = await r.page()
  const {ID} = JSON.parse((await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '再加', Inbox: [], Todo: 0, Files: [], After: first, Urgent: false})).body)
  await r.stop()
  r.store.save({...r.task(first), State: 'CANCELLED'})
  await r.serve()
  expect((await r.reach(ID, 'NEEDS_YOU')).Reason).toContain(`${first} 号任务取消了`)
})
