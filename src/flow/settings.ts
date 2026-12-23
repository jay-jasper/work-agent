import {createHash} from 'node:crypto'
import {closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, unlinkSync, writeFileSync, type Stats} from 'node:fs'
import {join as path, posix} from 'node:path'
import {attempt, Fault, join, wrap} from '../errors.ts'
import {failed, resultOf, type RunResult} from './engine.ts'
import {dirOf, fromBytes, git, joined, pathIn, REPO_FILE, splitZ} from './repo.ts'
import {escapes, sorted} from './rules.ts'
import {flowWorktree, literal, removeAll} from './workspace.ts'

/** Marks a session whose result does not count because it touched such files. They have been restored. */
export const errSteeringText = '会话动了任何任务都不能改的指令或设置文件（要由人自己改），已还原，结果作废'

/** Equal for names that a file system which ignores case may take for the same one. */
export const fold = (s: string): string => s.toLowerCase().toUpperCase()

export const guardedNames: readonly string[] = [
  '.git', '.gitattributes', '.claude', '.codex', '.agents', '.grok', '.cursor', '.gemini', '.mcp.json', REPO_FILE,
  'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md',
]
const guardedFolds = new Set(guardedNames.map(fold))

/**
 * Reports files that decide what later sessions are told and may do, or what git runs and shows. No task may change
 * them, because a session could widen its own limits or mislead its reviewers that way.
 * shortcut: node_modules is left out, because packages ship such directories and no CLI takes its limits from there.
 */
export function steers(p: string): boolean {
  for (const part of p.split('/')) {
    if (part === 'node_modules') return false
    // A file system may fold names like ".mcp.jſon" and ignore invisible characters. Normalization forms need no
    // further care: none turns another spelling into one of these ASCII names that folding does not cover.
    if (guardedFolds.has(fold(part.replace(/\p{Cf}/gu, '')))) return true
  }
  return false
}

/**
 * Refuses a commit in which such a file is a link to something that is not guarded itself: a session could change what
 * the link leads to.
 */
export async function checkLinks(repo: string, commit: string): Promise<void> {
  for (const e of splitZ(await git(repo, 'ls-tree', '-r', '-z', commit))) { // "<mode> <type> <id>\t<path>"
    const tab = e.indexOf('\t')
    const [mode, , id] = e.slice(0, tab).split(' ')
    const p = e.slice(tab + 1)
    if (mode !== '120000' || !steers(p)) continue
    const target = await git(repo, 'cat-file', 'blob', id!)
    const to = joined(dirOf(p), target)
    if (posix.isAbsolute(target) || escapes(to) || !steers(to)) {
      throw new Fault(`需要你处理: 仓库里的 ${p} 是指向 ${target} 的符号链接，会话可以改动它指向的内容，从而改变后续会话的权限。请把它换成普通文件或目录再发起任务`, 'askUser')
    }
  }
}

export interface Entry {
  /** Below the root of the walk, decoded with fromBytes. */
  rel: string
  full: string | Buffer
  stat: Stats
}

/**
 * Everything below dir, and dir itself with an empty rel. A directory comes before it is read, so that the caller can
 * open a closed one first. What disappears meanwhile is left out.
 */
export function* walk(dir: string, rel = ''): Generator<Entry> {
  const full = pathIn(dir, rel)
  const here = <T>(fn: () => T): T | undefined => {
    try {
      return fn()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw wrap(`读不了 ${rel || dir}，没法确认里面没有设置文件`, e)
    }
  }
  const stat = here(() => lstatSync(full))
  if (!stat) return
  yield {rel, full, stat}
  if (!stat.isDirectory()) return
  const names = here(() => readdirSync(full, {encoding: 'buffer'})) ?? [] // because names need not be UTF-8
  for (const name of names.sort(Buffer.compare)) yield* walk(dir, rel === '' ? fromBytes(name) : `${rel}/${fromBytes(name)}`)
}

/** Lists such files in wt with a digest of their content, also those that git ignores. found has what came before an error. */
export function steering(wt: string, found = new Map<string, string>()): Map<string, string> {
  for (const {rel, full, stat} of walk(wt)) {
    if (stat.isDirectory() || !steers(rel)) continue
    if (stat.isFile()) found.set(rel, createHash('sha256').update(readFileSync(full)).digest('hex'))
    else found.set(rel, `${stat.mode & constants.S_IFMT} ${stat.isSymbolicLink() ? fromBytes(readlinkSync(full, {encoding: 'buffer'})) : ''}`)
  }
  return found
}

/** Makes these files in a task worktree what they are in the commit base. */
export async function restoreSteering(wt: string, base: string): Promise<void> {
  await flowWorktree(wt)
  const kept = splitZ(await git(wt, 'ls-tree', '-r', '-z', '--name-only', base)).filter(steers)
  const known = new Set(kept)
  for (const p of steering(wt).keys()) if (p !== '.git' && !known.has(p)) unlinkSync(pathIn(wt, p))
  if (kept.length > 0) await git(wt, 'restore', `--source=${base}`, '--worktree', '--', ...literal(kept))
}

/**
 * Runs a session in a task worktree that starts from the files of base. If the session changed one of them, it is
 * undone before git or another session can read it, and the result does not count. The error then carries the result.
 */
export async function guarded(wt: string, base: string, session: () => Promise<RunResult>): Promise<RunResult> {
  await restoreSteering(wt, base)
  const before = steering(wt)
  const link = readFileSync(path(wt, '.git'))
  let result: RunResult | undefined
  let runError: unknown
  try {
    result = await session()
  } catch (e) {
    runError = e
    result = resultOf(e)
  }
  const fail = (...errors: unknown[]): Error => {
    const e = join(runError, ...errors)!
    return result ? failed(result, e) : e
  }

  const after = new Map<string, string>()
  const unread = await attempt(() => steering(wt, after))
  if (after.get('.git') !== before.get('.git')) { // first, because everything else uses git
    const e = await attempt(() => replaceFile(path(wt, '.git'), link))
    if (e !== undefined) throw fail(wrap(`${errSteeringText}: .git，但没能还原`, e, 'steering'), unread)
  }
  if (unread !== undefined) throw fail(unread)
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(p => before.get(p) !== after.get(p))
  if (changed.length === 0) {
    if (runError !== undefined) throw runError
    return result!
  }
  throw fail(new Fault(`${errSteeringText}: ${sorted(changed).join(', ')}`, 'steering'), await attempt(() => restoreSteering(wt, base)))
}

/** Puts a new file in the place of whatever is at p. It never writes through a link that is there. */
export function replaceFile(p: string, content: string | Uint8Array): void {
  removeAll(p)
  const fd = openSync(p, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
  try {
    writeFileSync(fd, content)
  } finally {
    closeSync(fd)
  }
}
