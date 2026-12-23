import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {join} from 'node:path'
import {emptyProject} from '../../src/config.ts'
import {codeOf, gitlabOf, gitlabToken, type CodeRepo} from '../../src/flow/code.ts'
import {contains} from './bench.ts'
import {commitAll, gitRun, newRepo, put, tempDir} from './git.ts'
import {newRig, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

test('the repositories with their branches', async () => {
  const r = await newRig()
  gitRun(r.repo, 'branch', 'agent/flow-3')
  gitRun(r.repo, 'remote', 'add', 'origin', 'https://git.example/group/api.git')
  put(r.repo, 'new.txt', 'x')
  await r.c.open()
  const link = await r.page()
  const repos = JSON.parse(wantCode('code', await r.ask(link, 'GET', '/ui/code'), 200).body) as CodeRepo[]
  expect(repos).toMatchObject([
    {Name: 'repo', Branch: 'main', Base: 'main', Host: 'git.example', Token: false, DirtyCount: 1, Dirty: ['new.txt'], Problem: ''},
  ])
  const branches = repos[0]!.Branches
  expect(branches.find(b => b.Current)?.Name).toBe('main')
  expect(new Date(branches.find(b => b.Task === 3)!.At).getFullYear()).toBeGreaterThan(2000)
  contains(wantCode('merge requests without a token', await r.ask(link, 'GET', '/ui/code/mrs?repo=repo'), 400).body, 'token')
  gitRun(r.repo, 'remote', 'set-url', 'origin', 'git@github.com:group/api.git')
  wantCode('not GitLab', await r.ask(link, 'GET', '/ui/code/mrs?repo=repo'), 400, '不是 GitLab')
  wantCode('no such repository', await r.ask(link, 'GET', '/ui/code/mrs?repo=nope'), 400)
})

test('how a branch stands to its upstream, and where it is checked out', async () => {
  const repo = newRepo()
  const remote = join(tempDir(), 'r.git')
  gitRun(repo, 'init', '-q', '--bare', remote)
  gitRun(repo, 'remote', 'add', 'origin', remote)
  put(repo, 'a.txt', '2')
  commitAll(repo, 'theirs')
  gitRun(repo, 'push', '-q', 'origin', 'main:gone')
  gitRun(repo, 'push', '-q', '-u', 'origin', 'main')
  gitRun(repo, 'reset', '-q', '--hard', 'HEAD^')
  put(repo, 'b.txt', '2')
  commitAll(repo, 'ours')
  const linked = join(tempDir(), 'linked')
  gitRun(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
  gitRun(repo, 'branch', '-q', '--track', 'left', 'origin/gone')
  gitRun(repo, 'update-ref', '-d', 'refs/remotes/origin/gone')
  for (let i = 0; i < 60; i++) put(repo, `n${i}.txt`, 'x')
  const r = await codeOf(repo)
  const of = (name: string) => r.Branches.find(b => b.Name === name)
  expect(of('main')).toMatchObject({Upstream: 'origin/main', Subject: 'ours', Ahead: 1, Behind: 1, Gone: false, Current: true, Worktree: '', Task: 0})
  expect(of('side')).toMatchObject({Upstream: '', Ahead: 0, Behind: 0, Current: false, Worktree: linked})
  expect(of('left')).toMatchObject({Gone: true, Ahead: 0, Behind: 0})
  expect([r.DirtyCount, r.Dirty.length]).toEqual([60, 50])
  expect(await codeOf(remote)).toMatchObject({DirtyCount: 0, Problem: ''}) // bare
  expect((await codeOf(tempDir())).Problem).toContain('git for-each-ref')
})

test('the server of a remote', async () => {
  const repo = newRepo()
  const at = (remote = '') => gitlabOf(repo, {...emptyProject(), remote})
  expect(await at()).toBeUndefined()
  gitRun(repo, 'remote', 'add', 'origin', 'work:api.git')
  gitRun(repo, 'config', 'url.https://git.example/group/.insteadOf', 'work:')
  expect(await at()).toEqual({host: 'git.example', path: 'group/api'})
  gitRun(repo, 'remote', 'add', 'other', 'git@git.other:group/api.git')
  expect(await at('other')).toEqual({host: 'git.other', path: 'group/api'})
})

test('the GitLab token stays with its host', async () => {
  const before = {GITLAB_HOST: process.env.GITLAB_HOST, GITLAB_TOKEN: process.env.GITLAB_TOKEN}
  onTestFinished(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  Object.assign(process.env, {GITLAB_HOST: 'https://other.example/', GITLAB_TOKEN: 'secret'})
  expect(await gitlabToken('git.example')).toBe('')
  expect(await gitlabToken('other.example')).toBe('secret')
})
