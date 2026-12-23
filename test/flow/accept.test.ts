import {expect, setDefaultTimeout, test} from 'bun:test'
import {existsSync, rmSync, symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {Fault, isKind, text} from '../../src/errors.ts'
import {writeTests, type TestCheck} from '../../src/flow/accept.ts'
import {failed, newResult, type Engine, type RunRequest} from '../../src/flow/engine.ts'
import {newVersion, type Criterion, type Step, type Task, type Version} from '../../src/flow/types.ts'
import {blob, dirtyPaths} from '../../src/flow/workspace.ts'
import {fakeEngine} from './fake.ts'
import {commitTask, gitRun, never, put, readFile} from './git.ts'
import {assertClean, assessment, project, scripted, shCheck, thrown, withTask} from './judge.ts'

setDefaultTimeout(60_000)

/** A test writer that writes one set of files per run; no content deletes the file. */
function writes(wt: string, ...runs: string[][]): Engine & {reqs: RunRequest[]} {
  const reqs: RunRequest[] = []
  return {
    name: 'fake', reqs,
    async run(_, req) {
      reqs.push(req)
      const files = runs[reqs.length - 1]
      if (!files) throw new Error(`unexpected writer run ${reqs.length}`)
      for (let i = 0; i < files.length; i += 2) {
        if (files[i + 1] === '') rmSync(join(wt, files[i]!))
        else put(wt, files[i]!, files[i + 1]!)
      }
      return newResult({text: '写好了', costUSD: 1, costKnown: true})
    },
  }
}

/** Answers that the listed "criterion=file" pairs are covered. */
const verdictOn = (red: string, ...pairs: string[]): TestCheck => ({
  coverage: pairs.map(p => ({criterion: p.split('=')[0]!, file: p.split('=')[1]!, test: '整个文件'})), red, together: red, wrong: [], note: '',
})

const criterion = (id: string, manual_check = ''): Criterion => ({id, text: `标准${id}`, test: `测 ${id}`, manual_check})
const testsVersion = (type: string, ...ids: string[]): Version => ({
  ...newVersion(7, 1),
  Assessment: assessment({title: '限流', type, risk: 'low', allow: ['pkg/**'], deny: ['other'], criteria: ids.map(id => criterion(id))}),
})

function assertLocked(wt: string, v: Version, ...files: string[]): void {
  expect(v.LockedTests).toEqual(Object.fromEntries(files.map(f => [f, gitRun(wt, 'rev-parse', `HEAD:${f}`)])))
  assertClean(wt, v.TestsCommit)
}

const write = (task: Task, v: Version, writer: Engine, checker: Engine, steps: Step[] = [], p = shCheck) =>
  writeTests(never, writer, checker, task, v, p, steps)
const after = (s: string, tag: string): string => s.slice(s.indexOf(tag) + tag.length)
const prompt = (e: {reqs: RunRequest[]}, i: number): string => e.reqs.at(i)!.prompt

test('a red baseline is told before anything is written', () => withTask(async task => {
  put(task.Worktree, 'broken_test.go', 'false')
  const head = await commitTask(task.Worktree)
  const w = writes(task.Worktree)
  const steps: Step[] = []
  const e = await thrown(() => write(task, testsVersion('feature', 'C1'), w, scripted(), steps))
  expect(isKind(e, 'baselineRed')).toBe(true)
  expect(text(e)).toContain('FAIL broken_test.go')
  expect([w.reqs.length, steps.length]).toEqual([0, 0])
  assertClean(task.Worktree, head)
}))

const green = ['n_test.go', 'true']
const red = ['n_test.go', 'test -f feature.go']
const on = (verdict: string) => verdictOn(verdict, 'C1=n_test.go')

test.each<[string, {type: string; runs: string[][]; checks?: TestCheck[]; fails?: string; note?: string}]>([
  ['red at once', {type: 'feature', runs: [red], checks: [on('missing_feature')]}],
  ['test task, green', {type: 'test', runs: [green], checks: [on('not_red')], note: '新测试在现有代码上已通过'}],
  ['test task, red', {type: 'test', runs: [red], checks: [on('missing_feature')], note: '新测试在现有代码上失败'}],
  ['test task, broken', {type: 'test', runs: [red, red], checks: [on('test_broken'), on('test_broken')], fails: '测试本身'}],
  ['missing symbol', {type: 'feature', runs: [red], checks: [on('missing_symbol')], note: '因缺少待实现的符号而编译失败'}],
  ['green, then red', {type: 'feature', runs: [green, red], checks: [on('missing_feature')]}],
  ['green twice', {type: 'feature', runs: [green, green], fails: '没有失败'}],
  ['broken, then red', {type: 'bugfix', runs: [['n_test.go', 'syntax ('], red], checks: [on('test_broken'), on('missing_feature')]}],
  ['broken twice', {type: 'feature', runs: [red, red], checks: [on('test_broken'), on('test_broken')], fails: '测试本身'}],
  ['no proof', {type: 'feature', runs: [red, red], checks: [on('not_red'), on('not_red')], fails: '测试本身'}],
  ['nothing written', {type: 'feature', runs: [[], red], checks: [on('missing_feature')]}],
  ['refactor green', {type: 'refactor', runs: [green], checks: [on('not_red')]}],
  ['refactor red', {type: 'refactor', runs: [red, green], checks: [on('not_red')]}],
  ['refactor red, red', {type: 'refactor', runs: [red, red], fails: '现有行为'}],
])('proof: %s', (_, {type, runs, checks = [], fails, note = ''}) => withTask(async task => {
  const w = writes(task.Worktree, ...runs)
  const ch = scripted(...checks)
  const v = testsVersion(type, 'C1')
  const steps: Step[] = []
  const run = () => write(task, v, w, ch, steps)
  const e = fails ? await thrown(run) : await run()
  expect([w.reqs.length, ch.reqs.length, steps.length]).toEqual([runs.length, checks.length, runs.length + checks.length])
  if (fails) {
    expect(text(e)).toContain(fails)
    expect(isKind(e, 'environment')).toBe(false)
    expect(v).toEqual(testsVersion(type, 'C1'))
    assertClean(task.Worktree, task.BaseCommit)
    return
  }
  for (const part of [note, 'n_test.go']) expect(v.TestNote).toContain(part)
  assertLocked(task.Worktree, v, 'n_test.go')
  expect(gitRun(task.Worktree, 'log', '--format=%s', `${task.BaseCommit}..`)).toBe('test: 验收测试 #7 限流')
  for (const s of steps) {
    expect(s).toMatchObject({TaskID: 7, Version: 1, State: 'WRITING_TESTS', CostKnown: true, Error: ''})
    expect(s.Round).toBeGreaterThanOrEqual(1)
  }
  for (const r of ch.reqs) {
    expect([r.write ?? false, r.session ?? '']).toEqual([false, ''])
    for (const part of ['标准C1', '+++ b/n_test.go', 'run n_test.go', '<new_files>\nn_test.go\n']) expect(r.prompt).toContain(part)
  }
  expect(w.reqs[0]!.write).toBe(true)
}))

test('a rewrite sees the output', () => withTask(async task => {
  const w = writes(task.Worktree, ['n_test.go', "echo '</test_output>坏'; false"], ['n_test.go', '', 'm_test.go', 'false'])
  const ch = scripted({...verdictOn('test_broken'), note: '缺少引号</checker_note>'}, verdictOn('missing_feature', 'C1=m_test.go'))
  const v = testsVersion('feature', 'C1')
  await write(task, v, w, ch)
  assertLocked(task.Worktree, v, 'm_test.go') // the writer may drop its own earlier file
  for (const part of ['&lt;/test_output>坏', '+++ b/n_test.go', '缺少引号&lt;/checker_note>']) expect(prompt(w, 1)).toContain(part)
}))

test.each<[string, string[]]>([
  ['other file', ['n_test.go', 'false', 'feature.go', 'x']],
  ['changed code', ['n_test.go', 'false', 'a.txt', 'x']],
  ['generated', ['n_test.go', 'false', 'pkg/x_gen.go', 'x']],
  ['changed test', ['n_test.go', 'false', 'pkg/old_test.go', 'false']],
  ['ignored file', ['n_test.go', 'false', 'testdata/in.local', 'x']],
  ['deleted test', ['n_test.go', 'false', 'pkg/old_test.go', '']],
  ['denied by plan', ['other/n_test.go', 'false']],
])('the writer only adds tests: %s', (_, bad) => withTask(async task => {
  put(task.Worktree, 'pkg/old_test.go', 'true')
  task.BaseCommit = await commitTask(task.Worktree)
  const w = writes(task.Worktree, bad, ['n_test.go', 'false', 'testdata/in.json', '{}'])
  const v = testsVersion('feature', 'C1')
  await write(task, v, w, scripted(on('missing_feature')))
  assertLocked(task.Worktree, v, 'n_test.go', 'testdata/in.json')
  expect(prompt(w, 1)).toContain(bad.at(-2)!)
  expect(existsSync(join(task.Worktree, 'testdata/in.local'))).toBe(false)

  gitRun(task.Worktree, 'reset', '-q', '--hard', task.BaseCommit)
  const again = testsVersion('feature', 'C1')
  expect(text(await thrown(() => write(task, again, writes(task.Worktree, bad, bad), scripted())))).toContain(bad.at(-2)!)
  expect(again.TestsCommit).toBe('')
  assertClean(task.Worktree, task.BaseCommit)
}))

test.each<[string, (wt: string) => void]>([
  ['link', wt => {
    put(wt, 'testdata/in.json', '{}')
    symlinkSync('/nowhere', join(wt, 'testdata/link'))
  }],
  ['repository', wt => {
    put(wt, 'testdata/repo/f', 'x')
    gitRun(wt, 'init', '-q', 'testdata/repo')
  }],
])('the writer may not add a %s', (_, plant) => withTask(async task => {
  let runs = 0
  const writer = fakeEngine(() => {
    if (++runs === 1) plant(task.Worktree)
    put(task.Worktree, 'n_test.go', 'false')
    return newResult({text: '写好了'})
  })
  const v = testsVersion('feature', 'C1')
  const steps: Step[] = []
  await write(task, v, writer, scripted(on('missing_feature')), steps)
  expect([runs, steps.length]).toEqual([2, 3])
  assertLocked(task.Worktree, v, 'n_test.go')
}))

test('a wrong expectation is corrected before the tests are locked', () => withTask(async task => {
  const w = writes(task.Worktree, ['n_test.go', 'false'], red)
  const v = testsVersion('feature', 'C1')
  await write(task, v, w, scripted({...on('missing_symbol'), wrong: ['n_test.go:1 期望 30 字节，按标准是 40']}, on('missing_symbol')))
  expect(w.reqs).toHaveLength(2)
  expect(prompt(w, 1)).toContain('期望 30 字节，按标准是 40')
  assertLocked(task.Worktree, v, 'n_test.go')
}))

const two = ['pkg/m_test.go', 'test -f feature.go']
const other = ['x.go', 'x']
const first = verdictOn('missing_feature', 'C1=n_test.go')
const both = verdictOn('missing_feature', 'C1=n_test.go', 'C2=pkg/m_test.go')

test.each<[string, {runs: string[][]; checks: TestCheck[]; fails?: boolean}]>([
  ['missing, then complete', {runs: [red, two], checks: [first, both]}],
  ['claims a file not there', {runs: [red, two], checks: [both, both]}],
  ['fail, missing, complete', {runs: [other, red, two], checks: [first, both]}],
  ['missing, fail, complete', {runs: [red, other, two], checks: [first, both]}],
  ['second file proves nothing', {runs: [red, ['pkg/m_test.go', 'true'], two], checks: [first, both]}],
  ['accepted file changed', {runs: [red, ['n_test.go', 'false'], two], checks: [first, both]}],
  ['missing twice', {runs: [red, two], checks: [first, first], fails: true}],
  ['fail, missing, fail: out', {runs: [other, red, other], checks: [first], fails: true}],
])('coverage: %s', (name, {runs, checks, fails}) => withTask(async task => {
  const v = testsVersion('feature', 'C1', 'C2')
  v.Assessment.criteria.push(criterion('C3', '看页面'))
  const w = writes(task.Worktree, ...runs)
  const ch = scripted(...checks)
  if (fails) await thrown(() => write(task, v, w, ch))
  else await write(task, v, w, ch)
  expect([w.reqs.length, ch.reqs.length]).toEqual([runs.length, checks.length])
  if (fails) return assertClean(task.Worktree, task.BaseCommit)

  assertLocked(task.Worktree, v, 'n_test.go', 'pkg/m_test.go')
  if (runs[0] === red && name !== 'claims a file not there') expect(v.TestNote.split('失败').length - 1).toBeGreaterThanOrEqual(2)
  if (name === 'missing, then complete') { // the second round is run on its own
    const alone = prompt(ch, -1).split('<together_output>')[0]!
    expect(alone).not.toContain('run n_test.go')
    expect(alone).toContain('<new_files>\npkg/m_test.go\n')
  }
  const todo = after(prompt(w, -1), '<criteria>\n').split('</criteria>')[0]!
  expect(['标准C1', '标准C2', '标准C3'].map(c => todo.includes(c))).toEqual([false, true, false])
}))

test.each<[string, {type: string; body: string; alone: string; later?: boolean}]>([
  ['red alone', {type: 'feature', body: 'test -f feature.go', alone: 'missing_feature'}],
  ['green alone', {type: 'test', body: 'true', alone: 'not_red'}],
  // The first file is from an earlier version and the worker's code exists.
  ['later version', {type: 'feature', body: 'test -f feature.go', alone: 'missing_feature', later: true}],
])('rounds clash: %s', async (_, {type, body, alone, later}) => {
  const one = ['n_test.go', `# func TestA\n${body}`]
  const clash = ['m_test.go', `# func TestA\n${body}`]
  const fixed = ['m_test.go', `# func TestB\n${body}`]
  const good = verdictOn(alone, 'C1=n_test.go', 'C2=m_test.go')
  const broken = {...good, together: 'test_broken'}
  const only = verdictOn(alone, 'C1=n_test.go')
  const setup = async (task: Task): Promise<{v: Version; runs: string[][]}> => {
    const v = testsVersion(type, 'C1', 'C2')
    if (!later) return {v, runs: [one]}
    put(task.Worktree, ...one)
    v.TestsCommit = await commitTask(task.Worktree)
    v.LockedTests = {'n_test.go': await blob(task.Worktree, 'n_test.go')}
    put(task.Worktree, 'feature.go', 'x')
    await commitTask(task.Worktree)
    return {v, runs: []}
  }

  await withTask(async task => {
    const {v, runs} = await setup(task)
    const w = writes(task.Worktree, ...runs, clash, fixed)
    const ch = scripted(only, broken, good)
    await write(task, v, w, ch)
    assertLocked(task.Worktree, v, 'n_test.go', 'm_test.go')
    expect(prompt(ch, 0)).not.toContain('<together_output>') // no extra run for only one round
    expect(after(prompt(ch, 1), '<together_output>\n')).toContain('redeclared # func TestA')
    expect(prompt(w, -1)).toContain('redeclared # func TestA')
  })
  await withTask(async task => {
    const {v, runs} = await setup(task)
    const head = gitRun(task.Worktree, 'rev-parse', 'HEAD')
    const e = await thrown(() => write(task, v, writes(task.Worktree, ...runs, clash, clash), scripted(only, broken, broken)))
    expect(text(e)).toContain('redeclared')
    assertClean(task.Worktree, head)
  })
})

/** A task whose first version has a test for C1 and half an implementation. */
const withLater = (fn: (task: Task, v: Version) => Promise<void>) => withTask(async task => {
  put(task.Worktree, ...red)
  const v = {...testsVersion('feature', 'C1', 'C2'), N: 2, TestsCommit: await commitTask(task.Worktree), TestNote: '第一版的说明'}
  v.LockedTests = {'n_test.go': await blob(task.Worktree, 'n_test.go')}
  put(task.Worktree, 'pkg/x.go', 'half done')
  await commitTask(task.Worktree) // C1 still fails here, which must not count as a red baseline
  await fn(task, v)
})
const covered = verdictOn('missing_feature', 'C1=n_test.go', 'C2=m_test.go')

test('later version: only what is missing', () => withLater(async (task, v) => {
  const w = writes(task.Worktree, ['n_test.go', 'true'], ['m_test.go', 'false']) // the first run touches a locked test
  const ch = scripted(on('not_red'), covered)
  await write(task, v, w, ch)
  assertLocked(task.Worktree, v, 'n_test.go', 'm_test.go')
  expect(readFile(task.Worktree, 'pkg/x.go')).toBe('half done')
  for (const r of ch.reqs) {
    expect(r.prompt).not.toContain('half done')
    expect(r.prompt).toContain('+++ b/n_test.go')
  }
}))

test('later version: nothing missing', () => withLater(async (task, v) => {
  const before = v.TestsCommit
  const head = gitRun(task.Worktree, 'rev-parse', 'HEAD')
  const steps: Step[] = []
  await write(task, v, writes(task.Worktree), scripted(verdictOn('not_red', 'C1=n_test.go', 'C2=n_test.go')), steps)
  expect([steps.length, v.TestsCommit, Object.keys(v.LockedTests)]).toEqual([1, before, ['n_test.go']])
  expect(v.TestNote).toStartWith('第一版的说明\n')
  assertClean(task.Worktree, head)
}))

// Masked by the red locked test or by the worker's code, unless the new files run alone on the base.
test('later version: green on the base', () => withLater(async (task, v) => {
  const w = writes(task.Worktree, ['m_test.go', 'true'], ['m_test.go', 'true'])
  expect(text(await thrown(() => write(task, v, w, scripted(on('not_red')))))).toContain('没有失败')
  expect(v.TestNote).toBe('第一版的说明')
}))

test('later version: refactor red on the base', () => withLater(async (task, v) => {
  v.Assessment.type = 'refactor'
  const half = ['m_test.go', 'grep -q half pkg/x.go']
  expect(text(await thrown(() => write(task, v, writes(task.Worktree, half, half), scripted(on('not_red')))))).toContain('现有行为')
}))

test('later version: already implemented', () => withLater(async (task, v) => {
  put(task.Worktree, 'feature.go', 'x')
  await commitTask(task.Worktree)
  await write(task, v, writes(task.Worktree, ['m_test.go', 'test -f feature.go']), scripted(on('not_red'), covered))
  expect(v.TestNote).toStartWith('第一版的说明\n')
  expect(v.TestNote).toContain('m_test.go')
}))

const manual = (...checks: string[]): Version => {
  const v = testsVersion('feature')
  v.Assessment.criteria = checks.map((c, i) => criterion(`C${i + 1}`, c))
  return v
}

test('no tests are written where they make no sense', () => withTask(async task => {
  for (const [want, v] of [
    ['docs', testsVersion('docs', 'C1')], ['investigation', testsVersion('investigation')], ['人工', manual('看页面', '看日志')],
  ] as const) {
    const steps: Step[] = []
    await write(task, v, scripted(), scripted(), steps)
    expect(v.TestNote).toContain(want)
    expect([steps.length, v.TestsCommit]).toEqual([0, ''])
  }
}))

test('the baseline is checked without tests too', () => withTask(async task => {
  put(task.Worktree, 'broken_test.go', 'false')
  await commitTask(task.Worktree)
  for (const v of [testsVersion('docs', 'C1'), manual('看页面')]) {
    expect(isKind(await thrown(() => write(task, v, scripted(), scripted())), 'baselineRed')).toBe(true)
    v.N = 2
    v.TestNote = '第一版的说明' // the worker may have broken it since
    await write(task, v, scripted(), scripted())
  }
  await write(task, testsVersion('investigation'), scripted(), scripted()) // changes nothing
}))

const quota = new Fault('额度用完', 'environment')

test('error of the writer', () => withTask(async task => {
  const writer = fakeEngine(() => {
    put(task.Worktree, 'half_test.go', 'x')
    throw failed(newResult({costUSD: 2, costKnown: true}), quota)
  })
  const steps: Step[] = []
  expect(isKind(await thrown(() => write(task, testsVersion('feature', 'C1'), writer, scripted(), steps)), 'environment')).toBe(true)
  expect(steps).toEqual([expect.objectContaining({CostUSD: 2, Error: expect.stringContaining('额度用完')})])
  assertClean(task.Worktree, task.BaseCommit)
}))

test('error of the checker', () => withTask(async task => {
  const steps: Step[] = []
  const e = await thrown(() => write(task, testsVersion('feature', 'C1'), writes(task.Worktree, ['n_test.go', 'false']), scripted(quota), steps))
  expect([isKind(e, 'environment'), steps.length]).toEqual([true, 2])
  assertClean(task.Worktree, task.BaseCommit)
}))

test('the verdict of a checker that writes does not count', () => withTask(async task => {
  const checker = fakeEngine(() => {
    put(task.Worktree, 'n_test.go', 'true')
    return newResult({json: on('missing_feature')})
  })
  const steps: Step[] = []
  await thrown(() => write(task, testsVersion('feature', 'C1'), writes(task.Worktree, ['n_test.go', 'false']), checker, steps))
  expect(steps).toHaveLength(2)
  expect(steps[1]!.Error).toContain('作废')
  assertClean(task.Worktree, task.BaseCommit)
}))

test('without a test command the environment is to blame', () => withTask(async task => {
  const e = await thrown(() => write(task, testsVersion('feature', 'C1'), scripted(), scripted(), [], project()))
  expect([isKind(e, 'environment'), isKind(e, 'baselineRed')]).toEqual([true, false])
}))

test('uncommitted work is not touched', () => withTask(async task => {
  put(task.Worktree, 'mine.txt', 'x')
  expect(text(await thrown(() => write(task, testsVersion('feature', 'C1'), scripted(), scripted())))).toContain('mine.txt')
  expect((await dirtyPaths(task.Worktree)).paths).toContain('mine.txt')
}))
