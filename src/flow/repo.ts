import {isUtf8} from 'node:buffer'
import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs'
import {dirname, isAbsolute, join, posix} from 'node:path'
import {Fault, text, wrap} from '../errors.ts'
import {environ, launch} from '../proc.ts'

/** The settings that a repository brings itself. Here and not in repofile.ts, because settings.ts needs it while it loads. */
export const REPO_FILE = '.work-agent.yaml'

const sequences = new RegExp(
  '(?:[\\0-\\x7f]|[\\xc2-\\xdf][\\x80-\\xbf]|\\xe0[\\xa0-\\xbf][\\x80-\\xbf]|[\\xe1-\\xec\\xee\\xef][\\x80-\\xbf]{2}|' +
  '\\xed[\\x80-\\x9f][\\x80-\\xbf]|\\xf0[\\x90-\\xbf][\\x80-\\xbf]{2}|' +
  '[\\xf1-\\xf3][\\x80-\\xbf]{3}|\\xf4[\\x80-\\x8f][\\x80-\\xbf]{2}){1,1000}|[\\x80-\\xff]', 'g')

/**
 * Decodes UTF-8 without losing anything: a byte 0xNN that is not UTF-8 becomes the lone surrogate U+DCNN. Git reports
 * names as bytes, and two different names must not become the same one.
 */
export function fromBytes(b: Buffer): string {
  if (isUtf8(b)) return b.toString()
  return b.toString('latin1').replace(sequences, s => {
    const c = s.charCodeAt(0)
    return s.length === 1 && c > 0x7f ? String.fromCharCode(0xdc00 + c) : Buffer.from(s, 'latin1').toString()
  })
}

/** Undoes fromBytes. */
export function toBytes(s: string): Buffer {
  if (s.isWellFormed()) return Buffer.from(s)
  return Buffer.concat(s.split(/([\udc80-\udcff])/u).map((x, i) => (i % 2 ? Buffer.from([x.charCodeAt(0) - 0xdc00]) : Buffer.from(x))))
}

// node:path replaces the bytes that are not UTF-8, so paths from git go through these three.

/** Without empty parts, dots and a slash at the end. */
export function cleanPath(p: string): string {
  const root = p.startsWith('/') ? '/' : ''
  const parts: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (parts.length > 0 && parts.at(-1) !== '..') parts.pop()
    else if (root === '') parts.push(part)
  }
  return root + parts.join('/') || '.'
}

export const dirOf = (p: string): string => cleanPath(p.slice(0, p.lastIndexOf('/') + 1))

export const joined = (dir: string, p: string): string => cleanPath(`${dir}/${p}`)

/** The path of p inside dir for calls to the file system, never with a slash at the end, which would follow a link. */
export function pathIn(dir: string, p: string): string | Buffer {
  const full = cleanPath(`${dir}/${p}`)
  return full.isWellFormed() ? full : toBytes(full)
}

// The names `git rev-parse --local-env-vars` lists: each ties git to the repository of whoever started us.
const LOCAL = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE',
  'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
]

/** The environment for git calls that must act on the directory they run in and never prompt. */
export function gitEnv(): Record<string, string> {
  const env = environ()
  for (const name of LOCAL) delete env[name]
  return {...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0'}
}

/** Keeps the user's settings from running programs or changing what our commands do. */
export const gitConfig: readonly string[] = [
  'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.quotePath=false', 'commit.gpgSign=false', 'rerere.enabled=false',
  'submodule.recurse=false',
  'maintenance.auto=false', 'gc.auto=0', // they go on in the background, where they look like changes made by a session
  // core.hooksPath does not cover hooks defined in git config; those are switched off per event.
  ...['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit', 'post-merge', 'post-checkout', 'post-index-change',
    'reference-transaction', 'post-rewrite', 'pre-auto-gc'].map(event => `hook.${event}.enabled=false`),
].flatMap(v => ['-c', v])

/** A git command that failed. stdout is what it wrote before that, code its exit status if it has one. */
export class GitFault extends Fault {
  stdout = ''
  code?: number
}

const OUTPUT_MS = 10_000

/**
 * Returns raw stdout, decoded with fromBytes. It takes no signal and does not use runGroup on purpose: killing git
 * while it updates the user's checkout would leave it half written, and runGroup does not give the bytes.
 */
export async function git(dir: string, ...args: string[]): Promise<string> {
  const all = [...gitConfig, ...args]
  const plain = all.every(a => a.isWellFormed())
  const out: Buffer[] = []
  const err: Buffer[] = []
  let ended: {code?: number; why?: string}
  try {
    // Arguments are always UTF-8, so other bytes go through the input of a shell.
    const p = launch(plain ? ['git', ...all] : ['/bin/sh', '-s'], {
      cwd: dir, env: gitEnv(), stdin: plain ? '' : toBytes(`exec git ${all.map(a => `'${a.replaceAll("'", "'\\''")}'`).join(' ')} </dev/null\n`),
    }, b => out.push(b), b => err.push(b))
    const {code, signal} = await p.exited
    // Half an answer must not count as one: an empty status means that there are no changes.
    const complete = await p.drained(OUTPUT_MS)
    p.leave()
    ended = signal ? {why: `signal: ${signal}`} : code !== 0 ? {code, why: `exit status ${code}`} : complete ? {} : {why: '输出没有收全'}
  } catch (e) {
    ended = {why: text(e)}
  }
  const stdout = fromBytes(Buffer.concat(out))
  if (ended.why === undefined) return stdout
  const name = args.find(a => !a.startsWith('-') && !a.includes('='))
  const e = new GitFault(`git ${name}: ${ended.why}: ${(fromBytes(Buffer.concat(err)) + stdout).trim()}`)
  e.stdout = stdout
  e.code = ended.code
  throw e
}

/** git for commands that answer with one line. */
export const gitLine = async (dir: string, ...args: string[]): Promise<string> => (await git(dir, ...args)).replace(/\n$/, '')

/** Splits the output of a -z command. */
export const splitZ = (out: string): string[] => (out === '' ? [] : out.replace(/\0$/, '').split('\0'))

type Token = '*' | ((c: string) => boolean)

function tokens(pattern: string): Token[] {
  const bad = () => new Fault(`syntax error in pattern: ${pattern}`)
  const p = [...pattern]
  const list: Token[] = []
  let i = 0
  const inClass = (): number => {
    if (p[i] === '-' || p[i] === ']') throw bad()
    if (p[i] === '\\') i++
    const c = p[i++]
    if (c === undefined || i >= p.length) throw bad()
    return c.codePointAt(0)!
  }
  while (i < p.length) {
    const c = p[i++]!
    if (c === '*') list.push('*')
    else if (c === '?') list.push(x => x !== '/')
    else if (c === '[') {
      const negated = p[i] === '^'
      if (negated) i++
      const ranges: [number, number][] = []
      do {
        const lo = inClass()
        if (p[i] === '-') i++, ranges.push([lo, inClass()])
        else ranges.push([lo, lo])
      } while (p[i] !== ']')
      i++
      list.push(x => ranges.some(([lo, hi]) => lo <= x.codePointAt(0)! && x.codePointAt(0)! <= hi) !== negated)
    } else {
      const literal = c === '\\' ? p[i++] : c
      if (literal === undefined) throw bad()
      list.push(x => x === literal)
    }
  }
  return list
}

/**
 * Matches a shell pattern like path.Match of Go, which the settings were written for: * and ? stop at a slash, and
 * there is no ** and no {}. Throws if the pattern is malformed. It never goes back beyond the last star, so that no
 * pattern of an agent takes long.
 */
export function pathMatch(pattern: string, name: string): boolean {
  const want = tokens(pattern)
  const given = [...name]
  let t = 0
  let n = 0
  let star = -1
  let from = 0
  while (n < given.length) {
    const token = want[t]
    if (token === '*') {
      star = t++
      from = n
    } else if (token?.(given[n]!)) {
      t++
      n++
    } else {
      if (star < 0 || given[from] === '/') return false
      n = ++from
      t = star + 1
    }
  }
  while (want[t] === '*') t++
  return t === want.length
}

/** Matches a directory, an exact file, or a glob. A pattern without a slash also matches any base name. */
function matchScope(pattern: string, file: string): boolean {
  const p = pattern.replace(/^\.\//, '').replace(/^\*\*\//, '').replace(/\/\*\*$/, '').replace(/\/$/, '')
  if (p === file || file.startsWith(`${p}/`)) return true
  try {
    return pathMatch(p, p.includes('/') ? file : posix.basename(file))
  } catch {
    return false
  }
}

/** Reports whether file is inside any of the scope patterns. */
export const matchAny = (patterns: readonly string[], file: string): boolean => patterns.some(p => matchScope(p, file))

/** Splits a test command into its arguments without a shell, whose special characters are refused. */
export function parseTestCommand(cmd: string): string[] {
  const line = cmd.trim()
  if (line === '') throw new Fault('empty test command')
  if (/[;|&`$<>(){}\\\n\r'"*?~!#]/.test(line)) throw new Fault(`test command contains shell metacharacters: ${JSON.stringify(line)}`)
  return line.split(/\s+/)
}

/** The test command that the files of a repository suggest, or an empty text. */
export function detectTestCommand(dir: string): string {
  const has = (name: string) => existsSync(join(dir, name))
  if (has('go.mod')) return 'go test -v ./...'
  if (has('pytest.ini') || has('pyproject.toml')) return 'pytest'
  return has('package.json') ? 'npm test' : ''
}

/** Hides .worktrees/ from git status without touching tracked files. */
export async function ensureExclude(repo: string): Promise<void> {
  let file: string
  try {
    file = await gitLine(repo, 'rev-parse', '--git-path', 'info/exclude')
  } catch (e) {
    throw wrap(`找不到 ${repo} 的 info/exclude`, e)
  }
  if (!isAbsolute(file)) file = join(repo, file)
  // No await from here on, so that two tasks do not both add the line.
  let old = ''
  try {
    old = readFileSync(file, 'latin1')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (old.split('\n').some(line => line.trim().replace(/^\/+|\/+$/g, '') === '.worktrees')) return
  mkdirSync(dirname(file), {recursive: true, mode: 0o755})
  appendFileSync(file, `${old !== '' && !old.endsWith('\n') ? '\n' : ''}.worktrees/\n`)
}
