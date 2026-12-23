import {expect, test} from 'bun:test'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {mergeLocal} from '../../src/flow/workspace.ts'
import type {State, Task} from '../../src/flow/types.ts'
import {assertClean, newBench, type Bench} from './bench.ts'
import {commitAll, gitRun, never, pass, put} from './git.ts'

const slow = 120_000

/** The signal of a daemon that ends while the nth session of a role has a file half written. */
function kill(b: Bench, role: string, nth: number): AbortSignal {
  const c = new AbortController()
  b.on(role, req => {
    if (b.calls(role) !== nth) return b.answer(req)
    put(req.dir, 'half.txt', 'x', 'pkg/x.go', 'half')
    c.abort()
    throw new Error('killed')
  })
  return c.signal
}

async function resume(b: Bench, id: number, at: State, want: State): Promise<Task> {
  await b.settle(id, at)
  b.restart()
  await b.runner.resume(never)
  const task = await b.settle(id, want)
  if (want !== 'DONE') {
    assertClean(task.Worktree)
    expect(gitRun(task.Worktree, 'log', '--format=', '--name-only')).not.toContain('half.txt')
  }
  if (at !== 'UPDATING_BASE') expect(task.Rework).toBe(0)
  return task
}

/** The daemon died right after the user's decision to merge. */
async function merging(b: Bench, id: number): Promise<void> {
  b.store.save({...(await b.settle(id, 'AWAITING_MERGE')), State: 'MERGING'})
}

for (const [role, at] of [['evaluator', 'ASSESSING'], ['test_writer', 'WRITING_TESTS']] as const) {
  test(`resume after a kill in ${at}`, async () => {
    const b = newBench()
    const {ID} = await b.runner.start(kill(b, role, 1), 'repo', '加限流')
    await resume(b, ID, at, 'AWAITING_APPROVAL')
    await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  }, slow)
}

for (const [role, at] of [['worker', 'IMPLEMENTING'], ['reviewer', 'REVIEWING']] as const) {
  test(`resume after a kill in ${at}`, async () => {
    const b = newBench()
    const {ID} = await b.start('AWAITING_APPROVAL')
    await b.send(ID, 'approve', {}, kill(b, role, 1))
    await resume(b, ID, at, 'AWAITING_MERGE')
    await b.decide(ID, 'merge', '', 'DONE')
  }, slow)
}

test('resume after a kill in GATING', async () => {
  const b = newBench()
  const task = await b.start('AWAITING_APPROVAL')
  const c = new AbortController()
  b.on('worker', req => {
    c.abort()
    return b.answer(req)
  })
  await b.send(task.ID, 'approve', {}, c.signal)
  await b.runner.wait()
  put(task.Worktree, 'half.txt', 'x')
  await resume(b, task.ID, 'GATING', 'AWAITING_MERGE')
}, slow)

test('resume after a kill in UPDATING_BASE', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  put(b.repo, 'pkg/x.go', 'base\n')
  const base = commitAll(b.repo, 'base')
  await b.send(ID, 'update_base', {}, kill(b, 'worker', 2))
  expect(await resume(b, ID, 'UPDATING_BASE', 'AWAITING_MERGE')).toMatchObject({Rework: 1, BaseCommit: base})
  await b.decide(ID, 'merge', '', 'DONE')
}, slow)

test('resume after a kill in MERGING', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  // Left by the dead daemon, and two that are not its own.
  for (const d of ['merge-123', 'proof-456', 'merge-mine']) gitRun(b.repo, 'worktree', 'add', '-q', '--detach', `.worktrees/${d}`)
  put(b.repo, '.worktrees/merge-789/file', 'x')
  await merging(b, ID)
  await resume(b, ID, 'MERGING', 'DONE')
  expect(readdirSync(join(b.repo, '.worktrees')).sort()).toEqual(['merge-789', 'merge-mine'])
}, slow)

test('resume after the merge, which was not saved', async () => {
  const b = newBench()
  const {ID, Branch} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  await merging(b, ID)
  const merged = await mergeLocal(never, b.repo, 'main', Branch, pass)
  put(b.repo, 'later.txt', 'x')
  const later = commitAll(b.repo, 'later')
  expect((await resume(b, ID, 'MERGING', 'DONE')).MergedCommit).toBe(merged)
  expect(gitRun(b.repo, 'rev-parse', 'main')).toBe(later) // not merged twice
}, slow)

test('a task whose worktree has vanished waits for the user', async () => {
  const b = newBench()
  const c = new AbortController()
  b.on('evaluator', () => {
    c.abort()
    throw new Error('killed')
  })
  const {ID} = await b.runner.start(c.signal, 'repo', '加限流')
  const task = await b.settle(ID, 'ASSESSING')
  gitRun(b.repo, 'worktree', 'remove', '--force', task.Worktree)
  await b.runner.resume(never)
  await b.settle(ID, 'NEEDS_YOU')
  await b.decide(ID, 'retry', '', 'NEEDS_YOU')
  expect(b.calls('evaluator')).toBe(1)
  expect((await b.decide(ID, 'cancel', '', 'CANCELLED')).Reason).toContain('worktree remove')
}, slow)

test('only so many sessions write at once', async () => {
  const b = newBench()
  const ids: number[] = []
  for (let i = 0; i < 3; i++) ids.push((await b.start('AWAITING_APPROVAL')).ID)
  let busy = 0
  let most = 0
  b.on('worker', async req => {
    most = Math.max(most, ++busy)
    for (let i = 0; i < 40 && busy <= 2; i++) await Bun.sleep(25) // gives a third writer time to show up
    const res = b.answer(req)
    busy--
    return res
  })
  for (const id of ids) await b.send(id, 'approve')
  for (const id of ids) await b.settle(id, 'AWAITING_MERGE')
  expect(most).toBe(2)
}, slow)

test('a new base goes into the task branch', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  put(b.repo, 'pkg/x.go', 'base\n')
  const base = commitAll(b.repo, 'base')
  let task = await b.decide(ID, 'merge', '', 'AWAITING_MERGE')
  expect(task.Reason).toContain('pkg/x.go')
  expect(task.Rework).toBe(0)
  b.on('worker', req => {
    if (b.calls('worker') === 2) gitRun(req.dir, 'reset', '-q', '--hard') // throws the merge away, which must be noticed
    return b.answer(req)
  })
  task = await b.decide(ID, 'update_base', '', 'AWAITING_MERGE')
  expect(task).toMatchObject({BaseCommit: base, Rework: 1, Version: 1})
  expect(b.calls('worker')).toBe(3)
  gitRun(task.Worktree, 'merge-base', '--is-ancestor', base, 'HEAD')
  for (const role of ['worker', 'reviewer']) expect(b.asked(role).at(-1)!.prompt).toContain('<conflicts>\npkg/x.go\n')
  put(b.repo, 'c.txt', 'more\n') // no conflict, so no worker and no rework
  commitAll(b.repo, 'more')
  task = await b.decide(ID, 'update_base', '', 'AWAITING_MERGE')
  expect([task.Rework, b.calls('worker'), b.calls('reviewer')]).toEqual([1, 3, 3])
  await b.decide(ID, 'merge', '', 'DONE')
}, slow)

test('a file that the base has deleted is a conflict', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  gitRun(b.repo, 'rm', '-q', 'pkg/x.go')
  const base = commitAll(b.repo, 'delete')
  const task = await b.decide(ID, 'update_base', '', 'AWAITING_MERGE')
  for (const role of ['worker', 'reviewer']) {
    expect(b.calls(role)).toBe(2)
    expect(b.asked(role).at(-1)!.prompt).toContain('<conflicts>\npkg/x.go\n')
  }
  expect(task).toMatchObject({Rework: 1, BaseCommit: base})
  await b.decide(ID, 'merge', '', 'DONE')
  expect(b.base('pkg/x.go')).toBe('x limit 2')
}, slow)
