import {expect, setDefaultTimeout, test} from 'bun:test'
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {Fault} from '../../src/errors.ts'
import {failed, newResult, sessionError, type RunRequest} from '../../src/flow/engine.ts'
import type {Hold} from '../../src/flow/hold.ts'
import {limitFrom, type Limit} from '../../src/flow/quota.ts'
import {Runner} from '../../src/flow/runner.ts'
import {answer, newBench, workResult, type Bench} from './bench.ts'
import {always, newFakeCLI} from './fake.ts'
import {commitAll, never, put} from './git.ts'
import {eventually, newRig, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

const spent = (said = 'usage limit reached') => sessionError('claude', 429, said, '')
const held = (b: Bench, id: number) => b.store.pref<Hold | null>(`hold/${id}`)

test('until when an engine has no quota', () => {
  const now = new Date('2026-12-23T13:50:20').getTime()
  const minutes = (l: Limit) => (l.Until - now) / 60_000
  const just = limitFrom('hit your limit, resets 1:50pm', now)
  expect(minutes(just)).toBe(1) // it may be over already
  expect(minutes(limitFrom('hit your limit, resets 1:50pm', now, just))).toBe(30) // or not
  expect(limitFrom('hit your limit, resets 3pm', now)).toEqual({Until: new Date('2026-12-23T15:01:00').getTime(), Guess: false})
  for (const said of ['hit your limit', 'try again in 30 days']) expect(limitFrom(said, now)).toEqual({Until: now + 30 * 60_000, Guess: true})
})

test('one session finds out for all, and the user is told once', async () => {
  const b = newBench()
  const told: string[] = []
  b.runner.quotas.onLimit = name => { told.push(name) }
  b.on('evaluator', () => { throw spent('hit your limit, try again in 2 hours') })
  const ids: number[] = []
  for (let i = 0; i < 3; i++) {
    ids.push((await b.runner.start(never, 'repo', '加限流')).ID)
    await b.runner.wait()
  }
  expect(b.calls('evaluator')).toBe(1)
  expect(told).toEqual(['claude'])
  const until = b.runner.quotas.of('claude')!.Until
  for (const id of ids) expect(held(b, id)).toMatchObject({Kind: 'quota', At: until})
  // One that is through shows that there is quota again.
  b.on('evaluator')
  b.runner.quotas.clear('claude')
  for (const id of ids) b.runner.launch(never, id, true)
  for (const id of ids) await b.settle(id, 'AWAITING_APPROVAL')
  expect(b.runner.quotas.of('claude')).toBeUndefined()
})

/** A task whose worker writes half of its work and is then cut off by what cut throws. */
async function halfDone(b: Bench, cut: (req: RunRequest) => unknown): Promise<number> {
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.on('worker', req => {
    put(req.dir, 'pkg/x.go', 'half\n')
    throw cut(req)
  })
  await b.send(ID, 'approve')
  await b.runner.wait()
  return ID
}

test('work that was cut off goes on in its session, with its files', async () => {
  for (const kind of ['quota', 'passing', 'timeout'] as const) {
    const b = newBench()
    const ID = await halfDone(b, () => failed(newResult({session: 'cut'}), new Fault('断了', ['environment', kind])))
    expect(held(b, ID)).toMatchObject({Kind: kind, Tries: 1})
    b.on('worker', req => {
      b.check(req.session === 'cut', `session ${req.session}`)
      b.check(readFileSync(join(req.dir, 'pkg/x.go'), 'utf8') === 'half\n', 'the files are gone')
      b.check(req.prompt.includes('<unfinished>\npkg/x.go\n'), 'it is not told')
      return b.answer(req)
    })
    b.runner.quotas.clear('claude')
    b.restart() // also after a restart
    b.runner.launch(never, ID, true)
    await b.settle(ID, 'AWAITING_MERGE')
    expect(b.calls('worker')).toBe(2)
  }
})

test('work goes on after the workstation stopped, but not when it brings that down', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  const end = new AbortController()
  b.on('worker', req => {
    put(req.dir, 'pkg/x.go', 'half\n')
    end.abort()
    throw failed(newResult({session: 'cut'}), new Fault('已取消', 'cancelled'))
  })
  await b.send(ID, 'approve', {}, end.signal)
  await b.runner.wait()
  expect(b.task(ID).State).toBe('IMPLEMENTING')
  b.restart()
  const half = b.store.pref(`half/${ID}`)
  expect(half).toMatchObject({Session: 'cut', Engine: 'claude'})
  b.on('worker', req => {
    b.check(req.session === 'cut' && b.store.pref(`half/${ID}`) === null, 'it could go on like this forever')
    return b.answer(req)
  })
  b.runner.launch(never, ID, true)
  await b.settle(ID, 'AWAITING_MERGE')
})

test('a session that the engine does not know is replaced, the files stay', async () => {
  const b = newBench()
  const ID = await halfDone(b, () => failed(newResult({session: 'cut'}), new Fault('断了', ['environment', 'passing'])))
  b.on('worker', req => {
    if (req.session) throw sessionError('claude', 0, 'No conversation found with session ID: cut', '')
    b.check(readFileSync(join(req.dir, 'pkg/x.go'), 'utf8') === 'half\n', 'the files are gone')
    return b.answer(req)
  })
  b.runner.launch(never, ID, true)
  await b.settle(ID, 'AWAITING_MERGE')
})

test('work that failed by itself begins anew', async () => {
  const b = newBench()
  const ID = await halfDone(b, () => failed(newResult({session: 'cut'}), new Fault('断了', ['environment', 'passing'])))
  let calls = 0
  b.on('worker', req => {
    if (++calls === 1) {
      put(req.dir, 'more.txt', 'x\n')
      throw new Fault('乱了')
    }
    b.check(!req.session && !existsSync(join(req.dir, 'more.txt')) && !req.prompt.includes('<unfinished>'), 'something is left')
    return b.answer(req)
  })
  b.runner.launch(never, ID, true)
  await b.settle(ID, 'AWAITING_MERGE')
  expect(calls).toBe(2)
})

/** Has the bench work with a second engine, whose requests come back. */
function second(b: Bench, run: (req: RunRequest) => ReturnType<Bench['answer']> = req => b.answer(req)): RunRequest[] {
  const asked: RunRequest[] = []
  b.runner = new Runner(b.store, {claude: b, codex: {name: 'codex', run: async (_s, req) => { asked.push(req); return run(req) }}}, b.cfg)
  return asked
}

test('another engine stands in when the user wants that', async () => {
  const b = newBench()
  b.cfg.dispatcher.projects.repo!.allowed_engines = ['claude', 'codex']
  let asked = second(b)
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.on('worker', req => {
    put(req.dir, 'pkg/x.go', 'half\n')
    throw failed(newResult({session: 'cut'}), spent('hit your limit, try again in 3 days'))
  })
  await b.send(ID, 'approve')
  await b.runner.wait()
  const wait = held(b, ID)!.At
  expect(wait).toBe(b.runner.quotas.of('claude')!.Until) // nobody chose one
  expect(asked).toEqual([])

  // An engine that may not see the code, or is not fit, does not get it.
  b.runner.quotas.setStandIns({claude: 'codex', codex: ''})
  expect(b.runner.quotas.standIns()).toEqual({claude: 'codex'})
  const role = async () => (await b.runner.engine(b.task(ID), 'worker')).name
  b.cfg.dispatcher.projects.repo!.allowed_engines = ['claude']
  expect(await role()).toBe('claude')
  b.cfg.dispatcher.projects.repo!.allowed_engines = ['claude', 'codex']
  b.runner.qualified = async (name, write) => { if (name === 'codex' && write) throw new Fault('没通过检查') }
  expect(await role()).toBe('claude')
  b.runner.qualified = undefined
  expect(await role()).toBe('codex')

  b.runner.launch(never, ID, true)
  await b.settle(ID, 'AWAITING_MERGE')
  const [worker] = asked.filter(r => r.role === 'worker')
  expect(worker!.session).toBe('') // it does not know the other's sessions
  expect(worker!.prompt).toContain('<unfinished>\npkg/x.go\n')
  expect(b.steps(ID).findLast(s => s.Role === 'worker')!.Engine).toBe('codex')

  // Rework by the first engine does not get the other's session either.
  b.runner.quotas.clear('claude')
  b.on('worker', req => {
    b.check(!req.session, `session ${req.session}`)
    return b.answer(req)
  })
  await b.decide(ID, 'reject', '再改改', 'AWAITING_MERGE')
})

test('the stand-in takes over at once, and the first to come back is waited for', async () => {
  const b = newBench()
  b.cfg.dispatcher.projects.repo!.allowed_engines = ['claude', 'codex']
  second(b, () => { throw spent('hit your limit, try again in 5 days') })
  b.runner.quotas.setStandIns({claude: 'codex'})
  b.on('evaluator', () => { throw spent('hit your limit, try again in 1 hour') })
  const {ID} = await b.runner.start(never, 'repo', '加限流')
  await b.runner.wait()
  expect(held(b, ID)).toMatchObject({At: 0, Why: expect.stringContaining('换 codex')})
  b.runner.launch(never, ID, true)
  await b.runner.wait()
  expect(held(b, ID)!.At).toBe(b.runner.quotas.of('claude')!.Until)

  // The other way round, for a task that begins while both are out.
  const HOUR = 3_600_000
  b.store.setPref('limit/claude', {Until: Date.now() + 120 * HOUR, Guess: false} satisfies Limit)
  b.store.setPref('limit/codex', {Until: Date.now() + HOUR, Guess: false} satisfies Limit)
  const later = await b.runner.start(never, 'repo', '再加')
  await b.runner.wait()
  expect(held(b, later.ID)!.At).toBe(b.runner.quotas.of('codex')!.Until)
})

test('a stand-in that may only read does not solve conflicts', async () => {
  const b = newBench()
  b.cfg.dispatcher.projects.repo!.allowed_engines = ['claude', 'codex']
  second(b)
  b.runner.qualified = async (name, write) => { if (name === 'codex' && write) throw new Fault('没通过检查') }
  b.runner.quotas.setStandIns({claude: 'codex'})
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  put(b.repo, 'pkg/x.go', 'other\n')
  commitAll(b.repo, 'conflict')
  b.on('worker', () => { throw spent() })
  await b.send(ID, 'update_base')
  await b.runner.wait()
  expect(held(b, ID)!.At).toBe(b.runner.quotas.of('claude')!.Until)
})

test('parts of a split task that ran out of quota wait too', async () => {
  const b = newBench()
  Object.assign(b.assessment, {size: 'L', split_plan: ['一', '二'], allow: ['pkg/**', 'other/**'], files: [{path: 'pkg/x.go', new: false}, {path: 'other/y.go', new: false}]})
  b.on('splitter', () => answer({parts: [
    {title: '甲', task: '改 x', files: ['pkg/x.go'], allow: [], first: false}, {title: '乙', task: '改 y', files: ['other/y.go'], allow: [], first: false},
  ]}))
  const {ID} = await b.start('AWAITING_APPROVAL')
  if ((b.version(ID).Parts ?? []).length !== 2) throw new Error(`not split: ${JSON.stringify(b.version(ID).Parts)}`)
  let out = true
  b.on('worker', req => {
    if (req.prompt.includes('改 y')) {
      if (out) throw spent()
      put(req.dir, 'other/y.go', 'y 2\n')
    } else put(req.dir, 'pkg/x.go', 'x limit\n')
    return answer(workResult())
  })
  await b.send(ID, 'run_split')
  await b.runner.wait()
  expect(b.task(ID).State).toBe('IMPLEMENTING')
  expect(held(b, ID)).toMatchObject({Kind: 'quota'})
  out = false
  b.runner.quotas.clear('claude')
  b.runner.launch(never, ID, true)
  await b.settle(ID, 'AWAITING_MERGE')
  expect(b.asked('worker').filter(r => r.prompt.includes('改 x'))).toHaveLength(1)
})

test('claude tells the session also when it is cut off', async () => {
  const cli = newFakeCLI('sleep 60')
  const run = cli.engines.claude!.run(always, {role: '', dir: cli.dir, prompt: 'hi', timeout: 1500})
  const e = await run.then(() => undefined, (e: unknown) => e) as {result: {session: string}}
  const args = cli.args('args0')
  expect(e.result.session).toBe(args[args.indexOf('--session-id') + 1]!)
})

test('the settings show an engine without quota and have it try again', async () => {
  const r = await newRig()
  r.on('evaluator', () => { throw spent('hit your limit, try again in 2 hours') })
  const {ID} = await r.c.start('repo', '加限流')
  await eventually('it is held', () => held(r, ID)?.Kind === 'quota')
  await r.c.open()
  const link = await r.page()
  const page = async () => JSON.parse((await r.ask(link, 'GET', '/ui/settings')).body)
  const p = await page()
  expect(p.Out).toMatchObject([{Name: 'claude', Guess: false}])
  const post = async (path: string, body: object, code = 200) => wantCode(path, await r.ask(link, 'POST', path, body), code)
  for (const StandIns of [{claude: 'claude'}, {claude: 'nope'}, {nope: 'claude'}]) await post('/ui/settings/work', {...p.Work, StandIns}, 400)
  r.on('evaluator')
  await post('/ui/engines/again', {Name: 'claude'})
  expect((await page()).Out).toEqual([])
  expect(held(r, ID)!.At).toBe(0)
})
