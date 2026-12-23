import {afterAll, beforeAll, expect, setDefaultTimeout, test} from 'bun:test'
import {mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join as path} from 'node:path'
import {configOf, engineAllowed, loadConfig, projectOf} from '../src/config.ts'
import {Fault, isKind, join, wrap} from '../src/errors.ts'
import {Store} from '../src/flow/store.ts'
import {newStep, newTask, newVersion} from '../src/flow/types.ts'
import {tryLock} from '../src/flock.ts'
import {absolutePATH, environ, grace, Output, runGroup} from '../src/proc.ts'
import {decode, type Schema} from '../src/schema.ts'
import {Semaphore, sleep, within} from '../src/sync.ts'

setDefaultTimeout(30_000)

let dir = ''
const before = grace.ms
beforeAll(() => {
  dir = mkdtempSync(path(tmpdir(), 'base-'))
  grace.ms = 300
})
afterAll(() => {
  grace.ms = before
  rmSync(dir, {recursive: true})
})

const never = new AbortController().signal
const sh = (signal: AbortSignal, script: string, more = {}) => runGroup(signal, {argv: ['/bin/sh', '-c', script], cwd: dir, env: environ(), what: '会话', ...more})
/** Looks for a while, because the system takes a moment to forget a killed process. */
const alive = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return false
    }
    await sleep(10)
  }
  return true
}

test('an error keeps the kinds of its causes', () => {
  const e = join(new Error('a'), wrap('外层', new Fault('里层', 'timeout'), 'askUser'))
  expect([isKind(e, 'timeout'), isKind(e, 'askUser'), isKind(e, 'input'), isKind(undefined, 'input')]).toEqual([true, true, false, false])
  expect(e?.message).toBe('a\n外层: 里层')
})

test('a group is run, limited and cleaned up', async () => {
  expect(await sh(never, 'cat; echo err >&2; exit 3', {stdin: '你好'})).toMatchObject({stdout: '你好', stderr: 'err\n', exit: {message: 'exit status 3'}})
  expect((await sh(never, 'echo a; echo b >&2', {merge: true})).stdout.split('\n').sort()).toEqual(['', 'a', 'b'])

  // The limits leave a busy computer the time to start the shell and to print the number.
  const slow = await sh(within(never, 2000), 'sleep 60 & echo $!; wait')
  expect([isKind(slow.error, 'timeout'), isKind(slow.error, 'environment'), await alive(Number(slow.stdout))]).toEqual([true, true, false])

  const stubborn = await sh(within(never, 2000), 'trap "" TERM; echo $$; while :; do sleep 0.05; done')
  expect(Number(stubborn.stdout)).toBeGreaterThan(0)
  expect([isKind(stubborn.error, 'timeout'), await alive(Number(stubborn.stdout))]).toEqual([true, false])

  // Ending with 0 because of the signal is no success: a test command would count as passed.
  const polite = await sh(within(never, 2000), 'trap "exit 0" TERM; while :; do sleep 0.05; done')
  expect([polite.exit, isKind(polite.error, 'timeout')]).toEqual([undefined, true])

  const stop = new AbortController()
  setTimeout(() => stop.abort(), 100)
  const stopped = await sh(stop.signal, 'sleep 60')
  expect([isKind(stopped.error, 'cancelled'), isKind(stopped.error, 'environment')]).toEqual([true, false])

  const left = await sh(never, 'sleep 60 & echo $!') // the child keeps the pipes open
  expect([left.error, left.exit, await alive(Number(left.stdout))]).toEqual([undefined, undefined, false])

  // More than a pipe holds, in both directions, for a program that does not read it and one that does.
  const big = 'x'.repeat(3_000_000)
  expect((await sh(never, 'cat', {stdin: big})).stdout.length).toBe(big.length)
  expect(await sh(never, 'exit 0', {stdin: big})).toEqual({stdout: '', stderr: ''})

  const missing = await runGroup(never, {argv: ['/no/such/program'], cwd: dir, env: {}})
  expect(isKind(missing.error, 'environment')).toBe(true)
  for (const arg of ['x'.repeat(3_000_000), 'a\0b']) expect(isKind((await runGroup(never, {argv: ['/bin/echo', arg], cwd: dir, env: {}})).error, 'environment')).toBe(true)
})

test('PATH keeps no relative entries', () => {
  const old = process.env.PATH
  process.env.PATH = './node_modules/.bin:/usr/bin::bin:/bin'
  absolutePATH()
  const now = process.env.PATH
  process.env.PATH = old
  expect(now).toBe('/usr/bin:/bin')
})

test('output keeps its ends', () => {
  const put = (...parts: string[]) => {
    const o = new Output(4)
    for (const p of parts) o.add(Buffer.from(p))
    return o.toString()
  }
  expect([put('ab', 'cdef'), put('abcdefgh'), put('你', '好')]).toEqual(['abcdef', 'abcdefgh', '你好'])
  for (const long of [put('abcdefghi'), put(...'abcdefghi')]) expect([long.startsWith('abcd\n'), long.endsWith('\nfghi')]).toEqual([true, true])
  expect(put(...'x'.repeat(5000)).length).toBeLessThan(40)
})

test('a semaphore lets go of those that give up', async () => {
  const s = new Semaphore(1)
  const first = await s.acquire()
  const stop = new AbortController()
  const gone = s.acquire(stop.signal)
  const third = s.acquire()
  stop.abort()
  expect(gone).rejects.toThrow('已取消')
  first()
  first() // twice does not let two in
  const release = await third
  expect(s.tryAcquire()).toBeUndefined()
  release()
  expect(s.tryAcquire()).toBeDefined()
})

test('locks exclude other processes', async () => {
  const file = path(dir, 'x.lock')
  const release = tryLock(file)
  const other = () => Bun.spawnSync([process.execPath, '-e', `import {tryLock} from ${JSON.stringify(import.meta.resolve('../src/flock.ts'))}; process.exit(tryLock(${JSON.stringify(file)}) ? 0 : 7)`]).exitCode
  expect([release !== undefined, other()]).toEqual([true, 7])
  release?.()
  expect(other()).toBe(0)
})

test('answers are checked strictly', () => {
  const s: Schema = {type: 'object', properties: {a: {type: 'string', enum: ['x', 'y']}, n: {type: 'integer'}, l: {type: 'array', items: {type: 'object', properties: {b: {type: 'boolean'}}}}}}
  expect(decode<unknown>(s, {a: 'x', l: [{}]})).toEqual({a: 'x', n: 0, l: [{b: false}]})
  for (const [v, why] of [[null, 'object'], [{z: 1}, 'z'], [{a: 'q'}, 'a'], [{n: 1.5}, 'n'], [{l: [{b: 1}]}, 'l[0].b'], [[], 'object']] as const)
    expect(() => decode(s, v)).toThrow(why)
  expect(() => decode(s, JSON.parse('{"__proto__": 1}'))).toThrow('__proto__')
})

test('the config has defaults and names its mistakes', () => {
  const file = path(dir, 'c.yaml')
  writeFileSync(file, 'flow: {engines: {worker: codex}}\nunknown: 1\ningest: {slack: {user_token: null}}\ndispatcher:\n  projects:\n    Web: {allowed_engines: [codex]}\n')
  const c = loadConfig(file)
  expect([c.flow.engines.worker, c.flow.engines.reviewer, c.flow.max_rework, c.dispatcher.default_base_branch, c.dispatcher.runners.agy.bin]).toEqual(['codex', 'claude', 3, 'main', 'agy'])
  expect([engineAllowed(projectOf(c, 'web'), 'claude'), engineAllowed(projectOf(c, 'web'), 'codex'), engineAllowed(projectOf(c, 'other'), 'claude')]).toEqual([false, true, true])
  writeFileSync(file, 'flow: {max_rework: many}')
  expect(() => loadConfig(file)).toThrow('flow.max_rework')
  for (const twice of ['{a: {hard_rules: [{name: pay}], hard_rules: []}}', '{a: {hard_rules: [{name: pay}]}, a: {}}']) {
    writeFileSync(file, `dispatcher: {projects: ${twice}}`)
    expect(() => loadConfig(file)).toThrow('unique')
  }
  expect(loadConfig(path(dir, 'none.yaml'))).toEqual(configOf({}))
})

test('the store gives back what it got', async () => {
  const file = path(dir, 'sub', 'flow.db')
  let s = new Store(file)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const t = newTask({Repo: 'r', Request: '给登录接口加限流', State: 'NEEDS_YOU', ResumeState: 'GATING', Version: 2, Draft: '草稿', CancelRequested: true, CreatedAt: new Date('2026-12-21T00:30:00.123Z')})
  s.createTask(t)
  const v = {...newVersion(t.ID, 2), Rounds: [[], []], RuleHits: ['支付'], Mode: 'single' as const, LockedTests: {'a_test.go': 'blob'}, Parts: [{title: 'a', task: 'b', files: [], allow: ['x'], first: true}]}
  const step = newStep({TaskID: t.ID, Role: 'reviewer', CostUSD: 0.25, CostKnown: true, StartedAt: new Date()})
  s.save(t, v, [step])
  s.close()
  s = new Store(file)
  expect(s.getTask(t.ID)).toEqual(t)
  expect(s.getVersion(t.ID, 2)).toEqual(v)
  expect(s.listSteps(t.ID)).toEqual([step])

  s.setDraft(t.ID, '新的')
  s.clearRequests(t.ID, '草稿', true)
  expect(s.getTask(t.ID)).toMatchObject({Draft: '新的', CancelRequested: false, UpdatedAt: t.UpdatedAt})
  expect(() => s.save({...t, ID: 99}, {...v, N: 3})).toThrow('99')
  expect(() => s.getVersion(t.ID, 3)).toThrow() // nothing of a failed save stays

  s.addKey('login', 'k', new Date(Date.now() + 60_000))
  s.addKey('login', 'old', new Date(Date.now() - 1))
  expect([s.hasKey('login', 'k'), s.hasKey('session', 'k'), s.hasKey('login', 'old'), s.useKey('login', 'k'), s.useKey('login', 'k')]).toEqual([true, false, false, true, false])
  expect([s.claimNotice(1, 'a'), s.claimNotice(1, 'a'), s.claimNotice(1, 'b')]).toEqual([true, false, true])
  s.setPref('p', {a: 1})
  expect([s.pref<unknown>('p'), s.pref<unknown>('q')]).toEqual([{a: 1}, undefined])
  const id = s.putDoc('rule', 0, {x: 1})
  s.putDoc('rule', id, {x: 2})
  expect([s.listDocs<unknown>('rule'), s.getDoc<unknown>('rule', id)]).toEqual([[{ID: id, Value: {x: 2}}], {x: 2}])
  expect(() => s.putDoc('other', id, {})).toThrow()
  s.close()
  await sleep(0)
})
