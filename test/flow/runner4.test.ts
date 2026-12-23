import {expect, test} from 'bun:test'
import {rmSync} from 'node:fs'
import {join} from 'node:path'
import {Fault, isKind} from '../../src/errors.ts'
import {digest, type Decision} from '../../src/flow/decide.ts'
import {migrationPrompt, workerContinuePrompt} from '../../src/flow/prompts.ts'
import {emptyAssessment, newTask, newVersion, type Task, type Version} from '../../src/flow/types.ts'
import {answer, approval, newBench, redNone, refusal, verdictOn, workResult, wrote} from './bench.ts'
import {commitAll, gitRun, never, put, readFile} from './git.ts'

const slow = 120_000
const isStale = async (call: Promise<unknown>): Promise<boolean> => isKind(await refusal(call), 'notWaiting')

test('a merge that overlaps with the user\'s files is refused', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  put(b.repo, 'pkg/x.go', 'my work\n')
  const old = await b.digest(ID)
  const {Reason, Worktree} = await b.decide(ID, 'merge', '', 'AWAITING_MERGE')
  expect(Reason).toContain('重叠')
  expect(await isStale(b.runner.decide(never, {taskID: ID, digest: old, action: 'merge'}))).toBe(true) // a second click on the old page
  // Commits made while waiting were neither gated nor reviewed.
  gitRun(b.repo, 'checkout', '--', 'pkg/x.go')
  put(Worktree, 'pkg/x.go', 'x limit by hand\n')
  commitAll(Worktree, 'by hand')
  await b.decide(ID, 'merge', '', 'AWAITING_MERGE')
  expect([b.calls('reviewer'), b.base('pkg/x.go')]).toEqual([2, 'x'])
  await b.decide(ID, 'merge', '', 'DONE')
}, slow)

test('a large task can be done as one', async () => {
  const b = newBench()
  Object.assign(b.assessment, {size: 'L', split_plan: ['一', '二']})
  const {ID} = await b.start('AWAITING_APPROVAL')
  expect(await isStale(b.send(ID, 'approve'))).toBe(true)
  await b.decide(ID, 'run_as_one', '', 'AWAITING_MERGE')
  expect([b.version(ID).Mode, b.calls('reviewer')]).toEqual(['write_review', 1])
  await b.decide(ID, 'merge', '', 'DONE')
  const o = b.outcome(ID)
  expect([o.UserOverrides.length, o.PredictedSize]).toEqual([1, 'L'])
}, slow)

test('what a decision may do', async () => {
  const b = newBench()
  b.assessment.questions = [{text: '按单注还是按期？', default: '按单注'}]
  const {ID} = await b.start('AWAITING_APPROVAL')
  const before = await b.digest(ID)
  b.runner.saveDraft(ID, '草稿')
  b.runner.requestCancel(ID)
  expect(await b.digest(ID)).toBe(before) // an agent's draft does not void what the user is looking at
  expect(await b.settle(ID, 'AWAITING_APPROVAL')).toMatchObject({Draft: '草稿', CancelRequested: true})
  for (const a of ['merge', 'reject', 'update_base', 'retry', 'run_as_one', 'nonsense', ''])
    expect([a, await isStale(b.send(ID, a))]).toEqual([a, true])
  expect(isKind(await refusal(b.send(ID, 'revise')), 'input')).toBe(true) // without feedback
  expect(isKind(await refusal(b.send(ID, 'approve', {answers: ['a', 'b']})), 'input')).toBe(true)
  // A different answer is a revision, the default is not.
  await b.send(ID, 'approve', {answers: ['按期'], draft: '草稿', cancelRequested: true})
  const task = await b.settle(ID, 'AWAITING_APPROVAL')
  expect(task).toMatchObject({Version: 2, Draft: '', CancelRequested: false})
  expect(b.calls('worker')).toBe(0)
  expect(b.asked('evaluator')[1]!.prompt).toContain('按期')

  const d: Decision = {taskID: ID, digest: await b.digest(ID), action: 'approve', answers: ['按单注']}
  const all = await Promise.allSettled(Array.from({length: 8}, () => b.runner.decide(never, d)))
  expect(all.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  for (const r of all) if (r.status === 'rejected') expect(isKind(r.reason, 'notWaiting')).toBe(true)
  await b.settle(ID, 'AWAITING_MERGE')
  await b.decide(ID, 'reject', '换个写法', 'AWAITING_MERGE')
  expect(b.asked('worker')[1]!.prompt).toContain('换个写法')
  await b.decide(ID, 'merge', '', 'DONE')
  const o = b.outcome(ID)
  expect([o.UserOverrides.length, o.ReworkReasons.length]).toEqual([1, 1])
  expect(await isStale(b.send(ID, 'cancel'))).toBe(true)
}, slow)

test('a request to cancel stops the task at its next step', async () => {
  const b = newBench()
  b.on('evaluator', req => {
    b.runner.requestCancel(1)
    return b.answer(req)
  })
  const task = await b.start('NEEDS_YOU')
  expect(task.ResumeState).toBe('WRITING_TESTS')
  expect(task.Reason).toContain('请求取消')
  expect([b.calls('test_writer'), b.waited.length]).toEqual([0, 1])
  b.on('evaluator')
  await b.send(task.ID, 'retry', {cancelRequested: true})
  expect((await b.settle(task.ID, 'AWAITING_APPROVAL')).CancelRequested).toBe(false)
}, slow)

test('drafts written while the task runs are kept', async () => {
  const b = newBench()
  b.on('evaluator', req => {
    b.runner.saveDraft(1, '草稿')
    b.runner.requestCancel(1)
    return b.answer(req)
  })
  expect(await b.start('NEEDS_YOU')).toMatchObject({Draft: '草稿', CancelRequested: true})
  let e: unknown
  try {
    b.runner.saveDraft(99, 'x')
  } catch (x) {
    e = x
  }
  expect(isKind(e, 'notFound')).toBe(true)
}, slow)

test('the digest covers everything the user decides on', () => {
  const task = newTask({ID: 1, State: 'AWAITING_APPROVAL', Version: 1})
  const v: Version = {...newVersion(1, 1), Assessment: {...emptyAssessment(), title: '限流', risk: 'low'}, LockedTests: {a: '1'}}
  const changes: Record<string, [Partial<Task>, Partial<Version>]> = {
    start: [{}, {}], state: [{State: 'AWAITING_MERGE'}, {}], version: [{Version: 2}, {}], rework: [{Rework: 1}, {}],
    assessment: [{}, {Assessment: {...v.Assessment, risk: 'high'}}], tests: [{}, {LockedTests: {a: '2'}}],
    updated: [{UpdatedAt: new Date(1)}, {}], parts: [{}, {Parts: []}],
  }
  const all = Object.values(changes).map(([t, w]) => digest({...task, ...t}, {...v, ...w}, 'h'))
  expect(new Set([...all, digest(task, v, 'h2'), digest(task, undefined, 'h')]).size).toBe(all.length + 2)
})

// Computed by the first version of the program. Tasks that wait for the user were stored by it.
test('the digest is the same as in the first version', () => {
  const task = newTask({ID: 7, State: 'AWAITING_APPROVAL', Version: 2, Rework: 1, UpdatedAt: new Date('2026-12-22T01:02:03Z')})
  const none = null as never // it stored lists without entries as null
  const nulls: Version = {
    ...newVersion(7, 2), LockedTests: none,
    Assessment: {
      title: '限流', type: '', size: '', risk: '', files: [{path: 'a.go', new: false}], allow: none, deny: none, criteria: none, questions: none,
      out_of_scope: none, split_plan: none, evidence: none,
    },
  }
  expect(digest(task, nulls, 'h')).toBe('b8a1a935ce68db987d793db04fe184c3f0e526c8496aa8875a9f7f45559b0d13')
  task.UpdatedAt = new Date('2026-12-22T01:02:03.450Z')
  expect(digest(task, undefined, '')).toBe('d1129adf0d3bba2823c8cb07d09738349b93b14095b2c4164f9982db9e344d3b')
  const full: Version = {
    ...newVersion(7, 2), Assessment: {...emptyAssessment(), title: '<b>&\u2028"\\\n'}, LockedTests: {b: '1', 10: '2', 9: '3', Ａ: '4', '😀': '5'},
    Parts: [{title: '一', task: 't', files: ['a'], allow: none, first: true}],
  }
  expect(digest(task, full, 'h')).toBe('f46e6d74e8ecd29c6dbe5f2e72919761e3995b71e70b112a38beabd8b9d70456')
})

test('an investigation only reads', async () => {
  const b = newBench()
  b.assessment.type = 'investigation'
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'DONE')
  expect(b.calls('investigator')).toBe(1)
  expect(b.asked('investigator')[0]!.write ?? false).toBe(false)
  expect(b.calls('worker') + b.calls('test_writer')).toBe(0)
  expect(b.steps(ID).at(-1)!.Output).toBe('调研报告')
  expect(task.MergedCommit).toBe('')
  b.outcome(ID)
}, slow)

test('a task that is only tests goes to the gate when they are green', async () => {
  const b = newBench()
  b.assessment.type = 'test'
  b.on('test_writer', req => {
    put(req.dir, 'pkg/limit_test.go', 'grep -q x pkg/x.go\n')
    return wrote()
  })
  b.on('test_checker', () => answer(verdictOn(redNone, 'C1=pkg/limit_test.go')))
  await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('worker')).toBe(0)
}, slow)

test('a migration has rules of its own and a review', async () => {
  const b = newBench()
  b.assessment.type = 'migration'
  await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.asked('worker')[0]!.prompt).toContain(migrationPrompt)
  expect(b.calls('reviewer')).toBe(1)
}, slow)

test('start refuses what cannot work', async () => {
  const b = newBench()
  const refused = async (repo: string, request: string, want: string) => {
    const e = await refusal(b.runner.start(never, repo, request))
    expect(isKind(e, 'input')).toBe(true)
    expect(String(e)).toContain(want)
  }
  await refused('repo', ' \n', '需求')
  await refused('../repo', 'x', '仓库')
  await refused('nope', 'x', 'nope')
  b.runner.qualified = e => {
    throw new Error(`${e} 没通过检查`)
  }
  await refused('repo', 'x', 'claude 没通过检查')
  b.runner.qualified = undefined
  b.cfg.flow.engines = {worker: 'codex'}
  await refused('repo', 'x', 'codex')
  expect(b.store.listTasks()).toEqual([])
}, slow)

test('the user may decide before onWaiting returns', async () => {
  const b = newBench()
  const tell = b.runner.onWaiting!
  b.runner.onWaiting = async task => {
    await tell(task)
    if (task.State !== 'AWAITING_APPROVAL') return
    await b.send(task.ID, 'approve')
    await Bun.sleep(200) // the decision's work has begun by now
  }
  await b.start('AWAITING_MERGE')
  expect([b.calls('worker'), b.calls('reviewer'), b.waited.length]).toEqual([1, 1, 2])
}, slow)

test('a task whose directory was not made yet gets one after a restart', async () => {
  const b = newBench()
  b.on('evaluator', () => { throw new Fault('没登录', 'environment') })
  const {ID, Worktree} = await b.start('NEEDS_YOU')
  b.on('evaluator')
  // As a daemon leaves it that dies while git makes the directory.
  rmSync(join(Worktree, 'check.sh'))
  b.store.save({...b.task(ID), State: 'ASSESSING', Worktree: '', Branch: ''})
  b.restart()
  await b.runner.resume(never)
  expect((await b.settle(ID, 'AWAITING_APPROVAL')).Worktree).toBe(Worktree)
  expect(gitRun(Worktree, 'ls-files', '--deleted')).toBe('')

  // Somebody's commits on that branch are not thrown away.
  put(Worktree, 'mine.txt', 'mine\n')
  commitAll(Worktree, 'mine')
  b.store.save({...b.task(ID), State: 'ASSESSING', Worktree: '', Branch: ''})
  b.restart()
  await b.runner.resume(never)
  await b.settle(ID, 'CANCELLED')
  expect(readFile(Worktree, 'mine.txt')).toBe('mine\n')
}, slow)

test('a retry has new commits checked', async () => {
  const b = newBench()
  b.on('reviewer', () => {
    if (b.calls('reviewer') === 1) throw new Fault('额度用完', 'environment')
    return answer(approval())
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  let task = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  put(task.Worktree, 'pkg/x.go', 'nothing\n') // breaks the acceptance test
  commitAll(task.Worktree, 'by hand')
  task = await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
  expect([b.calls('worker'), task.Rework]).toEqual([2, 1])
}, slow)

test('commits that nothing has checked are not merged', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  // The commit arrives while the merge runs, and the merge is refused.
  put(b.repo, 'pkg/x.go', 'my work\n')
  put(task.Worktree, 'pkg/x.go', 'nothing\n')
  commitAll(task.Worktree, 'by hand')
  b.store.save({...task, State: 'MERGING'})
  b.runner.launch(never, ID, false)
  await b.settle(ID, 'AWAITING_MERGE')
  gitRun(b.repo, 'checkout', '--', 'pkg/x.go')
  await b.decide(ID, 'merge', '', 'DONE')
  expect(b.base('pkg/x.go')).toStartWith('x limit')
}, slow)

for (const [name, given] of Object.entries({'bad answer': {ok: true}, 'criterion missing': {findings: [], criteria: []}})) {
  test(`a review without a verdict does not pass: ${name}`, async () => {
    const b = newBench()
    b.on('reviewer', () => answer(given))
    const {ID} = await b.start('AWAITING_APPROVAL')
    expect(await b.decide(ID, 'approve', '', 'NEEDS_YOU')).toMatchObject({ResumeState: 'REVIEWING', Rework: 0})
  }, slow)
}

test('a criterion that is not met goes back to the worker', async () => {
  const b = newBench()
  b.assessment.criteria.push({id: 'C2', text: '好看', test: '', manual_check: '人工看'})
  b.on('reviewer', () => {
    const r = approval()
    r.criteria[0]!.met = b.calls('reviewer') > 1
    return answer(r) // C2 is left to the user
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  expect((await b.decide(ID, 'approve', '', 'AWAITING_MERGE')).Rework).toBe(1)
}, slow)

test('the worker is told to go on only if there is work', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'revise', '换个标题', 'AWAITING_APPROVAL') // version 2, but nobody has implemented anything
  b.on('worker', req => {
    put(req.dir, 'pkg/x.go', 'half\n')
    return answer(workResult({summary: '一半', blocked: '缺少信息'}))
  })
  await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  b.on('worker')
  await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
  expect(b.asked('worker').map(r => r.prompt.includes(workerContinuePrompt))).toEqual([false, true])
}, slow)
