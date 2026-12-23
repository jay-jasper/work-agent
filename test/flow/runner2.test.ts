import {expect, test} from 'bun:test'
import {rmSync} from 'node:fs'
import {join} from 'node:path'
import {Fault} from '../../src/errors.ts'
import {maxDiffBytes, workerContinuePrompt} from '../../src/flow/prompts.ts'
import {restoreTests, withoutFiles, type Judgement} from '../../src/flow/steps.ts'
import {newVersion} from '../../src/flow/types.ts'
import {
  answer, approval, assertClean, assertLocked, contains, exists, gateTask, newBench, redMissing, redNone, shCheck, verdictOn, workResult, wrote,
} from './bench.ts'
import {commitAll, commitTask, gitRun, put, readFile, tempDir, never} from './git.ts'

const slow = 120_000

test('the reviewer gets the names of all files of a cut diff', async () => {
  const b = newBench()
  b.assessment.allow = ['pkg/**']
  b.on('worker', req => {
    put(req.dir, 'pkg/a.pb.go', 'generated\n'.repeat(maxDiffBytes / 8))
    return b.answer(req)
  })
  await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'AWAITING_MERGE')
  contains(b.asked('reviewer')[0]!.prompt, 'pkg/x.go +1 −1\npkg/limit_test.go +1 −0\npkg/a.pb.go +25600 −0（diff 不完整', '+x limit 1', '+grep -q limit')
}, slow)

test('docs on a red base wait for the user', async () => {
  const b = newBench()
  put(b.repo, 'old_test.go', 'exit 1\n')
  commitAll(b.repo, 'red')
  b.assessment.type = 'docs'
  await b.start('NEEDS_YOU')
  expect(b.calls('worker')).toBe(0)
}, slow)

test('an investigation that becomes a change has its base checked', async () => {
  const b = newBench()
  put(b.repo, 'old_test.go', 'exit 1\n')
  commitAll(b.repo, 'red')
  b.assessment.type = 'investigation'
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.assessment.type = 'docs'
  await b.decide(ID, 'revise', '直接改文档', 'NEEDS_YOU')
}, slow)

test('files left while the task waits are kept', async () => {
  const b = newBench()
  let task = await b.start('AWAITING_APPROVAL')
  put(task.Worktree, 'mine.txt', 'x')
  task = await b.decide(task.ID, 'revise', '标题短一点', 'NEEDS_YOU')
  expect(task.Reason).toContain('mine.txt')
  expect(readFile(task.Worktree, 'mine.txt')).toBe('x')
  rmSync(join(task.Worktree, 'mine.txt'))
  await b.decide(task.ID, 'retry', '', 'AWAITING_APPROVAL')
}, slow)

test('restored tests are committed alone', async () => {
  const task = await gateTask()
  put(task.Worktree, 'n_test.go', 'true\n')
  const v = {...newVersion(7, 1), TestsCommit: await commitTask(task.Worktree), LockedTests: {'n_test.go': 'x'}}
  await restoreTests(task, v)
  expect(gitRun(task.Worktree, 'rev-parse', 'HEAD')).toBe(v.TestsCommit) // nothing to restore
  put(task.Worktree, 'n_test.go', 'false\n')
  await commitTask(task.Worktree)
  put(task.Worktree, 'mine.txt', 'x', 'a.txt', 'mine\n')
  gitRun(task.Worktree, 'add', 'mine.txt')
  await restoreTests(task, v)
  expect(gitRun(task.Worktree, 'show', '--format=', '--name-only', 'HEAD')).toBe('n_test.go')
  expect(gitRun(task.Worktree, 'show', 'HEAD:n_test.go')).toBe('true')
}, slow)

test('a step timeout names the setting', async () => {
  const b = newBench()
  b.on('evaluator', () => {
    throw new Fault('会话超时', ['environment', 'timeout'])
  })
  const {ID} = await b.start('ASSESSING') // held once, in case it was only slow
  contains(b.runner.held(ID)!.Why, '自动接着做')
  b.runner.launch(never, ID, true)
  contains((await b.settle(ID, 'NEEDS_YOU')).Reason, 'flow.step_timeout_minutes', '1m0s')
}, slow)

test('the worker asks for more scope', async () => {
  const b = newBench()
  b.on('worker', req => ({...b.answer(req), json: workResult({needs_scope: ['other/y.go：调用方']})}))
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL')
  expect(task.Version).toBe(2)
  expect(task.Reason).toContain('调用方')
  expect(gitRun(task.Worktree, 'show', 'HEAD:pkg/x.go')).toBe('x limit 1')
  const {prompt} = b.asked('evaluator')[1]!
  expect(prompt).not.toContain('<feedback>')
  expect(prompt).toContain('<reason>\n实现者申请扩大范围:\nother/y.go')
  b.on('worker') // it stopped before it was done, so it has to go on
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('worker')).toBe(2)
  expect(b.asked('worker')[1]!.prompt).toContain(workerContinuePrompt)
}, slow)

// A worker reports a wrong locked test, and the user's words have it replaced.
test('a wrong locked test is replaced', async () => {
  const b = newBench()
  let written = 0
  b.on('test_writer', req => {
    if (++written === 1) put(req.dir, 'pkg/limit_test.go', 'grep -q impossible pkg/x.go\n')
    else put(req.dir, 'pkg/better_test.go', 'grep -q limit pkg/x.go\n')
    return wrote()
  })
  b.on('test_checker', req => (written === 1 ? b.answer(req) : answer(verdictOn(redMissing, 'C1=pkg/better_test.go'))))
  b.on('worker', req => {
    const res = b.answer(req)
    if (written === 1) res.json = workResult({summary: '一半', blocked: 'worker-says 测试要求 impossible'})
    return res
  })
  b.on('test_judge', () => answer({wrong: [{file: 'pkg/limit_test.go', why: '标准没有要求 impossible'}]} satisfies Judgement))
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  contains(task.Reason, 'worker-says', '改一下')
  expect(b.calls('test_judge')).toBe(0) // not without the user
  await b.decide(ID, 'revise', '测试里的 impossible 写错了', 'AWAITING_APPROVAL')
  const {prompt} = b.asked('test_judge')[0]!
  contains(prompt, '<request>\n加限流\n', '<feedback>\n测试里的 impossible 写错了\n</feedback>', '有限流', '+grep -q impossible')
  expect(prompt).not.toContain('worker-says')
  expect(b.asked('test_writer')[1]!.prompt).toContain('标准没有要求 impossible')
  const v = b.version(ID, 2)
  expect(exists(task.Worktree, 'pkg/limit_test.go')).toBe(false)
  expect(Object.keys(v.LockedTests)).toEqual(['pkg/better_test.go'])
  expect(v.Replaced).toEqual([{file: 'pkg/limit_test.go', why: '标准没有要求 impossible'}])
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
}, slow)

// The worker damages the locked tests before it reports one of them as wrong, and that gets committed.
const damages: Record<string, (wt: string) => void> = {
  edited: wt => put(wt, 'pkg/limit_test.go', 'true # by the worker\n', 'pkg/kept_test.go', 'true # by the worker\n'),
  deleted: wt => void gitRun(wt, 'rm', '-q', 'pkg/limit_test.go', 'pkg/kept_test.go'),
  'a directory now': wt => {
    gitRun(wt, 'rm', '-q', 'pkg/limit_test.go', 'pkg/kept_test.go')
    put(wt, 'pkg/limit_test.go/x', 'by the worker\n')
  },
}
for (const [name, damage] of Object.entries(damages)) {
  test(`damaged locked tests are judged as they were locked: ${name}`, async () => {
    const b = newBench()
    let written = 0
    b.on('test_writer', req => {
      if (++written === 1) put(req.dir, 'pkg/limit_test.go', 'grep -q impossible pkg/x.go\n', 'pkg/kept_test.go', 'grep -q limit pkg/x.go\n')
      else put(req.dir, 'pkg/better_test.go', 'grep -q limit pkg/x.go\n')
      return wrote()
    })
    b.on('test_checker', req => {
      if (written > 1) return answer(verdictOn(redMissing, 'C1=pkg/better_test.go'))
      return b.calls('test_judge') > 0 ? answer(verdictOn(redNone)) : b.answer(req) // the kept test covers nothing
    })
    b.on('worker', req => {
      const res = b.answer(req)
      if (written === 1) {
        damage(req.dir)
        res.json = workResult({summary: '一半', blocked: '测试写错了'})
      }
      return res
    })
    b.on('test_judge', () => answer({wrong: [{file: 'pkg/limit_test.go', why: '没有要求 impossible'}]} satisfies Judgement))
    const {ID} = await b.start('AWAITING_APPROVAL')
    await b.decide(ID, 'approve', '', 'NEEDS_YOU')
    const task = await b.decide(ID, 'revise', 'impossible 写错了', 'AWAITING_APPROVAL')
    const {prompt} = b.asked('test_judge')[0]!
    contains(prompt, '+grep -q impossible', '+grep -q limit')
    expect(prompt).not.toContain('by the worker')
    const v = b.version(ID, task.Version)
    assertLocked(task.Worktree, v, 'pkg/kept_test.go', 'pkg/better_test.go')
    expect(exists(task.Worktree, 'pkg/limit_test.go')).toBe(false)
    expect(v.TestNote).not.toContain('pkg/limit_test.go')
    contains(v.TestNote, '（pkg/kept_test.go）', '（pkg/better_test.go）')
    await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  }, slow)
}

test('what blocks the worker reaches the user along with its request for scope', async () => {
  const b = newBench()
  b.on('worker', req => ({...b.answer(req), json: workResult({needs_scope: ['other/y.go：调用方'], blocked: 'limit_test.go:1 写错了'})}))
  const task = await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'AWAITING_APPROVAL')
  contains(task.Reason, 'other/y.go', 'limit_test.go:1 写错了', '改一下')
}, slow)

test('a red base stops the task before anything is written', async () => {
  const b = newBench()
  const runs = join(tempDir(), 'runs')
  put(b.repo, 'old_test.go', `echo BROKEN; echo x >> '${runs}'; exit 1\n`)
  commitAll(b.repo, 'red')
  const task = await b.start('NEEDS_YOU')
  expect(task).toMatchObject({ResumeState: 'WRITING_TESTS', Rework: 0})
  contains(task.Reason, 'BROKEN', '基线上的测试就已经失败')
  expect(b.calls('test_writer')).toBe(0)
  expect(readFile(runs)).toBe('x\n') // repeating cannot help
}, slow)

test('withoutFiles takes names out of a test note', () => {
  const note = '说明\n已证明（a_test.go, x/a_test.go, b_test.go）\n已证明（a_test.go）'
  expect(withoutFiles(note, ['a_test.go'])).toBe('说明\n已证明（x/a_test.go, b_test.go）')
  expect(withoutFiles(note, ['b_test.go', 'a_test.go', 'x/a_test.go'])).toBe('说明')
})

test('only the user has tests judged', async () => {
  const b = newBench()
  b.on('worker', req => {
    const res = b.answer(req)
    if (b.calls('worker') === 1) res.json = workResult({needs_scope: ['other/y.go：锁定的测试写错了，请换掉']})
    return res
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'revise', '标题短一点', 'AWAITING_APPROVAL')
  expect(b.calls('test_judge')).toBe(1)
  await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL') // the worker asks for more
  expect(b.calls('test_judge')).toBe(1)
}, slow)

test('the judge cannot name other files', async () => {
  const b = newBench()
  b.on('test_judge', () => answer({wrong: [{file: 'pkg/x.go', why: '不喜欢'}]} satisfies Judgement))
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'revise', '测试不对', 'NEEDS_YOU')
  expect(task.Reason).toContain('pkg/x.go')
  expect([exists(task.Worktree, 'pkg/x.go'), exists(task.Worktree, 'pkg/limit_test.go')]).toEqual([true, true])
}, slow)

for (const [name, times] of [['once', 1], ['again', 2]] as const) {
  test(`a reviewer that writes files voids its result: ${name}`, async () => {
    const b = newBench()
    b.on('reviewer', req => {
      if (b.calls('reviewer') <= times) put(req.dir, 'pkg/x.go', 'reviewer was here\n', 'new.txt', 'x')
      return answer(approval())
    })
    const {ID} = await b.start('AWAITING_APPROVAL')
    const task = await b.decide(ID, 'approve', '', times === 1 ? 'AWAITING_MERGE' : 'NEEDS_YOU')
    assertClean(task.Worktree, task.StepCommit)
    expect([b.calls('reviewer'), task.Rework]).toEqual([2, 0])
    expect(b.steps(ID).filter(s => s.Role === 'reviewer' && s.Error.includes('只读会话改动了任务目录'))).toHaveLength(times)
  }, slow)
}

test('the worker is told its commands', async () => {
  const b = newBench()
  b.cfg.dispatcher.projects.repo = shCheck({agent_commands: ['go vet ./...', 'go test ./...']})
  await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.asked('worker')[0]!.prompt).toContain('<commands>\ngo vet ./...\ngo test ./...\n</commands>')
}, slow)
