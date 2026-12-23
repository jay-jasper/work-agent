import {expect, setDefaultTimeout, test} from 'bun:test'
import {chmodSync} from 'node:fs'
import {join} from 'node:path'
import {configOf, emptyProject} from '../../src/config.ts'
import {isKind} from '../../src/errors.ts'
import {gitRemote, mergeRequestURL, push, pushBranch, pushTimeout} from '../../src/flow/push.ts'
import {Runner} from '../../src/flow/runner.ts'
import {Store} from '../../src/flow/store.ts'
import {newTask as task, newVersion} from '../../src/flow/types.ts'
import {commitTask, gitRun, never, newRepo, newTask, put, readFile, tempDir, place} from './git.ts'

setDefaultTimeout(30_000)

test('push asks for a merge request', async () => {
  const repo = newRepo()
  const base = gitRun(repo, 'rev-parse', 'main')
  const remote = join(tempDir(), 'remote.git')
  gitRun(repo, 'init', '-q', '--bare', remote)
  gitRun(repo, 'remote', 'add', 'origin', remote)
  const hook = (script: string) => {
    put(remote, 'hooks/pre-receive', `#!/bin/sh\n${script}`)
    chmodSync(join(remote, 'hooks/pre-receive'), 0o700)
  }
  const r = new Runner(new Store(join(tempDir(), 'flow.db')), {}, configOf({}))
  r.cfg.dispatcher.repos = [place(repo)]
  const start = async (id: number) => {
    const {wt, branch} = await newTask(repo, id)
    put(wt, 'a.txt', `${id}\n`)
    const t = task({Repo: 'repo', RepoPath: repo, Title: 'x', BaseBranch: 'main', BaseCommit: base, Branch: branch, Worktree: wt,
      State: 'PUSHING', Version: 1})
    t.CheckedCommit = await commitTask(wt)
    r.store.createTask(t)
    const v = newVersion(t.ID, 1)
    v.Assessment.title = '限流\n 功能'
    r.store.saveVersion(v)
    return {t, v}
  }
  const {t, v} = await start(1)

  hook('echo nope >&2; exit 1\n')
  await push(never, r, t, v, emptyProject())
  expect([t.State, t.Reason]).toEqual(['AWAITING_MERGE', expect.stringMatching(/没有推上去[^]*nope/)])
  expect(r.store.listSteps(t.ID).at(-1)).toMatchObject({Role: 'push', Output: expect.stringContaining('nope'),
    Error: expect.stringContaining('git push')})

  // A server without push options gets the branch, and the user has to make the request.
  hook("echo 'To create a merge request visit: https://git.example/x/-/merge_requests/new?a=1' >&2\n")
  t.Reason = ''
  await push(never, r, t, v, emptyProject())
  expect([t.State, t.MR, t.MergedCommit]).toEqual(['DONE', 'https://git.example/x/-/merge_requests/new?a=1', ''])
  expect(t.Reason).toContain('自己建')
  expect([gitRun(remote, 'rev-parse', t.Branch), gitRun(repo, 'rev-parse', 'main')]).toEqual([t.CheckedCommit, base])
  expect(r.store.getOutcome(t.ID).TaskID).toBe(t.ID)

  gitRun(remote, 'config', 'receive.advertisePushOptions', 'true')
  hook(`echo "$GIT_PUSH_OPTION_0 $GIT_PUSH_OPTION_1 $GIT_PUSH_OPTION_2" > options
echo 'View merge request: https://git.example/x/-/merge_requests/7' >&2
`)
  const second = await start(2)
  await push(never, r, second.t, second.v, {...emptyProject(), mr_target: 'release'})
  expect([second.t.State, second.t.MR, second.t.Reason]).toEqual(['DONE', 'https://git.example/x/-/merge_requests/7', ''])
  expect(readFile(remote, 'options')).toBe('merge_request.create merge_request.target=release merge_request.title=限流 功能\n')

  // A commit that nobody checked is not pushed.
  const third = await start(3)
  gitRun(third.t.Worktree, 'commit', '-q', '--allow-empty', '-m', 'late')
  await push(never, r, third.t, third.v, emptyProject())
  expect([third.t.State, gitRun(remote, 'branch', '--list', third.t.Branch)]).toEqual(['GATING', ''])

  // It never forces: what is on the remote already stays.
  const fourth = await start(4)
  gitRun(remote, 'update-ref', `refs/heads/${fourth.t.Branch}`, second.t.CheckedCommit)
  await push(never, r, fourth.t, fourth.v, emptyProject())
  expect([fourth.t.State, gitRun(remote, 'rev-parse', fourth.t.Branch)]).toEqual(['AWAITING_MERGE', second.t.CheckedCommit])

  const stop = new AbortController()
  stop.abort()
  expect(isKind(await push(stop.signal, r, fourth.t, fourth.v, emptyProject()).catch(e => e), 'cancelled')).toBe(true)
})

test('the merge request is found in the answer', () => {
  const [made, page] = ['https://git.example/x/-/merge_requests/7', 'https://git.example/x/-/merge_requests/new?a=1']
  expect(mergeRequestURL(`remote: ${page} \nremote: ${made}\n`, true)).toEqual({url: made, made: true})
  expect(mergeRequestURL(`remote: ${made}\n`, false)).toEqual({url: made, made: false})
  expect(mergeRequestURL(`remote: ${page}\n`, true)).toEqual({url: page, made: false})
  expect(mergeRequestURL('ok\n', true)).toEqual({url: '', made: false})
})

test('a remote is no option, and one that hangs is left', async () => {
  const repo = newRepo()
  await expect(pushBranch(never, repo, '--exec=x', 'HEAD', 'b', [])).rejects.toThrow('远端名称不对')
  const before = pushTimeout.ms
  pushTimeout.ms = 2000 // time enough to start git and to print
  try {
    const e = await gitRemote(never, repo, '-c', 'alias.hang=!echo here; sleep 60', 'hang').catch(x => x)
    expect([e.message.includes('没有结束'), e.out, isKind(e, 'timeout')]).toEqual([true, 'here\n', true])
  } finally {
    pushTimeout.ms = before
  }
})
