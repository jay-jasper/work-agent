import {randomUUID} from 'node:crypto'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join as path} from 'node:path'
import type {Config} from '../config.ts'
import {chain, Fault, isKind, text, wrap, type Kind} from '../errors.ts'
import {environ, runGroup, type Ran} from '../proc.ts'
import {decode, type Schema} from '../schema.ts'
import {within} from '../sync.ts'
import {AgyEngine, GrokEngine} from './clis.ts'

export interface RunRequest {
  role: string
  dir: string
  prompt: string
  /** JSON Schema as text. Without it the answer is plain text. */
  schema?: string
  /** Continues an earlier session. */
  session?: string
  write?: boolean
  /** What a writing session may run. */
  commands?: string[]
  /** Milliseconds. Without it only the signal ends the session. */
  timeout?: number
  /** Only answers from the prompt. */
  noTools?: boolean
  /** Only claude. Without it the one that the program uses by itself. */
  model?: 'haiku'
  /** Attachments outside dir, with absolute paths. Images among them are shown to the model. */
  files?: string[]
}

export interface RunResult {
  text: string
  json?: unknown
  session: string
  costUSD: number
  costKnown: boolean
  /** The tool calls that the program refused, in its own words. */
  denied: string
}

export interface Engine {
  readonly name: string
  run(signal: AbortSignal, req: RunRequest): Promise<RunResult>
}

/** An engine with a program on this machine. */
export interface Installed extends Engine {
  readonly bin: string
  /** The arguments of a session, with placeholders for what only a run knows. */
  args(req: RunRequest): string[]
  /** The engine with an empty login directory. */
  signedOut?(dir: string): Engine
}

/** A failed session. result has its id and its cost so far, if they are known. */
export class SessionFault extends Fault {
  result?: RunResult
}

export function resultOf(e: unknown): RunResult | undefined {
  for (const x of chain(e)) if (x instanceof SessionFault && x.result) return x.result
}

/** The error e of a session that got as far as result. */
export function failed(result: RunResult, e: unknown): SessionFault {
  const f = new SessionFault(text(e), [], e)
  f.result = result
  return f
}

export const newResult = (given: Partial<RunResult> = {}): RunResult => ({text: '', session: '', costUSD: 0, costKnown: false, denied: '', ...given})

export const badAnswer = (why: string, cause?: unknown): Fault => new Fault(`回答不合格: ${why}`, 'badAnswer', cause)

/** JSON as Go writes it, because arguments and the digests of them have to be the same in both versions. */
export const enc = (v: unknown): string =>
  JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

export const engineNames = ['claude', 'codex', 'grok', 'agy'] as const

/** The engines by name. home is the absolute flow data directory. */
export function newEngines(cfg: Config, home: string): Record<string, Engine> {
  const r = cfg.dispatcher.runners
  return {
    claude: new ClaudeEngine(r.claude.bin || 'claude'),
    codex: new CodexEngine(r.codex.bin || 'codex', home),
    grok: new GrokEngine(r.grok.bin || 'grok'),
    agy: new AgyEngine(r.agy.bin || 'agy'),
  }
}

const BASE_ENV = `HOME PATH USER LOGNAME SHELL LANG TERM TMPDIR SSL_CERT_FILE SSL_CERT_DIR
  HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy
  GOPATH GOMODCACHE GOPROXY GOPRIVATE GONOSUMDB GOTOOLCHAIN`.split(/\s+/)

const ENGINE_ENV = new Map([
  ['claude', ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR']],
  ['codex', ['OPENAI_API_KEY', 'CODEX_HOME']],
  ['grok', ['XAI_API_KEY', 'GROK_HOME']],
])

/** The allowed part of the environment. An empty engine means test commands, which get no credentials. */
export function cleanEnv(engine: string): Record<string, string> {
  const allowed = [...BASE_ENV, ...(ENGINE_ENV.get(engine) ?? [])]
  return Object.fromEntries(Object.entries(environ()).filter(([k]) => k.startsWith('LC_') || allowed.includes(k)))
}

const claudeOutput: Schema = {type: 'object', properties: {
  subtype: {type: 'string'}, is_error: {type: 'boolean'}, session_id: {type: 'string'}, total_cost_usd: {type: 'number'}, result: {type: 'string'},
}}
interface ClaudeOutput { subtype: string; is_error: boolean; session_id: string; total_cost_usd: number; result: string }

export class ClaudeEngine implements Installed {
  readonly name = 'claude'
  /** env is added to the environment of the sessions. */
  constructor(readonly bin: string, readonly env: Record<string, string> = {}) {}

  signedOut(dir: string): Engine {
    return new ClaudeEngine(this.bin, {CLAUDE_CONFIG_DIR: dir, ANTHROPIC_API_KEY: ''})
  }

  args(req: RunRequest): string[] {
    const args = ['--print', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config']
    if (req.write) {
      args.push('--permission-mode', 'acceptEdits', '--tools', 'Read,Edit,Write,Grep,Glob,Bash')
      if (req.commands?.length) args.push('--allowedTools', ...req.commands.map(c => `Bash(${c})`))
    } else if (req.noTools) args.push('--permission-mode', 'dontAsk', '--tools', '')
    else args.push('--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob')
    if (req.files?.[0]) args.push('--add-dir', dirname(req.files[0]))
    if (req.schema) args.push('--json-schema', req.schema)
    if (req.session) args.push('--resume', req.session)
    if (req.model) args.push('--model', req.model)
    return args
  }

  async run(signal: AbortSignal, req: RunRequest): Promise<RunResult> {
    // Chosen here, because a session that is cut off prints nothing, and then nobody could go on with it. It is not part
    // of args: the doctor's results are kept by those, and an id allows nothing.
    const id = req.session || randomUUID()
    const args = [...this.args(req), ...(req.session ? [] : ['--session-id', id])]
    const p = await runCLI(signal, this.bin, args, {...cleanEnv('claude'), ...this.env}, req)
    let raw: Record<string, unknown>
    let out: ClaudeOutput
    try {
      raw = JSON.parse(p.stdout) as Record<string, unknown>
      out = decode<ClaudeOutput>(claudeOutput, raw, false)
    } catch (e) {
      if (p.error) throw failed(newResult({session: id}), p.error)
      if (p.exit) throw sessionError('claude', 0, p.stderr + p.stdout, '', p.exit)
      throw badAnswer(`claude 输出无法解析: ${text(e)}`, e)
    }
    const costKnown = raw.total_cost_usd !== undefined && raw.total_cost_usd !== null
    const denied = raw.permission_denials === undefined ? '' : enc(raw.permission_denials)
    const res = newResult({text: out.result, session: out.session_id, costUSD: out.total_cost_usd, costKnown, denied})
    if (p.error) throw failed(res, p.error)
    if (out.subtype === 'error_max_structured_output_retries') throw failed(res, badAnswer('claude 没能给出符合 schema 的结果'))
    if (out.is_error) {
      const status = String(raw.api_error_status)
      throw failed(res, sessionError('claude', /^\d+$/.test(status) ? Number(status) : 0, `${p.stderr}\n${out.result || out.subtype}`, '', p.exit))
    }
    if (p.exit) throw failed(res, sessionError('claude', 0, p.stderr, '', p.exit))
    return answered('claude', req, res, raw.structured_output)
  }
}

const codexEvent: Schema = {type: 'object', properties: {
  type: {type: 'string'}, thread_id: {type: 'string'}, message: {type: 'string'}, error: {type: 'object', properties: {message: {type: 'string'}}},
}}
interface CodexEvent { type: string; thread_id: string; message: string; error: {message: string} }

export class CodexEngine implements Installed {
  readonly name = 'codex'
  readonly #cache: string
  constructor(readonly bin: string, readonly home: string, readonly env: Record<string, string> = {}) {
    this.#cache = path(home, 'gocache')
  }

  signedOut(dir: string): Engine {
    return new CodexEngine(this.bin, this.home, {CODEX_HOME: dir, OPENAI_API_KEY: ''})
  }

  /** The arguments of a session that writes its answer to the file answer. */
  args(req: RunRequest, answer = 'ANSWER', schemaFile = 'SCHEMA'): string[] {
    const sandbox = req.write ? 'workspace-write' : 'read-only'
    const args = ['exec']
    if (req.session) args.push('resume')
    // User .rules files can allow commands to run outside the sandbox, so they are ignored like the config. Hooks run
    // outside it too, and codex reads the user's hooks.json even without the config that would switch them off.
    args.push('--ignore-user-config', '--ignore-rules', '--disable', 'hooks', '-c', 'web_search="disabled"')
    // `exec resume` has no --sandbox and no --add-dir
    if (req.session) args.push('-c', `sandbox_mode="${sandbox}"`)
    else args.push('--sandbox', sandbox)
    if (req.write) {
      args.push('-c', 'sandbox_workspace_write.network_access=false')
      if (req.session) args.push('-c', `sandbox_workspace_write.writable_roots=${enc([this.#cache])}`)
      else args.push('--add-dir', this.#cache)
    }
    for (const f of req.files ?? []) if (!f.endsWith('.txt')) args.push(`--image=${f}`)
    args.push('--json', '-o', answer)
    if (req.schema) args.push('--output-schema', schemaFile)
    if (req.session) args.push(req.session)
    return [...args, '-']
  }

  async run(signal: AbortSignal, req: RunRequest): Promise<RunResult> {
    const tmp = attemptTo('创建临时目录失败', () => mkdtempSync(path(tmpdir(), 'flow-codex-')))
    try {
      return await this.#session(signal, req, path(tmp, 'answer'), path(tmp, 'schema.json'))
    } finally {
      rmSync(tmp, {recursive: true, force: true})
    }
  }

  async #session(signal: AbortSignal, req: RunRequest, answer: string, schemaFile: string): Promise<RunResult> {
    const env = {...cleanEnv('codex'), ...this.env}
    if (req.write) {
      attemptTo('创建 Go 构建缓存目录失败', () => mkdirSync(this.#cache, {recursive: true, mode: 0o700}))
      env.GOCACHE = this.#cache
    }
    if (req.schema) attemptTo('写入 schema 失败', () => writeFileSync(schemaFile, req.schema!, {mode: 0o600}))
    const p = await runCLI(signal, this.bin, this.args(req, answer, schemaFile), env, req)

    const res = newResult({session: req.session ?? ''})
    let failure = '' // of turn.failed
    let lastError = '' // of an error event with nothing after it
    let plain = ''
    for (const line of lines(p.stdout)) {
      let ev: CodexEvent
      try {
        ev = decode<CodexEvent>(codexEvent, JSON.parse(line), false)
      } catch {
        plain += line
        continue
      }
      if (ev.type === 'error') {
        lastError = ev.message
        continue
      }
      if (ev.type === 'thread.started') res.session = ev.thread_id
      if (ev.type === 'turn.failed') failure = ev.error.message || lastError || 'turn.failed'
      lastError = '' // the session went on, so the error was a reconnect or similar
    }
    const other = p.stderr + plain
    if (p.error) throw failed(res, p.error)
    if (failure) throw failed(res, sessionError('codex', 0, failure, other, p.exit))
    if (p.exit) throw failed(res, sessionError('codex', 0, `${other}\n${lastError}`, '', p.exit))
    try {
      res.text = readFileSync(answer, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw failed(res, wrap('读取 codex 结果失败', e))
    }
    if (res.text.trim() === '') throw failed(res, badAnswer('codex 返回为空'))
    if (req.schema) {
      try {
        res.json = JSON.parse(res.text)
      } catch (e) {
        throw failed(res, badAnswer('codex 返回的不是 JSON', e))
      }
    }
    return res
  }
}

export function attemptTo<T>(what: string, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    throw wrap(what, e)
  }
}

/** The lines of s with their ends. */
export const lines = (s: string): string[] => s.split(/(?<=\n)/)

/** Puts the structured answer of a session that ended well into res, or says what is missing. */
export function answered(engine: string, req: RunRequest, res: RunResult, answer: unknown): RunResult {
  if (!req.schema) {
    if (res.text.trim() === '') throw failed(res, badAnswer(`${engine} 返回为空`))
    return res
  }
  if (answer === undefined || answer === null) throw failed(res, badAnswer(`${engine} 没有返回结构化结果`))
  res.json = answer
  return res
}

/** Runs one session. After a timeout or a cancellation the output so far comes back together with the error. */
export async function runCLI(signal: AbortSignal, bin: string, args: string[], env: Record<string, string>, req: RunRequest): Promise<Ran> {
  if (req.session?.startsWith('-')) throw new Fault(`会话编号无效: ${JSON.stringify(req.session)}`)
  // A missing directory looks like a missing program when it is started, but only the latter is an environment failure.
  attemptTo('工作目录不可用', () => statSync(req.dir))
  const limited = within(signal, req.timeout ?? 0)
  const ran = await runGroup(limited, {argv: [bin, ...args], cwd: req.dir, env, stdin: req.prompt, what: '会话'})
  if (ran.error && !limited.aborted) throw ran.error
  return ran
}

const quotaText = /(usage|spend|session|weekly)[ _-]limit|spend cap|out of (usage )?credits|hit your [a-z0-9 -]{0,60}limit|quota|credit balance/i
const passingText = new RegExp(
  'rate[ _-]limit|too many requests|overloaded|service unavailable|enotfound|econnrefused|econnreset|etimedout|request timed out|no such host|' +
  'could not resolve|connection (refused|reset|error)|network (error|is unreachable)|stream disconnected|error sending request|' +
  'unable to connect|fetch failed', 'i')

const environmentText = new RegExp(
  'not (signed|logged) in|authentication required|run /login|invalid api key|unauthorized|' +
  'failed to authenticate|could not be refreshed|(log|sign) in again|token (was |has been |has |is )?(revoked|expired)|' +
  '(usage|rate|spend)[ _-]limit|spend cap|out of (usage )?credits|hit your [a-z0-9 -]{0,60}limit|quota|' +
  'credit balance|too many requests|overloaded|service unavailable|' +
  'enotfound|econnrefused|econnreset|etimedout|request timed out|no such host|could not resolve|connection (refused|reset|error)|' +
  'network (error|is unreachable)|stream disconnected|error sending request|unable to connect|fetch failed', 'i')

/**
 * The only place that tells environment failures from ordinary ones. cause must be the program's own error text, never
 * model output; other is only shown.
 */
export function sessionError(engine: string, status: number, cause: string, other: string, exit?: Fault): Fault {
  const environment = environmentText.test(cause) || status >= 500 || [401, 402, 403, 408, 429].includes(status)
  const kinds: Kind[] = !environment ? [] : ['environment']
  if (quotaText.test(cause)) kinds.push('quota')
  else if (passingText.test(cause) || status >= 500 || status === 408 || status === 429) kinds.push('passing')
  const detail = lastPart(`${other}\n${cause}`.trim()) // cause last, so that truncation keeps it
  return new Fault(`${engine} 会话失败: ${exit ? `${exit.message} ${detail}`.trim() : detail}`, kinds, exit)
}

/** Reports that a session was cut off by something that goes away again, so that it says nothing about the work. */
export const cutOff = (e: unknown): boolean => (['quota', 'passing', 'timeout'] as const).some(k => isKind(e, k))

/** Reports that an engine has no session of the id that it should go on with. Claude and Codex say it in their own words. */
export const lostSession = (e: unknown): boolean => /no (conversation|rollout|saved session)\b.{0,30}found/i.test(text(e))

/** Keeps the end of a long text for an error message. */
export function lastPart(s: string): string {
  const b = Buffer.from(s)
  if (b.length <= 2000) return s
  let from = b.length - 2000
  while ((b[from]! & 0xc0) === 0x80) from++ // not in the middle of a character
  return b.subarray(from).toString()
}

/** Checks an answer against its schema and validate, which throws if the answer makes no sense. */
export function decodeStrict<T>(json: unknown, schema: Schema, validate?: (v: T) => void): T {
  if (json === undefined || json === null) throw new Fault('不是有效的 JSON 结果')
  const v = decode<T>(schema, json)
  validate?.(v)
  return v
}

/**
 * Runs req and checks the answer strictly. A bad answer is asked for once more; the timeout and the cost cover both
 * sessions.
 */
export async function runJSON<T>(
  signal: AbortSignal, e: Engine, req: RunRequest, schema: Schema, validate?: (v: T) => void,
): Promise<{value: T; result: RunResult}> {
  const limited = within(signal, req.timeout ?? 0)
  const once = async (r: RunRequest) => {
    const result = await e.run(limited, {...r, schema: JSON.stringify(schema)})
    try {
      return {value: decodeStrict(result.json, schema, validate), result}
    } catch (bad) {
      throw failed(result, badAnswer(text(bad), bad))
    }
  }
  try {
    return await once(req)
  } catch (bad) {
    if (!isKind(bad, 'badAnswer')) throw bad
    const first = resultOf(bad) ?? newResult()
    const note = `你上一次的回答没有通过校验（${text(bad)}）。请只按要求的 JSON 结构重新给出完整结果。`
    const both = (r: RunResult): RunResult => ({...r, costUSD: r.costUSD + first.costUSD, costKnown: r.costKnown && first.costKnown})
    try {
      const second = await once(first.session ? {...req, session: first.session, prompt: note} : {...req, prompt: `${req.prompt}\n\n${note}`})
      return {value: second.value, result: both(second.result)}
    } catch (again) {
      throw failed(both(resultOf(again) ?? newResult({session: first.session})), again)
    }
  }
}
