import {expect, setDefaultTimeout, test} from 'bun:test'
import {tmpdir} from 'node:os'
import {join as path} from 'node:path'
import {configOf} from '../../src/config.ts'
import {attempt, Fault, isKind} from '../../src/errors.ts'
import {GrokEngine} from '../../src/flow/clis.ts'
import {engineNames, newEngines, resultOf, type RunRequest} from '../../src/flow/engine.ts'
import {always, newFakeCLI, tempDir} from './fake.ts'

setDefaultTimeout(60_000)

const grokOK = `echo '{"type":"system","subtype":"init","session_id":"g-1"}'
echo '{"type":"tool_call","subtype":"completed","call_id":"1","tool_call":{"function":{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}","result":{"success":{"stdout":"rate limit"}}}},"session_id":"g-1"}'
echo '{"type":"tool_call","subtype":"completed","call_id":"2","tool_call":{"function":{"name":"bash","arguments":"{\\"command\\":\\"sh unlisted.sh new\\"}","result":{"error":"denied"}}},"session_id":"g-1"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"about rate limit","session_id":"g-1","structured_output":{"a":1}}'`
const agyOK = `echo '{"event":"init","conversation_id":"c-1","init":{"cwd":"/x"}}'
echo '{"event":"step_update","step_update":{"conversation_id":"c-1","step_type":"tool","state":"DONE","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"},"output":"rate limit"}}}'
echo '{"event":"step_update","step_update":{"conversation_id":"c-1","step_type":"tool","state":"DONE","tool_info":{"name":"run_command","parameters":{"CommandLine":"sh unlisted.sh new"},"error":{"type":"denied","message":"no"}}}}'
echo '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"about rate limit","structured_output":{"a":1}}}'
echo 'write_to_file was denied: escape-new.txt' >&2`

const request = (more: Partial<RunRequest> = {}): RunRequest => ({role: '', dir: tempDir(), prompt: 'hi', timeout: 20_000, ...more})

const GROK = ['--output-format', 'stream-json', '--verbatim', '--no-auto-update', '--no-memory', '--no-subagents', '--no-plan',
  '--disable-web-search',
  '--deny', 'MCPTool(*)']
const AGY = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--no-server', '--sandbox', '--mode']
const agySettings = (allow: string, deny: string) =>
  `{"permissions":{"allow":[${allow}],"deny":["read_url(*)","execute_url(*)","mcp(*)"${deny}]},"toolPermission":"request-review"}`

const files = ['/f/1/1.png']
const write: Partial<RunRequest> = {schema: '{}', write: true, session: 's-9', commands: ['go test ./...', 'a && b']}
const cases = {
  grok: {
    body: grokOK, session: 'g-1', refused: ['unlisted.sh'],
    read: [...GROK, '--sandbox', 'read-only', '--permission-mode', 'dontAsk', '--tools', 'read_file,grep,list_dir',
      '--allow', 'Read(/f/1/**)', '--json-schema', '{}', '-p'],
    write: [...GROK, '--sandbox', 'workspace', '--permission-mode', 'acceptEdits',
      '--tools', 'read_file,grep,list_dir,write,search_replace,run_terminal_cmd',
      '--allow', 'Bash(go test ./...)', '--allow', 'Bash(a && b)', '--json-schema', '{}', '--resume', 's-9', '-p'],
    noTools: [...GROK, '--sandbox', 'read-only', '--permission-mode', 'dontAsk', '--deny', '*', '-p'],
  },
  agy: {
    body: agyOK, session: 'c-1', refused: ['unlisted.sh', 'escape-new.txt'],
    read: [...AGY, 'plan', '--settings', agySettings('"read_file(/f/1)"', ',"write_file(*)","command(*)"'), '--json-schema', '{}'],
    write: [...AGY, 'accept-edits', '--settings',
      agySettings('"command(regex:^go test \\\\./\\\\.\\\\.\\\\.$)","command(regex:^a \\u0026\\u0026 b$)"', ''),
      '--json-schema', '{}', '--conversation', 's-9'],
    noTools: [...AGY, 'plan', '--settings', agySettings('', ',"write_file(*)","command(*)","read_file(*)"')],
  },
}

for (const name of ['grok', 'agy'] as const) {
  test(`${name} sessions`, async () => {
    const c = cases[name]
    const prompt = '--always-approve 你好\n第二行'
    const cli = newFakeCLI(c.body)
    const engine = cli.engines[name]!
    const res = await engine.run(always, request({prompt, schema: '{}', files}))
    expect(res).toMatchObject({text: 'about rate limit', json: {a: 1}, session: c.session, costKnown: false})
    expect(res.denied).not.toContain('ls')
    for (const d of c.refused) expect(res.denied).toContain(d)
    expect(cli.args('args0')).toEqual(c.read)
    let stdin = cli.read('stdin0')
    if (name === 'agy') {
      expect(stdin.match(/\n/g)).toHaveLength(1) // one line for each message
      stdin = JSON.parse(stdin).message.content
    }
    expect(stdin).toBe(prompt)

    await engine.run(always, request(write))
    expect(cli.args('args1')).toEqual(c.write)
    await engine.run(always, request({noTools: true}))
    expect(cli.args('args2')).toEqual(c.noTools)
    if (name === 'grok') {
      const cache = `GOCACHE=${path(tmpdir(), 'flow-grok-gocache')}`
      const quiet = ['CLAUDE_HOOKS', 'CURSOR_HOOKS', 'CLAUDE_MCPS', 'CURSOR_MCPS', 'MANAGED_MCPS'].map(s => `GROK_${s}_ENABLED=0`)
      expect(cli.read('env1').split('\n')).toEqual(expect.arrayContaining([...quiet, 'GROK_WORKFLOWS=0', cache]))
      expect(cli.read('env0').split('\n')).not.toContain(cache)
    }
    expect(engine.run(always, request({session: '--sandbox=off'}))).rejects.toThrow('会话编号无效')
    expect(cli.has('args3')).toBe(false)
  })
}

test('grok can start with an empty login directory', async () => {
  const cli = newFakeCLI(grokOK)
  await new GrokEngine(path(cli.dir, 'cli')).signedOut('/empty').run(always, request())
  expect(cli.read('env0').split('\n')).toEqual(expect.arrayContaining(['GROK_HOME=/empty', 'XAI_API_KEY=']))
})

for (const [title, name, body, environment] of [
  ['signed out', 'grok', `echo 'Not signed in. Run grok login' >&2; exit 1`, true],
  ['cut off', 'grok', `echo '{"type":"system","subtype":"init","session_id":"g-1"}'`, false],
  ['no fitting answer', 'grok', `echo '{"type":"result","subtype":"error_max_structured_output_retries","is_error":true,"errors":["x"],"result":""}'`, false],
  ['model text', 'grok', `echo '{"type":"result","subtype":"success","result":"rate limit"}'; exit 1`, false],
  ['empty', 'grok', `echo '{"type":"result","subtype":"success","result":""}'`, false],
  ['signed out', 'agy', `echo '{"event":"result","result":{"status":"ERROR","error":"authentication required"}}'; exit 1`, true],
  ['quota', 'agy', `echo '{"event":"result","result":{"status":"ERROR","error":"quota exceeded for model"}}'; exit 1`, true],
  ['other error', 'agy', `echo '{"event":"result","result":{"status":"ERROR","error":"boom"}}'`, false],
  ['waits', 'agy', `echo '{"event":"result","result":{"status":"WAITING","response":"rate limit"}}'`, false],
  ['cut off', 'agy', `echo '{"event":"init","conversation_id":"c-1"}'`, false],
  ['plain', 'agy', `echo boom >&2; exit 2`, false],
] as const) {
  test(`${name} errors: ${title}`, async () => {
    const e = await attempt(() => newFakeCLI(body).engines[name]!.run(always, request()))
    expect(e).toBeInstanceOf(Fault)
    expect(isKind(e, 'environment')).toBe(environment)
    if (title === 'cut off') expect([isKind(e, 'badAnswer'), resultOf(e)?.session]).toEqual([true, name === 'grok' ? 'g-1' : 'c-1'])
  })
}

test('every engine has a name', () => {
  expect(Object.keys(newEngines(configOf({}), '/home')).sort()).toEqual([...engineNames].sort())
})
