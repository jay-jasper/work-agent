import {expect, setDefaultTimeout, test} from 'bun:test'
import {existsSync, readFileSync, rmSync, symlinkSync} from 'node:fs'
import {join} from 'node:path'
import type {ProjectConfig} from '../../src/config.ts'
import {isKind, text} from '../../src/errors.ts'
import {outgrownFiles, outputOf, runCommands, runGate, type GateKind} from '../../src/flow/gate.ts'
import {newTask as taskOf, newVersion, type Assessment, type Version} from '../../src/flow/types.ts'
import {blob} from '../../src/flow/workspace.ts'
import {grace} from '../../src/proc.ts'
import {commitAll, commitTask, gitRun, never, newRepo, newTask, put, tempDir} from './git.ts'
import {assertClean, assessment, project, shCheck, thrown, withTask} from './judge.ts'

setDefaultTimeout(60_000)

const version = (given: Partial<Assessment>, locked: Record<string, string> = {}): Version =>
  ({...newVersion(7, 1), Assessment: assessment({risk: 'low', ...given}), LockedTests: locked})
const file = (path: string) => ({path, new: false})

interface Case {
  /** Committed by the worker. */
  files?: string[]
  /** Deleted by the worker. */
  del?: string
  link?: [name: string, target: string]
  /** Left uncommitted. */
  loose?: string
  a?: Partial<Assessment>
  p?: Partial<ProjectConfig>
  kind: GateKind
  reason?: string[]
}

const money = [{name: '钱包', paths: ['pkg'], keywords: [], risk: 'high'}]
const done = ['feature.go', '']
const cases: Record<string, Case> = {
  'ok': {files: done, kind: 'ok'},
  'no change': {kind: 'rework', reason: ['没有']},
  'leftover': {files: done, loose: 'pkg/遗留.go', kind: 'rework', reason: ['pkg/遗留.go']},
  'locked test changed': {files: [...done, 'lock_test.go', 'true'], kind: 'rework', reason: ['lock_test.go']},
  'only a locked test': {files: ['lock_test.go', 'true'], kind: 'rework', reason: ['lock_test.go']},
  'outside the scope': {files: [...done, 'other/y.go', 'z'], kind: 'scope', reason: ['other/y.go']},
  'deleted outside': {files: done, del: 'other/y.go', kind: 'scope', reason: ['other/y.go']},
  'generated not exempt': {files: [...done, 'other/y_gen.go', 'z'], kind: 'scope', reason: ['other/y_gen.go']},
  'case matters': {files: [...done, 'Pkg2.go', 'z'], a: {files: [file('feature.go'), file('pkg2.go')]}, kind: 'scope', reason: ['Pkg2.go']},
  'empty allow': {files: [...done, 'pkg/x.go', 'z'], a: {allow: []}, kind: 'scope', reason: ['pkg/x.go']},
  'listed but denied': {files: done, a: {deny: ['feature.go']}, kind: 'scope', reason: ['feature.go']},
  'link outside': {files: done, link: ['pkg/link', '../../../../a.txt'], kind: 'scope', reason: ['pkg/link']},
  'dangling through a link': {files: done, link: ['pkg/link', '../out/nowhere'], kind: 'scope', reason: ['pkg/link']},
  'dangling inside': {files: done, link: ['pkg/link', 'nowhere'], kind: 'scope', reason: ['pkg/link']},
  'allow names a root file': {files: [...done, 'other/y.go', 'z'], a: {allow: ['y.go', './y.go']}, kind: 'scope', reason: ['other/y.go']},
  'allow opens a root file': {files: [...done, 'b.txt', 'z'], a: {allow: ['b.txt']}, kind: 'ok'},
  'allow with a glob': {files: [...done, 'other/y.go', 'z'], a: {allow: ['*.go']}, kind: 'ok'},
  'deny stays broad': {files: [...done, 'pkg/x.go', 'z'], a: {deny: ['x.go']}, kind: 'scope', reason: ['pkg/x.go']},
  'dangling link': {files: done, link: ['pkg/link', '/nowhere/at/all'], kind: 'scope', reason: ['pkg/link']},
  'link through a link': {files: done, link: ['pkg/link', '../out/b.txt'], kind: 'scope', reason: ['pkg/link']},
  'link inside': {files: done, link: ['pkg/link', '../a.txt'], kind: 'ok'},
  'higher risk': {files: [...done, 'pkg/x.go', 'z'], p: {hard_rules: money}, kind: 'scope', reason: ['pkg/x.go', '钱包', 'high']},
  'new rule, same risk': {files: [...done, 'pkg/x.go', 'z'], a: {risk: 'high'}, p: {hard_rules: money}, kind: 'ok', reason: ['钱包']},
  'tests fail': {files: ['pkg/x.go', 'z'], kind: 'rework', reason: ['测试']},
  'cannot start': {files: done, p: {test_commands: ['no-such-binary-here']}, kind: 'environment', reason: ['no-such-binary-here']},
  'nothing to run': {files: done, p: {test_commands: []}, kind: 'environment', reason: ['test_commands']},
  'command invalid': {files: done, p: {test_commands: ['true; false']}, kind: 'environment', reason: ['test_commands']},
  // What every object has must not pass for a locked test.
  'named like a property': {files: [...done, 'constructor', 'z', 'toString', 'z'], kind: 'scope', reason: ['constructor', 'toString']},
}

test.each(Object.entries(cases))('gate: %s', (name, c) => withTask(async task => {
  const wt = task.Worktree
  put(wt, 'lock_test.go', 'test -f feature.go')
  await commitTask(wt)
  const a = {type: 'feature', files: [{path: 'feature.go', new: true}], allow: ['pkg/**'], ...c.a}
  const v = version(a, {'lock_test.go': await blob(wt, 'lock_test.go')})
  put(wt, ...c.files ?? [])
  if (c.del) rmSync(join(wt, c.del))
  if (c.link) symlinkSync(c.link[1], join(wt, c.link[0]))
  if (c.files) await commitTask(wt)
  if (c.loose) put(wt, c.loose, 'x')
  const head = gitRun(wt, 'rev-parse', 'HEAD')
  const got = await runGate(never, wt, task, v, {...shCheck, ...c.p})
  expect(got).toMatchObject({kind: c.kind})
  for (const r of c.reason ?? []) expect(got.reason).toContain(r)
  if (c.kind === 'ok' && !c.reason) expect(got.reason).toBe('')
  if (name === 'tests fail') expect(got.output).toContain('FAIL lock_test.go')
  if (c.loose) expect(existsSync(join(wt, c.loose))).toBe(true) // the gate does not remove it
  else assertClean(wt, head)
}))

test('gate: a locked test was deleted', () => withTask(async task => {
  put(task.Worktree, 'lock_test.go', 'true')
  await commitTask(task.Worktree)
  const v = version({allow: ['pkg']}, {'lock_test.go': await blob(task.Worktree, 'lock_test.go')})
  rmSync(join(task.Worktree, 'lock_test.go'))
  put(task.Worktree, 'pkg/x.go', 'z')
  await commitTask(task.Worktree)
  expect(await runGate(never, task.Worktree, task, v, shCheck)).toMatchObject({kind: 'rework', reason: expect.stringContaining('lock_test.go')})
}))

test.each<[string, string, string[] | undefined, GateKind]>([
  ['next to an allowed file', 'pkg/extra_test.go', undefined, 'ok'],
  ['testdata next to it', 'pkg/testdata/sub/in.json', undefined, 'ok'],
  ['testdata elsewhere', 'other/testdata/in.json', undefined, 'scope'],
  ['testdata at the root', 'testdata/in.json', undefined, 'scope'],
  ['testdata denied', 'pkg/testdata/in.json', ['*.json'], 'scope'],
  ['denied', 'pkg/extra_test.go', ['*_test.go'], 'scope'],
  ['next to a denied file', 'other/extra_test.go', ['other/y.go'], 'scope'],
  ['elsewhere', 'other/extra_test.go', undefined, 'scope'],
  ['generated', 'pkg/extra_gen.go', undefined, 'scope'],
])('extra test: %s', (_, path, deny, kind) => withTask(async task => {
  put(task.Worktree, 'pkg/x.go', 'z', path, 'true')
  await commitTask(task.Worktree)
  const v = version({files: [file('pkg/x.go'), ...deny ? [file('other/y.go')] : []], deny: deny ?? []})
  const got = await runGate(never, task.Worktree, task, v, shCheck)
  expect(got).toMatchObject({kind})
  if (kind === 'scope') expect(got.reason).toContain(path)
  expect(await outgrownFiles(task, v)).toEqual(kind === 'scope' ? [path] : [])
}))

test('changing an existing test is no extra test', () => withTask(async task => {
  put(task.RepoPath, 'pkg/old_test.go', 'false')
  task.BaseCommit = commitAll(task.RepoPath, 'old test')
  gitRun(task.Worktree, 'merge', '-q', 'main')
  put(task.Worktree, 'pkg/x.go', 'z', 'pkg/old_test.go', 'true')
  await commitTask(task.Worktree)
  const got = await runGate(never, task.Worktree, task, version({files: [file('pkg/x.go')]}), shCheck)
  expect(got).toMatchObject({kind: 'scope', reason: expect.stringContaining('pkg/old_test.go')})
}))

test.each<[string, GateKind]>([['test', 'ok'], ['refactor', 'rework']])('locked tests alone in a task of type %s', (type, kind) =>
  withTask(async task => {
    put(task.Worktree, 'lock_test.go', 'true')
    await commitTask(task.Worktree)
    const v = version({type, files: [file('b.txt')]}, {'lock_test.go': await blob(task.Worktree, 'lock_test.go')})
    expect(await runGate(never, task.Worktree, task, v, shCheck)).toMatchObject({kind})
  }))

test('a test task without any change', () => withTask(async task => {
  expect(await runGate(never, task.Worktree, task, version({type: 'test'}), shCheck)).toMatchObject({kind: 'rework'})
}))

test('the gate refuses settings, whatever was approved', async () => {
  const repo = newRepo()
  put(repo, 'check.sh', 'exit 0\n')
  const base = commitAll(repo, 'check')
  const {wt} = await newTask(repo, 1)
  put(wt, 'a.txt', 'new\n', '.claude/settings.json', '{}')
  await commitTask(wt)
  const v = version({type: 'feature', risk: 'high', allow: ['**'], files: [file('.claude/settings.json')]})
  const got = await runGate(never, wt, taskOf({BaseCommit: base}), v, shCheck)
  expect(got).toMatchObject({kind: 'rework', reason: expect.stringContaining('.claude/settings.json')})
})

const commands = (...test_commands: string[]): ProjectConfig => project({test_commands})

test('test commands: the first failure ends them and they get no credentials', async () => {
  const before = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'secret-key'
  try {
    const dir = tempDir()
    put(dir, 'env.sh', 'env', 'fail.sh', 'echo broken; exit 3', 'more.sh', 'echo FIRST')
    const {ok, output} = await runCommands(never, dir, commands('sh env.sh', 'sh fail.sh', 'sh more.sh'))
    expect(ok).toBe(false)
    expect(output).toContain('$ sh fail.sh\nbroken\n\nexit status 3\n')
    expect(output).toContain('PATH=')
    expect(output).not.toContain('FIRST')
    expect(output).not.toContain('secret-key')
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = before
  }
})

test('test commands: the middle of a long output is left out', async () => {
  const dir = tempDir()
  put(dir, 'big.sh', `echo FIRST; i=0; while [ $i -lt 9000 ]; do echo "${'中文'.repeat(8)}"; i=$((i+1)); done; echo LAST`,
    'bytes.sh', "printf 'a\\377b'")
  const {ok, output} = await runCommands(never, dir, commands('sh big.sh'))
  expect(ok).toBe(true)
  for (const part of ['FIRST', 'LAST', '省略']) expect(output).toContain(part)
  expect(output).not.toContain('\ufffd')
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(200 << 10)
  expect(Buffer.byteLength(output)).toBeGreaterThanOrEqual(190 << 10)
  expect((await runCommands(never, dir, commands('sh bytes.sh'))).output).toBe('$ sh bytes.sh\nab')
})

test('test commands: a timeout says what to change and leaves nothing running', async () => {
  const before = grace.ms
  grace.ms = 200
  try {
    const dir = tempDir()
    const wt = join(dir, 'shop', '.worktrees', 'flow-1')
    put(wt, 'hang.sh', "echo started; sh -c 'echo $$ > pid; sleep 60' &\nwait")
    const e = await thrown(() => runCommands(never, wt, {...commands('sh hang.sh'), test_timeout_seconds: 1}))
    expect([isKind(e, 'environment'), isKind(e, 'timeout')]).toEqual([true, false]) // only a session's timeout is worth another try
    expect(text(e)).toContain('sh hang.sh')
    expect(text(e)).toContain('（限 1s）')
    expect(text(e)).toContain('dispatcher.projects.shop.test_timeout_seconds')
    expect(outputOf(e)).toBe('$ sh hang.sh\nstarted\n')
    const pid = Number(readFileSync(join(wt, 'pid'), 'utf8'))
    const there = () => { try { return process.kill(pid, 0) } catch { return false } }
    for (let i = 0; i < 200 && there(); i++) await Bun.sleep(20) // a busy computer takes a while to end what was killed
    expect(there()).toBe(false)
  } finally {
    grace.ms = before
  }
})

test('test commands: a cancellation is no failure of the environment', async () => {
  const dir = tempDir()
  put(dir, 'env.sh', 'env')
  const e = await thrown(() => runCommands(AbortSignal.abort(), dir, commands('sh env.sh')))
  expect([isKind(e, 'cancelled'), isKind(e, 'environment')]).toEqual([true, false])
})

test('test commands: found by the files of the repository', async () => {
  const dir = tempDir()
  put(dir, 'go.mod', 'module x\n\ngo 1.26\n', 'x_test.go', 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n')
  const {ok, output} = await runCommands(never, dir, project())
  expect(ok).toBe(true)
  expect(output).toContain('TestX')
})
