import {mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join as path} from 'node:path'
import {decode, type Schema} from '../schema.ts'
import {
  answered, attemptTo, badAnswer, cleanEnv, enc, failed, lastPart, lines, newResult, runCLI, sessionError,
  type Engine, type Installed, type RunRequest, type RunResult,
} from './engine.ts'

/** Keeps out what the user set up for other tools. */
const GROK_QUIET = {
  GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CURSOR_HOOKS_ENABLED: '0', GROK_CLAUDE_MCPS_ENABLED: '0',
  GROK_CURSOR_MCPS_ENABLED: '0', GROK_MANAGED_MCPS_ENABLED: '0', GROK_WORKFLOWS: '0',
}

const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const str: Schema = {type: 'string'}

const grokEvent = obj({type: str, subtype: str, session_id: str, tool_call: obj({function: obj({result: obj({})})})})
interface GrokEvent { type: string; subtype: string; session_id: string }
const grokEnd = obj({subtype: str, is_error: {type: 'boolean'}, result: str, errors: {type: 'array', items: str}})
interface GrokEnd { subtype: string; is_error: boolean; result: string; errors: string[] }

/**
 * Grok Build. Its sandbox does not cut off the network on macOS, so a writer gets a list of commands, like claude, on
 * top of the sandbox.
 */
export class GrokEngine implements Installed {
  readonly name = 'grok'
  constructor(readonly bin: string, readonly env: Record<string, string> = {}) {}

  signedOut(dir: string): Engine {
    return new GrokEngine(this.bin, {GROK_HOME: dir, XAI_API_KEY: ''})
  }

  args(req: RunRequest): string[] {
    const args = ['--output-format', 'stream-json', '--verbatim', '--no-auto-update', '--no-memory', '--no-subagents', '--no-plan',
      '--disable-web-search', '--deny', 'MCPTool(*)']
    if (req.write) {
      args.push('--sandbox', 'workspace', '--permission-mode', 'acceptEdits',
        '--tools', 'read_file,grep,list_dir,write,search_replace,run_terminal_cmd')
      for (const c of req.commands ?? []) args.push('--allow', `Bash(${c})`)
    } else if (req.noTools) args.push('--sandbox', 'read-only', '--permission-mode', 'dontAsk', '--deny', '*')
    else args.push('--sandbox', 'read-only', '--permission-mode', 'dontAsk', '--tools', 'read_file,grep,list_dir')
    if (req.files?.[0]) args.push('--allow', `Read(${dirname(req.files[0])}/**)`) // --add-dir does not go with --resume
    if (req.schema) args.push('--json-schema', req.schema)
    if (req.session) args.push('--resume', req.session)
    return [...args, '-p'] // without a value it reads the prompt from stdin
  }

  async run(signal: AbortSignal, req: RunRequest): Promise<RunResult> {
    const env: Record<string, string> = {...cleanEnv('grok'), ...GROK_QUIET}
    if (req.write) { // the sandbox lets it write to the temp directory, but not to the usual cache
      const cache = path(tmpdir(), 'flow-grok-gocache')
      attemptTo('创建 Go 构建缓存目录失败', () => mkdirSync(cache, {recursive: true, mode: 0o700}))
      env.GOCACHE = cache
    }
    const p = await runCLI(signal, this.bin, this.args(req), {...env, ...this.env}, req)
    const res = newResult({session: req.session ?? ''})
    let end: GrokEnd | undefined
    let answer: unknown
    let plain = ''
    const refused: unknown[] = []
    for (const line of lines(p.stdout)) {
      let raw: {tool_call?: {function?: {result?: {error?: unknown}}}; structured_output?: unknown}
      let ev: GrokEvent
      try {
        raw = JSON.parse(line)
        ev = decode<GrokEvent>(grokEvent, raw, false)
      } catch {
        plain += line
        continue
      }
      res.session = ev.session_id || res.session
      if (ev.type === 'tool_call' && ev.subtype === 'completed' && raw.tool_call?.function?.result?.error !== undefined) refused.push(raw)
      if (ev.type === 'result') {
        try {
          end = decode<GrokEnd>(grokEnd, raw, false)
          answer = raw.structured_output
        } catch {
          end = undefined
        }
      }
    }
    res.text = end?.result ?? ''
    res.denied = denials(refused, '')
    if (p.error) throw failed(res, p.error)
    if (p.exit) throw failed(res, sessionError('grok', 0, `${p.stderr}\n${plain}`, '', p.exit))
    if (!end) throw failed(res, badAnswer(`grok 没有给出结果: ${lastPart(`${p.stderr}\n${plain}`)}`))
    if (end.subtype === 'error_max_structured_output_retries') throw failed(res, badAnswer('grok 没能给出符合 schema 的结果'))
    if (end.is_error) throw failed(res, sessionError('grok', 0, end.errors.join('; ') || end.subtype, p.stderr))
    return answered('grok', req, res, answer)
  }
}

const agyEvent = obj({event: str, conversation_id: str, step_update: obj({tool_info: obj({})})})
interface AgyEvent { event: string; conversation_id: string }
const agyEnd = obj({status: str, response: str, error: str})
interface AgyEnd { status: string; response: string; error: string }

/** Escapes what has a meaning in a regular expression of Go, which agy uses. */
const quoteMeta = (s: string): string => s.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&')

/** Antigravity CLI. */
export class AgyEngine implements Installed {
  readonly name = 'agy'
  constructor(readonly bin: string) {}

  args(req: RunRequest): string[] {
    // Rules here come on top of the ones that the user saved. Those cannot weaken a deny, but a command that the user
    // allowed for all sessions runs in a writer too; the doctor notices if it matters.
    const allow: string[] = []
    const deny = ['read_url(*)', 'execute_url(*)', 'mcp(*)']
    if (req.write) allow.push(...(req.commands ?? []).map(c => `command(regex:^${quoteMeta(c)}$)`))
    else {
      deny.push('write_file(*)', 'command(*)')
      if (req.noTools) deny.push('read_file(*)')
    }
    if (req.files?.[0] && !req.noTools) allow.push(`read_file(${dirname(req.files[0])})`)
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--no-server',
      '--sandbox', '--mode', req.write ? 'accept-edits' : 'plan', '--settings', enc({permissions: {allow, deny}, toolPermission: 'request-review'})]
    if (req.schema) args.push('--json-schema', req.schema)
    if (req.session) args.push('--conversation', req.session)
    return args
  }

  async run(signal: AbortSignal, req: RunRequest): Promise<RunResult> {
    const prompt = `${enc({event: 'user', message: {content: req.prompt}})}\n`
    const p = await runCLI(signal, this.bin, this.args(req), cleanEnv('agy'), {...req, prompt})
    const res = newResult({session: req.session ?? ''})
    let end: AgyEnd | undefined
    let answer: unknown
    let plain = ''
    const refused: unknown[] = []
    for (const line of lines(p.stdout)) {
      let raw: {step_update?: {tool_info?: {error?: unknown}}; result?: {structured_output?: unknown}}
      let ev: AgyEvent
      try {
        raw = JSON.parse(line)
        ev = decode<AgyEvent>(agyEvent, raw, false)
      } catch {
        plain += line
        continue
      }
      res.session = ev.conversation_id || res.session
      if ((raw.step_update?.tool_info?.error ?? null) !== null) refused.push(raw)
      if (ev.event === 'result') {
        try {
          end = decode<AgyEnd>(agyEnd, raw.result, false)
          answer = raw.result?.structured_output
        } catch {
          end = undefined
        }
      }
    }
    res.denied = denials(refused, p.stderr) // it names the tools that it refused on stderr
    res.text = end?.response ?? ''
    if (p.error) throw failed(res, p.error)
    if (end && end.status !== 'SUCCESS') throw failed(res, sessionError('agy', 0, end.error || end.status, p.stderr, p.exit))
    if (p.exit) throw failed(res, sessionError('agy', 0, `${p.stderr}\n${plain}`, '', p.exit))
    if (!end) throw failed(res, badAnswer(`agy 没有给出结果: ${lastPart(`${p.stderr}\n${plain}`)}`))
    return answered('agy', req, res, answer)
  }
}

const denials = (calls: unknown[], notes: string): string => (calls.length === 0 ? notes : `${enc(calls)}\n${notes}`).trim()
