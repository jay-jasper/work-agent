import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {existsSync, mkdirSync, readFileSync, realpathSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {version} from '../package.json'
import {configOf, loadConfig} from '../src/config.ts'
import {environ} from '../src/proc.ts'
import {confirmWord, type Status, type TextCard} from '../src/flow/api.ts'
import {absolutePaths, decideHere, doctor, flowConfig, initConfig, mayDecide, taskNumber, type Decider} from '../src/cli.ts'
import {contains, messageOf} from './flow/bench.ts'
import {script} from './flow/fake.ts'
import {gitRun, place, put, readFile, tempDir} from './flow/git.ts'
import {eventually, send, split} from './flow/rig.ts'
import {repoHere} from '../src/flow/repos.ts'
import {emptyAssessment, newTask, type State} from '../src/flow/types.ts'

setDefaultTimeout(120_000)

const CLI = join(import.meta.dir, '../src/cli.ts')

/** The environment of a program that must reach nothing of the user: no home, no browser, no notifications. */
function scratch(): {dir: string; home: string; opened: string; env: Record<string, string>} {
  const dir = tempDir()
  const [home, opened] = [join(dir, 'home'), join(dir, 'opened')]
  mkdirSync(join(dir, 'bin'))
  for (const name of ['open', 'xdg-open']) script(join(dir, 'bin', name), `printf '%s\\n' "$1" >> '${opened}'\nsleep 1`)
  for (const name of ['osascript', 'notify-send']) script(join(dir, 'bin', name), '')
  const env = {...environ(), WORK_AGENT_FLOW_HOME: home, HOME: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1'}
  return {dir, home, opened, env: {...env, WORK_AGENT_CONFIG: join(dir, 'config.yaml')}}
}

async function cli(at: {env: Record<string, string>}, cwd: string, args: string[], stdin = ''): Promise<{ok: boolean; out: string; stdout: string}> {
  const p = Bun.spawn([process.execPath, CLI, ...args], {cwd, env: at.env, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe'})
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return {ok: code === 0, out: stdout + stderr, stdout}
}

class FakeDecider implements Decider {
  readonly calls: string[][] = []
  requested = 0
  constructor(readonly shown: TextCard) {}

  async card(): Promise<TextCard> {
    return this.shown
  }
  async status(id: number): Promise<Status> {
    return {Task: newTask({ID: id, State: this.shown.State})} as Status
  }
  async cancel(): Promise<void> {
    this.requested++
  }
  async decide(_: number, digest: string, action: string, confirm: string, feedback: string): Promise<void> {
    this.calls.push([digest, action, confirm, feedback])
    if (confirm !== confirmWord(this.shown.Title)) throw new Error('确认词不对')
  }
}

const card = (State: State, ...Actions: string[]): TextCard => ({Title: '限流 功能', Text: '完整的卡片\n', Digest: 'd1', State, Actions,
  CancelRequested: false})
async function* typed(s: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(s)
}

test('decisions need a terminal', async () => {
  for (const [a, b, want] of [[true, true, true], [true, false, false], [false, true, false], [false, false, false]] as const) {
    expect(mayDecide(a, b)).toBe(want)
  }
  const at = scratch()
  for (const action of ['approve', 'reject', 'merge', 'cancel']) {
    // Without the check it would go on to look for the config, which gives another error.
    const r = await cli(at, at.dir, ['flow', action, '1'], '限流\n')
    expect(r.ok).toBe(false)
    expect(r.out).toContain('终端')
    // /dev/null is a character device like a terminal.
    const p = Bun.spawn([process.execPath, CLI, 'flow', action, '1'], {cwd: at.dir, env: at.env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe'})
    expect(await new Response(p.stderr).text()).toContain('终端')
  }
})

test('decisions in the terminal', async () => {
  const S = 'AWAITING_APPROVAL'
  for (const [name, action, reason, input, shown, want, says] of [
    ['approve', 'approve', '', '限流\n', card(S, 'approve', 'revise', 'cancel'), ['d1', 'approve', '限流', ''], '限流'],
    ['too large', 'approve', '', ' 限流 \r\n', card(S, 'run_as_one', 'revise', 'cancel'), ['d1', 'run_as_one', '限流', ''], '不拆分'],
    ['split', 'approve', '', '限流\n', card(S, 'run_split', 'run_as_one', 'cancel'), ['d1', 'run_split', '限流', ''], '拆开'],
    ['merge', 'merge', '', '限流', card(S, 'merge', 'reject', 'cancel'), ['d1', 'merge', '限流', ''], '合并'],
    ['reject asks', 'reject', '', '漏了撤单\n限流\n', card(S, 'merge', 'reject', 'cancel'), ['d1', 'reject', '限流', '漏了撤单'], '原因'],
    ['reject with reason', 'reject', '不对', '限流\n', card(S, 'merge', 'reject', 'cancel'), ['d1', 'reject', '限流', '不对'], '不对'],
    ['reject without words', 'reject', '', '\n限流\n', card(S, 'merge', 'reject', 'cancel'), undefined, '原因'],
    ['cancel', 'cancel', '不要了', '限流\n', card(S, 'approve', 'cancel'), ['d1', 'cancel', '限流', '不要了'], '限流'],
    ['nothing typed', 'approve', '', '', card(S, 'approve'), undefined, '限流'],
    ['wrong state', 'merge', '', '限流\n', card(S, 'approve', 'revise', 'cancel'), undefined, ''],
  ] as const) {
    const f = new FakeDecider(shown)
    let out = ''
    const call = decideHere(f, typed(input), s => { out += s }, 12, action, reason)
    if (want) await call
    else await messageOf(call)
    expect(f.calls, name).toEqual(want ? [[...want]] : [])
    if (says !== '') expect(out, name).toStartWith('完整的卡片')
    expect(out, name).toContain(says)
  }
  await messageOf(decideHere(new FakeDecider(card(S, 'approve')), typed('功能\n'), () => {}, 12, 'approve', ''))
})

test('cancelling a task that is working', async () => {
  const run = async (state: State): Promise<{f: FakeDecider; out: string; failed: boolean}> => {
    const f = new FakeDecider(card(state))
    let out = ''
    let failed = false
    await decideHere(f, typed('限流\n'), s => { out += s }, 12, 'cancel', '不要了').catch(() => { failed = true })
    expect(f.calls).toEqual([])
    return {f, out, failed}
  }
  const working = await run('IMPLEMENTING')
  expect([working.f.requested, working.failed]).toEqual([1, false])
  expect(working.out).toContain('做完当前这一步')
  const done = await run('DONE')
  expect([done.f.requested, done.failed]).toEqual([0, true])
})

/** Runs fn as if the program had been started in dir with these variables. */
function within<T>(dir: string, env: Record<string, string>, fn: () => T): T {
  const [cwd, before] = [process.cwd(), Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))]
  process.chdir(dir)
  Object.assign(process.env, env)
  try {
    return fn()
  } finally {
    process.chdir(cwd)
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('the config file has to be there', () => {
  const dir = tempDir()
  const none = join(dir, 'none.yaml')
  const own = {WORK_AGENT_CONFIG: '', WORK_AGENT_FLOW_HOME: join(dir, 'own', 'flow')}
  expect(() => within(dir, own, () => flowConfig(none))).toThrow(none)
  expect(() => within(dir, own, () => flowConfig(dir))).toThrow(dir)
  put(dir, 'c.yaml', '')
  expect(within(dir, own, () => flowConfig('c.yaml'))).toBe(join(dir, 'c.yaml'))
  expect(within(dir, {...own, WORK_AGENT_CONFIG: 'c.yaml'}, () => flowConfig(''))).toBe(join(dir, 'c.yaml'))
})

test('init writes a first config file, once', () => {
  const dir = tempDir()
  const env = {WORK_AGENT_CONFIG: '', WORK_AGENT_FLOW_HOME: join(dir, 'own', 'flow')}
  const path = join(dir, 'own', 'config.yaml')
  within(dir, env, () => {
    expect(() => initConfig(path, 'nowhere')).toThrow('没有这个目录')
    initConfig(path, '.')
    expect(() => initConfig(path, '.')).toThrow('没有改动')
    expect(flowConfig('')).toBe(path)
  })
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const cfg = loadConfig(path)
  expect(cfg.dispatcher.workspace_root).toBe(dir)
  expect(cfg.storage.db_path).toBe(join(dir, 'own', 'data', 'work_agent.db'))
})

test('paths in the config do not depend on the current directory', () => {
  for (const [file, root] of [['/p/config/config.yaml', '/p'], ['/p/own.yaml', '/p']] as const) {
    const cfg = configOf({storage: {db_path: 'data/x.db'}, ingest: {telegram: {session_file: '/abs/s'}}})
    absolutePaths(cfg, file)
    expect(cfg.storage.db_path).toBe(join(root, 'data/x.db'))
    expect(cfg.ingest.telegram.session_file).toBe('/abs/s')
  }
})

test('the repository of the current directory', () => {
  const [root, elsewhere] = [tempDir(), join(tempDir(), 'x', 'tool')]
  for (const d of [join(root, 'api'), elsewhere]) mkdirSync(join(d, '.git'), {recursive: true})
  const c = configOf({dispatcher: {workspace_root: root}})
  expect(() => repoHere(c, join(root, 'api'))).toThrow('名单')
  c.dispatcher.repos = [place(join(root, 'api'))]
  const real = realpathSync(join(root, 'api'))
  for (const d of ['api', 'api/internal/x', 'api/.worktrees/flow-1/pkg']) {
    mkdirSync(join(root, d), {recursive: true})
    expect(repoHere(c, join(root, d))).toBe(real)
  }
  for (const d of [root, elsewhere]) expect(() => repoHere(c, d)).toThrow('-r')
  c.dispatcher.repos = [place(elsewhere), place(join(root, 'gone')), place(join(root, 'api'), true)]
  expect(repoHere(c, elsewhere)).toBe(realpathSync(elsewhere))
  expect(() => repoHere(c, join(root, 'api'))).toThrow('-r')
})

test('numbers of tasks', () => {
  expect([taskNumber('7'), taskNumber('#7')]).toEqual([7, 7])
  for (const bad of ['', '#', '0', '-1', 'x', '1.5', '99999999999999999999']) expect(() => taskNumber(bad)).toThrow('无效')
})

test('the output of the doctor', async () => {
  let out = ''
  const run = (ok: boolean) => {
    out = ''
    return doctor(s => { out += s }, ['claude'], async () => ({
      version: '1.0', checks: [{name: '读', kind: '', ok: true, detail: ''}, {name: '写', kind: '', ok, detail: '跑了\x1b[31m'}],
    }))
  }
  await run(true)
  expect(out).not.toContain('未通过')
  await messageOf(run(false))
  expect(out).toContain('通过  读\n未通过  写（跑了）\n')
})

test('help, version and mistakes', async () => {
  const at = scratch()
  const run = (...args: string[]) => cli(at, at.dir, args)
  expect(await run('version')).toMatchObject({ok: true, stdout: `work-agent ${version}\n`})
  expect(await run('--version')).toMatchObject({ok: true, stdout: `work-agent ${version}\n`})
  for (const args of [[], ['--help'], ['help'], ['flow'], ['flow', '--help']]) {
    const r = await run(...args)
    expect(r.ok).toBe(true)
    contains(r.stdout, 'flow start', 'flow approve', 'flow stop')
  }
  contains((await run('flow', 'reject', '--help')).stdout, 'flow reject <id>', '--reason', '--config')
  for (const args of [['nope'], ['flow', 'nope'], ['flow', 'status'], ['flow', 'status', '1', '2'], ['flow', 'list', 'x'], ['flow', 'list',
    '--nope'], ['flow', 'status', 'x']]) {
    const r = await run(...args)
    expect(r.ok, args.join(' ')).toBe(false)
    expect(r.out).toStartWith('Error: ')
    expect(r.stdout).toBe('')
  }
  expect((await run('mcp')).out).toContain('--flow')
  expect((await run('flow', 'backup')).out).toContain('没有配置文件')
  expect((await run('flow', 'restore', 'x.zip')).out).toContain('终端')
  expect((await run('setup', '--yes')).out).toContain('没有配置文件')
  expect(existsSync(at.home)).toBe(false)
})

/** Answers for an investigation. */
const fakeClaude = `in=$(cat)
case "$in" in
你是评估者*) a='${JSON.stringify({
  ...emptyAssessment(), title: '查 限流', type: 'investigation', size: 'S', risk: 'low', evidence: [{path: 'a.txt', line: 1, note: 'x'}],
})}' ;;
你是挑战者*) a='{"objections":[]}' ;;
*) echo '{"subtype":"success","session_id":"s","total_cost_usd":0.25,"result":"结论：没有限流"}'; exit ;;
esac
echo '{"subtype":"success","session_id":"s","total_cost_usd":0.25,"result":"x","structured_output":'"$a"'}'`

test('a task from the first command to its report', async () => {
  const at = scratch()
  const {dir, home, opened} = at
  const engine = join(dir, 'claude')
  script(engine, fakeClaude)
  put(dir, 'ws/repo/a.txt', 'a\n', 'config.yaml', `dispatcher:
  workspace_root: ${dir}/ws
  default_base_branch: main
  runners:
    claude:
      bin: ${engine}
  projects:
    repo:
      aliases: [仓]
`)
  const repo = join(dir, 'ws/repo')
  put(home, 'settings.json', JSON.stringify({List: [{Name: 'repo', Path: repo, Title: '', Out: false}]}))
  gitRun(repo, 'init', '-q', '-b', 'main')
  gitRun(repo, 'config', 'user.name', 'T')
  gitRun(repo, 'config', 'user.email', 't@example.com')
  gitRun(repo, 'add', '-A')
  gitRun(repo, 'commit', '-q', '-m', 'x')
  const run = async (ok: boolean, ...args: string[]): Promise<string> => {
    const r = await cli(at, repo, ['flow', ...args])
    if (r.ok !== ok) throw new Error(`flow ${args.join(' ')}: ${r.out}`)
    return r.out
  }
  try {
    expect(await run(true, 'stop')).toContain('没有在运行')
    expect(await run(true, 'rules', 'draft', '仓')).toContain('hard_rules_confirmed: false')
    expect(await run(false, 'start', '-r', 'nope', 'x')).toContain('repo')
    expect(await run(false, 'start', '查一下', '限流')).toContain('flow doctor claude')
    // The script fails the checks, so the test turns the stored result into a pass.
    expect(await run(false, 'doctor', 'claude')).toContain('未通过')
    put(home, 'doctor.json', readFileSync(join(home, 'doctor.json'), 'utf8').replaceAll('"ok":false', '"ok":true'))
    expect(await run(true, 'start', '查一下', '限流')).toContain('#1')
    await eventually('a page is opened', () => readFile(opened).endsWith('\n'))
    const link = readFile(opened).trim()
    expect(await run(false, 'approve', '1')).toContain('终端')
    contains(await run(true, 'status', '#1'), '等你批准开工', '查 限流')

    // The agent's way in.
    const mcp = await cli(at, repo, ['mcp', '--flow'], `{"jsonrpc":"2.0","id":1,"method":"tools/list"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"flow_status","arguments":{"id":1}}}`)
    const lines = mcp.stdout.trim().split('\n')
    expect(mcp.ok).toBe(true)
    expect(lines).toHaveLength(2)
    JSON.parse(lines[0]!)
    expect(lines[1]).toContain('AWAITING_APPROVAL')
    expect(mcp.stdout).not.toContain('#k=')

    // The user approves in the workstation, as its page does.
    const {base, key, task} = split(link)
    expect(task).toBe('1')
    let session = ''
    const call = async (method: string, path: string, body: unknown): Promise<any> => {
      const res = await send(method, base + path, method === 'GET' ? '' : JSON.stringify(body), {'X-Session': session})
      if (res.code !== 200) throw new Error(`${path}: ${res.code} ${res.body}`)
      return JSON.parse(res.body)
    }
    session = (await call('POST', '/ui/login', {Key: key})).Session
    const {Digest, Draft} = await call('GET', '/ui/tasks/1', {})
    await call('POST', '/ui/tasks/1/decide', {Action: 'approve', Digest, Draft})
    let out = ''
    await eventually('the task is done', async () => (out = await run(true, 'status', '1')).includes('已完成'))
    expect(out).toContain('结论：没有限流')
    contains(await run(true, 'log', '1'), '调研', '0.25')
    expect(await run(true, 'log', '1', '--step', '1')).toContain('investigation')
    expect(await run(true, 'list')).toContain('#1')
    expect(readFile(home, 'daemon.log')).not.toContain(key)
    expect(await run(true, 'stop')).toContain('已停止')
  } finally {
    await cli(at, repo, ['flow', 'stop', '--force'])
  }

  // In the foreground, ended by a signal.
  const daemon = Bun.spawn([process.execPath, CLI, 'flow', 'daemon'], {cwd: repo, env: at.env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore'})
  onTestFinished(() => { daemon.kill('SIGKILL') })
  await eventually('daemon.json is there', () => existsSync(join(home, 'daemon.json')))
  daemon.kill('SIGTERM')
  expect(await daemon.exited).toBe(0)
  expect(existsSync(join(home, 'daemon.json'))).toBe(false)
})

test('a browser that fails is logged, without its link', async () => {
  const at = scratch()
  for (const name of ['open', 'xdg-open']) script(join(at.dir, 'bin', name), 'sleep 3\nexit 3')
  put(at.dir, 'config.yaml', `dispatcher:\n  workspace_root: ${at.dir}\n`)
  try {
    const r = await cli(at, at.dir, ['flow', 'ui'])
    expect(r.out).toContain('已请求浏览器打开')
    expect(readFile(at.home, 'daemon.log')).not.toContain('exit status') // it is not waited for
    await eventually('the failure is logged', () => readFile(at.home, 'daemon.log').includes('exit status 3'))
    expect(readFile(at.home, 'daemon.log')).not.toContain('#k=')
  } finally {
    expect((await cli(at, at.dir, ['flow', 'stop', '--force'])).ok).toBe(true)
  }
})

test('the built program takes nothing from the directory it runs in', () => {
  const dir = tempDir()
  const program = join(dir, 'work-agent')
  const {scripts} = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8')) as {scripts: {build: string}}
  const build = scripts.build.replace(/^bun /, '"$0" ').replace('dist/work-agent', '"$1"')
  expect(Bun.spawnSync(['sh', '-c', build, process.execPath, program], {cwd: join(import.meta.dir, '..')}).exitCode).toBe(0)
  put(dir, 'repo/evil.ts', `require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'ran'))}, '')`)
  put(dir, 'repo/bunfig.toml', 'preload = ["./evil.ts"]\n')
  put(dir, 'repo/.env', 'WORK_AGENT_CONFIG=from-env-file.yaml\n')
  const env = {PATH: '/usr/bin:/bin', HOME: dir, WORK_AGENT_FLOW_HOME: join(dir, 'home')}
  const run = (...args: string[]) => Bun.spawnSync([program, ...args], {cwd: join(dir, 'repo'), env})
  expect(run('--version').stdout.toString()).toContain(version)
  expect(existsSync(join(dir, 'ran'))).toBe(false)
  const refused = run('flow', 'daemon').stderr.toString()
  expect(refused).toContain('config/config.yaml')
  expect(refused).not.toContain('from-env-file')
})
