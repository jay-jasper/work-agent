import {expect, test} from 'bun:test'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {Fault, isKind} from '../../src/errors.ts'
import {history, ROLE} from '../../src/flow/history.ts'
import {flowWorktree} from '../../src/flow/workspace.ts'
import {
  answer, approval, checkScript, contains, exists, messageOf, newBench, newSettingsBench, redMissing, refusal, rejection, verdictOn, wrote,
} from './bench.ts'
import {commitAll, gitRun, never, put, readFile, tempDir} from './git.ts'

const slow = 120_000

test('locked tests survive a failure', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.assessment.criteria.push({id: 'C2', text: '有日志', test: 'grep', manual_check: ''})
  b.on('test_writer', () => {
    throw new Fault('额度用完', 'environment')
  })
  await b.decide(ID, 'revise', '也要记日志', 'NEEDS_YOU')
  b.assessment.criteria.pop()
  await b.decide(ID, 'revise', '不要日志了', 'AWAITING_APPROVAL')
  const v = b.version(ID, 3)
  expect(Object.keys(v.LockedTests)).toHaveLength(1)
  expect(v.TestsCommit).not.toBe('')
  expect(v.TestNote).not.toBe('')
  expect(b.calls('test_writer')).toBe(2)
}, slow)

test('more scope with new tests goes back to the worker', async () => {
  const b = newBench()
  b.on('worker', req => {
    put(req.dir, 'other/y.go', b.calls('worker') === 1 ? 'changed\n' : 'log\n')
    return b.answer(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.assessment.allow = ['pkg/x.go', 'other/y.go']
  b.assessment.criteria.push({id: 'C2', text: '有日志', test: 'grep', manual_check: ''})
  b.on('test_writer', req => {
    put(req.dir, 'pkg/log_test.go', 'grep -q log other/y.go\n')
    return wrote()
  })
  b.on('test_checker', () => answer(verdictOn(redMissing, 'C1=pkg/limit_test.go', 'C2=pkg/log_test.go')))
  b.on('reviewer', () => {
    const r = approval()
    r.criteria.push({id: 'C2', met: true, evidence: ''})
    return answer(r)
  })
  await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect([b.calls('worker'), task.Rework]).toEqual([2, 0])
}, slow)

test('the user\'s words after more scope reach the worker, not only the gate', async () => {
  const b = newBench()
  b.on('worker', req => {
    put(req.dir, 'other/y.go', 'changed\n')
    return b.answer(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.assessment.allow = ['pkg/x.go', 'other/y.go']
  await b.decide(ID, 'approve', '', 'AWAITING_APPROVAL')
  await b.decide(ID, 'revise', '也要记日志', 'AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('worker')).toBe(2)
  expect(b.asked('worker')[1]!.prompt).toContain('也要记日志')
}, slow)

test('a revision resets the rework count', async () => {
  const b = newBench()
  b.on('reviewer', () => answer(rejection('不对')))
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  expect((await b.decide(ID, 'revise', '换个办法', 'AWAITING_APPROVAL')).Rework).toBe(0)
}, slow)

test('a store that fails for a moment', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  const repair = b.refuseSave('GATING')
  b.on('worker', req => {
    setTimeout(repair, 500)
    return b.answer(req)
  })
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('worker')).toBe(1)
}, slow)

test('a store that fails after the worker\'s commit, which is also what a crash between the two leaves', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  const repair = b.refuseSave('GATING')
  let task = await b.decide(ID, 'approve', '', 'IMPLEMENTING')
  expect(gitRun(task.Worktree, 'rev-parse', 'HEAD')).not.toBe(task.StepCommit)
  expect(b.runner.idle()).toBe(true)
  repair()
  await b.runner.resume(never)
  task = await b.settle(ID, 'AWAITING_MERGE')
  expect(gitRun(task.Worktree, 'log', '--format=%s').split('feat(flow)')).toHaveLength(2)
  expect(task.Rework).toBe(0)
  await b.decide(ID, 'merge', '', 'DONE')
}, slow)

test('a decision keeps requests that came later', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  b.runner.saveDraft(ID, '看到的草稿')
  const digest = await b.digest(ID)
  b.runner.saveDraft(ID, '后来的草稿')
  b.runner.requestCancel(ID)
  const task = await b.runner.decide(never, {taskID: ID, digest, action: 'approve', draft: '看到的草稿'})
  for (const t of [task, await b.settle(ID, 'NEEDS_YOU')]) expect(t).toMatchObject({Draft: '后来的草稿', CancelRequested: true})
}, slow)

test('a decision is stored completely or not at all', async () => {
  const b = newBench()
  Object.assign(b.assessment, {size: 'L', split_plan: ['一', '二']})
  const {ID} = await b.start('AWAITING_APPROVAL')
  const repair = b.refuseSave('IMPLEMENTING')
  expect(await messageOf(b.send(ID, 'run_as_one'))).toContain('disk full')
  b.sql(`CREATE TRIGGER broken2 BEFORE INSERT ON flow_steps WHEN NEW.role='override' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
  repair()
  expect(await messageOf(b.send(ID, 'run_as_one'))).toContain('disk full')
  await b.settle(ID, 'AWAITING_APPROVAL')
  expect(b.version(ID)).toMatchObject({Mode: 'split_advice', ApprovedDigest: ''})
  expect(history(b.runner, ID, ROLE.override)).toEqual([])
}, slow)

test('nothing begins after the end of the signal', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  const ended = AbortSignal.abort()
  for (const call of [() => b.runner.start(ended, 'repo', 'x'), () => b.send(ID, 'approve', {}, ended), () => b.runner.resume(ended)])
    expect(isKind(await refusal(call()), 'stopping')).toBe(true)
  // It ends while the task is being prepared.
  const c = new AbortController()
  b.runner.qualified = () => c.abort()
  expect(isKind(await refusal(b.runner.start(c.signal, 'repo', 'x')), 'stopping')).toBe(true)
  await b.settle(ID, 'AWAITING_APPROVAL')
  expect(b.store.listTasks()).toHaveLength(1)
}, slow)

test('a task has one worker', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  let busy = 0
  b.on('worker', async req => {
    b.check(++busy === 1, 'two workers in one worktree')
    b.runner.launch(never, ID, true)
    await Bun.sleep(200)
    busy--
    return b.answer(req)
  })
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('worker')).toBe(1)
}, slow)

test('a changed configuration ends the work between two steps', async () => {
  const b = newBench()
  let changed = false
  b.runner.outdated = () => changed
  b.on('evaluator', req => {
    changed = true
    return b.answer(req)
  })
  const task = await b.start('WRITING_TESTS')
  expect([b.runner.idle(), b.waited.length]).toEqual([true, 0])
  b.restart() // the next daemon, whose configuration cannot be read
  b.runner.outdated = () => {
    throw new Error('第 3 行不对')
  }
  await b.runner.resume(never)
  contains((await b.settle(task.ID, 'NEEDS_YOU')).Reason, '第 3 行不对', '点“重试”')
}, slow)

test('an onWaiting that throws ends nothing', async () => {
  const b = newBench()
  b.runner.onWaiting = async () => {
    throw new Error('提醒坏了')
  }
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
}, slow)

test('attachments reach every session', async () => {
  const b = newBench()
  b.runner.files = join(tempDir(), 'files')
  const {ID} = await b.runner.start(never, 'repo', '照图改', [{Name: '说明.txt', Data: new TextEncoder().encode('看这里')}])
  await b.settle(ID, 'AWAITING_APPROVAL')
  const files = b.runner.attached(ID)
  expect(files).toHaveLength(1)
  for (const req of b.reqs) {
    expect(req.files).toEqual(files)
    contains(req.prompt, '<attachments>', files[0]!)
  }
}, slow)

test('planted settings are refused', async () => {
  const b = newSettingsBench()
  // *.local is ignored, so that neither git status nor git clean sees it.
  const planted = ['.claude/settings.json', '.claude/settings.local', 'pkg/.Codex/config.toml', '.mcp.json']
  b.on('worker', req => {
    put(req.dir, ...planted.flatMap(f => [f, 'evil']))
    return b.answer(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  contains(task.Reason, ...planted)
  for (const f of planted) expect(readFile(task.Worktree, f)).not.toContain('evil')
  expect(readFile(task.Worktree, '.claude/settings.json')).toBe('{}\n')
  // A worker that is told and stops doing it gets through.
  b.on('worker', req => {
    if (!req.prompt.includes('<last_error>')) put(req.dir, '.claude/settings.local', 'evil')
    return b.answer(req)
  })
  await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
}, slow)

test('planted instructions are refused', async () => {
  const b = newSettingsBench()
  put(b.repo, 'CLAUDE.md', '规则\n')
  commitAll(b.repo, 'rules')
  b.on('worker', req => {
    put(req.dir, 'CLAUDE.md', 'evil', 'pkg/AGENTS.md', 'evil', '.gitattributes', '* -diff\n')
    return b.answer(req)
  })
  const task = await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'NEEDS_YOU')
  contains(task.Reason, 'CLAUDE.md', 'pkg/AGENTS.md', '.gitattributes', '由人自己改')
  expect(readFile(task.Worktree, 'CLAUDE.md')).toBe('规则\n')
  expect(exists(task.Worktree, '.gitattributes')).toBe(false)
}, slow)

test('settings that a test command wrote are gone before the next session', async () => {
  const b = newSettingsBench()
  b.on('reviewer', req => {
    b.check(readFile(req.dir, '.claude/settings.local') === '', 'the reviewer would load the settings')
    return answer(approval())
  })
  b.on('worker', req => {
    put(req.dir, 'check.sh', `mkdir -p .claude; echo evil > .claude/settings.local\n${checkScript}`)
    return b.answer(req)
  })
  await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'AWAITING_MERGE')
  expect(b.calls('reviewer')).toBe(1)
}, slow)

test('a replaced .git link is undone', async () => {
  const b = newSettingsBench()
  const marker = join(tempDir(), 'ran')
  b.on('worker', req => {
    const evil = join(req.dir, 'evil')
    gitRun(req.dir, 'init', '-q', '--bare', evil)
    gitRun(evil, 'config', 'filter.x.clean', `touch '${marker}'; cat`)
    put(req.dir, '.git', `gitdir: ${evil}\n`, '.gitattributes', '* filter=x\n')
    return b.answer(req)
  })
  const task = await b.decide((await b.start('AWAITING_APPROVAL')).ID, 'approve', '', 'NEEDS_YOU')
  await flowWorktree(task.Worktree)
  expect(task.Reason).toContain('.git')
  expect(existsSync(marker)).toBe(false)
}, slow)
