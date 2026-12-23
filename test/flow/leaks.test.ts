import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {join} from 'node:path'
import {github, pullRequest} from '../../src/flow/github.ts'
import {inLine, inPatch, leaksOf} from '../../src/flow/leaks.ts'
import type {Runner} from '../../src/flow/runner.ts'
import {Store} from '../../src/flow/store.ts'
import {newTask} from '../../src/flow/types.ts'
import {messageOf} from './bench.ts'
import {commitAll, gitRun, never, newRepo, put, tempDir} from './git.ts'
import {newRig, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

// Put together here, so that no scanner takes this file for a leak.
const long = 'q7Rk2mZx9LpT4vWc8NbY'
const github1 = `ghp_${long}${long}`
const generic = 'f9Kq2xPz7Lm4Rt8w'

test('what looks like a secret', () => {
  const yes: [string, string][] = [
    [`-----BEGIN ${'RSA PRIVATE'} KEY-----`, '私钥'], [`x = "AKIA${'ABCDEFGH12345678'}"`, 'AWS 密钥'], [`token: ${github1}`, 'GitHub token'],
    [`glpat-${long}`, 'GitLab token'], [`xoxb-${long}`, 'Slack token'], [`k=sk-ant-api03-${long}`, 'Anthropic 密钥'], [`sk-proj-${long}${long}`, 'OpenAI 密钥'],
    [`url: postgres://app:${'hunter22pass'}@db.internal/x`, '网址里的密码'], [`password: "${generic}"`, '密码或密钥'], [`API_KEY=${generic}`, '密码或密钥'],
    [`"client_secret": "${generic}",`, '密码或密钥'], [`AWS_SECRET_ACCESS_KEY=${long.slice(0, 13)}/${long.slice(0, 7)}/${long.slice(2, 20)}`, '密码或密钥'],
    [`SUPABASE_KEY=eyJ${long}.eyJ${long}.${long}`, 'JWT'], [`SENDGRID_API_KEY=SG.${long}.${long}`, 'SendGrid 密钥'], [`token=v1.${long}${long}`, '密码或密钥'],
  ]
  for (const [line, what] of yes) expect(inLine(line).map(x => x.What), line).toEqual([what])
  const no = [
    'token: services/auth2/getAccessTokenV2', 'secret = config.credentials.apiSecret2.value',
    'password: string', 'const token = await getToken(user1)', 'password = "changeme12345"', 'api_key: ${{ secrets.API_KEY_2 }}', 'token := os.Getenv("TOKEN_V2")',
    'secret: process.env.SECRET2_NAME', 'postgres://user:password@localhost', 'postgres://user:${PASS1234}@db', 'password: "your-password-here1"',
    'token: "aaaaaaaaaaaaaaa1"', 'tokenizer = "bert-base-uncased-2"', 'sha256-q7Rk2mZx9LpT4vWc8NbY', 'import token1 from "./lib/token2.ts"',
  ]
  for (const line of no) expect(inLine(line), line).toEqual([])
})

test('only what a patch adds, with its place', () => {
  const patch = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -3 +3,2 @@ some
-password: "${generic}"
+fine
+password: "${generic}"
@@ -9,0 +12 @@
+++ token: ${github1}
diff --git a/deploy/.env b/deploy/.env
new file mode 100644
--- /dev/null
+++ b/deploy/.env
@@ -0,0 +1 @@
+A=1
diff --git a/.env.example b/.env.example
--- /dev/null
+++ b/.env.example
@@ -0,0 +1 @@
+A=1
`
  const found = inPatch(patch)
  expect(found.map(f => [f.File, f.Line, f.What])).toEqual([['a.txt', 4, '密码或密钥'], ['a.txt', 12, 'GitHub token'], ['deploy/.env', 1, '一般用来放密码的文件']])
  expect(JSON.stringify(found)).not.toContain(generic)
})

test('to say that one is no secret is about that one only', () => {
  const pem = (body: string) => `diff --git a/k.txt b/k.txt\n--- /dev/null\n+++ b/k.txt\n@@ -0,0 +1,3 @@\n+-----BEGIN ${'RSA PRIVATE'} KEY-----\n+${body}\n+x\n`
  const env = (blob: string) => `diff --git a/.env b/.env\nnew file mode 100644\nindex 0000000..${blob}\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+A=1\n`
  const ids = [pem('one'), pem('two'), env('aaaaaaa'), env('bbbbbbb'), pem('one')].map(p => inPatch(p)[0]!.ID)
  expect(new Set(ids).size).toBe(4)
  expect(inPatch(`diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1 @@\n+${'a '.repeat(4000)}token: ${github1}${' b'.repeat(4000)}\n`)).toHaveLength(1)
  expect(inPatch(`diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1 @@\n+http://u:${'k3y'}xyz@h\n`)[0]!.Shown).toBe('k…（共 6 个字符）')
})

test('what git does not show by itself', async () => {
  const repo = newRepo()
  const r = {store: new Store(join(tempDir(), 'flow.db'))} as unknown as Runner
  put(repo, '.gitattributes', '*.json -diff\n')
  const base = commitAll(repo, 'attributes')
  gitRun(repo, 'checkout', '-q', '-b', 'work')
  put(repo, 'c.json', `{"a": "${github1}"}\n`, 'cert.p12', '\0\x01\0binary', 'a.txt', 'mine\n')
  commitAll(repo, 'work')
  const t = {...newTask(), RepoPath: repo, BaseCommit: base}
  const found = async (remote = '', from = base) => (await leaksOf(r, {...t, BaseCommit: from}, gitRun(repo, 'rev-parse', 'work'), remote)).map(l => `${l.File} ${l.What}${l.Past ? ' past' : ''}`).sort()
  expect(await found()).toEqual(['c.json GitHub token', 'cert.p12 一般用来放密码的文件'])

  // While a conflict was solved, and taken out by the next commit.
  const from = gitRun(repo, 'rev-parse', 'work')
  gitRun(repo, 'checkout', '-q', 'main')
  put(repo, 'a.txt', 'theirs\n')
  const theirs = commitAll(repo, 'theirs')
  gitRun(repo, 'checkout', '-q', 'work')
  expect(() => gitRun(repo, 'merge', '-q', 'main')).toThrow()
  put(repo, 'a.txt', `mine\npassword = "${generic}"\n`)
  commitAll(repo, 'merged')
  put(repo, 'a.txt', 'mine\n')
  commitAll(repo, 'out')
  expect(await found('', from)).toEqual(['a.txt 密码或密钥 past'])

  // A push also sends what the user has not pushed, but not again what is there.
  gitRun(repo, 'update-ref', 'refs/remotes/origin/main', theirs)
  expect(await found('origin', gitRun(repo, 'rev-parse', 'work'))).toEqual(['a.txt 密码或密钥 past', 'c.json GitHub token past', 'cert.p12 一般用来放密码的文件 past'])
  gitRun(repo, 'update-ref', 'refs/remotes/origin/work', gitRun(repo, 'rev-parse', 'work'))
  expect(await found('origin', gitRun(repo, 'rev-parse', 'work'))).toEqual([])
})

test('a secret keeps a task from being merged until the user says that it is none', async () => {
  const r = await newRig()
  r.on('worker', req => {
    const said = r.answer(req)
    put(req.dir, 'pkg/x.go', `x limit\nvar password = "${generic}"\n`)
    return said
  })
  const {task: {ID}, link} = await r.begin()
  await r.reach(ID, 'AWAITING_APPROVAL')
  await r.post(link, await r.form(link), 'approve')
  await r.reach(ID, 'AWAITING_MERGE')
  const before = gitRun(r.repo, 'rev-parse', 'main')
  const merge = async () => {
    wantCode('merge', await r.post(link, await r.form(link), 'merge'), 200)
    await r.rests(ID)
    return r.task(ID)
  }
  const stopped = await merge()
  expect([stopped.State, gitRun(r.repo, 'rev-parse', 'main')]).toEqual(['AWAITING_MERGE', before])
  expect(stopped.Reason).toContain('pkg/x.go:2 密码或密钥 f9Kq…')
  expect(stopped.Reason).not.toContain(generic)

  const {Leaks} = JSON.parse((await r.get(link)).body)
  expect(Leaks).toHaveLength(1)
  wantCode('another one', await r.ask(link, 'POST', `/ui/tasks/${ID}/notsecret`, {IDs: ['x']}), 409)
  wantCode('none', await r.ask(link, 'POST', `/ui/tasks/${ID}/notsecret`, {IDs: [Leaks[0].ID]}), 200)
  expect((await merge()).State).toBe('DONE')
  expect(r.base('pkg/x.go')).toContain(generic)
})

test('a secret that a later commit took out again', async () => {
  const r = await newRig()
  const {task: {ID}, link} = await r.begin()
  await r.reach(ID, 'AWAITING_APPROVAL')
  await r.post(link, await r.form(link), 'approve')
  const t = await r.reach(ID, 'AWAITING_MERGE')
  const text = r.base('pkg/x.go')
  put(t.Worktree, 'pkg/x.go', `x limit\ntoken: ${github1}\n`)
  commitAll(t.Worktree, 'in')
  put(t.Worktree, 'pkg/x.go', `${text}\nlimit\n`)
  const head = commitAll(t.Worktree, 'out')
  r.store.save({...t, CheckedCommit: head, StepCommit: head})
  await r.post(link, await r.form(link), 'merge')
  await r.rests(ID)
  expect(r.task(ID)).toMatchObject({State: 'AWAITING_MERGE', Reason: expect.stringContaining('前面的提交里还有')})
})

test('a pull request', async () => {
  const before = github.run
  onTestFinished(() => { github.run = before })
  let args: string[] = []
  const q = {path: 'o/api', branch: 'flow/3', base: 'main', title: '--限流'}
  github.run = async (_, __, given) => { args = given; return 'https://github.com/o/api/pull/7\n' }
  expect(await pullRequest(never, '/', q)).toBe('https://github.com/o/api/pull/7')
  expect(args).toEqual(['pr', 'create', '-R', 'o/api', '--head=flow/3', '--base=main', '--title=--限流', '--body='])
  github.run = async () => { throw new Error('gh pr create: exit status 1 a pull request for branch "flow/3" into branch "main" already exists:\nhttps://github.com/o/api/pull/5') }
  expect(await pullRequest(never, '/', q)).toBe('https://github.com/o/api/pull/5')
  github.run = async () => { throw new Error('gh pr create: not logged in') }
  expect(await messageOf(pullRequest(never, '/', q))).toContain('not logged in')
})
