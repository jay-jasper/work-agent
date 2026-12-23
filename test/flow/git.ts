import {expect, onTestFinished} from 'bun:test'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, dirname, join, relative} from 'node:path'
import type {RepoPlace} from '../../src/config.ts'
import {gitEnv} from '../../src/flow/repo.ts'
import {commit, createWorktree, removeAll} from '../../src/flow/workspace.ts'

// The tests must not depend on the git config of the machine.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'

export const never = new AbortController().signal

/** A new directory without links in its path. It is gone after the test, so call this in a test and not in beforeAll. */
export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flow-test-')))
  onTestFinished(() => removeAll(dir))
  return dir
}

/** Runs git and returns its output without the space around it. Throws if it fails. */
export function gitRun(dir: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], {cwd: dir, env: gitEnv(), stdin: 'ignore'})
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.exitCode}\n${r.stdout}${r.stderr}`)
  return r.stdout.toString().trim()
}

/** Writes files, given as path, content, path, content. */
export function put(dir: string, ...files: string[]): void {
  for (let i = 0; i < files.length; i += 2) {
    const p = join(dir, files[i]!)
    mkdirSync(dirname(p), {recursive: true})
    writeFileSync(p, files[i + 1]!)
  }
}

export function putHook(repo: string, name: string, script: string): void {
  put(repo, `.git/hooks/${name}`, script)
  chmodSync(join(repo, '.git/hooks', name), 0o755)
}

/** The text of a file, empty if there is none. */
export function readFile(...parts: string[]): string {
  const p = join(...parts)
  return existsSync(p) ? readFileSync(p, 'utf8') : ''
}

export function commitAll(dir: string, msg: string): string {
  gitRun(dir, 'add', '-A')
  gitRun(dir, 'commit', '-q', '-m', msg)
  return gitRun(dir, 'rev-parse', 'HEAD')
}

/** A repository on main with an identity. It is called repo and its parent directory is its own. */
export function newRepo(): string {
  const repo = join(tempDir(), 'repo')
  put(repo, 'a.txt', 'a\n', 'b.txt', 'b\n', 'c.txt', 'c\n', '.gitignore', '*.local\n')
  gitRun(repo, 'init', '-q', '-b', 'main')
  gitRun(repo, 'config', 'user.name', 'T')
  gitRun(repo, 'config', 'user.email', 't@example.com')
  commitAll(repo, 'init')
  return repo
}

/** The worktree and the branch of a new task. Not the newTask of types.ts. */
export async function newTask(repo: string, id: number): Promise<{wt: string; branch: string}> {
  const {path, branch} = await createWorktree(repo, id, gitRun(repo, 'rev-parse', 'main'))
  return {wt: path, branch}
}

export async function commitTask(wt: string): Promise<string> {
  const r = await commit(wt, 'task')
  expect(r.changed).toBe(true)
  return r.commit
}

/** Every file of a checkout byte for byte, plus its index and HEAD. */
export function checkoutState(dir: string): Record<string, string> {
  const out: Record<string, string> = {
    '<index>': gitRun(dir, 'ls-files', '-s', '-v'),
    '<head>': gitRun(dir, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'),
    '<stash>': gitRun(dir, 'stash', 'list'),
  }
  const visit = (d: string) => {
    for (const e of readdirSync(d, {withFileTypes: true})) {
      if (e.name === '.git' || e.name === '.worktrees') continue
      const p = join(d, e.name)
      if (e.isDirectory()) visit(p)
      else out[relative(dir, p)] = readFileSync(p, 'latin1')
    }
  }
  visit(dir)
  return out
}

/** The user's checkout is as it was. */
export const assertSame = (before: Record<string, string>, after: Record<string, string>): void => expect(after).toEqual(before)

export function assertNoTempWorktree(repo: string): void {
  expect(gitRun(repo, 'worktree', 'list', '--porcelain')).not.toContain('merge-')
  expect(readdirSync(join(repo, '.worktrees')).filter(n => n.startsWith('merge-'))).toEqual([])
}

/** A gate that lets everything through. */
export const pass = (): void => {}

/** A repository as the list of the user has it, by the name of its directory. */
export const place = (path: string, out = false): RepoPlace => ({name: basename(path), path, title: '', out})
