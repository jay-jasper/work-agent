import {expect, onTestFinished, test} from 'bun:test'
import {dirname, join} from 'node:path'
import {emptyProject} from '../../src/config.ts'
import {Asked} from '../../src/flow/api.ts'
import {checkCI, ciRoutes, fixOf} from '../../src/flow/ci.ts'
import {github} from '../../src/flow/github.ts'
import {gitlabBase} from '../../src/flow/code.ts'
import {actions} from '../../src/flow/decide.ts'
import {inbox} from '../../src/flow/inbox.ts'
import {push} from '../../src/flow/push.ts'
import {newTask as task, newVersion, type Task} from '../../src/flow/types.ts'
import {contains} from './bench.ts'
import {fakeEngine} from './fake.ts'
import {commitTask, gitRun, never, newRepo, newTask, put, readFile, tempDir} from './git.ts'
import {deskDaemon} from './office.ts'
import {captureLog} from './rig.ts'

/** A daemon with a task that was pushed as the merge request MR. */
async function pushed(MR: string, origin: string) {
  captureLog()
  const repo = newRepo()
  gitRun(repo, 'remote', 'add', 'origin', origin)
  const {d, k, told} = deskDaemon({claude: fakeEngine(() => { throw new Error('no quota') }, 'claude')}, dirname(repo))
  const r = {repo, store: d.store}
  const {wt, branch} = await newTask(r.repo, 50)
  put(wt, 'pkg/a.txt', 'a\n')
  const head = await commitTask(wt)
  const t = task({Repo: 'repo', RepoPath: r.repo, Title: '限流', Request: '加限流', BaseBranch: 'main', BaseCommit: gitRun(r.repo, 'rev-parse', 'main'),
    Branch: branch, Worktree: wt, State: 'DONE', MR, CheckedCommit: head, Version: 1})
  r.store.createTask(t)
  r.store.saveVersion(newVersion(t.ID, 1))
  const look = async () => {
    d.pipelines.again = new Date(0)
    checkCI(d, new Date())
    await d.work.wait()
  }
  const items = () => inbox(k, new Date()).Items.filter(i => i.Kind === 'ci')
  const fix = async () => {
    const made = await (ciRoutes(d)['POST /ui/tasks/{id}/fix'] as (q: Asked) => Promise<Task>)(new Asked({id: String(t.ID)}, new URLSearchParams(), {}))
    await d.runner.wait()
    return made
  }
  return {d, k, told, repo, t, head, look, items, fix}
}

test('a failed pipeline comes to the inbox, and its repair goes to the same branch', async () => {
  const pipeline = {id: 7, status: 'running', web_url: 'https://git.example/g/api/-/pipelines/7'}
  const asked: string[] = []
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: req => {
    const {pathname, search} = new URL(req.url)
    asked.push(`${req.method} ${pathname}${search}`)
    if (pathname.endsWith('/trace')) return new Response('section_start:1:x\r\x1b[31mFAIL\x1b[0m limit_test.go\n')
    if (pathname.endsWith('/jobs')) return Response.json([{id: 1, name: 'lint', allow_failure: true}, {id: 2, name: 'test', allow_failure: false}])
    return Response.json({iid: 3, state: 'opened', head_pipeline: pipeline})
  }})
  const before = {of: gitlabBase.of, token: process.env.GITLAB_TOKEN, host: process.env.GITLAB_HOST}
  gitlabBase.of = () => `http://127.0.0.1:${server.port}`
  Object.assign(process.env, {GITLAB_TOKEN: 't', GITLAB_HOST: 'git.example'})
  onTestFinished(() => {
    gitlabBase.of = before.of
    for (const [k, v] of [['GITLAB_TOKEN', before.token], ['GITLAB_HOST', before.host]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v
    void server.stop(true)
  })
  const {d, repo, told, t, head, look, items, fix} = await pushed('https://git.example/g/api/-/merge_requests/3', 'git@git.example:g/api.git')
  await look()
  expect([items(), d.pipelines.last.get(t.ID)?.State]).toEqual([[], 'running'])
  await expect(fix()).rejects.toThrow('不是失败的')
  pipeline.status = 'failed'
  await look()
  await look()
  const [item, ...more] = items()
  expect([item?.Title, more.length, told]).toEqual(['CI 没过：限流', 0, [`任务 #${t.ID} 的 CI 没过`]])
  contains(item!.Body, '没过的：test', 'FAIL limit_test.go')
  expect(item!.Body).not.toMatch(/lint|\x1b|section_/)

  const made = await fix()
  expect([made.BaseBranch, made.BaseCommit, fixOf(d, made.ID)]).toEqual([t.Branch, head, t.ID])
  contains(made.Request, 'CI 没过', '加限流')
  contains(readFile(d.runner.attached(made.ID)[0]!), 'FAIL limit_test.go')
  expect(items()).toEqual([])
  await expect(fix()).rejects.toThrow('已经在修了')
  expect(asked.every(a => a.startsWith('GET '))).toBe(true)

  // It is pushed behind what is there.
  const remote = join(tempDir(), 'remote.git')
  gitRun(repo, 'init', '-q', '--bare', remote)
  gitRun(repo, 'remote', 'set-url', 'origin', remote)
  gitRun(repo, 'push', '-q', 'origin', t.Branch)
  const {wt, branch} = await newTask(repo, 60)
  gitRun(wt, 'reset', '-q', '--hard', head)
  put(wt, 'pkg/b.txt', 'b\n')
  const repair = task({Repo: 'repo', RepoPath: repo, BaseBranch: t.Branch, BaseCommit: head, Branch: branch, Worktree: wt, State: 'PUSHING', Version: 1})
  repair.CheckedCommit = await commitTask(wt)
  d.store.createTask(repair)
  d.store.setPref(`fix/${repair.ID}`, t.ID)
  await push(never, d.runner, repair, newVersion(repair.ID, 1), emptyProject())
  expect([repair.State, repair.MR]).toEqual(['DONE', t.MR])
  expect(gitRun(remote, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(`refs/heads/${t.Branch} ${repair.CheckedCommit}`)
  expect(actions({State: 'AWAITING_MERGE'}, newVersion(1, 1), true)).toEqual(['push_mr', 'reject', 'cancel'])
}, 60_000)

test('GitHub is asked with gh, and repairs start by themselves at most twice', async () => {
  const before = github.run
  onTestFinished(() => { github.run = before })
  let run = 1
  const calls: string[][] = []
  github.run = async (_, __, args) => {
    calls.push(args)
    if (args[1] === 'view') return 'test\tgo test\tFAIL x\n'
    const one = {attempt: 1, status: 'completed', url: 'https://github.com/o/api/actions/runs/1', workflowName: 'CI'}
    return JSON.stringify([{...one, databaseId: run, headSha: 'new', conclusion: 'failure'}, {...one, databaseId: 0, headSha: 'old', conclusion: 'success'}])
  }
  const {d, t, look, items} = await pushed('https://github.com/o/api/pull/new/agent/flow-50', 'git@github.com:o/api.git')
  d.store.setPref('cifix', true)
  const started = () => d.store.listTasks().filter(x => fixOf(d, x.ID) === t.ID)
  for (run = 1; run <= 3; run++) {
    await look()
    await d.runner.wait()
    for (const x of started()) { // the user drops it
      if (x.State === 'CANCELLED') continue
      await d.runner.decide(never, {taskID: x.ID, digest: (await d.runner.shown(x.ID)).digest, action: 'cancel'})
    }
  }
  expect(started()).toHaveLength(2)
  expect(calls[0]).toEqual(['run', 'list', '-R', 'o/api', '-b', t.Branch, '-L', '20', '--json', 'databaseId,attempt,status,conclusion,url,headSha,workflowName'])
  expect(calls[1]).toEqual(['run', 'view', '1', '-R', 'o/api', '--log-failed'])
  expect(items()).toHaveLength(3)
}, 60_000)
