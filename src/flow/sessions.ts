import {Database, type SQLQueryBindings} from 'bun:sqlite'
import {chmodSync, closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync} from 'node:fs'
import {lstat, open, readdir} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename, dirname, isAbsolute, join as path, relative} from 'node:path'
import {createInterface} from 'node:readline'
import {setImmediate as turn} from 'node:timers/promises'
import type {Config, RepoPlace} from '../config.ts'
import {attempt, Fault, join, text, wrap} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'
import {sleep} from '../sync.ts'
import {shorten} from './api.ts'
import type {Daemon} from './daemon.ts'
import {oneLine} from './history.ts'
import {placeOf} from './repos.ts'
import {sorted} from './rules.ts'
import {addDays, dayText} from './todos.ts'

// The first version of the program, in Go, reads and writes the same file. Do not change a table without a way back.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, offset INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
	tool TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, title TEXT NOT NULL,
	model TEXT NOT NULL, headless INTEGER NOT NULL, started INTEGER NOT NULL, seen INTEGER NOT NULL,
	PRIMARY KEY (tool, id)
);
CREATE TABLE IF NOT EXISTS usage (
	id TEXT PRIMARY KEY, tool TEXT NOT NULL, session TEXT NOT NULL, day TEXT NOT NULL, model TEXT NOT NULL, rate TEXT NOT NULL,
	input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_5m INTEGER NOT NULL, cache_1h INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_day ON usage(day);
CREATE INDEX IF NOT EXISTS usage_session ON usage(tool, session);`

type Tool = 'claude' | 'codex'

/** A row of the table sessions. Times are in milliseconds, 0 when not known. headless: started by a program. */
interface Session {
  tool: Tool
  id: string
  cwd: string
  repo: string
  branch: string
  title: string
  model: string
  headless: number
  started: number
  seen: number
}

export interface Tokens { Input: number; Output: number; CacheRead: number; Cache5m: number; Cache1h: number }

/** Sums up a day, repository and model. */
export interface UsageRow {
  Day: string
  Repo: string
  Tool: string
  Model: string
  Tokens: Tokens
  Cost: number
  Priced: boolean
  /** By the agents of this program. */
  Task: boolean
}

export interface SessionRow {
  Tool: string
  ID: string
  CWD: string
  Repo: string
  Branch: string
  Title: string
  Model: string
  Headless: boolean
  Started: Date
  Seen: Date
  /** recent for a CLI that does not say more. */
  Now: 'busy' | 'idle' | 'recent' | ''
  /** Of this program. */
  Task: number
  /** Resumes it in a terminal. */
  Command: string
  Output: number
  Cost: number
  Priced: boolean
}

const str: Schema = {type: 'string'}
const int: Schema = {type: 'integer'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

const claudeSchema = obj({
  type: str, sessionId: str, cwd: str, gitBranch: str, timestamp: str, entrypoint: str, aiTitle: str,
  message: obj({
    id: str, model: str,
    usage: obj({
      input_tokens: int, output_tokens: int, cache_read_input_tokens: int, cache_creation_input_tokens: int, speed: str,
      cache_creation: obj({ephemeral_5m_input_tokens: int, ephemeral_1h_input_tokens: int}),
    }),
  }),
})
interface ClaudeLine {
  type: string; sessionId: string; cwd: string; gitBranch: string; timestamp: string; entrypoint: string; aiTitle: string
  message: {
    id: string; model: string
    usage: {
      input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; speed: string
      cache_creation: {ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number}
    }
  }
}

const codexSchema = obj({
  timestamp: str,
  payload: obj({
    cwd: str, originator: str, model: str, role: str, git: obj({branch: str}),
    info: obj({
      total_token_usage: obj({total_tokens: int}), last_token_usage: obj({input_tokens: int, cached_input_tokens: int, output_tokens: int}),
    }),
  }),
})
interface CodexLine {
  timestamp: string
  payload: {
    cwd: string; originator: string; model: string; role: string; git: {branch: string}
    info: {total_token_usage: {total_tokens: number}; last_token_usage: {input_tokens: number; cached_input_tokens: number; output_tokens: number}}
  }
}

/** What decode does not keep: whether something is there, and content, which has several forms. */
interface RawLine { message?: {content?: unknown; usage?: unknown}; payload?: {content?: unknown; info?: unknown} }

/** Lines worth decoding have one of these. Quotes inside a JSON string are escaped, so a text cannot look like one. */
const WANTED: Record<Tool, Buffer[]> = {
  claude: ['"type":"assistant"', '"type":"user"', '"type":"ai-title"'].map(s => Buffer.from(s)),
  codex: ['"type":"session_meta"', '"type":"turn_context"', '"type":"token_count"', '"role":"user"'].map(s => Buffer.from(s)),
}

/** How a message begins that a program wrote in the name of the user. */
const BY_PROGRAM = /^(?:<|# AGENTS\.md|Caveat:|Base directory for this skill)/

/** Returns the first text of a message, '' if there is none or a program wrote it. */
function said(content: unknown): string {
  const given: unknown = Array.isArray(content) ? (content[0] as {text?: unknown} | null)?.text : content
  if (typeof given !== 'string') return ''
  const what = given.trimStart().slice(0, 100_000) // a pasted log can be long, and only its first words count
  return BY_PROGRAM.test(what) ? '' : oneLine(what, 80)
}

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/

/** Milliseconds, 0 for no time. Throws for something else. */
function timeOf(s: string): number {
  if (s === '') return 0
  const at = TIME.test(s) ? Date.parse(s) : NaN
  if (Number.isNaN(at)) throw new Fault(`不是时间: ${s}`)
  return at
}

const CODEX_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/

/**
 * In dollars for a million tokens: input, output, reading the cache. From
 * https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-22. Writing to the cache costs 1.25 times the
 * input for 5 minutes and twice for an hour.
 */
const PRICES = new Map<string, readonly [number, number, number]>(Object.entries({
  'claude-fable-5-2': [8, 40, .2], 'claude-fable-5-1': [10, 50, .25], 'claude-fable-5': [10, 50, 1],
  'claude-opus-5-6': [4, 20, .2], 'claude-opus-5-5': [4, 20, .2], 'claude-opus-5': [5, 25, .5],
  'claude-opus-4-8': [5, 25, .5], 'claude-opus-4-7': [5, 25, .5], 'claude-opus-4-6': [5, 25, .5], 'claude-opus-4-5': [5, 25, .5],
  'claude-sonnet-5-6': [2, 10, .1], 'claude-sonnet-5-5': [2, 10, .1], 'claude-sonnet-5': [2, 10, .2],
  'claude-sonnet-4-6': [3, 15, .3], 'claude-sonnet-4-5': [3, 15, .3],
  'claude-haiku-5-5': [.1, .5, .01], 'claude-haiku-4-5': [1, 5, .1],
}))

const plainModel = (model: string): string => model.replace(/(?:\[1m\]|-20\d{6})+$/, '')

/** What the tokens cost at list prices, undefined for a model without a known price. A subscription is paid otherwise. */
export function costOf(given: string, rate: string, n: Tokens): number | undefined {
  const model = plainModel(given)
  const price = PRICES.get(model)
  if (!price) return undefined
  const [input, output, cacheRead] = price
  const factor = rate === 'fast' ? 2e-6 : rate === 'long' && model === 'claude-haiku-5-5' ? 5e-6 : 1e-6
  return factor * (input * (n.Input + 1.25 * n.Cache5m + 2 * n.Cache1h) + output * n.Output + cacheRead * n.CacheRead)
}

/** Lets others have their turn when the caller has kept the only thread for a while. */
function pauses(): () => Promise<void> {
  let since = performance.now()
  return async () => {
    if (performance.now() - since < 8) return
    await turn()
    since = performance.now()
  }
}

interface Sum { model: string; rate: string; Input: number; Output: number; CacheRead: number; Cache5m: number; Cache1h: number }
const SUMS = 'sum(input) Input, sum(output) Output, sum(cache_read) CacheRead, sum(cache_5m) Cache5m, sum(cache_1h) Cache1h'
const tokensOf = ({Input, Output, CacheRead, Cache5m, Cache1h}: Tokens): Tokens => ({Input, Output, CacheRead, Cache5m, Cache1h})

interface SaidLine {
  isMeta?: boolean
  isSidechain?: boolean
  message?: {role?: unknown; content?: unknown}
  payload?: {role?: unknown; content?: unknown}
}
/** Of one message, in bytes, and of all, in characters. */
const maxSaid = 8 << 10
const maxTranscript = 250_000

interface TranscriptFile { tool: Tool; path: string; from: number }

/** How much of a file is read and stored in one turn of the event loop, in bytes. */
const PIECE = 256 << 10

/**
 * Knows the sessions of Claude Code and Codex on this computer, also those the user started. It reads the files the
 * CLIs write and keeps the numbers in a database of its own, because the CLIs delete old files.
 */
export class Transcripts {
  /** When the last scan ended. */
  at = 0
  /** Files of the running scan. */
  done = 0
  total = 0
  problem = ''
  scanning = false
  readonly #db: Database

  /** claude and codex are the directories of the CLIs, root is workspace_root, places is the user's list. */
  constructor(file: string, readonly claude: string, readonly codex: string, readonly root: string, readonly places: readonly RepoPlace[] = []) {
    try {
      closeSync(openSync(file, 'a', 0o600)) // first, so that the file never exists with a looser mode
      chmodSync(file, 0o600)
      this.#db = new Database(file)
      for (const s of ['PRAGMA busy_timeout=5000', 'PRAGMA journal_mode=WAL', 'PRAGMA synchronous=NORMAL', SCHEMA]) this.#db.run(s)
      this.#rename()
    } catch (e) {
      throw wrap('打开数据库失败', e)
    }
  }

  /** Gives the sessions that are known already the names of the list, which may have changed. */
  #rename(): void {
    if (this.places.length === 0) return
    for (const {cwd, repo} of this.#all<{cwd: string; repo: string}>('SELECT DISTINCT cwd, repo FROM sessions')) {
      const name = placeOf(this.places, cwd)?.name
      if (name !== undefined && name !== repo) this.#run('UPDATE sessions SET repo = ? WHERE cwd = ?', name, cwd)
    }
  }

  /** The directories of the sessions, those used last first. */
  folders(): string[] {
    return this.#all<{cwd: string}>("SELECT cwd FROM sessions WHERE cwd <> '' GROUP BY cwd ORDER BY max(seen) DESC LIMIT 300").map(r => r.cwd)
  }

  close(): void {
    this.#db.close()
  }

  #all<T>(sql: string, ...args: SQLQueryBindings[]): T[] {
    return this.#db.query<T, SQLQueryBindings[]>(sql).all(...args)
  }

  #run(sql: string, ...args: SQLQueryBindings[]): void {
    this.#db.query<unknown, SQLQueryBindings[]>(sql).run(...args)
  }

  /** Reports whether the files have ever been read. Before the user first asks, nothing is. */
  known(): boolean {
    return this.#all('SELECT 1 FROM files LIMIT 1').length > 0
  }

  /** Reads what has been added to the files since the last time, unless that goes on already. Never throws. */
  async scan(signal: AbortSignal): Promise<void> {
    if (this.scanning) return
    this.scanning = true
    const failed = await attempt(() => this.#read(signal))
    this.at = Date.now()
    this.done = this.total = 0
    this.problem = failed === undefined || signal.aborted ? '' : text(failed)
    if (this.problem !== '') console.error(`[flow] 会话记录没读完: ${this.problem}`)
    this.scanning = false
  }

  async #read(signal: AbortSignal): Promise<void> {
    const offsets = new Map(this.#all<{path: string; offset: number}>('SELECT path, offset FROM files').map(f => [f.path, f.offset]))
    const todo: TranscriptFile[] = []
    // In the order of the names, because a message that two files have counts for the first.
    const walk = async (tool: Tool, dir: string): Promise<void> => {
      const entries = new Map((await readdir(dir, {withFileTypes: true}).catch(() => [])).map(e => [e.name, e])) // what cannot be read is left out
      for (const name of sorted(entries.keys())) {
        if (signal.aborted) return
        const e = entries.get(name)!
        const p = path(dir, name)
        if (e.isDirectory()) await walk(tool, p)
        if (!e.isFile() || !name.endsWith('.jsonl')) continue
        const size = (await lstat(p).catch(() => undefined))?.size
        const from = offsets.get(p) ?? 0
        // A smaller file was written anew; usage has ids, so nothing counts twice.
        if (size !== undefined && size !== from) todo.push({tool, path: p, from: size < from ? 0 : from})
      }
    }
    await walk('claude', path(this.claude, 'projects'))
    await walk('codex', path(this.codex, 'sessions'))
    this.total = todo.length
    const failures: unknown[] = []
    for (const f of todo) {
      const failed = await attempt(() => this.#readFile(signal, f))
      if (signal.aborted) return
      if (failed !== undefined) failures.push(wrap(f.path, failed))
      this.done++
    }
    const failed = join(...failures)
    if (failed) throw failed
  }

  /** Every piece is stored together with the offset behind it, so that a scan that is cut off goes on from there. */
  async #readFile(signal: AbortSignal, f: TranscriptFile): Promise<void> {
    const file = await open(f.path)
    try {
      const reading = new Reading(this.#db, f, dir => this.#repoOf(dir))
      const piece = Buffer.allocUnsafe(PIECE)
      let held: Buffer[] = [] // of a line whose end has not come yet
      let offset = f.from
      const store = (lines: Buffer) => this.#db.transaction(() => {
        for (let at = 0; at < lines.length;) {
          const end = lines.indexOf(10, at)
          reading.line(lines.subarray(at, end))
          at = end + 1
        }
        reading.save()
        offset += lines.length
        this.#run('INSERT INTO files VALUES (?,?) ON CONFLICT(path) DO UPDATE SET offset = excluded.offset', f.path, offset)
      }).immediate()
      for (let at = f.from; !signal.aborted;) {
        const {bytesRead} = await file.read(piece, 0, PIECE, at)
        if (bytesRead === 0) break // an unfinished line is for the next time
        at += bytesRead
        const part = piece.subarray(0, bytesRead)
        const end = part.lastIndexOf(10) + 1
        if (end > 0) {
          store(held.length > 0 ? Buffer.concat([...held, part.subarray(0, end)]) : part.subarray(0, end))
          held = []
        }
        if (end < part.length) held.push(Buffer.from(part.subarray(end)))
        await turn()
      }
      if (offset === f.from && !signal.aborted) store(Buffer.alloc(0)) // the file is known now
    } finally {
      await file.close()
    }
  }

  /** Names the repository of a directory, which may be gone by now. */
  #repoOf(given: string): string {
    const dir = given.split('/.worktrees/', 1)[0]!
    const place = placeOf(this.places, dir)
    if (place) return place.name
    if (isAbsolute(this.root) && isAbsolute(dir)) {
      const rel = relative(this.root, dir)
      if (rel !== '' && !rel.startsWith('..')) return rel.split('/', 1)[0]!
    }
    for (let d = dir; d.length > 1; d = dirname(d)) if (existsSync(path(d, '.git'))) return basename(d)
    return basename(dir) || '/'
  }

  /** Since a day, by day. */
  async usage(since: string): Promise<UsageRow[]> {
    const out: UsageRow[] = []
    const pause = pauses()
    // Day by day, because sqlite has the only thread while it sums up.
    for (const {day} of this.#all<{day: string}>('SELECT DISTINCT day FROM usage WHERE day >= ? ORDER BY day', since)) {
      await pause()
      for (const u of this.#all<Sum & {repo: string; tool: string; task: number}>(`SELECT
        coalesce(s.repo, '') repo, u.tool tool, u.model model, u.rate rate, coalesce(s.cwd, '') LIKE '%/.worktrees/%' task, ${SUMS}
        FROM usage u LEFT JOIN sessions s ON s.tool = u.tool AND s.id = u.session WHERE u.day = ? GROUP BY 1, 2, 3, 4, 5`, day)) {
        const cost = costOf(u.model, u.rate, u)
        out.push({
          Day: day, Repo: u.repo, Tool: u.tool, Model: plainModel(u.model), Tokens: tokensOf(u), Cost: cost ?? 0, Priced: cost !== undefined,
          Task: u.task === 1,
        })
      }
    }
    return out
  }

  session(tool: string, id: string): {title: string; repo: string} | undefined {
    return this.#all<{title: string; repo: string}>('SELECT title, repo FROM sessions WHERE tool = ? AND id = ?', tool, id)[0]
  }

  /** What the user and the agent said to each other, without what tools did. '' if the file is gone. */
  async said(tool: string, id: string): Promise<string> {
    if (!/^[\w-]+$/.test(id) || !this.session(tool, id)) return ''
    const file = this.#all<{path: string}>('SELECT path FROM files').map(f => f.path)
      .find(p => p.endsWith(`${id}.jsonl`) && p.startsWith(`${tool === 'codex' ? this.codex : this.claude}/`) && existsSync(p))
    if (file === undefined) return ''
    const all: string[] = []
    for await (const l of createInterface({input: createReadStream(file), crlfDelay: Infinity})) {
      let raw: SaidLine
      try {
        raw = JSON.parse(l) as SaidLine
      } catch {
        continue // cut off, or of a version that this program does not know
      }
      const {role, content} = (tool === 'codex' ? raw.payload : raw.message) ?? {}
      if ((role !== 'user' && role !== 'assistant') || raw.isMeta || raw.isSidechain) continue
      const parts = Array.isArray(content) ? content.map(c => (c as {text?: unknown} | null)?.text) : [content]
      const what = parts.filter(p => typeof p === 'string' && !BY_PROGRAM.test(p.trimStart())).join('\n').trim()
      if (what !== '') all.push(`${role === 'user' ? '用户' : 'agent'}：${shorten(what, maxSaid)}`)
    }
    const text = all.join('\n\n')
    // The end says how it came out, the beginning what it was about.
    return text.length <= maxTranscript ? text : `${text.slice(0, maxTranscript / 5)}\n\n…（中间的没有给出）\n\n${text.slice(-maxTranscript * 4 / 5)}`
  }

  /** The sessions of the last 30 days, the last used first. */
  async list(now: Date): Promise<SessionRow[]> {
    const running = this.running()
    const pause = pauses()
    const out: SessionRow[] = []
    for (const s of this.#all<Session>('SELECT * FROM sessions WHERE seen > ? ORDER BY seen DESC LIMIT 300', addDays(now, -30).getTime())) {
      const resume = `${s.tool === 'codex' ? 'codex resume' : 'claude --resume'} ${s.id}`
      const row: SessionRow = {
        Tool: s.tool, ID: s.id, CWD: s.cwd, Repo: s.repo, Branch: s.branch, Title: s.title, Model: s.model, Headless: s.headless !== 0,
        Started: new Date(s.started), Seen: new Date(s.seen),
        Now: s.tool === 'codex' && now.getTime() - s.seen < 2 * 60_000 ? 'recent' : running.get(s.id) ?? '',
        Task: Number(/\/\.worktrees\/flow-(\d+)(?:\/|$)/.exec(s.cwd)?.[1] ?? 0),
        Command: s.cwd === '' ? resume : `cd '${s.cwd.replaceAll("'", "'\\''")}' && ${resume}`,
        Output: 0, Cost: 0, Priced: true,
      }
      await pause()
      for (const u of this.#all<Sum>(`SELECT model, rate, ${SUMS} FROM usage WHERE tool = ? AND session = ? GROUP BY 1, 2`, s.tool, s.id)) {
        const cost = costOf(u.model, u.rate, u)
        row.Output += u.Output
        row.Cost += cost ?? 0
        row.Priced &&= cost !== undefined
      }
      out.push(row)
    }
    return out
  }

  /** The state of each Claude session that a living process has open. */
  running(): Map<string, 'busy' | 'idle'> {
    const out = new Map<string, 'busy' | 'idle'>()
    const dir = path(this.claude, 'sessions')
    let names: string[] = []
    try {
      names = sorted(readdirSync(dir)).filter(n => n.endsWith('.json'))
    } catch {
      // Claude Code has never run here.
    }
    for (const name of names) {
      try {
        const p = decode<{pid: number; sessionId: string; status: string}>(obj({pid: int, sessionId: str, status: str}),
          JSON.parse(readFileSync(path(dir, name), 'utf8')), false)
        if (p.pid > 0 && isAlive(p.pid)) out.set(p.sessionId, p.status === 'busy' ? 'busy' : 'idle')
      } catch {
        // Being written, or of a version that this program does not know.
      }
    }
    return out
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH' // the process of another user is alive too
  }
}

/** Takes the lines of one file into the database. */
class Reading {
  /** The one the last line was of. */
  #s: Session
  readonly #sub: boolean

  constructor(readonly db: Database, readonly f: TranscriptFile, readonly repoOf: (dir: string) => string) {
    this.#sub = f.path.includes('/subagents/')
    // Of Codex only the first line of the file names the session.
    this.#s = this.#load(f.tool === 'codex' ? CODEX_ID.exec(basename(f.path))?.[0] ?? '' : '')
  }

  #load(id: string): Session {
    return this.db.query<Session, [string, string]>('SELECT * FROM sessions WHERE tool = ? AND id = ?').get(this.f.tool, id) ??
      {tool: this.f.tool, id, cwd: '', repo: '', branch: '', title: '', model: '', headless: 0, started: 0, seen: 0}
  }

  save(): void {
    const s = this.#s
    if (s.id === '' || s.started === 0) return
    this.db.query<unknown, SQLQueryBindings[]>('INSERT OR REPLACE INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(s.tool, s.id, s.cwd, s.repo, s.branch, s.title, s.model, s.headless, s.started, s.seen)
  }

  line(b: Buffer): void {
    if (!WANTED[this.f.tool].some(w => b.includes(w))) return
    let raw: RawLine
    let l: ClaudeLine | CodexLine
    let at: number
    try {
      raw = JSON.parse(b.toString()) as RawLine
      l = decode<ClaudeLine | CodexLine>(this.f.tool === 'codex' ? codexSchema : claudeSchema, raw, false)
      at = timeOf(l.timestamp)
    } catch {
      return // of a version that this program does not know
    }
    if ('sessionId' in l && l.sessionId !== '' && l.sessionId !== this.#s.id) {
      this.save()
      this.#s = this.#load(l.sessionId)
    }
    const s = this.#s
    if (s.id === '') return
    const used = 'payload' in l ? this.#codex(l, raw) : this.#claude(l, raw)
    if (at !== 0) {
      if (s.started === 0 || at < s.started) s.started = at
      if (at > s.seen) s.seen = at
    }
    if (s.repo === '' && s.cwd !== '') s.repo = this.repoOf(s.cwd)
    if (!used) return
    const n = used.tokens
    const day = at === 0 ? '0001-01-01' : dayText(new Date(at))
    this.db.query<unknown, SQLQueryBindings[]>(
      'INSERT INTO usage VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET output = max(output, excluded.output)',
    ).run(used.id, s.tool, s.id, day, used.model, used.rate, n.Input, n.Output, n.CacheRead, n.Cache5m, n.Cache1h)
  }

  #codex({payload: p}: CodexLine, raw: RawLine): Used | undefined {
    const s = this.#s
    s.cwd = p.cwd || s.cwd
    s.branch = p.git.branch || s.branch
    s.model = p.model || s.model
    if (p.originator === 'codex_exec') s.headless = 1
    if (p.role === 'user' && s.title === '') s.title = said(raw.payload?.content)
    if (!raw.payload?.info) return undefined
    const last = p.info.last_token_usage
    return {
      id: `${s.id}/${p.info.total_token_usage.total_tokens}`, // it grows with every request, so it tells a repeated line from a new request
      model: s.model, rate: '',
      tokens: {
        Input: Math.max(0, last.input_tokens - last.cached_input_tokens), Output: last.output_tokens, CacheRead: last.cached_input_tokens,
        Cache5m: 0, Cache1h: 0,
      },
    }
  }

  #claude(l: ClaudeLine, raw: RawLine): Used | undefined {
    const s = this.#s
    const m = l.message
    if (!this.#sub) {
      s.cwd = l.cwd || s.cwd
      s.branch = l.gitBranch || s.branch
      s.title = l.aiTitle || s.title
      if (l.entrypoint.startsWith('sdk')) s.headless = 1
      if (l.type === 'user' && s.title === '') s.title = said(raw.message?.content)
      if (m.model !== '' && m.model !== '<synthetic>') s.model = m.model
    }
    if (!raw.message?.usage || m.id === '' || m.model === '<synthetic>') return undefined
    const u = m.usage
    const tokens: Tokens = {
      Input: u.input_tokens, Output: u.output_tokens, CacheRead: u.cache_read_input_tokens,
      Cache5m: u.cache_creation.ephemeral_5m_input_tokens, Cache1h: u.cache_creation.ephemeral_1h_input_tokens,
    }
    if (tokens.Cache5m + tokens.Cache1h === 0) tokens.Cache5m = u.cache_creation_input_tokens // older versions do not split it
    const long = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens > 100_000
    return {id: m.id, model: m.model, rate: u.speed === 'fast' ? 'fast' : long ? 'long' : '', tokens}
  }
}

interface Used { id: string; model: string; rate: string; tokens: Tokens }

/** What the page about sessions and usage shows. */
export interface SessionPage {
  Reading: boolean
  Done: number
  Total: number
  Problem: string
  Sessions: SessionRow[]
  Usage: UsageRow[]
}

/** Milliseconds. */
const RESCAN_AFTER = 15_000

export async function sessionPage(d: Daemon): Promise<SessionPage> {
  const x = d.agents
  if (!x) throw new Fault('会话记录打不开，daemon.log 里有原因')
  if (Date.now() - x.at > RESCAN_AFTER) {
    const enough = new AbortController()
    d.work.go(async () => {
      await x.scan(d.signal)
      enough.abort()
    })
    await sleep(700, enough.signal) // mostly there is little to read
  }
  const now = new Date()
  const {scanning: Reading, done: Done, total: Total, problem: Problem} = x
  return {Reading, Done, Total, Problem, Sessions: await x.list(now), Usage: await x.usage(dayText(addDays(now, -29)))}
}

/** Where the directories of Claude Code and Codex are. Tests replace it. */
export const agentHomes = {
  of: (): {claude: string; codex: string} => ({
    claude: process.env.CLAUDE_CONFIG_DIR || path(homedir(), '.claude'), codex: process.env.CODEX_HOME || path(homedir(), '.codex'),
  }),
}

export function openAgents(cfg: Config, home: string): Transcripts | undefined {
  const {claude, codex} = agentHomes.of()
  try {
    return new Transcripts(path(home, 'sessions.db'), claude, codex, cfg.dispatcher.workspace_root, cfg.dispatcher.repos)
  } catch (e) {
    console.error(`[flow] 会话记录打不开: ${text(e)}`)
    return undefined
  }
}

/** Keeps the numbers of files that a CLI may delete, once the user has opened the page. */
export async function rescan(d: Daemon): Promise<void> {
  const x = d.agents
  if (x && Date.now() - x.at > 10 * 60_000 && x.known()) await x.scan(d.signal)
}
