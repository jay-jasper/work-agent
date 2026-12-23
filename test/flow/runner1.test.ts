import {expect, test} from 'bun:test'
import {existsSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {Fault, isKind} from '../../src/errors.ts'
import {answer, approval, assertClean, contains, exists, newBench, refusal, rejection, shCheck, workResult} from './bench.ts'
import {gitRun, never, put} from './git.ts'

const slow = 120_000

test('a task from start to merge', async () => {
  const b = newBench()
  put(b.repo, 'b.txt', '没提交\n')
  let task = await b.start('AWAITING_APPROVAL')
  expect(task.Reason).toContain('没提交')
  expect(task.Title).toBe('限流 功能')
  task = await b.decide(task.ID, 'approve', '', 'AWAITING_MERGE')
  const v = b.version(task.ID)
  expect(v.ApprovedDigest).not.toBe('')
  expect(Object.keys(v.LockedTests)).toHaveLength(1)
  expect(b.base('pkg/x.go')).toBe('x') // nothing before the merge is decided
  expect(b.asked('worker')[0]).toMatchObject({write: true, commands: ['sh check.sh'], timeout: 60_000})
  const asked = b.asked('reviewer')[0]!
  expect(asked.write ?? false).toBe(false)
  expect(asked.prompt).toContain('+x limit')

  task = await b.decide(task.ID, 'merge', '', 'DONE')
  expect(b.base('pkg/x.go')).toBe('x limit 1')
  expect(task.MergedCommit).toBe(gitRun(b.repo, 'rev-parse', 'main'))
  expect(existsSync(task.Worktree)).toBe(false)
  gitRun(b.repo, 'rev-parse', '--verify', task.Branch)
  contains(gitRun(b.repo, 'log', '--format=%s', task.Branch) + '\n', 'feat(flow): #1 限流 功能\n')
  expect(b.outcome(task.ID)).toMatchObject({
    PredictedSize: 'M', ActualSize: 'S', ActualRisk: 'medium', MergedCommit: task.MergedCommit, MissedFiles: [], UserOverrides: [], Rework: 0,
  })
  expect(b.waited.map(t => t.State)).toEqual(['AWAITING_APPROVAL', 'AWAITING_MERGE', 'DONE'])
  expect(b.steps(task.ID).some(s => s.Role === 'worker' && s.Output.includes('用固定窗口'))).toBe(true)
}, slow)

test('a small task without risk needs no review', async () => {
  const b = newBench()
  Object.assign(b.assessment, {size: 'S', risk: 'low'})
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('reviewer')).toBe(0)
  expect(b.steps(ID).some(s => s.State === 'GATING' && s.Output.includes('run pkg/limit_test.go'))).toBe(true)
}, slow)

test('rework has a limit', async () => {
  const b = newBench()
  b.on('reviewer', () => answer(rejection('没有上限')))
  const {ID} = await b.start('AWAITING_APPROVAL')
  let task = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  expect(b.calls('worker')).toBe(4)
  expect(task).toMatchObject({Rework: 3, ResumeState: 'IMPLEMENTING'})
  expect(task.Reason).toContain('没有上限')
  const again = b.asked('worker')[1]!
  expect(again.session).toBe('s1')
  expect(again.prompt).toContain('没有上限')
  expect(gitRun(task.Worktree, 'log', '-1', '--format=%s')).toBe('feat(flow): #1 限流 功能 (返工 3)')
  b.on('reviewer')
  task = await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
  expect(task.Rework).toBe(0)
  await b.decide(ID, 'cancel', '', 'CANCELLED')
  const o = b.outcome(ID)
  expect(o.Rework).toBe(3)
  expect(o.ReworkReasons).toHaveLength(3)
  expect(o.ReworkReasons[0]).not.toContain('\n')
}, slow)

test('a session that cannot be continued is replaced by a new one', async () => {
  const b = newBench()
  b.on('reviewer', () => answer(b.calls('reviewer') === 1 ? rejection('没有上限') : approval()))
  b.on('worker', req => {
    if (!req.session) return b.answer(req)
    put(req.dir, 'half.txt', 'x')
    throw new Error('会话不存在')
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('worker')).toBe(3)
  const last = b.asked('worker')[2]!
  expect(last.session ?? '').toBe('')
  contains(last.prompt, '没有上限', '加限流')
  expect(exists(task.Worktree, 'half.txt')).toBe(false)
}, slow)

test('gate and review share the limit', async () => {
  const b = newBench()
  b.on('worker', req => {
    if (b.calls('worker') > 1) return b.answer(req)
    put(req.dir, 'pkg/x.go', 'nothing\n') // the acceptance test stays red
    return answer(workResult())
  })
  b.on('reviewer', () => answer(rejection('不对')))
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  expect([b.calls('worker'), b.calls('reviewer'), task.Rework]).toEqual([4, 3, 3])
  expect(b.asked('worker')[1]!.prompt).toContain('FAIL pkg/limit_test.go')
}, slow)

test('an environment error does not count as rework', async () => {
  const b = newBench()
  b.on('reviewer', () => answer(b.calls('reviewer') === 1 ? rejection('不对') : approval()))
  b.on('worker', req => {
    if (b.calls('worker') !== 2) return b.answer(req)
    put(req.dir, 'half.txt', 'x')
    throw new Fault('额度用完', 'environment')
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  expect(task).toMatchObject({ResumeState: 'IMPLEMENTING', Rework: 1})
  expect(b.calls('worker')).toBe(2)
  expect(task.Reason).toContain('额度用完')
  assertClean(task.Worktree, task.StepCommit)
  await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
  expect(b.asked('worker')[2]!.prompt).toContain('不对')
}, slow)

test('an environment error in the gate waits for the user', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.on('worker', req => {
    b.cfg.dispatcher.projects.repo = shCheck({test_commands: ['no-such-command']})
    return b.answer(req)
  })
  expect(await b.decide(ID, 'approve', '', 'NEEDS_YOU')).toMatchObject({ResumeState: 'GATING', Rework: 0})
}, slow)

test('work beyond the approved scope needs a new approval', async () => {
  const b = newBench()
  b.on('worker', req => {
    put(req.dir, 'other/y.go', 'changed\n')
    return b.answer(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  const old = await b.digest(ID)
  b.on('evaluator', () => answer({
    ...b.assessment, files: [...b.assessment.files, {path: 'other/y.go', new: false}], allow: ['pkg/x.go', 'other/y.go'],
  }))
  const task = await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL')
  expect(task).toMatchObject({Version: 2, Rework: 0})
  expect(task.Reason).toContain('other/y.go')
  contains(b.asked('evaluator')[1]!.prompt, '<reason>\n改动超出批准的范围: other/y.go', 'previous_assessment', '+changed')
  expect(isKind(await refusal(b.runner.decide(never, {taskID: ID, digest: old, action: 'approve'})), 'notWaiting')).toBe(true)
  expect(await b.settle(ID, 'AWAITING_APPROVAL')).toEqual(task)
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect([b.calls('worker'), b.calls('test_writer')]).toEqual([1, 1]) // the existing work goes to the gate
  await b.decide(ID, 'merge', '', 'DONE')
  expect(b.outcome(ID).MissedFiles).toEqual(['other/y.go'])
}, slow)

// The worker also writes a file that the new assessment leaves out again.
test('the worker puts back what is not approved', async () => {
  const b = newBench()
  b.on('worker', req => {
    if (req.prompt.includes('<put_back_files>\ngo.sum +1 −0\n</put_back_files>')) rmSync(join(req.dir, 'go.sum'))
    else put(req.dir, 'go.sum', 'hash\n')
    return b.answer(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect([b.calls('worker'), task.Version, task.Rework]).toEqual([2, 2, 0])
  expect(b.asked('worker')[1]!.prompt).toContain('+hash')
  expect(gitRun(task.Worktree, 'diff', '--name-only', task.BaseCommit)).not.toContain('go.sum')
}, slow)

// A broad scope hides a hard rule until the change is there. The new card has to show the risk the gate found.
test('the new assessment knows the real risk', async () => {
  const b = newBench()
  b.cfg.dispatcher.projects.repo = shCheck({hard_rules: [{name: '钱包', paths: ['other/**'], keywords: [], risk: 'high'}]})
  Object.assign(b.assessment, {allow: ['**'], size: 'S', risk: 'low'})
  b.on('worker', req => {
    put(req.dir, 'other/y.go', 'changed\n')
    return b.answer(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL')
  const v = b.version(ID, 2)
  expect([v.Assessment.risk, v.Mode, v.RuleHits]).toEqual(['high', 'write_review', ['钱包']])
  const task = await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect([b.calls('worker'), b.calls('reviewer'), task.Version]).toEqual([1, 1, 2])
}, slow)
