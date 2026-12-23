import {afterEach, expect, setDefaultTimeout, test} from 'bun:test'
import {existsSync, statSync} from 'node:fs'
import {dirname, join as path} from 'node:path'
import {attempt, Fault, isKind, text} from '../../src/errors.ts'
import {
  ClaudeEngine, CodexEngine, cleanEnv, enc, failed, lastPart, newResult, resultOf, runJSON, type Engine, type RunRequest, type RunResult,
} from '../../src/flow/engine.ts'
import {grace} from '../../src/proc.ts'
import type {Schema} from '../../src/schema.ts'
import {sleep} from '../../src/sync.ts'
import {always, fakeEngine, newFakeCLI, tempDir} from './fake.ts'

setDefaultTimeout(60_000)

const claudeOK = `echo '{"type":"result","subtype":"success","is_error":false,"api_error_status":null,"session_id":"s-1","total_cost_usd":0.084072,"result":"about rate limit","structured_output":{"a":1}}'`
const codexOK = `echo '{"type":"thread.started","thread_id":"t-1"}'
echo '{"type":"turn.started"}'
echo '{"type":"item.completed","item":{"type":"error","message":"skills budget, rate limit"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1}}'
printf '{"a":1}' > "$out"`
const okBody = {claude: claudeOK, codex: codexOK}
const both = ['claude', 'codex'] as const

const request = (more: Partial<RunRequest> = {}): RunRequest => ({role: '', dir: tempDir(), prompt: 'hi', timeout: 20_000, ...more})

const CODEX = ['--ignore-user-config', '--ignore-rules', '--disable', 'hooks', '-c', 'web_search="disabled"']
const CLAUDE = ['--print', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config']

const usualGrace = grace.ms
const usualEnv = {...process.env}
afterEach(() => {
  grace.ms = usualGrace
  for (const k of Object.keys(process.env)) if (!(k in usualEnv)) delete process.env[k]
  Object.assign(process.env, usualEnv)
})

test('the prompt goes through stdin', async () => {
  const prompt = '--dangerously-skip-permissions 你好'
  for (const name of both) {
    const cli = newFakeCLI(okBody[name])
    await cli.engines[name]!.run(always, request({prompt}))
    expect(cli.read('stdin0')).toBe(prompt)
    expect(cli.read('args0')).not.toMatch(/你好|dangerously/)
  }
})

/** Replaces the paths that differ in each run. */
const codexArgs = (args: string[]): string[] => args.map((a, i) => (['-o', '--output-schema'].includes(args[i - 1] ?? '') ? 'FILE' : a))

/** Without the id that the engine gave a new session. */
const claudeArgs = (args: string[]): string[] => {
  expect(args.at(-2)).toBe('--session-id')
  expect(args.at(-1)).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  return args.slice(0, -2)
}

test('the arguments of a reading session', async () => {
  const schema = '{"type":"object"}'
  let cli = newFakeCLI(claudeOK)
  await cli.engines.claude!.run(always, request({schema}))
  expect(claudeArgs(cli.args('args0'))).toEqual([...CLAUDE, '--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob', '--json-schema', schema])

  cli = newFakeCLI(codexOK)
  await cli.engines.codex!.run(always, request({schema}))
  expect(codexArgs(cli.args('args0'))).toEqual(['exec', ...CODEX, '--sandbox', 'read-only', '--json', '-o', 'FILE', '--output-schema', 'FILE', '-'])
  expect(cli.read('schema0')).toBe(schema)
})

test('the arguments of writing and resumed sessions', async () => {
  let cli = newFakeCLI(claudeOK)
  const write = {write: true, session: 's-1', commands: ['go test ./...', 'go vet ./...']}
  await cli.engines.claude!.run(always, request(write))
  expect(cli.args('args0')).toEqual([...CLAUDE, '--permission-mode', 'acceptEdits', '--tools', 'Read,Edit,Write,Grep,Glob,Bash',
    '--allowedTools', 'Bash(go test ./...)', 'Bash(go vet ./...)', '--resume', 's-1'])

  cli = newFakeCLI(codexOK)
  const cache = path(cli.home, 'gocache')
  const NO_NET = ['-c', 'sandbox_workspace_write.network_access=false']
  const cases = [
    {write: true, session: '', want: ['exec', ...CODEX, '--sandbox', 'workspace-write', ...NO_NET, '--add-dir', cache, '--json', '-o', 'FILE', '-']},
    {write: true, session: 't-1', want: ['exec', 'resume', ...CODEX, '-c', 'sandbox_mode="workspace-write"', ...NO_NET,
      '-c', `sandbox_workspace_write.writable_roots=["${cache}"]`, '--json', '-o', 'FILE', 't-1', '-']},
    {write: false, session: 't-1', want: ['exec', 'resume', ...CODEX, '-c', 'sandbox_mode="read-only"', '--json', '-o', 'FILE', 't-1', '-']},
  ]
  for (const [i, c] of cases.entries()) {
    await cli.engines.codex!.run(always, request({...write, write: c.write, session: c.session}))
    expect(codexArgs(cli.args(`args${i}`))).toEqual(c.want)
    expect(cli.read(`env${i}`).includes(`GOCACHE=${cache}\n`)).toBe(c.write)
  }
  expect(statSync(cache).isDirectory()).toBe(true)
  const args = cli.args('args0')
  expect(existsSync(dirname(args[args.indexOf('-o') + 1]!))).toBe(false)
})

test('the arguments for attached files and for sessions without tools', async () => {
  const files = ['/f/1/1.png', '/f/1/2.txt']
  let cli = newFakeCLI(claudeOK)
  await cli.engines.claude!.run(always, request({files}))
  expect(claudeArgs(cli.args('args0'))).toEqual([...CLAUDE, '--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob', '--add-dir', '/f/1'])
  await cli.engines.claude!.run(always, request({noTools: true}))
  expect(claudeArgs(cli.args('args1'))).toEqual([...CLAUDE, '--permission-mode', 'dontAsk', '--tools', ''])
  cli = newFakeCLI(codexOK)
  await cli.engines.codex!.run(always, request({files}))
  expect(codexArgs(cli.args('args0'))).toEqual(['exec', ...CODEX, '--sandbox', 'read-only', '--image=/f/1/1.png', '--json', '-o', 'FILE', '-'])
})

test('a flag is no session id', async () => {
  for (const name of both) {
    const cli = newFakeCLI(okBody[name])
    expect(cli.engines[name]!.run(always, request({session: '--dangerously-skip-permissions'}))).rejects.toThrow('会话编号无效')
    expect(cli.has('args0')).toBe(false)
  }
})

test('results are read', async () => {
  const want: Record<string, RunResult> = {
    claude: {text: 'about rate limit', json: {a: 1}, session: 's-1', costUSD: 0.084072, costKnown: true, denied: ''},
    codex: {text: '{"a":1}', json: {a: 1}, session: 't-1', costUSD: 0, costKnown: false, denied: ''},
  }
  for (const name of both) expect(await newFakeCLI(okBody[name]).engines[name]!.run(always, request({schema: '{}'}))).toEqual(want[name]!)
  const denied = newFakeCLI(`echo '{"result":"x","permission_denials":[{"tool_name":"Bash"}]}'`)
  expect((await denied.engines.claude!.run(always, request())).denied).toBe('[{"tool_name":"Bash"}]')
})

const failures: [title: string, engines: string, body: string, environment: boolean][] = [
  ['not signed in', 'claude codex', `echo 'Not signed in' >&2; exit 1`, true],
  ['invalid key on stdout', 'claude codex', `echo 'Invalid API key'; exit 1`, true],
  ['usage limit', 'claude codex', `echo 'usage limit reached' >&2; exit 1`, true],
  ['rate limit', 'claude codex', `echo 'rate limit exceeded' >&2; exit 1`, true],
  ['network', 'claude codex', `echo 'getaddrinfo ENOTFOUND api.example.com' >&2; exit 1`, true],
  ['claude error result', 'claude', `echo '{"type":"result","is_error":true,"result":"Invalid API key"}'; exit 1`, true],
  ['claude api status', 'claude', `echo '{"type":"result","is_error":true,"api_error_status":429,"result":"x"}'`, true],
  ['codex turn failed', 'codex', `echo '{"type":"turn.failed","error":{"message":"usage limit"}}'; exit 1`, true],
  ['codex token refresh', 'codex', `echo '{"type":"turn.failed","error":{"message":"Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again."}}'; exit 1`, true],
  ['codex token refresh, bare', 'codex', `echo 'Your access token could not be refreshed. Please log out and sign in again.' >&2; exit 1`, true],
  ['codex token revoked', 'codex', `echo 'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.' >&2; exit 1`, true],
  ['codex request timeout', 'codex', `echo '{"type":"turn.failed","error":{"message":"request timed out"}}'; exit 1`, true],
  ['claude session expired', 'claude', `echo '{"type":"result","is_error":true,"result":"Failed to authenticate: OAuth session expired and could not be refreshed"}'; exit 1`, true],
  ['claude token revoked', 'claude', `echo '{"type":"result","is_error":true,"result":"OAuth token revoked"}'; exit 1`, true],
  ['claude spend limit', 'claude', `echo '{"type":"result","is_error":true,"result":"spend limit reached"}'; exit 1`, true],
  ['claude session limit', 'claude', `echo '{"type":"result","is_error":true,"result":"You have hit your session limit"}'; exit 1`, true],
  ['codex credits', 'codex', `echo '{"type":"turn.failed","error":{"message":"Your workspace is out of credits."}}'; exit 1`, true],
  ['codex test output in failed run', 'codex', `echo '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"request timed out"}}'; echo 'tests timed out' >&2; exit 1`, false],
  ['claude test output in failed run', 'claude', `echo '{"type":"result","is_error":false,"result":"go test: request timed out"}'; exit 1`, false],
  ['codex recovered error, other cause', 'codex', `echo '{"type":"error","message":"stream disconnected, reconnecting 1/5"}'; echo '{"type":"turn.started"}'; echo boom >&2; exit 1`, false],
  ['codex final failure over noisy stderr', 'codex', `echo 'stream disconnected, retrying' >&2; echo '{"type":"turn.failed","error":{"message":"boom"}}'; exit 1`, false],
  ['codex last error event', 'codex', `echo '{"type":"error","message":"stream disconnected"}'; exit 1`, true],
  ['plain failure', 'claude codex', `echo 'boom' >&2; exit 3`, false],
  ['claude bad request', 'claude', `echo '{"type":"result","is_error":true,"api_error_status":400,"result":"prompt too long"}'; exit 1`, false],
  ['codex model text in failed run', 'codex', `echo '{"type":"item.completed","item":{"type":"agent_message","text":"rate limit"}}'; exit 1`, false],
  ['claude model text in failed run', 'claude', `echo '{"type":"result","is_error":false,"result":"rate limit"}'; exit 1`, false],
  ['unparsable', 'claude codex', `echo 'rate limit'`, false],
  ['empty', 'claude codex', ``, false],
  ['empty claude result', 'claude', `echo '{"type":"result","is_error":false,"result":""}'`, false],
]
for (const [title, engines, body, environment] of failures) {
  test(`environment errors: ${title}`, async () => {
    for (const name of engines.split(' ')) {
      const e = await attempt(() => newFakeCLI(body).engines[name]!.run(always, request()))
      expect(e).toBeInstanceOf(Fault)
      expect([name, isKind(e, 'environment')]).toEqual([name, environment])
    }
  })
}

test('a program that is not there is an environment error', async () => {
  expect(isKind(await attempt(() => new ClaudeEngine('/no/such/claude').run(always, request())), 'environment')).toBe(true)
})

test('an error keeps its cause', async () => {
  const cli = newFakeCLI(`echo '{"type":"error","message":"reconnecting 1/5"}'
echo '{"type":"turn.started"}'
echo 'real cause' >&2
exit 1`)
  expect(cli.engines.codex!.run(always, request())).rejects.toThrow('codex 会话失败: exit status 1 real cause')
})

test('a missing directory is no environment error', async () => {
  const cli = newFakeCLI(claudeOK)
  for (const e of Object.values(cli.engines)) {
    const err = await attempt(() => e.run(always, request({dir: path(tempDir(), 'gone')})))
    expect(text(err)).toStartWith('工作目录不可用')
    expect(isKind(err, 'environment')).toBe(false)
  }
})

for (const [name, session, body] of [
  ['codex', 't-1', `echo '{"type":"thread.started","thread_id":"t-1"}'; : > "$d/ready"; sleep 60`],
  ['claude', 's-1', `${claudeOK}; : > "$d/ready"; sleep 60`],
] as const) {
  for (const timeout of [true, false]) {
    test(`an interrupted ${name} session is known, ${timeout ? 'timeout' : 'cancelled'}`, async () => {
      grace.ms = 200
      const cli = newFakeCLI(body)
      const stop = new AbortController()
      const running = attempt(() => cli.engines[name]!.run(stop.signal, request(timeout ? {timeout: 2000} : {})))
      if (!timeout) {
        for (let i = 0; i < 1000 && !cli.has('ready'); i++) await sleep(10)
        stop.abort()
      }
      const e = await running
      expect([isKind(e, 'timeout'), isKind(e, 'environment'), isKind(e, 'cancelled')]).toEqual([timeout, timeout, !timeout])
      expect(resultOf(e)?.session).toBe(session)
      if (name === 'claude') expect(resultOf(e)?.costUSD).toBe(0.084072)
    })
  }
}

test('a resumed session is known even when nothing was printed', async () => {
  grace.ms = 200
  const e = await attempt(() => newFakeCLI('sleep 60').engines.claude!.run(always, request({session: 's-0', timeout: 500})))
  expect(resultOf(e)?.session).toBe('s-0')
})

/** Starts a grandchild that ignores SIGTERM and keeps stdout open. */
const stubborn = `sh -c 'trap "" TERM; echo $$ > "$0/pid"; while :; do sleep 1; done' "$d" &
while [ ! -s "$d/pid" ]; do sleep 0.05; done
`

async function expectGone(pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await sleep(20)
  }
  process.kill(pid, 'SIGKILL')
  throw new Error(`grandchild ${pid} survived`)
}

test('a timeout ends the whole group', async () => {
  grace.ms = 200
  const cli = newFakeCLI(`${stubborn}sleep 60`)
  const start = Date.now()
  expect(isKind(await attempt(() => cli.engines.claude!.run(always, request({timeout: 5000}))), 'environment')).toBe(true)
  expect(Date.now() - start).toBeLessThan(10_000)
  await expectGone(Number(cli.read('pid')))
})

test('a child that is left over does not hang the session', async () => {
  grace.ms = 200
  const cli = newFakeCLI(stubborn + claudeOK)
  await cli.engines.claude!.run(always, request())
  await expectGone(Number(cli.read('pid')))
})

test('a cancellation is no environment error', async () => {
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 200)
  const e = await attempt(() => newFakeCLI('sleep 60').engines.codex!.run(stop.signal, request()))
  expect([isKind(e, 'cancelled'), isKind(e, 'environment'), isKind(e, 'timeout')]).toEqual([true, false, false])
})

test('sessions get only the allowed environment', async () => {
  const COMMON = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY',
    'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
    'GOPATH', 'GOMODCACHE', 'GOPROXY', 'GOPRIVATE', 'GONOSUMDB', 'GOTOOLCHAIN', 'LC_ALL', 'LC_CTYPE']
  const own: Record<string, string[]> = {
    claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR'],
    codex: ['OPENAI_API_KEY', 'CODEX_HOME'], grok: ['XAI_API_KEY', 'GROK_HOME'],
    agy: [], '': [],
  }
  const secret = ['DB_DSN', 'AWS_SECRET_ACCESS_KEY', 'GOFLAGS', 'GOCACHE', 'NODE_OPTIONS', 'path', 'constructor']
  const fake = Object.fromEntries([...COMMON, ...Object.values(own).flat(), ...secret].map(k => [k, 'v']))
  const usual = {...process.env}
  try {
    for (const k of Object.keys(process.env)) delete process.env[k]
    Object.assign(process.env, fake)
    for (const [engine, keys] of Object.entries(own))
      expect([engine, Object.keys(cleanEnv(engine)).sort()]).toEqual([engine, [...COMMON, ...keys].sort()])
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k]
    Object.assign(process.env, usual)
  }

  Object.assign(process.env, {DB_DSN: 'v', ANTHROPIC_API_KEY: 'v'})
  const cli = newFakeCLI(claudeOK)
  await cli.engines.claude!.run(always, request())
  expect(cli.read('env0')).toContain('ANTHROPIC_API_KEY=v\n')
  expect(cli.read('env0')).not.toContain('DB_DSN')
})

test('an engine can start with an empty login directory', async () => {
  process.env.ANTHROPIC_API_KEY = 'v'
  process.env.OPENAI_API_KEY = 'v'
  for (const [name, dir, key] of [['claude', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY'], ['codex', 'CODEX_HOME', 'OPENAI_API_KEY']] as const) {
    const cli = newFakeCLI(okBody[name])
    await (cli.engines[name] as ClaudeEngine | CodexEngine).signedOut('/empty').run(always, request())
    expect(cli.read('env0').split('\n')).toEqual(expect.arrayContaining([`${dir}=/empty`, `${key}=`]))
  }
})

interface Verdict { ok: boolean; note: string }
const verdict: Schema = {
  type: 'object', properties: {ok: {type: 'boolean'}, note: {type: 'string'}}, required: ['ok', 'note'], additionalProperties: false,
}
const notStale = (v: Verdict) => {
  if (v.note === 'stale') throw new Error('缺少 ok')
}

for (const [title, bad] of [
  ['unknown field', {ok: true, extra: 1}], ['wrong type', {ok: 'yes'}],
  ['refused by validate', {note: 'stale'}], ['null', null], ['empty', undefined],
] as const) {
  test(`a bad answer is asked for once more: ${title}`, async () => {
    let answers: unknown[] = [bad, {ok: true}]
    let reqs: RunRequest[] = []
    const e = fakeEngine(r => {
      reqs.push(r)
      return newResult({json: answers[reqs.length - 1], session: 's', costUSD: 1, costKnown: true})
    })
    const {value, result} = await runJSON<Verdict>(always, e, {role: 'reviewer', dir: '', prompt: 'p'}, verdict, notStale)
    expect(value).toEqual({ok: true, note: ''})
    expect(reqs).toMatchObject([{prompt: 'p', schema: JSON.stringify(verdict)}, {session: 's', role: 'reviewer', schema: JSON.stringify(verdict)}])
    expect(reqs[1]?.prompt).toMatch(/^你上一次的回答没有通过校验（回答不合格: .+）。请只按要求的 JSON 结构重新给出完整结果。$/)
    expect(result).toMatchObject({costUSD: 2, costKnown: true})

    answers = [bad, bad, {ok: true}]
    reqs = []
    const err = await attempt(() => runJSON<Verdict>(always, e, {role: '', dir: '', prompt: ''}, verdict, notStale))
    expect([isKind(err, 'badAnswer'), isKind(err, 'environment'), reqs.length]).toEqual([true, false, 2])
    expect(resultOf(err)).toMatchObject({session: 's', costUSD: 2, costKnown: true})
  })
}

test('text behind the JSON is a bad answer', async () => {
  const cli = newFakeCLI(`printf '{"ok":true} x' > "$out"`)
  const err = await attempt(() => cli.engines.codex!.run(always, request({schema: '{}'})))
  expect(isKind(err, 'badAnswer')).toBe(true)
  expect(resultOf(err)?.text).toBe('{"ok":true} x')
})

test('a retry after a bad answer of the program stays in its sandbox', async () => {
  // The first answer file is empty, so run itself reports the bad answer.
  const cli = newFakeCLI(`echo '{"type":"thread.started","thread_id":"t-1"}'
[ "$n" = 0 ] || printf '{"ok":true}' > "$out"`)
  expect((await runJSON<Verdict>(always, cli.engines.codex!, request(), verdict)).value.ok).toBe(true)
  expect(cli.args('args1')).toContain('sandbox_mode="read-only"')
  expect(cli.args('args1').slice(-2)).toEqual(['t-1', '-'])
})

test('without a session the whole question is asked again', async () => {
  const prompts: string[] = []
  const e = fakeEngine(r => {
    prompts.push(r.prompt)
    return newResult()
  })
  await attempt(() => runJSON(always, e, request(), verdict))
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toStartWith('hi\n\n你上一次的回答')
})

test('other errors are not asked about again', async () => {
  let calls = 0
  const e = fakeEngine(() => {
    calls++
    throw failed(newResult({session: 's', costUSD: 3}), new Fault('x', 'environment'))
  })
  const err = await attempt(() => runJSON(always, e, request(), verdict))
  expect([isKind(err, 'environment'), calls, resultOf(err)?.costUSD]).toEqual([true, 1, 3])
})

test('both sessions share one time limit', async () => {
  const seen: AbortSignal[] = []
  const e: Engine = {name: 'fake', run: async signal => {
    seen.push(signal)
    return newResult()
  }}
  expect(await attempt(() => runJSON(always, e, request({timeout: 300}), verdict))).toBeDefined()
  expect([seen.length, seen[0] === seen[1], seen[0] === always, seen[0]?.aborted]).toEqual([2, true, false, false])
  for (let i = 0; i < 200 && !seen[0]!.aborted; i++) await sleep(10)
  expect(seen[0]!.aborted).toBe(true)
})

test('text is cut and encoded like in Go', () => {
  expect(lastPart('短')).toBe('短')
  expect(lastPart(`a${'短'.repeat(1000)}`)).toBe('短'.repeat(666))
  expect(enc({a: '<&>\u2028'})).toBe('{"a":"\\u003c\\u0026\\u003e\\u2028"}')
})
