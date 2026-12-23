import {expect, setDefaultTimeout, test} from 'bun:test'
import {createServer} from 'node:http'
import type {AddressInfo} from 'node:net'
import {existsSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {configOf, projectOf} from '../../src/config.ts'
import {isKind, text} from '../../src/errors.ts'
import {apiVersion, confirmWord, problem, type Pong} from '../../src/flow/api.ts'
import {applyChoices, choicesPath, readChoices, writeChoices, type RepoChoice} from '../../src/flow/choices.ts'
import {connect, ensure, ensureDaemon, lockFree, stopDaemon} from '../../src/flow/client.ts'
import {doneText, readConfigFile, readInfo, selfVersion, serveWith, waits, writePrivate, type Daemon} from '../../src/flow/daemon.ts'
import {actions} from '../../src/flow/decide.ts'
import {ROLE} from '../../src/flow/history.ts'
import {buttons} from '../../src/flow/page.ts'
import {listText, statusText} from '../../src/flow/terminal.ts'
import {Store} from '../../src/flow/store.ts'
import {newTask, newVersion} from '../../src/flow/types.ts'
import {publicRoutes, sessionRoutes} from '../../src/flow/ui.ts'
import {sleep} from '../../src/sync.ts'
import {answer, approval, checkScript, contains, exists, messageOf, refusal, workResult} from './bench.ts'
import {commitAll, never, put, readFile, tempDir} from './git.ts'
import {captureLog, eventually, formOf, newRig, send, split, wantCode, type Rig} from './rig.ts'

setDefaultTimeout(60_000)

const bearer = (r: Rig) => ({Authorization: `Bearer ${r.c.info.token}`})
const baseOf = (r: Rig): string => `http://127.0.0.1:${r.c.info.port}`
/** settings.json as the version in Go writes it. */
const byGo = '{"Root":"/ws","Engines":{"reviewer":"claude","worker":"codex"},"Writers":3,"StepMinutes":30,"Repos":{' +
  '"bare":{"Base":"","MRTarget":"","Aliases":null,"Tests":null,"Engines":null,"Writes":null,"TestSeconds":0,"Rules":null,"Confirmed":false},' +
  '"web-shop":{"Base":"main","MRTarget":"dev","Aliases":["商城"],"Tests":["make test"],"Engines":null,"Writes":[],"TestSeconds":90,' +
  '"Rules":[{"Name":"钱包 \\u003cb\\u003e\\u0026","Paths":["wallet/**"],"Keywords":null,"Risk":"high"}],"Confirmed":true}},' +
  '"Sources":{"Jira":{"URL":"https://jira.example","Email":"","JQL":""},"Feishu":{"Host":"","AppID":"","Me":""},' +
  '"Telegram":{"APIID":"","Phone":""},"Calendars":[{"ID":2,"Name":"工作"}]}}'
/** The same with what only this version has. */
const byBoth = byGo.replace('"Calendars"', '"Hosts":[],"Calendars"')
const noSpawn = () => { throw new Error('no spawn') }

test('a decision counts once and for what was shown', async () => {
  const r = await newRig()
  const {task, link: first} = await r.begin()
  await r.c.requestDecision(task.ID)
  const second = await r.page()
  const {base, key, task: id} = split(first)
  expect(key).toHaveLength(43)
  expect(key).not.toBe(split(second).key)
  const f1 = await r.form(first)
  const f2 = await r.form(second)
  const login = (Key: string) => send('POST', `${base}/ui/login`, JSON.stringify({Key}))
  wantCode('link used again', await login(key), 403, '已用过')
  wantCode('wrong key', await login('x'), 403)
  wantCode('session as a key', await login(await r.session(first)), 403)
  for (const s of ['', 'x', key, r.c.info.token]) {
    const body = JSON.stringify({Action: 'approve', Digest: f1.digest, Draft: f1.draft})
    wantCode(`session ${s}`, await send('POST', `${base}/ui/tasks/${id}/decide`, body, {'X-Session': s, ...bearer(r)}), 401)
  }
  wantCode('unknown action', await r.post(first, f1, 'explode'), 400)
  wantCode('action of another state', await r.post(first, f1, 'merge'), 409, '已失效')
  expect(r.task(task.ID).State).toBe('AWAITING_APPROVAL')

  wantCode('approve', await r.post(first, f1, 'approve'), 200)
  wantCode('again', await r.post(first, f1, 'approve'), 409, '已失效')
  wantCode('second tab', await r.post(second, f2, 'approve'), 409, '已失效')
  await r.reach(task.ID, 'AWAITING_MERGE')
  const merge = await r.page()
  wantCode('old card for the new state', await r.post(merge, f2, 'merge'), 409, '已失效')

  // The content changes while the page is open.
  const fm = await r.form(merge)
  put(task.Worktree, 'pkg/late.go', 'x\n')
  commitAll(task.Worktree, 'late')
  wantCode('outdated decision', await r.post(merge, fm, 'merge'), 409, '已失效')
  expect(r.base('pkg/x.go')).toBe('x')
})

test('of several decisions at once one counts', async () => {
  const r = await newRig()
  const {link} = await r.begin()
  const f = await r.form(link)
  const all = await Promise.all([1, 2, 3, 4].map(() => r.post(link, {digest: f.digest, draft: f.draft}, 'approve')))
  expect(all.map(a => a.code).sort()).toEqual([200, 409, 409, 409])
})

test('login keys and sessions', () => {
  const s = new Store(join(tempDir(), 'flow.db'))
  try {
    const later = new Date(Date.now() + 3_600_000)
    s.addKey('login', 'good', later)
    s.addKey('session', 's', later)
    s.addKey('login', 'old', new Date(Date.now() - 1000))
    for (const [kind, key, want] of [
      ['login', 'old', false], ['login', 's', false], ['session', 'good', false], ['login', '', false], ['session', 's', true], ['session', 's',
      true],
    ] as const) expect(s.hasKey(kind, key), `${kind} ${key}`).toBe(want)
    expect([s.useKey('login', 'good'), s.useKey('login', 'good'), s.useKey('login', 's')]).toEqual([true, false, false])
  } finally {
    s.close()
  }
})

test('keys and tokens stay out of logs, answers and files', async () => {
  const r = await newRig()
  const logged = captureLog()
  const {task, link} = await r.begin()
  const keys = [split(link).key]
  // A browser that cannot be started is a problem for the log and for the agent, but the link is not theirs.
  const failed: string[] = []
  const nextFailed = async () => {
    await eventually('a page fails to open', () => failed.length > 0)
    return split(failed.shift()!).key
  }
  r.openFn = u => {
    failed.push(u)
    throw new Error(`cannot open ${u}`)
  }
  const e = await messageOf(r.c.requestDecision(task.ID))
  expect(e).toContain('cannot open')
  keys.push(await nextFailed())
  wantCode('approve', await r.post(link, await r.form(link), 'approve'), 200)
  await r.reach(task.ID, 'AWAITING_MERGE')
  keys.push(await nextFailed())
  await eventually('the failure is logged', () => logged.join('\n').includes('cannot open'))

  let seen = e
  for (const p of ['/api/ping', '/api/tasks', '/api/tasks/1', '/api/tasks/1/card', '/api/log/1']) {
    seen += wantCode(p, await send('GET', baseOf(r) + p, '', bearer(r)), 200).body
  }
  for (const p of ['/api/tasks/1/open', '/api/tasks/1/draft', '/api/tasks/1/cancel', '/api/decide']) {
    seen += (await send('POST', baseOf(r) + p, '{"id":1}', bearer(r))).body
  }
  keys.push(await nextFailed(), await r.session(link))
  seen += logged.join('\n')
  for (const name of ['flow.db', 'flow.db-wal', 'daemon.json']) seen += readFileSync(join(r.home, name), 'latin1')
  for (const k of keys) {
    expect(k).toHaveLength(43)
    expect(seen.includes(k)).toBe(false)
  }
  for (const s of [r.c.info.token, '加限流']) expect(logged.join('\n').includes(s)).toBe(false)
})

test('other sites are kept out', async () => {
  const r = await newRig()
  const {link} = await r.begin()
  const f = await r.form(link)
  const origin = split(link).base
  for (const h of [
    {Host: 'evil.example'}, {Host: '127.0.0.1.evil.example'}, {Origin: 'http://evil.example'}, {Origin: 'http://127.0.0.1:1'}, {Origin: 'null'},
    {Origin: 'null', 'Sec-Fetch-Site': 'cross-site'}, {'Sec-Fetch-Site': 'cross-site'}, {'Sec-Fetch-Site': 'same-site'},
  ] as Record<string, string>[]) wantCode(JSON.stringify(h), await r.post(link, f, 'approve', h), 403)
  for (const h of [{Host: 'evil.example'}, {Origin: 'http://evil.example'}] as Record<string, string>[]) {
    wantCode('GET', await r.get(link, h), 403)
    wantCode('page', await send('GET', `${origin}/`, '', h), 403)
    wantCode('API', await send('GET', `${origin}/api/ping`, '', {...h, ...bearer(r)}), 403)
  }
  expect((await r.get(link)).headers).toMatchObject({
    'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'",
  })
  wantCode('own page', await r.post(link, f, 'approve', {Origin: origin, 'Sec-Fetch-Site': 'same-origin'}), 200)
})

// The workstation runs only its own script files, so text from agents cannot run as one.
test('the page and its files', async () => {
  const r = await newRig()
  const page = wantCode('page', await send('GET', `${baseOf(r)}/`), 200, '<script src="/app.js">', 'href="/app.css"')
  const csp = String(page.headers['content-security-policy'])
  expect(csp).toContain("script-src 'self';")
  expect(csp).not.toContain('unsafe')
  expect(page.body).not.toMatch(/<script>| on[a-z]+=| style=/i) // the CSP blocks inline code
  const declared = new Map<string, string>() // all scripts share one scope: a second const of a name stops its whole file
  let scripts = ''
  for (const path of ['/app.js', '/desk.js', '/find.js', '/work.js', '/manage.js', '/story.js', '/app.css']) {
    const res = wantCode(path, await send('GET', baseOf(r) + path), 200)
    expect(res.headers['content-type']).toBe(path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8')
    expect(res.body).toBe(readFileSync(join(import.meta.dir, '../../src/ui', path), 'utf8'))
    if (!path.endsWith('.js')) continue
    scripts += res.body
    expect(page.body).toContain(`src="${path}"`)
    for (const m of res.body.matchAll(/^(?:const|let|function|async function) (\w+)/gm)) {
      expect(declared.get(m[1]!), m[1]).toBeUndefined()
      declared.set(m[1]!, path)
    }
  }
  wantCode('other path', await send('GET', `${baseOf(r)}/ui.go`), 404)

  const routes = Object.keys(sessionRoutes({} as Daemon))
  expect(routes.length).toBeGreaterThanOrEqual(55)
  for (const route of routes) {
    const [method = '', path = ''] = route.split(' ')
    wantCode(route, await send(method, baseOf(r) + path.replace(/\{\w+\}/g, '1'), method === 'GET' ? '' : '{}', bearer(r)), 401)
  }
  // Every path the scripts ask for has a route.
  const known = [...routes, ...Object.keys(publicRoutes({} as Daemon))].map(x => new RegExp(`^${x.split(' ')[1]!.replace(/\{\w+\}/g, '[^/]+')}$`))
  const asked = [...scripts.matchAll(/['"`](\/ui\/[^'"`?]*)/g)].map(m => m[1]!.replace(/\$\{[^}]*\}/g, '1').replace(/\/$/, '/1'))
  expect(asked.length).toBeGreaterThan(30)
  expect(asked.filter(p => !p.startsWith('/ui/1') && !known.some(k => k.test(p)))).toEqual([]) // `/ui/${kind}s/…` is one of several
})

test('every page of the workstation is answered', async () => {
  const r = await newRig()
  await r.c.open()
  const link = await r.page()
  for (const path of ['desk', 'inbox', 'search?q=x', 'messages', 'chats', 'report?date=2026-01-02', 'daily', 'notes', 'sessions', 'code', 'reviews', 'jobs',
    'templates', 'ready', 'connectors', 'connectors/slack', 'settings', 'repos', 'rules', 'stats', 'history', 'state']) {
    wantCode(path, await r.ask(link, 'GET', `/ui/${path}`), 200)
  }
})

test('the board and the finished tasks', async () => {
  const r = await newRig()
  const {task, link} = await r.begin()
  const read = async (path: string): Promise<any> => JSON.parse(wantCode(path, await r.ask(link, 'GET', path), 200).body)
  const b = await read('/ui/state')
  expect(b.Tasks).toHaveLength(1)
  expect(b.Repos).toEqual(['repo'])
  expect(b.Words.S).toBe('小')
  expect(b.Tasks[0].Track.at(-1)).toMatchObject({Kind: 'held', To: 2, End: '0001-01-01T00:00:00.000Z'})
  // While a tab asks, no more tabs are opened.
  wantCode('approve', await r.post(link, await r.form(link), 'approve'), 200)
  await r.reach(task.ID, 'AWAITING_MERGE')
  await sleep(200)
  expect(r.pages).toEqual([])
  wantCode('merge', await r.post(link, await r.form(link), 'merge'), 200)
  await r.reach(task.ID, 'DONE')
  const rows = await read('/ui/history')
  expect(rows).toHaveLength(1)
  expect(rows[0].Outcome.ActualSize).toBe('S')
  wantCode('finished task', await r.get(link), 200, '"DONE"')
  wantCode('new task', await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '再加一个'}), 200)
  wantCode('no request', await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: ' '}), 400)
})

test('a file handed over with a task comes back as it was', async () => {
  const r = await newRig()
  await r.c.open()
  const link = await r.page()
  const Files = [{Name: 'log.txt', Data: Buffer.from('日志\n<b>内容</b>').toString('base64')}]
  const {ID} = JSON.parse(wantCode('start', await r.ask(link, 'POST', '/ui/tasks', {Repo: 'repo', Request: '看附件', Files}), 200).body) as {ID: number}
  const {Attached} = JSON.parse(wantCode('task', await r.ask(link, 'GET', `/ui/tasks/${ID}`), 200).body) as {Attached: string[]}
  expect(Attached).toHaveLength(1)
  const path = `/ui/tasks/${ID}/files/`
  const got = wantCode('file', await r.ask(link, 'GET', path + encodeURIComponent(Attached[0]!)), 200)
  expect(got.body).toBe('日志\n<b>内容</b>')
  expect(got.headers).toMatchObject({'content-security-policy': "default-src 'none'", 'x-content-type-options': 'nosniff'})
  for (const bad of ['none.txt', '..%2f..%2fdaemon.json', '%zz']) expect((await r.ask(link, 'GET', path + bad)).code, bad).toBeGreaterThanOrEqual(400)
})

test('the user confirms the rules on the page', async () => {
  const r = await newRig()
  await r.stop()
  const path = r.useConfigFile(`  projects:
    Repo:
      test_commands: ["true"]  # 测试
      hard_rules:
        - {name: 钱包, paths: [wallet/], risk: high}
      hard_rules_confirmed: false # 看过再改
    other:
      hard_rules_confirmed: false
`)
  put(r.home, 'settings.json', JSON.stringify({List: [{Name: 'repo', Path: r.repo, Title: '', Out: false}]}))
  await r.serve()
  await r.c.open()
  const link = await r.page()
  const read = async (): Promise<{Name: string; Confirmed: boolean; Rules: unknown[]; Mine: RepoChoice}[]> =>
    JSON.parse(wantCode('repos', await r.ask(link, 'GET', '/ui/repos'), 200).body).Repos
  const [repo, ...others] = await read()
  expect(others).toEqual([])
  expect(repo).toMatchObject({Confirmed: false, Mine: {Tests: ['true'], Confirmed: false}})
  expect([repo!.Rules.length, repo!.Mine.Rules.length]).toEqual([1, 1])
  const before = readFile(path)
  const chosen = readFile(choicesPath(r.home))
  wantCode('unknown engine', await r.ask(link, 'POST', '/ui/settings/repo', {...repo!.Mine, Repo: 'repo', Engines: ['nope']}), 400, 'nope')
  wantCode('unknown repository', await r.ask(link, 'POST', '/ui/settings/repo', {...repo!.Mine, Repo: 'nope'}), 400, 'nope')
  expect(readFile(choicesPath(r.home))).toBe(chosen)
  wantCode('confirm', await r.ask(link, 'POST', '/ui/settings/repo', {...repo!.Mine, Repo: 'repo', Confirmed: true}), 200)
  expect(readFile(path)).toBe(before) // the user's own file
  expect(statSync(choicesPath(r.home)).mode & 0o777).toBe(0o600)
  // The session outlives the restart that puts the rules into force.
  await eventually('the new rules are used', async () => {
    try {
      return (await read())[0]!.Confirmed
    } catch {
      return false
    }
  })
  expect(r.starts).toBe(3)
})

test('the user sets how work is done', async () => {
  const r = await newRig()
  await r.stop()
  r.useConfigFile('')
  writeFileSync(choicesPath(r.home), byGo)
  await r.serve()
  await r.c.open()
  const link = await r.page()
  const good = {Root: r.cfg.dispatcher.workspace_root, Engines: {worker: 'claude'}, Writers: 3, StepMinutes: 30}
  for (const bad of [{Root: 'relative'}, {Root: join(good.Root, 'nope')}, {Writers: 0}, {Writers: 9}, {StepMinutes: 4}, {StepMinutes: 241},
    {Engines: {worker: 'nope'}}, {Engines: {cook: 'claude'}}, {Writers: 'x'}]) {
    wantCode(JSON.stringify(bad), await r.ask(link, 'POST', '/ui/settings/work', {...good, ...bad}), 400)
  }
  wantCode('good', await r.ask(link, 'POST', '/ui/settings/work', good), 200, '"Waits":false')
  await eventually('the next daemon', () => r.starts === 3)
  expect(r.current.flow).toMatchObject({max_writers: 3, step_timeout_minutes: 30})
  // Everything else is as it was, in the same form.
  const lists = (s: string): unknown => JSON.parse(s.replaceAll('null', '[]'))
  expect(lists(readFile(choicesPath(r.home)))).toEqual({...(lists(byBoth) as object), ...good})
})

test('settings.json is the same for both versions of the program', () => {
  const home = tempDir()
  writeFileSync(choicesPath(home), byGo)
  const c = configOf({dispatcher: {workspace_root: '/other', projects: {'Web-Shop': {remote: 'origin', aliases: ['old']}}}})
  applyChoices(c, home)
  expect(c.dispatcher.workspace_root).toBe('/ws')
  expect(c.flow).toMatchObject({engines: {worker: 'codex', reviewer: 'claude'}, max_writers: 3, step_timeout_minutes: 30})
  expect(projectOf(c, 'web-shop')).toMatchObject({
    base_branch: 'main', mr_target: 'dev', aliases: ['商城'], test_commands: ['make test'], allowed_engines: [], agent_commands: [],
    test_timeout_seconds: 90,
    hard_rules: [{name: '钱包 <b>&', paths: ['wallet/**'], keywords: [], risk: 'high'}], hard_rules_confirmed: true,
  })
  expect(projectOf(c, 'bare')).toMatchObject({aliases: [], hard_rules: [], hard_rules_confirmed: false})

  const again = readChoices(home)
  writeChoices(home, again)
  const said = readFile(choicesPath(home))
  expect(JSON.parse(said)).toEqual(JSON.parse(byBoth.replaceAll('null', '[]')))
  expect(said).toContain('\\u003cb\\u003e\\u0026')
  expect(readChoices(home)).toEqual(again)
  writeChoices(home, {Root: '', Engines: {}, Writers: 2, StepMinutes: 0, Repos: {}})
  expect(readFile(choicesPath(home))).toBe('{"Writers":2}') // as Go leaves out what is empty
})

test('the page gets rules with the names it reads', async () => {
  const r = await newRig()
  const rule = {name: '钱包', paths: ['wallet/**'], keywords: ['pay'], risk: 'high'}
  r.cfg.dispatcher.projects.repo!.hard_rules = [rule]
  put(r.repo, '.work-agent.yaml', JSON.stringify({hard_rules: [rule], test_commands: ['make test']}), 'wallet/a.go', 'x')
  commitAll(r.repo, 'settings')
  await r.c.open()
  const link = await r.page()
  const [repo] = JSON.parse(wantCode('repos', await r.ask(link, 'GET', '/ui/repos'), 200).body).Repos
  const want = {Name: '钱包', Paths: ['wallet/**'], Keywords: ['pay'], Risk: 'high'}
  expect([repo.Rules[0], repo.Mine.Rules, repo.File.HardRules]).toEqual([want, [want], [want]])
  // The fields that the page reads.
  expect(Object.keys(repo).sort()).toEqual(['BaseBranch', 'Configured', 'Confirmed', 'Engines', 'File', 'Lost', 'Mine', 'Name', 'Path', 'Rules', 'Tests', 'Title'])
  expect(Object.keys(repo.File).sort())
    .toEqual(['AgentCommands', 'BaseBranch', 'Confirmed', 'HardRules', 'Hash', 'MRTarget', 'Problem', 'TestCommands', 'TestTimeoutSeconds'])
  expect(Object.keys(repo.Mine).sort()).toEqual(['Aliases', 'Base', 'Confirmed', 'Engines', 'MRTarget', 'Rules', 'TestSeconds', 'Tests', 'Writes'])
  const [draft] = JSON.parse(wantCode('draft', await r.ask(link, 'POST', '/ui/repos/draft', {Repo: 'repo'}), 200).body)
  expect(draft).toMatchObject({Name: '钱包和支付', Paths: ['wallet/**'], Risk: 'high'})
  expect(Object.keys(draft).sort()).toEqual(['Keywords', 'Name', 'Paths', 'Risk'])
  wantCode('text', await r.ask(link, 'GET', '/ui/repos/file?repo=repo'), 200, '"Name":".work-agent.yaml"', 'hard_rules')
  const {Hash} = repo.File
  wantCode('another file', await r.ask(link, 'POST', '/ui/repos/file', {Repo: 'repo', Hash: 'x'}), 409)
  wantCode('confirm', await r.ask(link, 'POST', '/ui/repos/file', {Repo: 'repo', Hash}), 200)
  const [after] = JSON.parse(wantCode('repos', await r.ask(link, 'GET', '/ui/repos'), 200).body).Repos
  expect(after.File).toMatchObject({Hash, Confirmed: true})
})

test('the API needs its token', async () => {
  const r = await newRig()
  for (const p of ['GET /api/ping', 'GET /api/tasks', 'GET /api/tasks/1', 'POST /api/tasks', 'POST /api/decide', 'POST /api/stop', 'GET /api/none']) {
    const [method = '', path = ''] = p.split(' ')
    for (const Authorization of ['', 'Bearer ', 'Bearer x', r.c.info.token]) {
      wantCode(`${p} ${Authorization}`, await send(method, baseOf(r) + path, method === 'GET' ? '' : '{}', {Authorization}), 401)
    }
  }
  for (const [p, code] of Object.entries({
    'DELETE /api/tasks': 405, 'GET /api/decide': 405, 'GET /api/none': 404, 'GET /api/tasks/7': 404, 'GET /api/tasks/x': 404, 'POST /api/tasks': 400,
    'PUT /ui/login': 405,
  })) {
    const [method = '', path = ''] = p.split(' ')
    wantCode(p, await send(method, baseOf(r) + path, method === 'GET' ? '' : 'not json', bearer(r)), code)
  }
  const info = join(r.home, 'daemon.json')
  expect(statSync(info).mode & 0o777).toBe(0o600)
  expect(statSync(r.home).mode & 0o777).toBe(0o700)
  expect(r.c.info).toMatchObject({pid: process.pid, version: selfVersion()})
  expect(r.c.info.token).toHaveLength(43)
  await r.stop()
  expect(existsSync(info)).toBe(false)
})

test('bodies have limits', async () => {
  const r = await newRig()
  expect(await messageOf(r.c.start('repo', 'a'.repeat((256 << 10) + 1)))).toContain('256 KB')
  const {task, link} = await r.begin()
  const long = 'a'.repeat((64 << 10) + 1)
  expect(await messageOf(r.c.saveDraft(task.ID, long))).toContain('64 KB')
  const f = await r.form(link)
  wantCode('long feedback', await r.post(link, {...f, feedback: long}, 'revise'), 413)
  wantCode('huge body', await r.post(link, {...f, feedback: 'a'.repeat(5 << 20)}, 'revise'), 413)
  const st = await r.c.status(task.ID)
  expect(await messageOf(r.c.decide(task.ID, st.Digest, 'revise', '限流', long, false))).toContain('64 KB')
  // 64 KB as typed, much more on the wire.
  wantCode('longest feedback', await r.post(link, {...f, feedback: '\r\n<'.repeat((32 << 10) - 1)}, 'revise'), 200)
})

test('the terminal needs the confirm word', async () => {
  for (const [title, want] of Object.entries({
    '限流 功能': '限流', ' 加  limit ': '加  limit', '修': '修', 'x y': 'x y', 'fix it': 'fix', '给下单接口加限额校验': '给下单接', '限流': '限流', fixit: 'fixi',
  })) expect(confirmWord(title)).toBe(want)
  const r = await newRig()
  const {task, link} = await r.begin()
  const st = await r.c.status(task.ID)
  for (const word of ['', '功能', '限流 功能', '限流 ']) {
    expect(await refusal(r.c.decide(task.ID, st.Digest, 'approve', word, '', false))).toMatchObject({status: 403})
  }
  expect(await messageOf(r.c.decide(task.ID, 'old', 'approve', '限流', '', false))).toContain('已失效')
  await refusal(r.c.decide(task.ID, st.Digest, 'explode', '限流', '', false))
  await r.c.decide(task.ID, st.Digest, 'approve', '限流', '', false)
  await r.reach(task.ID, 'AWAITING_MERGE')
  wantCode("page after the terminal's decision", await r.post(link, {digest: st.Digest}, 'approve'), 409)
})

test('a draft counts only when the user confirms it', async () => {
  const r = await newRig()
  const begun = await r.begin()
  const {ID} = begun.task
  const before = r.task(ID)
  await r.c.saveDraft(ID, '第一行\n第二行')
  await r.c.cancel(ID)
  const {State, Rework, UpdatedAt} = before
  expect(r.task(ID)).toMatchObject({State, Rework, UpdatedAt, CancelRequested: true})
  const res = wantCode('page', await r.get(begun.link), 200, '"Feedback":"第一行\\n第二行"', '"Suggested":true', '"CancelRequested":true')
  const old = formOf(res.body)

  // Approving does not take the agent's words for the user's.
  wantCode('typed for nothing', await r.post(begun.link, {...old, feedback: '我写的'}, 'approve'), 400, '不会采用它')
  await r.c.saveDraft(ID, '后来的')
  wantCode('approve', await r.post(begun.link, old, 'approve'), 200)
  expect(await r.reach(ID, 'AWAITING_MERGE')).toMatchObject({Draft: '后来的', CancelRequested: false})
  expect(r.steps(ID).filter(s => s.Role === ROLE.override)).toEqual([])
  const link = await r.page()
  wantCode('reject with the draft', await r.post(link, await r.form(link), 'reject'), 200)
  expect((await r.reach(ID, 'AWAITING_MERGE')).Draft).toBe('')
})

test('answers on the page', async () => {
  const r = await newRig()
  r.assessment.questions = [{text: '按单注还是按期？', default: '按单注\r\n默认'}, {text: '上限？', default: '100'}]
  const {task, link} = await r.begin()
  const f = await r.form(link)
  expect(f.answers).toHaveLength(2)
  expect(f.answers[1]).toBe('100')
  wantCode('changed answer', await r.post(link, {...f, answers: [f.answers[0]!, '200']}, 'approve'), 200, '"ASSESSING"')
  const next = await r.page()
  const said = r.steps(task.ID).find(s => s.Role === ROLE.override)!.Output
  expect(said).not.toContain('单注')
  expect(said).toContain('200')
  wantCode('defaults', await r.post(next, await r.form(next), 'approve'), 200)
  expect((await r.reach(task.ID, 'AWAITING_MERGE')).Version).toBe(2)
})

test('the approval card', async () => {
  const r = await newRig()
  put(r.repo, 'b.txt', '没提交\n')
  r.on('challenger', () => answer({objections: [{blocking: true, field: 'risk', claim: '漏了撤单路径', suggest: 'high', evidence: r.assessment.evidence}]}))
  const {link} = await r.begin()
  const res = wantCode('card', await r.get(link), 200, '限流 功能', '漏了撤单路径', '没提交', 'pkg/x.go', 'pkg/limit_test.go', '有限流', '"Resets":true',
    '"Action":"approve"', '"Action":"revise"', '"Action":"cancel"', '加限流')
  expect(res.body).not.toContain('"Action":"merge"')
})

test('the card shows replaced tests', async () => {
  const r = await newRig()
  const {task} = await r.begin()
  r.store.saveVersion({...r.version(task.ID), Replaced: [{file: 'pkg/old_test.go', why: '期望写错了'}]})
  await r.c.requestDecision(task.ID)
  wantCode('card', await r.get(await r.page()), 200, 'pkg/old_test.go', '期望写错了')
})

test('the merge card', async () => {
  const r = await newRig()
  r.assessment.criteria.push({id: 'C2', text: '文案通顺', test: '', manual_check: '读一遍提示'})
  r.on('reviewer', () => answer({...approval(), findings: [{blocking: false, file: 'pkg/x.go', line: 1, problem: '窗口边界会放过两倍', input: '突发'}]}))
  r.on('worker', req => {
    put(req.dir, 'pkg/x.go', `limit\n${'限流<b>\n'.repeat(40_000)}`)
    return answer(workResult({summary: '加了', decisions: ['用固定窗口']}))
  })
  const begun = await r.begin()
  wantCode('approve', await r.post(begun.link, await r.form(begun.link), 'approve'), 200)
  const task = await r.reach(begun.task.ID, 'AWAITING_MERGE')
  const link = await r.page()
  const res = wantCode('card', await r.get(link), 200, '用固定窗口', '窗口边界会放过两倍', '有限流', '满足', 'pkg/limit_test.go', '读一遍提示', 'run pkg/limit_test.go',
    '"Action":"merge"', '"Action":"reject"', '"Action":"update_base"', task.BaseCommit, task.Branch, task.Worktree, '"DiffCut":true')
  expect(Buffer.byteLength(res.body)).toBeLessThanOrEqual(1 << 20)
  expect(res.body).not.toContain('\uFFFD')
  wantCode('merge', await r.post(link, formOf(res.body), 'merge'), 200)
  await r.reach(task.ID, 'DONE')
  await refusal(r.c.requestDecision(task.ID))
})

test('the card of a task that needs the user', async () => {
  const r = await newRig()
  r.on('evaluator', () => { throw new Error('模型坏了') })
  const task = await r.c.start('repo', '加限流')
  const link = await r.page()
  const res = wantCode('card', await r.get(link), 200, '模型坏了', '"Action":"retry"', '"Action":"revise"', '"Resets":true')
  wantCode('no words', await r.post(link, formOf(res.body), 'revise'), 400, '请写明意见')
  const st = await r.c.status(task.ID)
  expect(st.Assessment).toBeNull()
  expect(st.Errors[0]).toContain('模型坏了')
  expect(st.Todo).not.toBe('')
})

test('status and list', async () => {
  const r = await newRig()
  const {task} = await r.begin()
  const st = await r.c.status(task.ID)
  expect(st).toMatchObject({
    Task: {State: 'AWAITING_APPROVAL'}, Assessment: {title: '限流 功能'}, Actions: ['approve', 'revise', 'cancel'], Digest: await r.digest(task.ID),
  })
  expect(st.Todo).not.toBe('')
  expect((await r.c.list()).map(t => t.ID)).toEqual([task.ID])
})

test('a page is opened once for each stop', async () => {
  const r = await newRig()
  const {task, link: old} = await r.begin()
  await r.c.requestDecision(task.ID)
  await r.page() // asked for, so not counted
  await r.session(old)
  // A new daemon opens the page again, once, and the old one stays valid if the port is the same.
  for (let tries = 0; ; tries++) {
    const {port} = r.c.info
    await r.stop()
    await r.serve()
    wantCode('reopened', await r.get(await r.page()), 200)
    await sleep(300)
    expect(r.pages).toEqual([])
    if (r.c.info.port === port) {
      wantCode('page of the last daemon', await r.get(old), 200)
      break
    }
    expect(tries).toBeLessThan(2) // somebody else may take the port for a moment, but not each time
  }
  await r.stop()
  // Changed while no daemon ran: this was never shown.
  put(task.Worktree, 'pkg/late.go', 'x\n')
  commitAll(task.Worktree, 'late')
  await r.serve()
  wantCode('page', await r.get(await r.page()), 200)
})

test('work goes on after a restart', async () => {
  const r = await newRig()
  const entered = Promise.withResolvers<void>()
  r.on('worker', (_, signal) => {
    entered.resolve()
    return new Promise((_done, fail) => signal.addEventListener('abort', () => fail(signal.reason)))
  })
  const {task, link} = await r.begin()
  wantCode('approve', await r.post(link, await r.form(link), 'approve'), 200)
  await entered.promise
  expect(await refusal(r.c.stop())).toMatchObject({status: 409})
  await r.stop()
  r.on('worker')
  await r.serve()
  await r.reach(task.ID, 'AWAITING_MERGE')
})

const checked = (script: string): string => `  projects:\n    repo:\n      test_commands: [${script}]\n      hard_rules_confirmed: true\n`

test('a changed config file is used from the next step on', async () => {
  const r = await newRig()
  const marker = join(tempDir(), 'new rules')
  put(r.repo, 'check2.sh', `echo x >> '${marker}'\n${checkScript}`)
  commitAll(r.repo, 'check2')
  const path = r.useConfigFile(checked('sh check.sh'))
  await r.stop()
  await r.serve()
  const {entered, release} = r.hold('evaluator')
  const task = await r.c.start('repo', '加限流')
  await entered
  r.writeConfig(path, checked('sh check2.sh'))
  release()
  await r.reach(task.ID, 'AWAITING_APPROVAL')
  expect(exists(marker)).toBe(true)
  expect(r.starts).toBe(3)
  expect(readInfo(r.home).config).toBe(readConfigFile(path).hash)
})

test('a client tells about a new config', async () => {
  const r = await newRig()
  const path = r.useConfigFile('')
  await r.stop()
  await r.serve()
  const {entered, release} = r.hold('evaluator')
  const task = await r.c.start('repo', '加限流')
  await entered
  r.writeConfig(path, '  projects:\n    repo:\n      test_commands: [sh check.sh]\n')
  expect((await ensure(r.home, path, selfVersion(), noSpawn)).notice).toContain('配置文件改过')
  release()
  await r.reach(task.ID, 'AWAITING_APPROVAL')
  await eventually('the new daemon', async () => {
    try {
      return (await ensure(r.home, path, selfVersion(), noSpawn)).notice === ''
    } catch {
      return false
    }
  })
  // An idle daemon is replaced at once; a broken file is no reason to drop the running one.
  writeFileSync(path, 'dispatcher: [')
  expect((await ensure(r.home, path, selfVersion(), noSpawn)).notice).toContain('有错')
})

test('a broken config file stops the task before its next step', async () => {
  const r = await newRig()
  const path = r.useConfigFile(checked('sh check.sh'))
  await r.stop()
  await r.serve()
  const {entered, release} = r.hold('evaluator')
  const {ID} = await r.c.start('repo', '加限流')
  await entered
  writeFileSync(path, 'dispatcher: [')
  release()
  const got = await r.reach(ID, 'NEEDS_YOU')
  expect(got.Reason).toContain('有错')
  expect(got.ResumeState).toBe('WRITING_TESTS')
  expect(r.calls('test_writer')).toBe(0)
})

test('the daemon can be stopped when a task stalls', async () => {
  const r = await newRig()
  const {task, link} = await r.begin()
  const repair = r.refuseSave('GATING')
  wantCode('approve', await r.post(link, await r.form(link), 'approve'), 200)
  await eventually('the task stalls', async () => (await r.c.status(task.ID)).Task.Stalled === true)
  const all = await r.c.list()
  expect(all[0]!.Stalled).toBe(true)
  expect(listText(all)).toContain('停住了')
  contains(statusText(await r.c.status(task.ID)), '停住了', 'flow stop')
  expect(await stopDaemon(r.home, false)).toBe(true)
  repair()
  await r.serve()
  await r.reach(task.ID, 'AWAITING_MERGE')
  expect((await r.c.status(task.ID)).Task.Stalled).toBe(false)
})

test('what is told about a finished task', () => {
  const s = new Store(join(tempDir(), 'flow.db'))
  try {
    const task = newTask({Repo: 'r', BaseBranch: 'main', Version: 1})
    s.createTask(task)
    contains(doneText(task, s), '已完成', 'main')
    s.saveVersion({...newVersion(task.ID, 1), Mode: 'investigate'})
    expect(doneText(task, s)).toContain('work-agent flow status 1')
  } finally {
    s.close()
  }
})

test('there is one daemon for a home', async () => {
  const r = await newRig()
  const e = await refusal(serveWith(never, r.cfg, {path: '', hash: ''}, r.home, {}, undefined, () => {}))
  expect(isKind(e, 'running')).toBe(true)
  expect(text(e)).toContain('已在运行')
  await connect(r.home) // the first one is still there
})

test('a daemon is started in the background, once', async () => {
  const home = join(tempDir(), 'flow')
  const config = join(tempDir(), 'c d.yaml')
  put(home, 'daemon.log', 'x'.repeat((10 << 20) + 1), 'daemon.json', '{"port":1,"token":"dead"}')
  writeFileSync(config, `dispatcher:\n  workspace_root: ${home}\n`)
  const c = await ensureDaemon(home, config)
  try {
    expect(c.info.pid).not.toBe(process.pid)
    expect(c.notice).toBe('')
    expect((await ensureDaemon(home, config)).info).toEqual(c.info)
    expect(statSync(join(home, 'daemon.log.1')).size).toBe((10 << 20) + 1)
    expect(readFile(home, 'daemon.log')).toContain('daemon')
    expect(statSync(join(home, 'daemon.log')).mode & 0o777).toBe(0o600)
    await c.stop()
    await eventually('it ends', () => lockFree(home))
  } finally {
    await stopDaemon(home, true)
  }
})

test('a daemon of another version is replaced when it is idle', async () => {
  const r = await newRig()
  let spawned = 0
  const spawn = async () => {
    spawned++
    await r.stop()
    await r.serve()
  }
  const {entered, release} = r.hold('evaluator')
  await r.c.start('repo', '加限流')
  await entered
  let c = await ensure(r.home, '', 'newer', spawn)
  expect(c.notice).not.toBe('')
  expect(spawned).toBe(0)
  release()
  await r.page()
  await eventually('the daemon is idle', () => r.task(1).State === 'AWAITING_APPROVAL')
  const old = c.info
  c = await ensure(r.home, '', 'newer', spawn)
  expect(spawned).toBe(1)
  expect(c.info.token).not.toBe(old.token)
})

test('a daemon that does not come up', async () => {
  const begun = Date.now()
  expect(await messageOf(ensure(join(tempDir(), 'flow'), 'c.yaml', 'v', () => {}))).toContain('daemon.log')
  expect(Date.now() - begun).toBeLessThan(8000)
})

test('every action has a label', () => {
  for (const State of ['AWAITING_APPROVAL', 'AWAITING_MERGE', 'NEEDS_YOU'] as const) {
    for (const Mode of ['single', 'split_advice'] as const) {
      for (const a of actions({State}, {...newVersion(1, 1), Mode})) expect(buttons.get(a)?.Label, a).toBeTruthy()
    }
  }
})

test('a status has no link', async () => {
  const r = await newRig()
  const {task} = await r.begin()
  expect(JSON.stringify(await r.c.status(task.ID))).not.toMatch(/url|#k=|http/i)
})

test('a refused page keeps the later draft', async () => {
  const r = await newRig()
  const {task, link} = await r.begin()
  await r.c.saveDraft(task.ID, '草稿一')
  const f = {...(await r.form(link)), feedback: '我写的'}
  await r.c.saveDraft(task.ID, '草稿二')
  wantCode('typed for nothing', await r.post(link, f, 'approve'), 400, '不会采用它')
  wantCode('revise', await r.post(link, f, 'revise'), 200)
  expect((await r.reach(task.ID, 'AWAITING_APPROVAL')).Draft).toBe('草稿二')
})

test('questions need an answer', async () => {
  const r = await newRig()
  r.assessment.questions = [{text: '上限？', default: '100'}, {text: '备注？', default: ''}]
  const {task, link} = await r.begin()
  const f = await r.form(link)
  const empty = {...f, answers: [' ', f.answers[1]!]}
  for (const [action, feedback] of [['approve', ''], ['revise', '改']] as const) {
    wantCode(action, await r.post(link, {...empty, feedback}, action), 400, '上限？', '没有回答')
  }
  wantCode('no answers at all', await r.post(link, {...f, answers: []}, 'approve'), 400)
  expect(r.task(task.ID).State).toBe('AWAITING_APPROVAL')
  wantCode('cancel needs no answer', await r.post(link, {...empty, feedback: '改'}, 'cancel'), 200)
})

test('each text on the page has its own limit', async () => {
  const r = await newRig()
  r.assessment.questions = [{text: '上限？', default: '100'}]
  const {task, link} = await r.begin()
  await r.c.saveDraft(task.ID, 'd'.repeat(64 << 10))
  const long = 'a'.repeat((64 << 10) + 1)
  const f = await r.form(link)
  wantCode('long answer', await r.post(link, {...f, answers: [long]}, 'approve'), 413, '64 KB')
  wantCode('long feedback', await r.post(link, {...f, feedback: long}, 'revise'), 413, '64 KB')
  wantCode('cancel with the draft', await r.post(link, f, 'cancel'), 200)
})

test('the daemon ends after its requests', async () => {
  const r = await newRig()
  const {task} = await r.begin()
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  r.openFn = () => {
    entered.resolve()
    return held.promise
  }
  const asked = r.c.requestDecision(task.ID).catch(() => {}) // its connection may be closed
  await entered.promise
  let stopped = false
  const end = r.stop().then(() => { stopped = true })
  await sleep(waits.shutdown + 500)
  expect(stopped).toBe(false) // the store would be closed under a running request
  held.resolve()
  await end
  await asked
})

test('the cards show the scope and the target', async () => {
  const r = await newRig()
  r.assessment.allow = ['pkg/**']
  const begun = await r.begin()
  wantCode('approval card', await r.get(begun.link), 200, '"allow":["pkg/**"]')
  wantCode('approve', await r.post(begun.link, await r.form(begun.link), 'approve'), 200)
  const task = await r.reach(begun.task.ID, 'AWAITING_MERGE')
  wantCode('merge card', await r.get(await r.page()), 200, '"BaseBranch":"main"')
  rmSync(task.Worktree, {recursive: true})
  await r.c.requestDecision(task.ID)
  wantCode('no worktree', await r.get(await r.page()), 200, '"Gone":true')
})

test('errors have a status', async () => {
  const r = await newRig()
  for (const [repo, request] of [['repo', ' '], ['../x', 'a'], ['missing', 'a']] as const) {
    expect(await refusal(r.c.start(repo, request))).toMatchObject({status: 400})
  }
  expect(problem(new Error('disk I/O error')).status).toBe(500)
})

test('a daemon that cannot be stopped', async () => {
  for (const [code, want] of [[500, '数据库坏了'], [409, '']] as const) {
    const srv = createServer((req, res) => {
      if (req.url === '/api/stop') res.writeHead(code).end('{"error":"数据库坏了"}')
      else res.end(JSON.stringify({version: 'old', api: apiVersion} satisfies Pong))
    })
    await new Promise<void>(done => srv.listen(0, '127.0.0.1', done))
    try {
      const home = tempDir()
      writePrivate(join(home, 'daemon.json'), {port: (srv.address() as AddressInfo).port, token: 't', pid: 0, version: '', config: ''})
      const call = ensure(home, '', 'new', () => { throw new Error('spawned') })
      if (want === '') expect((await call).notice).not.toBe('')
      else expect(await messageOf(call)).toContain(want)
    } finally {
      srv.close()
    }
  }
})
