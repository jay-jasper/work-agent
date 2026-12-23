import {
  chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {tmpdir} from 'node:os'
import {basename, dirname, join, resolve, sep} from 'node:path'
import {Fault, text, wrap} from './errors.ts'
import {environ, runGroup} from './proc.ts'

// Registers an MCP server in the agent tools on this machine.

/** What to register. env entries are KEY=value. */
export interface Server { name: string; args: string[]; env: string[] }

export const agentTools: readonly {name: string; display: string}[] = [
  {name: 'claude', display: 'Claude Code'}, {name: 'codex', display: 'Codex'}, {name: 'agy', display: 'Antigravity (agy)'}, {name: 'grok',
  display: 'Grok'},
  {name: 'cursor', display: 'Cursor'},
]

export type Run = (name: string, args: readonly string[]) => Promise<void>

/**
 * Runs a command. Its output is dropped and the error carries only the exit status: the tools may print lines of their
 * config, secrets included.
 */
export const execRun: Run = async (name, args) => {
  const {error, exit} = await runGroup(new AbortController().signal, {argv: [name, ...args], cwd: process.cwd(), env: environ()})
  if (error) throw error
  if (exit) throw new Fault(`${name} 退出状态 ${text(exit).replace('exit status ', '')}`)
}

/** The files a tool may keep its MCP servers in; the first is where an install goes. */
function configPaths(tool: string, home: string): [string, ...string[]] {
  switch (tool) {
    case 'claude':
      return [join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json')]
    case 'codex':
      return [join(process.env.CODEX_HOME || join(home, '.codex'), 'config.toml')]
    case 'agy':
      return [join(home, '.gemini/config/mcp_config.json'), join(home, '.gemini/antigravity-cli/mcp_config.json')]
    case 'grok':
      return [join(home, '.grok/config.toml')]
    default:
      return [join(home, '.cursor/mcp.json')]
  }
}

export const toolConfig = (tool: string, home: string): string => configPaths(tool, home)[0]

/** The arguments of `<tool> mcp add`. Flags come before the name: agy requires it and claude's -e takes several values. */
export function addArgs(tool: string, bin: string, s: Server): string[] {
  const env = (flag: string) => s.env.flatMap(e => [flag, e])
  const rest = ['--', bin, ...s.args]
  if (tool === 'claude') return ['mcp', 'add', '-s', 'user', s.name, ...env('-e'), ...rest]
  if (tool === 'grok') return ['mcp', 'add', '-s', 'user', ...env('-e'), s.name, ...rest]
  return ['mcp', 'add', ...env('--env'), s.name, ...rest]
}

const removeArgs = (tool: string, name: string): string[] => ['mcp', 'remove', ...(tool === 'claude' ? ['-s', 'user'] : []), name]

/** Flags stay readable; other arguments with a leading dash are values. */
const quote = (a: string): string =>
  a === '' || (a.startsWith('-') && !/^--?[a-z-]*$/.test(a)) || /[ \t\n'"$\\`;&|<>()*?#~[\]{}!]/.test(a) ? `'${a.replaceAll("'", `'\\''`)}'` : a

/** Renders a command for display, quoting what needs it. */
export const shell = (name: string, args: readonly string[]): string => [name, ...args.map(quote)].join(' ')

/**
 * Returns the commands register runs, none for cursor. Only claude refuses an existing name, so only claude removes
 * first; codex, agy and grok update in place.
 */
export function plan(tool: string, bin: string, home: string, s: Server): string[][] {
  if (tool === 'cursor') return []
  const had = servers(tool, home, false).some(f => f.name === s.name && f.project === '')
  return [...(tool === 'claude' && had ? [removeArgs(tool, s.name)] : []), addArgs(tool, bin, s)]
}

/** Adds the server to a tool, replacing an entry of the same name. */
export async function register(tool: string, bin: string, home: string, s: Server, run: Run): Promise<void> {
  if (tool === 'cursor') return mergeCursor(toolConfig(tool, home), bin, s)
  const cmds = plan(tool, bin, home, s)
  for (const [i, c] of cmds.entries()) {
    try {
      await run(tool, c)
    } catch (e) {
      if (i < cmds.length - 1) throw wrap(`移除已有的 ${s.name} 失败，原条目没有改动`, e)
      if (cmds.length > 1) {
        throw new Fault(`已有的 ${s.name} 已被移除，但重新添加失败，现在 ${tool} 里没有这一项: ${text(e)}\n请手动执行: ${shell(tool, c)}`, [], e)
      }
      throw new Fault(`添加失败: ${text(e)}\n可手动执行: ${shell(tool, c)}`, [], e)
    }
  }
}

/** A configured server. project is the path of a server that claude has for one project, '' for the user's. */
export interface Found { name: string; project: string; command: string; args: string[] }

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Reads the servers a tool has configured, in a stable order. Only config files are read, never printed; what cannot
 * be read gives none. With projects, those that claude has for projects count too.
 */
export function servers(tool: string, home: string, projects: boolean): Found[] {
  const out: Found[] = []
  for (const path of configPaths(tool, home)) {
    try {
      const data = readFileSync(path, 'utf8')
      if (tool === 'codex' || tool === 'grok') {
        out.push(...tomlServers(data))
        continue
      }
      const root = JSON.parse(data) as Record<string, unknown>
      out.push(...jsonServers(root, ''))
      if (projects) for (const [dir, p] of Object.entries(object(root.projects))) out.push(...jsonServers(object(p), dir))
    } catch {
      // Not there, or not readable.
    }
  }
  // The first file wins for a name seen in several.
  return out.filter((f, i) => out.findIndex(x => x.name === f.name && x.project === f.project) === i)
    .sort((a, b) => order(a.project, b.project) || order(a.name, b.name))
}

const object = (v: unknown): Record<string, unknown> =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

const jsonServers = (m: Record<string, unknown>, project: string): Found[] => Object.entries(object(m.mcpServers)).map(([name, v]) => {
  const {command, args} = object(v)
  return {
    name, project, command: typeof command === 'string' ? command : '',
    args: Array.isArray(args) ? args.filter((x): x is string => typeof x === 'string') : [],
  }
})

const quotedStrings = (s: string): string[] => [...s.matchAll(/"([^"]*)"|'([^']*)'/g)].map(m => (m[1] ?? '') + (m[2] ?? ''))

/**
 * A narrow line scan of [mcp_servers.NAME] tables, which never fails on the rest of the file.
 * shortcut: multi-line strings and inline tables are not understood, so such servers show up without command or args.
 */
function tomlServers(data: string): Found[] {
  const out = new Map<string, Found>()
  let cur: Found | undefined
  let args: string | undefined
  const add = (part: string) => {
    args = (args ?? '') + part
    if (!part.includes(']')) return
    cur!.args = quotedStrings(args)
    args = undefined
  }
  for (const line of data.split('\n').map(l => l.trim())) {
    if (args !== undefined) add(line)
    else if (line.startsWith('[')) {
      const name = tomlTable(line)
      cur = name === '' ? undefined : (out.get(name) ?? {name, project: '', command: '', args: []})
      if (cur) out.set(name, cur)
    } else if (cur && line.includes('=')) {
      const at = line.indexOf('=')
      const key = line.slice(0, at).trim()
      const val = line.slice(at + 1)
      if (key === 'command') cur.command = quotedStrings(val)[0] ?? cur.command
      else if (key === 'args') add(val)
    }
  }
  return [...out.values()]
}

/** The server name of a `[mcp_servers.NAME]` header, or '' for anything else, including sub-tables. */
function tomlTable(line: string): string {
  const m = /^\[mcp_servers\.\s*(?:"([^"]*)"|'([^']*)'|([^\s."'[\]#]+))\s*\]\s*(?:#.*)?$/.exec(line)
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? ''
}

/**
 * Finds the old work-agent MCP server: one called work-agent, or work-agent run with mcp but without --flow. Unreadable
 * or unknown content gives none.
 */
export const oldServers = (tool: string, home: string): Found[] => servers(tool, home, true).filter(f =>
  f.name === 'work-agent' || (basename(f.command, '.exe') === 'work-agent' && f.args.includes('mcp') && !f.args.includes('--flow')))

/** Explains the risk of the old server and how to remove it. It never removes anything. */
export function oldServerWarning(tool: string, home: string, old: readonly Found[]): string {
  const how = (f: Found): string => {
    if (tool === 'cursor') return `编辑 ${toolConfig(tool, home)}，删除 mcpServers 里的 ${f.name}`
    if (f.project !== '') return `cd ${quote(f.project)} && ${shell(tool, ['mcp', 'remove', '-s', 'local', f.name])}`
    return shell(tool, removeArgs(tool, f.name))
  }
  return '  注意：这个工具里有旧的 work-agent 服务。它的问答工具能执行 /do 和 /merge，等于绕过了批准环节；建议移除（本命令不会替你移除）：\n' +
    old.map(f => `    ${how(f)}\n`).join('')
}

function real(p: string): string | undefined {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

/** Refuses a program that will vanish or that is no program of its own. Symlinks are resolved for this check only. */
export function checkBinary(path: string): void {
  const temps = [tmpdir(), real(tmpdir()), '/tmp', '/private/tmp'].filter(t => t !== undefined).map(t => resolve(t))
  for (const p of [path, real(path) ?? path]) {
    if (temps.some(t => p.startsWith(t + sep))) throw new Fault(`${path} 在临时目录里，之后会被清掉。请先 bun run build，再用编译出来的文件执行`)
    if (/^bun(?:\.exe)?$/.test(basename(p))) throw new Fault('现在是用 bun 直接运行源码。请先 bun run build，再用编译出来的文件执行')
  }
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

function backupName(path: string): string {
  const d = new Date()
  const day = `${pad(d.getFullYear(), 4)}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
  return `${path}.bak-${day}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/**
 * Writes the server into a Cursor-style mcp.json. Unknown fields, key order and the file mode are kept; the old content
 * is backed up first and the new one replaces it through a temporary file. It changes nothing when the entry is already
 * right.
 */
export function mergeCursor(given: string, bin: string, s: Server): void {
  let path = given
  if (lstatSync(given, {throwIfNoEntry: false})) {
    try {
      path = realpathSync(given)
    } catch (e) {
      throw wrap(`${given} 是符号链接，但目标无法读取，没有改动`, e)
    }
  }
  const existing = statSync(path, {throwIfNoEntry: false})
  const data = existing ? readFileSync(path) : undefined
  let top: Members = new Map()
  if (data && data.toString().trim() !== '') {
    try {
      top = parseObject(data.toString())
    } catch (e) {
      throw wrap(`${path} 不是合法的 JSON 对象，没有改动`, e)
    }
  }
  let all: Members = new Map()
  const raw = top.get('mcpServers')
  if (raw !== undefined && raw !== 'null') {
    try {
      all = parseObject(raw)
    } catch (e) {
      throw wrap(`${path} 里的 mcpServers 不是对象，没有改动`, e)
    }
  }
  const old = all.get(s.name)
  const want = mergeEntry(old, bin, s)
  if (old !== undefined && Bun.deepEquals(JSON.parse(old), JSON.parse(want))) return
  all.set(s.name, want)
  top.set('mcpServers', encodeObject(all))

  let mode = 0o600
  if (existing && data) {
    mode = existing.mode & 0o777
    try {
      const name = backupName(path)
      for (let i = 0; ; i++) {
        try {
          writeFileSync(i === 0 ? name : `${name}-${i}`, data, {mode, flag: 'wx'})
          break
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        }
      }
    } catch (e) {
      throw wrap('备份失败，没有改动', e)
    }
  } else mkdirSync(dirname(path), {recursive: true, mode: 0o755})
  const temp = join(dirname(path), `.mcp-${randomBytes(6).toString('hex')}.tmp`)
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      writeFileSync(fd, `${indent(encodeObject(top))}\n`)
    } finally {
      closeSync(fd)
    }
    chmodSync(temp, mode)
    renameSync(temp, path)
  } finally {
    rmSync(temp, {force: true})
  }
}

/** The members of a JSON object in their order, with their values as text, so that nothing in them changes. */
type Members = Map<string, string>

const tokens = (json: string): string[] => json.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? []

function parseObject(json: string | undefined): Members {
  const v = JSON.parse(json ?? 'null') as unknown // checks all of it
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Fault('不是 JSON 对象')
  const out: Members = new Map()
  let depth = 0
  let key: string | undefined
  let value = ''
  for (const t of tokens(json!)) {
    const closes = t === '}' || t === ']'
    if (depth === 1 && (t === ',' || closes)) {
      if (key !== undefined) out.set(key, value)
      key = undefined
      value = ''
    } else if (depth === 1 && key === undefined) key = JSON.parse(t) as string
    else if (depth > 1 || (depth === 1 && !(t === ':' && value === ''))) value += t
    if (t === '{' || t === '[') depth++
    else if (closes) depth--
  }
  return out
}

const encodeObject = (m: Members): string => `{${[...m].map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`

/** Lays JSON out without a change to any value. */
function indent(json: string): string {
  let out = ''
  let depth = 0
  const all = tokens(json)
  all.forEach((t, i) => {
    const empty = /[}\]]/.test(all[i + 1] ?? '')
    const line = () => `\n${'  '.repeat(depth)}`
    if (t === '{' || t === '[') {
      depth++
      out += t + (empty ? '' : line())
    } else if (t === '}' || t === ']') {
      depth--
      out += (/[{[]/.test(all[i - 1] ?? '') ? '' : line()) + t
    } else out += t === ',' ? `,${line()}` : t === ':' ? ': ' : t
  })
  return out
}

/** Sets command, args and our env values in an existing entry and keeps every other field and env value. */
function mergeEntry(old: string | undefined, bin: string, s: Server): string {
  const known = (json: string | undefined): Members => {
    try {
      return parseObject(json)
    } catch {
      return new Map()
    }
  }
  const entry = known(old)
  entry.set('command', JSON.stringify(bin))
  entry.set('args', JSON.stringify(s.args))
  if (s.env.length > 0) {
    const env = known(entry.get('env'))
    for (const e of s.env) {
      const at = e.indexOf('=')
      env.set(e.slice(0, at), JSON.stringify(e.slice(at + 1)))
    }
    entry.set('env', encodeObject(env))
  }
  return encodeObject(entry)
}
