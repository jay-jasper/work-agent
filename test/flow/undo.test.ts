import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {Runner} from '../../src/flow/runner.ts'
import {commitAll, gitRun, put} from './git.ts'
import {eventually, newRig, wantCode, type Rig} from './rig.ts'

setDefaultTimeout(60_000)

async function merged(r: Rig): Promise<{ID: number; link: string}> {
  const {task: {ID}, link} = await r.begin()
  await r.reach(ID, 'AWAITING_APPROVAL')
  await r.post(link, await r.form(link), 'approve')
  await r.reach(ID, 'AWAITING_MERGE')
  await r.post(link, await r.form(link), 'merge')
  await r.reach(ID, 'DONE')
  await r.rests(ID)
  return {ID, link}
}
const undone = async (r: Rig, link: string, ID: number): Promise<{State: string; Commit: string; Problem: string}> => {
  let u: {State: string; Commit: string; Problem: string} | undefined
  await eventually('it is over', async () => {
    u = JSON.parse((await r.ask(link, 'GET', `/ui/tasks/${ID}`)).body).Undo
    return u?.State !== 'running'
  })
  return u!
}

test('a merge is taken back with a new commit', async () => {
  const r = await newRig()
  const before = r.base('pkg/x.go')
  const {ID, link} = await merged(r)
  expect(r.base('pkg/x.go')).not.toBe(before)
  put(r.repo, 'later.txt', 'later\n')
  const tip = commitAll(r.repo, 'later')
  put(r.repo, 'c.txt', 'not committed\n')
  wantCode('undo', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 200)
  const u = await undone(r, link, ID)
  expect([u.State, u.Problem]).toEqual(['done', ''])
  expect([r.base('pkg/x.go'), r.base('later.txt'), gitRun(r.repo, 'rev-parse', 'main~1'), gitRun(r.repo, 'rev-parse', 'main')]).toEqual([before, 'later', tip, u.Commit])
  expect(gitRun(r.repo, 'status', '--porcelain')).toBe('M c.txt') // the user's own work stays
  wantCode('twice', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 409, '撤销过')
  expect((await r.ask(link, 'GET', '/ui/state')).body).toContain('"Undo":"done"')

  // As a daemon leaves it that dies before it has stored the end.
  r.store.setPref(`undo/${ID}`, {State: 'running', Commit: '', Problem: ''})
  wantCode('again', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 200)
  expect(await undone(r, link, ID)).toEqual(u)
  expect(gitRun(r.repo, 'rev-parse', 'main')).toBe(u.Commit)
})

test('nothing moves if the merge cannot be taken back', async () => {
  const r = await newRig()
  const {ID, link} = await merged(r)
  put(r.repo, 'pkg/x.go', 'x limit and more\n')
  const tip = commitAll(r.repo, 'more')
  await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`)
  expect(await undone(r, link, ID)).toMatchObject({State: 'failed', Problem: expect.stringContaining('同样的地方: pkg/x.go')})
  expect([gitRun(r.repo, 'rev-parse', 'main'), gitRun(r.repo, 'worktree', 'list').split('\n').length]).toEqual([tip, 1])

  // The base has lost the merge.
  gitRun(r.repo, 'reset', '-q', '--hard', 'main~2')
  wantCode('gone', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 409, '已经没有')
})

test('the tests have to pass without it', async () => {
  const r = await newRig()
  const {ID, link} = await merged(r)
  put(r.repo, 'pkg/later_test.go', 'grep -q limit pkg/x.go\n')
  const tip = commitAll(r.repo, 'needs it')
  await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`)
  expect(await undone(r, link, ID)).toMatchObject({State: 'failed', Problem: expect.stringContaining('测试没有全部通过')})
  expect(gitRun(r.repo, 'rev-parse', 'main')).toBe(tip)
})

test('the last step may still be ending, and a second click does nothing', async () => {
  const r = await newRig()
  const {ID, link} = await merged(r)
  const until = Date.now() + 300
  const real = Runner.prototype.working
  onTestFinished(() => { Runner.prototype.working = real })
  Runner.prototype.working = function (id) { return Date.now() < until || real.call(this, id) }
  wantCode('undo', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 200)
  expect(Date.now()).toBeGreaterThanOrEqual(until)
  wantCode('again', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 409, '撤销')
  expect((await undone(r, link, ID)).State).toBe('done')
  expect(gitRun(r.repo, 'log', '--format=%s', 'main').match(/Revert/g)).toHaveLength(1)
})

test('only what was merged can be taken back', async () => {
  const r = await newRig()
  const {task: {ID}, link} = await r.begin()
  await r.reach(ID, 'AWAITING_APPROVAL')
  wantCode('not merged', await r.ask(link, 'POST', `/ui/tasks/${ID}/undo`), 409, '没有合到本地')
})
