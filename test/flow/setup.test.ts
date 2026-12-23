import {afterEach, beforeEach, expect, setDefaultTimeout, test} from 'bun:test'
import {chmodSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import {checkBinary, execRun, oldServers, oldServerWarning, plan, shell, type Run} from '../../src/agenttools.ts'
import {detectEntries, installEntry, runSetup} from '../../src/flow/setup.ts'
import {contains, messageOf} from './bench.ts'
import {put, readFile, tempDir} from './git.ts'

setDefaultTimeout(30_000)

const VARS = ['WORK_AGENT_FLOW_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']
const before = Object.fromEntries(VARS.map(v => [v, process.env[v]]))
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}
beforeEach(() => setEnv(Object.fromEntries(VARS.map(v => [v, undefined]))))
afterEach(() => setEnv(before))

type Call = [name: string, ...args: string[]]
function fakeRun(fail: (args: readonly string[]) => boolean = () => false): {calls: Call[]; run: Run} {
  const calls: Call[] = []
  return {calls, run: async (name, args) => {
    calls.push([name, ...args])
    if (fail(args)) throw new Error('boom')
  }}
}
const CONFIG = '/c/c.yaml'
const install = (tool: string, home: string, run: Run = fakeRun().run) => installEntry(tool, '/b/wa', CONFIG, home, run)
const backups = (path: string): string[] => readdirSync(dirname(path)).filter(n => n.startsWith(`${basename(path)}.bak-`))

test('the commands that install', async () => {
  const home = tempDir()
  const env = 'WORK_AGENT_CONFIG=/c/config.yaml'
  const end = ['--', '/b/work-agent', 'mcp', '--flow']
  for (const [tool, ...args] of [
    ['claude', 'mcp', 'add', '-s', 'user', 'work-agent-flow', '-e', env, ...end],
    ['codex', 'mcp', 'add', '--env', env, 'work-agent-flow', ...end],
    ['agy', 'mcp', 'add', '--env', env, 'work-agent-flow', ...end],
    ['grok', 'mcp', 'add', '-s', 'user', '-e', env, 'work-agent-flow', ...end],
  ] as Call[]) {
    const {calls, run} = fakeRun()
    await installEntry(tool, '/b/work-agent', '/c/config.yaml', home, run)
    expect(calls).toEqual([[tool, ...args]])
  }
  setEnv({WORK_AGENT_FLOW_HOME: '/f/home'})
  const {calls, run} = fakeRun()
  await installEntry('codex', '/b/work-agent', '/c/config.yaml', home, run)
  expect(calls[0]!.slice(3, 7)).toEqual(['--env', env, '--env', 'WORK_AGENT_FLOW_HOME=/f/home'])
})

test('an earlier installation is replaced', async () => {
  const home = tempDir()
  put(home, '.claude.json', '{"mcpServers":{"work-agent-flow":{"command":"/old","args":["mcp","--flow"]}}}')
  const {calls, run} = fakeRun()
  await install('claude', home, run)
  expect(calls).toHaveLength(2)
  expect(calls[0]).toEqual(['claude', 'mcp', 'remove', '-s', 'user', 'work-agent-flow'])
  expect(calls[1]![2]).toBe('add')
  // A failing add after the removal must say the entry is gone and give the command.
  contains(await messageOf(install('claude', home, fakeRun(a => a[1] === 'add').run)), '已被移除', 'claude mcp add -s user work-agent-flow')
  expect(await messageOf(install('claude', home, fakeRun(a => a[1] === 'remove').run))).toContain('没有改动')
  expect(await messageOf(install('claude', tempDir(), fakeRun(() => true).run))).not.toContain('已被移除')
})

test('cursor: the entry goes into its file', async () => {
  const home = tempDir()
  const path = join(home, '.cursor', 'mcp.json')
  const orig = '{"zeta":1.0,"mcpServers":{"other":{"command":"node","x":[1,2],"s":"a, b: {\\"c\\"}"},' +
    '"work-agent-flow":{"command":"/old"}},"alpha":{"k":true,"e":{}}}'
  put(home, '.cursor/mcp.json', orig)
  chmodSync(path, 0o640)
  await install('cursor', home)
  const s = readFile(path)
  contains(s, '"other"', '"x": [', '"alpha"', '"/b/wa"', '"--flow"', 'WORK_AGENT_CONFIG', '"zeta": 1.0', '"e": {}', String.raw`"s": "a, b: {\"c\"}"`)
  expect(Object.keys(JSON.parse(s) as object)).toEqual(['zeta', 'mcpServers', 'alpha'])
  expect(statSync(path).mode & 0o777).toBe(0o640)
  expect(backups(path)).toHaveLength(1)
  expect(readFile(dirname(path), backups(path)[0]!)).toBe(orig)
  // The same again: no change, no second backup.
  await install('cursor', home)
  expect(readFile(path)).toBe(s)
  expect(backups(path)).toHaveLength(1)
})

test('cursor: files that are broken, missing or links', async () => {
  const broken = tempDir()
  put(broken, '.cursor/mcp.json', '{"mcpServers": {broken')
  await messageOf(install('cursor', broken))
  expect(readFile(broken, '.cursor/mcp.json')).toBe('{"mcpServers": {broken')
  expect(backups(join(broken, '.cursor/mcp.json'))).toEqual([])

  const missing = tempDir()
  mkdirSync(join(missing, '.cursor'))
  await install('cursor', missing)
  expect(statSync(join(missing, '.cursor/mcp.json')).mode & 0o777).toBe(0o600)

  const linked = tempDir()
  put(linked, 'dotfiles/mcp.json', '{"mcpServers":{}}')
  mkdirSync(join(linked, '.cursor'))
  symlinkSync(join(linked, 'dotfiles/mcp.json'), join(linked, '.cursor/mcp.json'))
  await install('cursor', linked)
  expect(lstatSync(join(linked, '.cursor/mcp.json')).isSymbolicLink()).toBe(true)
  expect(readFile(linked, 'dotfiles/mcp.json')).toContain('work-agent-flow')
})

test('the old server is found', () => {
  const home = tempDir()
  put(home, '.claude.json', '{"mcpServers":{"work-agent":{"command":"/x/work-agent","args":["mcp"]}}}',
    '.codex/config.toml', '[mcp_servers."wa"]\ncommand = "/x/work-agent"\nargs = ["mcp"]\n',
    '.gemini/antigravity-cli/mcp_config.json', '{"mcpServers":{"work-agent-flow":{"command":"/x/work-agent","args":["mcp","--flow"]}}}',
    '.gemini/config/mcp_config.json', '{"mcpServers":{"x":{"command":"/x/work-agent","args":["mcp"]}}}',
    '.grok/config.toml', '[mcp_servers.work-agent]\ncommand = "x"\n', '.cursor/mcp.json', 'not json')
  expect(Object.fromEntries(detectEntries(home, n => `/bin/${n}`).map(e => [e.name, [e.detected, e.oldServer]]))).toEqual({
    claude: [true, true], codex: [true, true], grok: [true, true], agy: [true, true], cursor: [true, false],
  })
  expect(detectEntries(tempDir(), () => null).filter(e => e.detected || e.oldServer)).toEqual([])
})

test('servers in TOML', () => {
  const home = tempDir()
  put(home, '.codex/config.toml', `model = "x"
[mcp_servers.a]
command = "/x/work-agent" # comment
args = [
  "mcp",
  "--flow",
]
[mcp_servers.a.env]
command = "no"
[mcp_servers.'b c'] # comment
args = ['mcp']
command = '/x/work-agent'
[other]
command = "/x/work-agent"
args = ["mcp"]
`)
  expect(oldServers('codex', home)).toEqual([{name: 'b c', project: '', command: '/x/work-agent', args: ['mcp']}])
})

test('the old server is found in each file of agy', () => {
  for (const file of ['config/mcp_config.json', 'antigravity-cli/mcp_config.json']) {
    const home = tempDir()
    put(home, `.gemini/${file}`, '{"mcpServers":{"work-agent":{"command":"/x"}}}')
    expect(oldServers('agy', home)).toHaveLength(1)
  }
})

test('the directories of the environment count', () => {
  const other = tempDir()
  setEnv({CODEX_HOME: other, CLAUDE_CONFIG_DIR: other})
  put(other, 'config.toml', '[mcp_servers.work-agent]\ncommand = "x"\n', '.claude.json', '{"mcpServers":{"work-agent":{}}}')
  for (const tool of ['codex', 'claude']) expect(oldServers(tool, tempDir())).toHaveLength(1)
})

test('the warning names the servers of projects, in order', () => {
  const home = tempDir()
  put(home, '.claude.json',
    '{"mcpServers":{"work-agent":{}},"projects":{"/p/my repo":{"mcpServers":{"work-agent":{}}},"/a":{"mcpServers":{"work-agent":{}}}}}')
  const w = oldServerWarning('claude', home, oldServers('claude', home))
  const at = ['claude mcp remove -s user work-agent', 'cd /a && claude mcp remove -s local work-agent',
    "cd '/p/my repo' && claude mcp remove -s local work-agent"]
    .map(x => w.indexOf(x))
  expect(at[0]! >= 0 && at[0]! < at[1]! && at[1]! < at[2]!).toBe(true)
  expect(plan('claude', '/b', home, {name: 'work-agent', args: [], env: []})).toHaveLength(2)
  // An entry of a project is not an installation for the user.
  const only = tempDir()
  put(only, '.claude.json', '{"projects":{"/a":{"mcpServers":{"work-agent":{}}}}}')
  expect(plan('claude', '/b', only, {name: 'work-agent', args: [], env: []})).toHaveLength(1)
})

const options = (home: string, answers: string, given: Partial<Parameters<typeof runSetup>[0]> = {}) => {
  const {calls, run} = fakeRun()
  const out: string[] = []
  const input = (async function* () { yield Buffer.from(answers) })()
  return {calls, out, o: {home, bin: '/b/wa', config: CONFIG, look: (n: string) => n, run, entries: [], yes: false, input,
    write: (s: string) => { out.push(s) }, ...given}}
}

test('only claude needs a removal, and it is shown before the question', async () => {
  const home = tempDir()
  put(home, '.claude.json', '{"mcpServers":{"work-agent-flow":{}}}', '.codex/config.toml', '[mcp_servers.work-agent-flow]\ncommand = "x"\n')
  const srv = {name: 'work-agent-flow', args: ['mcp', '--flow'], env: []}
  expect(plan('claude', '/b', home, srv).map(c => c[1])).toEqual(['remove', 'add'])
  expect(plan('codex', '/b', home, srv).map(c => c[1])).toEqual(['add'])
  const {o, out, calls} = options(home, '', {entries: ['claude']})
  await runSetup(o)
  contains(out.join(''), 'claude mcp remove -s user work-agent-flow', 'claude mcp add')
  expect(calls).toEqual([])
})

test('the output of the tools is not shown', async () => {
  const said = await messageOf(execRun('sh', ['-c', 'echo SECRET-LINE; echo SECRET-ERR >&2; exit 3']))
  expect(said).not.toContain('SECRET')
  expect(said).toContain('3')
  await execRun('true', [])
  await messageOf(execRun('no-such-program', []))
})

test('cursor: strict about the file, careful with the entry', async () => {
  for (const bad of ['{"mcpServers":{}}}', '{"mcpServers":{}} garbage', '{"mcpServers":{}}{}', '[]', '{"mcpServers":[]}']) {
    const home = tempDir()
    put(home, '.cursor/mcp.json', bad)
    await messageOf(install('cursor', home))
    expect(readFile(home, '.cursor/mcp.json')).toBe(bad)
  }
  const home = tempDir()
  put(home, '.cursor/mcp.json', '{"mcpServers":null}')
  await install('cursor', home)
  // An existing entry keeps its other fields and env values.
  put(home, '.cursor/mcp.json', '{"mcpServers":{"work-agent-flow":{"command":"/old","disabled":true,"env":{"MINE":"1"}}}}')
  await install('cursor', home)
  contains(readFile(home, '.cursor/mcp.json'), '"disabled": true', '"MINE": "1"', '"WORK_AGENT_CONFIG": "/c/c.yaml"', '"/b/wa"')
  // A link to nowhere names the file.
  const lost = tempDir()
  const link = join(lost, '.cursor/mcp.json')
  mkdirSync(dirname(link))
  symlinkSync(join(lost, 'gone.json'), link)
  expect(await messageOf(install('cursor', lost))).toContain(link)
})

test('setup asks for each tool', async () => {
  const home = tempDir()
  put(home, '.codex/config.toml', '[mcp_servers.work-agent]\ncommand = "/x/work-agent"\nargs = ["mcp"]\n')
  const look = (n: string) => (n === 'codex' || n === 'agy' ? n : null)
  const setup = async (answers: string, yes: boolean, ...entries: string[]) => {
    const {o, out, calls} = options(home, answers, {look, yes, entries})
    let failed = ''
    try {
      await runSetup(o)
    } catch (e) {
      failed = String(e)
    }
    return {out: out.join(''), tools: calls.map(c => c[0]), failed}
  }
  const no = await setup('', false)
  expect(no).toMatchObject({tools: [], failed: ''})
  contains(no.out, 'codex mcp add', '/do', '/merge', 'codex mcp remove work-agent')
  expect((await setup('n\ny\n', false)).tools).toEqual(['agy'])
  expect((await setup('', true, 'agy')).tools).toEqual(['agy'])
  for (const entry of ['nonsense', 'grok']) {
    const r = await setup('', true, entry)
    expect(r.failed).not.toBe('')
    expect(r.tools).toEqual([])
  }
  expect(readFile(home, '.codex/config.toml')).toContain('work-agent]') // left alone
})

test('programs that will vanish are refused', () => {
  const dir = tempDir()
  const target = join(dir, 'wa')
  put(dir, 'wa', 'x')
  const link = join(tempDir(), 'link')
  symlinkSync(target, link)
  for (const p of [join(tmpdir(), 'x', 'work-agent'), '/tmp/work-agent', link]) expect(() => checkBinary(p), p).toThrow('临时目录')
  expect(() => checkBinary('/opt/homebrew/bin/bun')).toThrow('bun run build')
  for (const p of ['/usr/local/bin/work-agent', '/opt/bun-tools/bin/work-agent']) checkBinary(p)
})

test('commands are quoted for a shell', () => {
  const args = ['plain/path.x', 'a b', '[ab]', '{a,b}', '}', '!x', '-s', '--flag', '--', '-1 server', '-Name', "it's", '']
  const got = shell('tool', args)
  expect(got).toBe(`tool plain/path.x 'a b' '[ab]' '{a,b}' '}' '!x' -s --flag -- '-1 server' '-Name' 'it'\\''s' ''`)
  expect(Bun.spawnSync(['sh', '-c', `printf '%s\\n' ${got.slice(5)}`]).stdout.toString()).toBe(`${args.join('\n')}\n`)
})

