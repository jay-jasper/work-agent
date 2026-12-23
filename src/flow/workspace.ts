import {createHash, randomInt} from 'node:crypto'
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs'
import {basename, dirname, join as path, resolve} from 'node:path'
import {attempt, Fault, join, text, wrap} from '../errors.ts'
import {ensureExclude, fromBytes, git, GitFault, gitLine, pathIn, splitZ, toBytes} from './repo.ts'
import {isGenerated, isLockFile, isTestFile, sorted, type FileStat} from './rules.ts'
import {checkLinks, fold, walk} from './settings.ts'

export {git, gitConfig, GitFault, gitLine, splitZ} from './repo.ts'

export const errOverlapText = '本次改动和你未提交的文件重叠，没有合并'
export const errConflictText = '任务分支和基线冲突，没有合并'
export const errBaseGateText = '合到最新基线后测试没过，没有合并'

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT'

/** Whether nothing is at p. Any other problem than that counts as something. */
function absent(p: string, look: (p: string) => unknown = statSync): boolean {
  try {
    look(p)
    return false
  } catch (e) {
    return missing(e)
  }
}

/** What fn gives, or other if it throws. */
async function or<T>(other: T, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch {
    return other
  }
}

export async function branchCommit(repo: string, branch: string): Promise<string> {
  try {
    return await gitLine(repo, 'show-ref', '--verify', '--hash', `refs/heads/${branch}`)
  } catch (e) {
    throw wrap(`本地分支 ${JSON.stringify(branch)} 不存在或读不到`, e)
  }
}

export interface Worktree {
  path: string
  /** A full ref, empty when detached. */
  branch: string
  bare: boolean
}

/** Every worktree of the repository, the main one first. */
export async function worktrees(repo: string): Promise<Worktree[]> {
  const list: Worktree[] = []
  for (const field of splitZ(await git(repo, 'worktree', 'list', '--porcelain', '-z'))) {
    const at = field.indexOf(' ')
    const [key, value] = at < 0 ? [field, ''] : [field.slice(0, at), field.slice(at + 1)]
    if (key === 'worktree') list.push({path: value, branch: '', bare: false})
    else if (key === 'branch') list.at(-1)!.branch = value
    else if (key === 'bare') list.at(-1)!.bare = true
  }
  return list
}

/** Staged, modified and untracked files, whatever the user's status settings hide. raw is the answer of git. */
export async function dirtyPaths(dir: string): Promise<{paths: string[]; raw: string}> {
  const raw = await git(dir, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none')
  return {paths: splitZ(raw).map(e => e.slice(3)), raw} // "XY path"
}

/** Returns the commit of the local base branch. Warnings describe the main checkout; it never fetches. */
export async function preflight(repo: string, base: string): Promise<{commit: string; warnings: string[]}> {
  try {
    await git(repo, 'rev-parse', '--git-dir')
  } catch (e) {
    throw wrap(`${repo} 不是可用的 git 仓库`, e)
  }
  for (const key of ['user.email', 'user.name']) {
    if ((await or('', () => gitLine(repo, 'config', key))) === '') throw new Fault(`没有 git 身份，先在 ${repo} 执行 git config ${key} <值>`)
  }
  const commit = await branchCommit(repo, base)
  await checkLinks(repo, commit)
  const warnings: string[] = []
  const main = (await worktrees(repo))[0]!
  if (!main.bare) {
    const {paths} = await dirtyPaths(main.path)
    if (paths.length > 0) warnings.push(`主工作区有 ${paths.length} 个文件没提交，agent 看不到这些改动`)
  }
  const upstream = (await gitLine(repo, 'for-each-ref', '--format=%(upstream)', `refs/heads/${base}`)) || `refs/remotes/origin/${base}`
  // The upstream may never have been fetched; then there is nothing to compare with.
  const n = await or('0', () => gitLine(repo, 'rev-list', '--count', `${commit}..${upstream}`, '--'))
  if (n !== '0') warnings.push(`本地 ${base} 落后 ${upstream.replace(/^refs\/remotes\//, '')} ${n} 个提交（按上次 fetch 的结果）`)
  return {commit, warnings}
}

/** Never reuses an existing directory or branch. */
export const createWorktree = (repo: string, id: number, commit: string): Promise<{path: string; branch: string}> =>
  newWorktree(resolve(repo), `flow-${id}`, commit)

/** Makes .worktrees/<name> on the new branch agent/<name>. name has to match flowDir. */
export async function newWorktree(repo: string, name: string, commit: string): Promise<{path: string; branch: string}> {
  const dir = path(repo, '.worktrees', name)
  const branch = `agent/${name}`
  // Checked here because git creates the branch before it notices the directory.
  if (!absent(dir, lstatSync)) throw new Fault(`任务目录 ${dir} 已存在，先确认里面的内容再清理`)
  await ensureExclude(repo)
  try {
    await git(repo, 'worktree', 'add', '-q', '--no-track', '-b', branch, '--', dir, commit)
  } catch (e) {
    throw wrap('创建任务 worktree 失败', e)
  }
  return {path: dir, branch}
}

export const flowDir = /^(?:(?:flow|review|job|study)-[0-9]+|part-[0-9]+-[0-9]+)$/

/**
 * Returns the git directory of a task worktree and refuses anything else, so that no caller can reset or commit in a
 * checkout of the user's.
 */
export async function flowWorktree(wt: string): Promise<string> {
  const refuse = (why: string) => new Fault(`拒绝操作 ${JSON.stringify(wt)}：${why}`)
  if (wt === '') throw refuse('路径为空')
  const real = realpathSync(resolve(wt))
  const name = basename(real)
  if (!flowDir.test(name) || basename(dirname(real)) !== '.worktrees') throw refuse('不是 .worktrees/flow-<id>')
  // An agent may have replaced .git, so the repository around it says what it has to be before git reads it.
  const common = await gitLine(dirname(dirname(real)), 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const file = path(real, '.git')
  if (!(await or(false, () => lstatSync(file).isFile()))) throw refuse('它不是 worktree，.git 不是文件')
  const own = resolve(real, fromBytes(readFileSync(file)).replace(/^gitdir:/, '').trim())
  if (dirname(own) !== path(common, 'worktrees')) throw refuse(`.git 指向 ${own}，不属于 ${common}`)
  const top = await gitLine(real, 'rev-parse', '--show-toplevel')
  const [a, b] = [statSync(top, {bigint: true}), statSync(real, {bigint: true})]
  if (a.dev !== b.dev || a.ino !== b.ino) throw refuse(`它不是 worktree，git 认到的是 ${top}`)
  const gitDir = await gitLine(real, 'rev-parse', '--absolute-git-dir')
  const head = await or('', () => gitLine(real, 'symbolic-ref', '-q', 'HEAD'))
  if (head !== `refs/heads/agent/${name}`) throw refuse(`当前不在任务分支 agent/${name} 上`)
  return gitDir
}

/**
 * Holds "<ours> <theirs>" of an updateBase that commit has not concluded yet. MERGE_HEAD is not enough: an agent that
 * runs git commit or git reset itself removes it and leaves the markers.
 */
const mergeRecord = 'flow-update-base'

/** Drops everything in a task worktree that is not in commit; ignored files stay. */
export async function resetTo(wt: string, commit: string): Promise<void> {
  const gitDir = await flowWorktree(wt)
  let sha: string
  try {
    sha = await gitLine(wt, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{commit}`)
  } catch (e) {
    throw wrap(`提交 ${JSON.stringify(commit)} 不存在`, e)
  }
  await git(wt, 'reset', '-q', '--hard', sha)
  await git(wt, 'clean', '-q', '-ffd') // twice f: nested repositories too
  for (const p of await dirtySubmodules(wt, gitDir)) { // reset and clean leave these alone
    removeAll(pathIn(wt, p))
    mkdirSync(pathIn(wt, p), 0o755)
  }
  rmSync(path(gitDir, mergeRecord), {recursive: true, force: true})
}

/** Stages and commits everything git does not ignore, and concludes a merge left by updateBase. */
export async function commit(wt: string, message: string): Promise<{commit: string; changed: boolean}> {
  const gitDir = await flowWorktree(wt)
  const mergeHead = path(gitDir, 'MERGE_HEAD')
  const record = path(gitDir, mergeRecord)
  let theirs = ''
  if (!absent(record)) {
    const [ours = '', other = ''] = readFileSync(record, 'utf8').split(' ')
    theirs = other
    const left = await leftoverMarkers(wt, ours, theirs)
    if (left.length > 0) throw new Fault(`还有没解决的冲突标记: ${left.join(', ')}`)
    // Without MERGE_HEAD the files may hold the base's changes or, after reset --hard, not; a second parent added here
    // could silently undo them.
    if ((await or('', () => readFileSync(mergeHead, 'utf8'))).trim() !== theirs) {
      try {
        await git(wt, 'merge-base', '--is-ancestor', theirs, 'HEAD')
      } catch (e) {
        throw wrap(`更新基线的合并被中途取消，任务分支里没有基线 ${theirs.slice(0, 8)}；请重置后重新更新基线`, e)
      }
    }
  }

  await git(wt, 'add', '-A')
  const staged = await rawDiff(wt, '--cached', 'HEAD')
  let links = staged.links
  if (links.size > 0 && theirs !== '') { // a submodule the base itself moved is not the task's change
    links = links.intersection((await rawDiff(wt, '--cached', theirs)).links)
  }
  const refused = new Set([...links, ...await dirtySubmodules(wt, gitDir)])
  if (refused.size > 0) throw new Fault(`不支持提交子模块或嵌套仓库的改动: ${sorted(refused).join(', ')}`)

  const changed = staged.n > 0 || existsSync(mergeHead)
  if (changed) await git(wt, 'commit', '-q', '--cleanup=whitespace', '-m', message)
  rmSync(record, {recursive: true, force: true})
  return {commit: await gitLine(wt, 'rev-parse', 'HEAD'), changed}
}

/** Counts the paths git diff reports for what and picks out the submodule links. */
async function rawDiff(wt: string, ...what: string[]): Promise<{n: number; links: Set<string>}> {
  const f = splitZ(await git(wt, 'diff', '--raw', '--no-renames', '--ignore-submodules=none', '-z', ...what, '--'))
  const links = new Set<string>()
  for (let i = 0; i + 1 < f.length; i += 2) { // ":<old mode> <new mode> <old> <new> <status>", path, ...
    if (/^:(?:160000 |[0-9]+ 160000 )/.test(f[i]!)) links.add(f[i + 1]!)
  }
  return {n: f.length >> 1, links}
}

/** Submodules with changes that git add skips without a word. */
async function dirtySubmodules(wt: string, gitDir: string): Promise<string[]> {
  const {links} = await rawDiff(wt)
  for (const e of splitZ(await git(wt, 'ls-files', '-s', '-z'))) { // "<mode> <id> <stage>\t<path>"
    if (!e.startsWith('160000 ')) continue
    const p = e.slice(e.indexOf('\t') + 1)
    try {
      if (readdirSync(pathIn(wt, p)).length === 0) continue
    } catch (err) {
      if (missing(err)) continue
      throw err
    }
    // No status covers files in a submodule directory that is not a repository of its own.
    const own = await or(gitDir, () => gitLine(wt, '-C', p, 'rev-parse', '--absolute-git-dir'))
    if (own === gitDir) links.add(p)
  }
  return sorted(links)
}

/** Removes dir with everything in it, also read-only directories, such as a Go module cache. Links are not followed. */
export function removeAll(dir: string | Buffer): void {
  const remove = () => rmSync(dir, {recursive: true, force: true})
  try {
    return remove()
  } catch {
    // Below.
  }
  try {
    for (const {full, stat} of walk(typeof dir === 'string' ? dir : fromBytes(dir))) if (stat.isDirectory()) chmodSync(full, 0o700)
  } catch {
    // The second attempt tells what is wrong.
  }
  remove()
}

/** The marker lines of a conflict in a text, with how often each is there. */
function markers(content: string): Map<string, number> {
  const n = new Map<string, number>()
  for (const l of content.split('\n')) {
    const line = l.replace(/\r$/, '')
    if (/^(?:<{7,}|>{7,}|\|{7,}|={7})(?: [^]*)?$/.test(line)) n.set(line, (n.get(line) ?? 0) + 1)
  }
  return n
}

/**
 * The files in which merging ours and theirs conflicts and which have more marker lines than the two sides account for;
 * a heading underlined with ======= is no leftover.
 */
async function leftoverMarkers(wt: string, ours: string, theirs: string): Promise<string[]> {
  let out: string
  try {
    await git(wt, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs)
    return []
  } catch (e) {
    if (!(e instanceof GitFault) || e.code !== 1) throw e
    out = e.stdout
  }
  const ancestor = await gitLine(wt, 'merge-base', ours, theirs)
  const left: string[] = []
  for (const p of splitZ(out).slice(1)) { // the first field is the tree
    const full = pathIn(wt, p)
    // Resolved by deleting it, or a link, which cannot hold markers.
    if (!(await or(false, () => lstatSync(full).isFile()))) continue
    const now = markers(fromBytes(readFileSync(full)))
    // A commit without the file gives ''.
    const at = async (c: string) => markers(await or('', () => git(wt, 'cat-file', 'blob', `${c}:${p}`)))
    const [a, b, base] = [await at(ours), await at(theirs), await at(ancestor)]
    // Lines both sides inherited count once; keeping one side whole is always allowed.
    const allowed = (l: string) => {
      const [x, y] = [a.get(l) ?? 0, b.get(l) ?? 0]
      return Math.max(x, y, x + y - (base.get(l) ?? 0))
    }
    if ([...now].some(([l, n]) => n > allowed(l))) left.push(p)
  }
  return left
}

/**
 * git diff of what the task's commits changed since they left base, limited to paths if there are any. Git takes the
 * attributes from an empty tree, so that it tells binary files by a NUL byte near their start: a .gitattributes in the
 * repository could pass code off as binary.
 * shortcut: .git/info/attributes still counts, which no commit can bring; pass --text per file if that ever matters.
 */
async function contentDiff(wt: string, base: string, paths: readonly string[], ...format: string[]): Promise<string> {
  const empty = await gitLine(wt, 'hash-object', '-t', 'tree', '/dev/null')
  return git(wt, `--attr-source=${empty}`, '-c', 'core.attributesFile=/dev/null', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', ...format, `${base}...HEAD`, '--', ...literal(paths))
}

/** The changed files with their line counts. Binary files count no lines. */
export async function diffStat(wt: string, base: string, ...paths: string[]): Promise<FileStat[]> {
  return splitZ(await contentDiff(wt, base, paths, '--numstat', '-z')).map(e => {
    const f = /^([0-9]+|-)\t([0-9]+|-)\t([^]*)$/.exec(e)
    if (!f) throw new Fault(`看不懂 git numstat 的输出 ${JSON.stringify(e)}`)
    return {path: f[3]!, added: Number(f[1]) || 0, deleted: Number(f[2]) || 0} // "-" for binary files
  })
}

export interface Change {
  /** Git's letter: A, M, D or T. */
  status: string
  path: string
}

/** The paths that differ in a range of commits, both sides of a move. */
export async function changes(wt: string, commits: string): Promise<Change[]> {
  const f = splitZ(await git(wt, 'diff', '--name-status', '--no-renames', '--ignore-submodules=none', '-z', commits, '--'))
  return Array.from({length: f.length >> 1}, (_, i) => ({status: f[2 * i]!, path: f[2 * i + 1]!}))
}

/** What changed in one file. */
export interface FileDiff extends FileStat { patch: string }

/**
 * The patches of the files diffStat lists. Whoever reads only the beginning should see the code that matters, so tests
 * come after it, and generated and lock files last.
 */
export async function diff(wt: string, base: string, ...paths: string[]): Promise<FileDiff[]> {
  const stats = await diffStat(wt, base, ...paths)
  const all = await contentDiff(wt, base, paths, '--no-color', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/')
  const starts: number[] = []
  let header = ''
  for (let at = 0; at < all.length;) {
    const end = all.indexOf('\n', at) + 1 || all.length
    if (all.startsWith('diff --git ', at)) { // content lines never start like this
      const line = all.slice(at, end)
      if (line !== header) starts.push(at) // a changed file type has two parts with the same header
      header = line
    }
    at = end
  }
  if (starts.length !== stats.length) throw new Fault(`git 列出 ${stats.length} 个改动的文件，但给出了 ${starts.length} 份 diff`)
  return stats.map((s, i) => ({...s, patch: all.slice(starts[i], starts[i + 1])})).sort((a, b) => lateness(a.path) - lateness(b.path))
}

const lateness = (p: string): number => (isGenerated(p) || isLockFile(p) ? 2 : isTestFile(p) ? 1 : 0)

/** Turns paths into pathspecs without glob characters. */
export const literal = (paths: readonly string[]): string[] => paths.map(p => `:(literal)${p}`)

/** The object id of a committed file, '' when HEAD has no such file. */
export async function blob(wt: string, p: string): Promise<string> {
  const [, type, id] = (await git(wt, 'ls-tree', '-z', 'HEAD', '--', p)).split('\t', 1)[0]!.split(' ') // "<mode> <type> <id>"
  return type === 'blob' ? id! : ''
}

/** Digests HEAD, the status and the content of every uncommitted file. */
export async function snapshot(wt: string): Promise<string> {
  const head = await git(wt, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD')
  const {paths, raw} = await dirtyPaths(wt)
  const h = createHash('sha256').update(head).update('\0').update(toBytes(raw))
  for (const p of paths) {
    const full = pathIn(wt, p)
    let st
    try {
      st = lstatSync(full)
    } catch (e) {
      if (missing(e)) continue
      throw e
    }
    h.update('\0').update(toBytes(p)).update(`\0${st.mode}\0${st.size}\0`)
    if (st.isSymbolicLink()) h.update(readlinkSync(full, {encoding: 'buffer'}))
    else if (st.isFile()) {
      const fd = openSync(full, constants.O_RDONLY)
      try {
        const part = Buffer.allocUnsafe(1 << 20) // the file may be larger than memory
        for (let n; (n = readSync(fd, part)) > 0;) h.update(part.subarray(0, n))
      } finally {
        closeSync(fd)
      }
    }
  }
  return h.digest('hex')
}

/** Merges commit into the checked out HEAD of one of our own worktrees and returns the files in conflict. */
async function merge(dir: string, ff: '--ff' | '--no-ff', head: string, message: string): Promise<string[]> {
  try {
    await git(dir, 'merge', '-q', ff, '--no-autostash', '-m', message, head)
    return []
  } catch (e) {
    const conflicts = await or([], async () => splitZ(await git(dir, 'diff', '--name-only', '--diff-filter=U', '-z')))
    if (conflicts.length === 0) throw e
    return conflicts
  }
}

/** Checks out commit, detached, in a new worktree that remove deletes again. */
export async function tempWorktree(repo: string, prefix: string, head: string): Promise<{dir: string; remove: () => Promise<void>}> {
  const root = resolve(repo)
  await ensureExclude(root)
  // Next to the task worktrees, so that commands see the same surroundings as there.
  const parent = path(root, '.worktrees')
  mkdirSync(parent, {recursive: true, mode: 0o755})
  let dir = ''
  while (dir === '') { // not mkdtemp: what a dead daemon left is known by the digits in its name
    const next = path(parent, `${prefix}${randomInt(2 ** 40)}`)
    try {
      mkdirSync(next, 0o700)
      dir = next
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  const remove = async () => {
    // Only logged: the work done in it may already have landed, and an error would say it had not.
    const e = join(await attempt(() => removeAll(dir)), await attempt(() => git(root, 'worktree', 'remove', '--force', dir)))
    if (e) console.error(`[flow] 临时 worktree ${dir} 没清干净: ${text(e)}`)
  }
  try {
    await git(root, 'worktree', 'add', '-q', '--detach', '--', dir, head)
  } catch (e) {
    await remove()
    throw e
  }
  return {dir, remove}
}

/** The files in dir that git ignores. */
export const ignoredFiles = async (dir: string): Promise<string[]> =>
  splitZ(await git(dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'))

/**
 * Merges branch into the local base branch. Merge and gate run in a temporary worktree; on any error the base branch
 * and the user's checkouts are as they were. gate throws if the result is not good enough.
 */
export async function mergeLocal(
  signal: AbortSignal, repo: string, base: string, branch: string, gate: (dir: string) => void | Promise<void>,
): Promise<string> {
  const head = await branchCommit(resolve(repo), branch)
  return land(signal, repo, base, `merge ${branch}`, async dir => {
    const conflicts = await merge(dir, '--no-ff', head, `Merge branch '${branch}' into ${base}`)
    if (conflicts.length > 0) throw new Fault(`${errConflictText}: ${conflicts.join(', ')}`)
  }, gate)
}

/** Takes the merge commit back with a new commit on the local base branch, as carefully as mergeLocal. */
export const revertLocal = (
  signal: AbortSignal, repo: string, base: string, commit: string, gate: (dir: string) => void | Promise<void>,
): Promise<string> => land(signal, repo, base, `revert ${commit}`, async dir => {
  try {
    await git(dir, 'revert', '--no-edit', '-m', '1', commit)
  } catch (e) {
    const conflicts = await or([], async () => splitZ(await git(dir, 'diff', '--name-only', '--diff-filter=U', '-z')))
    throw conflicts.length === 0 ? e : new Fault(`后来的提交又改了同样的地方: ${conflicts.join(', ')}`)
  }
}, gate)

/** Moves the local base branch to what change commits on top of it. Neither happens if gate throws. */
async function land(
  signal: AbortSignal, repo: string, base: string, what: string, change: (dir: string) => Promise<void>, gate: (dir: string) => void | Promise<void>,
): Promise<string> {
  const root = resolve(repo)
  const old = await branchCommit(root, base)
  const {dir, remove} = await tempWorktree(root, 'merge-', old)
  try {
    await change(dir)
    const next = await gitLine(dir, 'rev-parse', 'HEAD')
    if (next === old) return old // already merged
    // Before the gate to fail early, after it because the user kept working meanwhile.
    await landingSite(root, base, old, next)
    const refused = await attempt(() => gate(dir))
    if (signal.aborted) throw new Fault('已取消', 'cancelled', signal.reason)
    if (refused !== undefined) throw wrap(errBaseGateText, refused)
    const checkout = await landingSite(root, base, old, next)
    try {
      if (checkout === '') await git(root, 'update-ref', '-m', what, `refs/heads/${base}`, next, old)
      // Without --no-overwrite-ignore git silently replaces ignored files such as a local .env.
      else await git(checkout, 'merge', '-q', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', next)
    } catch (e) {
      throw wrap(`git 拒绝更新基线 ${base}，没有合并`, e)
    }
    return next
  } finally {
    await remove()
  }
}

/**
 * Returns the checkout that has base checked out, '' when none has. It fails when moving base from old to next could
 * touch the user's work or would drop a commit.
 */
async function landingSite(repo: string, base: string, old: string, next: string): Promise<string> {
  const ref = `refs/heads/${base}`
  const now = await branchCommit(repo, base)
  if (now !== old) throw new Fault(`基线 ${base} 在合并期间变了（${old.slice(0, 8)} 变成 ${now.slice(0, 8)}），没有合并，请重试`)
  const target = await or('', () => gitLine(repo, 'symbolic-ref', '-q', ref))
  if (target !== '') throw new Fault(`基线 ${base} 只是 ${target} 的别名，请直接用后者`)
  let checkout = ''
  for (const w of await worktrees(repo)) {
    if (w.bare || (w.branch !== '' && w.branch !== ref)) continue
    if (w.branch === '' && absent(w.path)) continue
    let gitDir: string
    try {
      gitDir = await gitLine(w.path, 'rev-parse', '--absolute-git-dir')
    } catch (e) {
      throw wrap(`读不到工作区 ${w.path}（已删除的话先执行 git worktree prune）`, e)
    }
    if (w.branch === '') {
      // A rebase detaches HEAD and moves the branch when it finishes.
      for (const d of ['rebase-merge', 'rebase-apply']) {
        const name = await or('', () => fromBytes(readFileSync(path(gitDir, d, 'head-name'))))
        if (name.trim() === ref) throw new Fault(`${w.path} 里基线 ${base} 的变基还没结束，没有合并`)
      }
      continue
    }
    if (checkout !== '') throw new Fault(`基线 ${base} 同时在 ${checkout} 和 ${w.path} 检出，没有合并`)
    for (const [file, name] of [
      ['MERGE_HEAD', '合并'], ['CHERRY_PICK_HEAD', '拣选（cherry-pick）'], ['REVERT_HEAD', '回退（revert）'], ['sequencer', '拣选或回退'],
      ['rebase-merge', '变基'], ['rebase-apply', '变基或 git am'],
    ] as const) if (!absent(path(gitDir, file))) throw new Fault(`${w.path} 里有没结束的${name}，没有合并`)
    checkout = await gitLine(w.path, 'rev-parse', '--show-toplevel')
  }
  if (checkout === '') return ''
  const files = await overlaps(checkout, old, next)
  if (files.length > 0) throw new Fault(`${errOverlapText}: ${files.join(', ')}`)
  // Last, because a fast-forward acts on whatever branch is checked out at that moment.
  const head = await or('', () => git(checkout, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'))
  if (head !== `${old}\n${ref}\n`) throw new Fault(`${checkout} 刚切换了分支或有新提交，没有合并，请重试`)
  return checkout
}

/**
 * The files changed from old to next that meet uncommitted work in checkout. Names compare without case, as on the
 * default macOS file system.
 */
async function overlaps(checkout: string, old: string, next: string): Promise<string[]> {
  const list = await changes(checkout, `${old}..${next}`)
  const dirty = (await dirtyPaths(checkout)).paths.map(d => fold(d.replace(/\/$/, ''))) // a nested repository ends in "/"
  const deleted = new Set(list.filter(c => c.status === 'D').map(c => fold(c.path)))
  return list.filter(c => {
    const p = fold(c.path)
    if (dirty.some(d => p === d || p.startsWith(`${d}/`) || d.startsWith(`${p}/`))) return true
    if (c.status !== 'A' || deleted.has(p)) return false
    // Status does not list ignored files, and the merge would replace this one.
    try {
      return !lstatSync(pathIn(checkout, c.path)).isDirectory()
    } catch {
      return false
    }
  }).map(c => c.path)
}

/**
 * Merges the current base into the task branch. Conflicts stay in the files with their markers for the worker; the next
 * commit concludes the merge.
 */
export async function updateBase(wt: string, repo: string, base: string): Promise<{base: string; conflicts: string[]}> {
  const gitDir = await flowWorktree(wt)
  const record = path(gitDir, mergeRecord)
  for (const f of [record, path(gitDir, 'MERGE_HEAD')]) if (!absent(f)) throw new Fault('上一次更新基线还没提交，先提交或重置')
  const newBase = await branchCommit(repo, base)
  await checkLinks(repo, newBase)
  writeFileSync(record, `${await gitLine(wt, 'rev-parse', 'HEAD')} ${newBase}`, {mode: 0o600})
  let conflicts: string[] = []
  let e = await attempt(async () => {
    conflicts = await merge(wt, '--ff', newBase, `Merge branch '${base}' into agent/${basename(wt)}`)
  })
  if (conflicts.length === 0) e = join(e, await attempt(() => rmSync(record, {recursive: true, force: true})))
  if (e !== undefined) throw e
  return {base: newBase, conflicts}
}
