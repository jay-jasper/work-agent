import {describe, expect, setDefaultTimeout, test} from 'bun:test'
import {chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {chain, Fault, isKind, text} from '../../src/errors.ts'
import {fromBytes, toBytes} from '../../src/flow/repo.ts'
import {
  blob, changes, commit, createWorktree, diff, diffStat, dirtyPaths, errBaseGateText, errConflictText, errOverlapText, git, mergeLocal,
  preflight, removeAll,
  resetTo, snapshot, splitZ, tempWorktree, updateBase,
} from '../../src/flow/workspace.ts'
import {
  assertNoTempWorktree, assertSame, checkoutState, commitAll, commitTask, gitRun, never, newRepo, newTask, pass, put, putHook, readFile, tempDir,
} from './git.ts'

setDefaultTimeout(60_000)

const EVENTS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit', 'post-merge', 'post-checkout',
'post-index-change',
  'reference-transaction', 'post-rewrite', 'pre-auto-gc']
const head = (dir: string) => gitRun(dir, 'rev-parse', 'HEAD')
const stats = (...rows: [string, number, number][]) => rows.map(([path, added, deleted]) => ({path, added, deleted}))
const unchanged = async (wt: string) => expect((await commit(wt, 'x')).changed).toBe(false)

/** What fn throws. */
async function thrown(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn()
  } catch (e) {
    return e as Error
  }
  throw new Error('nothing was thrown')
}

test('preflight', async () => {
  const repo = newRepo()
  const first = head(repo)
  expect(await preflight(repo, 'main')).toEqual({commit: first, warnings: []})
  for (const base of ['nope', '', 'main~0', '--help']) await expect(preflight(repo, base)).rejects.toThrow('本地分支')
  await expect(preflight(tempDir(), 'main')).rejects.toThrow('不是可用的 git 仓库')

  gitRun(repo, 'config', 'status.showUntrackedFiles', 'no')
  put(repo, 'new.txt', 'x')
  const {wt} = await newTask(repo, 1)
  for (const p of [repo, wt]) { // warnings always describe the main checkout
    const {warnings} = await preflight(p, 'main')
    expect(warnings).toEqual([expect.stringContaining('agent 看不到')])
  }
  unlinkSync(join(repo, 'new.txt'))
  put(wt, 'only-in-task.txt', 'x')
  expect((await preflight(wt, 'main')).warnings).toEqual([])

  const ahead = gitRun(repo, 'commit-tree', '-p', first, '-m', 'remote', 'HEAD^{tree}')
  gitRun(repo, 'update-ref', 'refs/remotes/origin/main', ahead)
  expect((await preflight(repo, 'main')).warnings).toEqual([expect.stringContaining('落后 origin/main 1 个提交')])

  for (const key of ['user.name', 'user.email']) {
    gitRun(repo, 'config', '--unset', key)
    await expect(preflight(repo, 'main')).rejects.toThrow(`git config ${key}`)
    gitRun(repo, 'config', key, 'x')
  }
})

test('createWorktree', async () => {
  const repo = newRepo()
  putHook(repo, 'post-checkout', '#!/bin/sh\ntouch hook-ran\n')
  const {wt, branch} = await newTask(repo, 7)
  expect([wt, branch]).toEqual([join(repo, '.worktrees', 'flow-7'), 'agent/flow-7'])
  expect(gitRun(wt, 'status', '--porcelain')).toBe('') // no hook ran
  expect(gitRun(repo, 'status', '--porcelain')).toBe('') // .worktrees is excluded
  put(wt, 'draft.txt', 'keep')
  await expect(createWorktree(repo, 7, 'main')).rejects.toThrow('已存在')
  expect(readFile(wt, 'draft.txt')).toBe('keep')
  put(repo, '.worktrees/flow-8/x', 'x')
  await expect(createWorktree(repo, 8, 'main')).rejects.toThrow('已存在')
  expect(gitRun(repo, 'branch', '--list', 'agent/flow-8')).toBe('')
})

test('an inherited git environment does not lead to another repository', async () => {
  const [repo, other] = [newRepo(), newRepo()]
  const before = checkoutState(other)
  Object.assign(process.env, {GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, '.git', 'index')})
  try {
    const {wt, branch} = await newTask(repo, 1)
    put(wt, 'n.txt', 'n')
    await commitTask(wt)
    await mergeLocal(never, repo, 'main', branch, pass)
  } finally {
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k]
  }
  assertSame(before, checkoutState(other))
  expect(readFile(other, '.git/info/exclude')).not.toContain('.worktrees')
  expect(readFile(repo, 'n.txt')).toBe('n')
})

test('hooks in the git config do not run', async () => {
  const repo = newRepo()
  const {wt: wt0} = await newTask(repo, 9) // conflicts later, so updateBase and commit conclude a merge
  put(wt0, 'a.txt', 'nine\n')
  await commitTask(wt0)
  const ran = join(dirname(repo), 'ran')
  for (const e of EVENTS) gitRun(repo, 'config', 'set', '--append', 'hook.mine.event', e)
  gitRun(repo, 'config', 'hook.mine.command', `echo ran >> '${ran}'; true`)
  gitRun(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
  unlinkSync(ran) // the hook works without our settings
  const {path: wt, branch} = await createWorktree(repo, 1, (await git(repo, 'rev-parse', 'main')).trim())
  put(wt, 'a.txt', 'agent\n')
  await commitTask(wt)
  await mergeLocal(never, repo, 'main', branch, pass) // checked out
  expect((await updateBase(wt0, repo, 'main')).conflicts).toEqual(['a.txt'])
  put(wt0, 'a.txt', 'both\n')
  await commitTask(wt0)
  await resetTo(wt0, 'HEAD')
  expect(readFile(ran)).toBe('')
})

describe('changes in a submodule are errors', () => {
  const cases: Record<string, (wt: string, sub: string) => void> = {
    'modified file': (_, sub) => put(sub, 'f', '2'),
    'new file': (_, sub) => put(sub, 'n', '2'),
    uninitialised: (_, sub) => {
      rmSync(sub, {recursive: true})
      put(sub, 'n', '2')
    },
    'moved, ignore=all': (wt, sub) => {
      gitRun(wt, 'config', '-f', '.gitmodules', 'submodule.子 模块.ignore', 'all')
      put(sub, 'f', '2')
      gitRun(sub, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', '2')
    },
  }
  for (const [name, change] of Object.entries(cases)) test(name, async () => {
    const [repo, src] = [newRepo(), newRepo()]
    put(src, 'f', '1')
    commitAll(src, 'f')
    gitRun(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', src, '子 模块')
    commitAll(repo, 'sub')
    const {wt} = await newTask(repo, 1)
    await unchanged(wt) // the directory of the submodule is empty
    gitRun(wt, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init')
    await unchanged(wt)
    change(wt, join(wt, '子 模块'))
    put(wt, 'a.txt', 'agent\n')
    const before = head(wt)
    await expect(commit(wt, 'x')).rejects.toThrow('子 模块')
    expect(head(wt)).toBe(before)
    await resetTo(wt, before)
    await unchanged(wt)
  })
})

const patch = (files: {patch: string}[]) => files.map(f => f.patch).join('')

// Neither the base nor the task may hide code behind attributes.
test('attributes do not hide code', async () => {
  const repo = newRepo()
  put(repo, '.gitattributes', '* -diff\n*.txt binary\n', 'x.bin', '\0old')
  const base = commitAll(repo, 'attributes')
  const {wt} = await newTask(repo, 1)
  put(wt, 'a.txt', 'secret\n', 'evil.go', 'one\ntwo\n', 'x.bin', '\0new', '.gitattributes', '* -diff -text\n')
  await commitTask(wt)
  const d = patch(await diff(wt, base))
  for (const part of ['+secret', '+one\n+two', 'Binary files a/x.bin and b/x.bin differ']) expect(d).toContain(part)
  expect(d).not.toContain('\0')
  expect(await diffStat(wt, base)).toEqual(stats(['.gitattributes', 1, 2], ['a.txt', 1, 1], ['evil.go', 2, 0], ['x.bin', 0, 0]))
})

test('a diff puts code first', async () => {
  const repo = newRepo()
  put(repo, 'link', 'was a file\n')
  const base = commitAll(repo, 'x')
  const {wt} = await newTask(repo, 1)
  put(wt, 'a.pb.go', 'gen\n', 'a_test.go', 'test\n', 'go.sum', 'sum\n', 'web/yarn.lock', 'lock\n', 'z.go',
    'code\u2028diff --git x\rdiff --git y\n', '带 空格.go', 'code\n')
  unlinkSync(join(wt, 'link'))
  symlinkSync('z.go', join(wt, 'link')) // two parts in the diff
  await commitTask(wt)
  const files = await diff(wt, base)
  expect(files.map(f => f.path)).toEqual(['link', 'z.go', '带 空格.go', 'a_test.go', 'a.pb.go', 'go.sum', 'web/yarn.lock'])
  for (const f of files) {
    expect(f.patch).toStartWith('diff --git ')
    expect(f.patch).toContain(` b/${f.path}\n`)
    expect([f.path, f.patch.split('\n').filter(l => l.startsWith('diff --git ')).length]).toEqual([f.path, f.path === 'link' ? 2 : 1])
  }
  expect((await diff(wt, base, 'z.go', '带 空格.go')).map(f => f.path)).toEqual(['z.go', '带 空格.go'])
})

test('paths with spaces and Chinese', async () => {
  const repo = newRepo()
  const base = head(repo)
  const {wt} = await newTask(repo, 1)
  put(wt, 'docs/设计 稿.md', '一\n二\n', '-dash.txt', 'd\n', 'bin.dat', '\0\x01')
  renameSync(join(wt, 'a.txt'), join(wt, '改名 a.txt'))
  await commitTask(wt)
  expect(await diffStat(wt, base)).toEqual(stats(['-dash.txt', 1, 0], ['a.txt', 0, 1], ['bin.dat', 0, 0], ['docs/设计 稿.md', 2, 0], ['改名 a.txt', 1, 0]))
  expect(patch(await diff(wt, base))).toContain('+++ b/docs/设计 稿.md')
  for (const p of ['docs/设计 稿.md', '-dash.txt']) expect(await blob(wt, p)).toBe(gitRun(wt, 'rev-parse', `HEAD:${p}`))
  for (const p of ['a.txt', '没有.txt', 'docs']) expect(await blob(wt, p)).toBe('')
  await expect(blob(tempDir(), 'a.txt')).rejects.toThrow('git ls-tree')
})

// Some file systems refuse such names, so they are only in the commit here.
test('names that are not UTF-8 stay apart', async () => {
  const repo = newRepo()
  const base = head(repo)
  const id = gitRun(repo, 'rev-parse', 'HEAD:a.txt')
  const names = [0xfe, 0xff].map(b => fromBytes(Buffer.from([0x78, b])))
  const add = Bun.spawnSync(['git', 'update-index', '-z', '--index-info'], {cwd: repo,
    stdin: toBytes(names.map(n => `100644 ${id}\t${n}\0`).join(''))})
  expect(add.exitCode).toBe(0)
  gitRun(repo, 'commit', '-q', '-m', 'names')
  expect((await changes(repo, `${base}..HEAD`)).map(c => c.path)).toEqual(names)
  expect((await diff(repo, base, names[1]!)).map(f => [f.path, f.added])).toEqual([[names[1]!, 1]])
  expect([await blob(repo, names[0]!), await blob(repo, fromBytes(Buffer.from([0x78, 0xfd])))]).toEqual([id, ''])
  const {paths, raw} = await dirtyPaths(repo) // both are missing from the checkout
  expect([paths, splitZ(raw).length]).toEqual([names, 2])
})

test('resetTo, commit and updateBase refuse other directories', async () => {
  const repo = newRepo()
  const start = head(repo)
  const {wt} = await newTask(repo, 1)
  put(repo, 'a.txt', 'mine\n', 'new.txt', 'mine\n')
  const before = checkoutState(repo)

  const plain = join(repo, '.worktrees', 'flow-2') // git resolves this to the main checkout
  put(plain, 'x', 'x')
  const inner = join(wt, '.worktrees', 'flow-1') // git resolves this to wt, which has the matching branch
  put(inner, 'x', 'x')
  const link = join(repo, '.worktrees', 'flow-3')
  symlinkSync(repo, link)
  const other = join(dirname(repo), 'other')
  gitRun(repo, 'worktree', 'add', '-q', '-b', 'other', other)
  const standalone = join(dirname(repo), '.worktrees', 'flow-4') // right name, but a main checkout
  gitRun(repo, 'clone', '-q', repo, standalone)
  gitRun(standalone, 'checkout', '-q', '-b', 'agent/flow-4')
  const nope = join(repo, 'nope')
  for (const dir of [repo, plain, inner, link, other, standalone, `${wt}/..`, '', nope]) {
    const real = dir !== '' && dir !== nope
    if (real) put(dir, 'untracked', 'x')
    await expect(resetTo(dir, start)).rejects.toThrow()
    await expect(commit(dir, 'x')).rejects.toThrow()
    await expect(updateBase(dir, repo, 'main')).rejects.toThrow()
    if (real) expect([dir, existsSync(join(dir, 'untracked'))]).toEqual([dir, true])
    rmSync(join(repo, 'untracked'), {force: true})
  }
  assertSame(before, checkoutState(repo))

  put(wt, 'a.txt', 'agent\n', 'dir/new.txt', 'agent\n', 'nested/f', 'agent\n')
  gitRun(join(wt, 'nested'), 'init', '-q')
  const alias = join(dirname(repo), 'alias')
  symlinkSync(wt, alias)
  await resetTo(alias, start)
  expect(gitRun(wt, 'status', '--porcelain')).toBe('')
  await expect(resetTo(wt, '--soft')).rejects.toThrow('不存在')

  // A user branch checked out inside the task worktree must not be moved.
  const next = commitAll(other, 'ahead')
  gitRun(other, 'checkout', '-q', '--detach')
  gitRun(wt, 'checkout', '-q', 'other')
  put(wt, 'z.txt', 'z')
  await expect(resetTo(wt, start)).rejects.toThrow('当前不在任务分支')
  await expect(commit(wt, 'x')).rejects.toThrow('当前不在任务分支')
  expect(gitRun(repo, 'rev-parse', 'other')).toBe(next)
})

test('a snapshot tells every change', async () => {
  const repo = newRepo()
  gitRun(repo, 'config', 'status.showUntrackedFiles', 'no')
  const {wt} = await newTask(repo, 1)
  let last = await snapshot(wt)
  expect(await snapshot(wt)).toBe(last)
  const cases: [string, () => void][] = [
    ['untracked file', () => put(wt, '目 录/n.txt', '1')],
    ['content, same status', () => put(wt, '目 录/n.txt', '2')],
    ['tracked file', () => put(wt, 'a.txt', '2')],
    ['executable bit', () => chmodSync(join(wt, 'b.txt'), 0o755)],
    ['deleted file', () => unlinkSync(join(wt, 'c.txt'))],
    ['new link', () => symlinkSync('a.txt', join(wt, 'l'))],
    ['link to another file', () => {
      unlinkSync(join(wt, 'l'))
      symlinkSync('b.txt', join(wt, 'l'))
    }],
    ['commit without changes', () => gitRun(wt, 'commit', '-q', '--allow-empty', '-m', 'x')],
  ]
  for (const [name, change] of cases) {
    change()
    const now = await snapshot(wt)
    expect([name, now !== last]).toEqual([name, true])
    last = now
  }
})

test('commit', async () => {
  const repo = newRepo()
  gitRun(repo, 'config', 'commit.gpgSign', 'true')
  gitRun(repo, 'config', 'gpg.program', 'false')
  for (const h of ['pre-commit', 'commit-msg', 'post-commit']) putHook(repo, h, '#!/bin/sh\ntouch hook-ran\nexit 1\n')
  const {wt} = await newTask(repo, 1)
  expect(await commit(wt, 'x')).toEqual({commit: head(wt), changed: false})
  put(wt, 'b.txt', 'b2\n', '-n.txt', 'n', 'x.local', 'ignored')
  unlinkSync(join(wt, 'a.txt'))
  const c = await commitTask(wt)
  expect(c).toBe(head(wt))
  expect(gitRun(wt, 'show', '--format=', '--name-status', 'HEAD')).toBe('A\t-n.txt\nD\ta.txt\nM\tb.txt')

  const nested = join(wt, 'nested')
  put(nested, 'f', 'f')
  gitRun(nested, 'init', '-q')
  gitRun(nested, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'n')
  await expect(commit(wt, 'x')).rejects.toThrow('nested')
  expect(head(wt)).toBe(c)
  rmSync(nested, {recursive: true})
  await unchanged(wt)
})

describe('mergeLocal', () => {
  // The task changes a.txt, deletes c.txt and adds new/设计 稿.md.
  const setup = async () => {
    const repo = newRepo()
    const {wt, branch} = await newTask(repo, 1)
    put(wt, 'a.txt', 'agent\n', 'new/设计 稿.md', 'agent\n')
    unlinkSync(join(wt, 'c.txt'))
    await commitTask(wt)
    return {repo, branch}
  }
  const main = (repo: string) => gitRun(repo, 'rev-parse', 'main')
  const landed = (repo: string, c: string) => {
    expect(main(repo)).toBe(c)
    expect(gitRun(repo, 'show', 'main:a.txt')).toBe('agent')
    assertNoTempWorktree(repo)
  }

  test('base not checked out', async () => {
    const {repo, branch} = await setup()
    gitRun(repo, 'checkout', '-q', '-b', 'mine')
    put(repo, 'a.txt', 'mine\n', 'u.txt', 'mine\n')
    const before = checkoutState(repo)
    let gateDir = ''
    let saw = ''
    const c = await mergeLocal(never, repo, 'main', branch, dir => {
      gateDir = dir
      saw = readFile(dir, 'a.txt')
    })
    expect(saw).toBe('agent\n')
    expect(gateDir).toMatch(/\/\.worktrees\/merge-[0-9]+$/) // the runner finds what a dead daemon left by this name
    landed(repo, c)
    assertSame(before, checkoutState(repo))
  })

  test('checked out and clean', async () => {
    const {repo, branch} = await setup()
    for (const h of ['post-merge', 'pre-merge-commit', 'post-checkout', 'reference-transaction'])
      putHook(repo, h, '#!/bin/sh\ntouch hook-ran\nexit 1\n')
    landed(repo, await mergeLocal(never, repo, 'main', branch, pass))
    expect(gitRun(repo, 'status', '--porcelain')).toBe('')
  })

  test('checked out in a linked worktree', async () => {
    const {repo, branch} = await setup()
    gitRun(repo, 'checkout', '-q', '-b', 'mine')
    const linked = join(dirname(repo), 'linked 树')
    gitRun(repo, 'worktree', 'add', '-q', linked, 'main')
    put(linked, 'b.txt', 'mine\n')
    put(repo, 'a.txt', 'mine\n')
    const before = checkoutState(repo)
    landed(repo, await mergeLocal(never, repo, 'main', branch, pass))
    assertSame(before, checkoutState(repo))
    expect(gitRun(linked, 'status', '--porcelain')).toBe('M b.txt')
  })

  test('other uncommitted work stays', async () => {
    const {repo, branch} = await setup()
    put(repo, 'staged.txt', 's\n', 'b.txt', 'staged\n')
    gitRun(repo, 'add', 'staged.txt', 'b.txt')
    gitRun(repo, 'config', 'merge.autoStash', 'true')
    gitRun(repo, 'config', 'branch.main.mergeOptions', '--squash')
    put(repo, 'b.txt', '\r\nmine, no newline', '未跟踪 x.txt', 'mine', 'secret.local', 'mine')
    const before = checkoutState(repo)
    const cached = gitRun(repo, 'diff', '--cached')
    landed(repo, await mergeLocal(never, repo, 'main', branch, pass))
    const after = checkoutState(repo)
    for (const f of ['b.txt', 'staged.txt', '未跟踪 x.txt', 'secret.local', '<stash>']) {
      expect(before[f]).toBeDefined()
      expect([f, after[f]]).toEqual([f, before[f]])
    }
    expect(gitRun(repo, 'diff', '--cached')).toBe(cached)
  })

  const inProgress = (file: string) => (r: string) => put(r, `.git/${file}`, `${head(r)}\n`)
  // name, what the user did, the file named in an overlap or '', and what another error says
  const refused: [string, (repo: string) => void | Promise<void>, string, string][] = [
    ['modified', r => put(r, 'a.txt', 'mine\n'), 'a.txt', ''],
    ['staged', r => {
      put(r, 'a.txt', 'mine\n')
      gitRun(r, 'add', 'a.txt')
    }, 'a.txt', ''],
    ['modified but deleted by the task', r => put(r, 'c.txt', 'mine\n'), 'c.txt', ''],
    ['untracked', r => {
      gitRun(r, 'config', 'status.showUntrackedFiles', 'no')
      put(r, 'new/设计 稿.md', 'mine\n')
    }, 'new/设计 稿.md', ''],
    ['untracked, ignored', r => put(r, '.git/info/exclude', 'new/\n', 'new/设计 稿.md', 'mine\n'), 'new/设计 稿.md', ''],
    ['untracked, in another case', r => put(r, 'NEW', 'mine\n'), 'new/设计 稿.md', ''],
    ['untracked file where a directory goes', r => put(r, 'new', 'mine\n'), 'new/设计 稿.md', ''],
    ['ignored file where a directory goes', r => put(r, '.git/info/exclude', '/new\n', 'new', 'mine\n'), '', 'new'],
    ['hidden by assume-unchanged', r => {
      gitRun(r, 'update-index', '--assume-unchanged', 'a.txt')
      put(r, 'a.txt', 'mine\n')
    }, '', 'a.txt'],
    ['hidden by skip-worktree', r => {
      gitRun(r, 'update-index', '--skip-worktree', 'a.txt')
      put(r, 'a.txt', 'mine\n')
    }, '', 'a.txt'],
    ['merge in progress', inProgress('MERGE_HEAD'), '', '合并'],
    ['cherry-pick in progress', inProgress('CHERRY_PICK_HEAD'), '', '拣选'],
    ['revert in progress', inProgress('REVERT_HEAD'), '', '没结束的回退'],
    ['sequence of picks in progress', r => put(r, '.git/sequencer/todo', ''), '', '没结束的拣选或回退'],
    ['base is a symbolic ref', r => {
      gitRun(r, 'branch', 'real', 'main')
      gitRun(r, 'symbolic-ref', 'refs/heads/main', 'refs/heads/real')
    }, '', '别名'],
    ['base checked out twice', r => {
      gitRun(r, 'worktree', 'add', '-q', '-f', join(dirname(r), 'twice'), 'main')
    }, '', '同时在'],
    ['rebase of the base in progress', async r => {
      gitRun(r, 'checkout', '-q', '-b', 'up')
      put(r, 'b.txt', 'up\n')
      commitAll(r, 'up')
      gitRun(r, 'checkout', '-q', 'main')
      put(r, 'b.txt', 'mine\n')
      commitAll(r, 'mine')
      await expect(git(r, 'rebase', 'up')).rejects.toThrow('git rebase')
    }, '', '变基'],
  ]
  for (const [name, dirt, file, why] of refused) test(`refused: ${name}`, async () => {
    const {repo, branch} = await setup()
    await dirt(repo)
    const [before, old] = [checkoutState(repo), main(repo)]
    const e = await thrown(() => mergeLocal(never, repo, 'main', branch, pass))
    expect([e.message, e.message.startsWith(errOverlapText)]).toEqual([expect.stringContaining(file + why), file !== ''])
    expect(main(repo)).toBe(old)
    assertSame(before, checkoutState(repo))
    assertNoTempWorktree(repo)
  })

  test('overlap appears while the gate runs', async () => {
    const {repo, branch} = await setup()
    let before = {}
    await expect(mergeLocal(never, repo, 'main', branch, () => {
      put(repo, 'a.txt', 'mine\n')
      before = checkoutState(repo)
    })).rejects.toThrow(errOverlapText)
    assertSame(before, checkoutState(repo))
  })

  for (const checkedOut of [true, false]) test(`base moves while the gate runs, checked out ${checkedOut}`, async () => {
    const {repo, branch} = await setup()
    if (!checkedOut) gitRun(repo, 'checkout', '-q', '-b', 'mine')
    let before = {}
    let moved = ''
    await expect(mergeLocal(never, repo, 'main', branch, () => {
      moved = gitRun(repo, 'commit-tree', '-p', 'main', '-m', 'user', 'main^{tree}')
      gitRun(repo, 'update-ref', 'refs/heads/main', moved)
      before = checkoutState(repo)
    })).rejects.toThrow('基线 main 在合并期间变了')
    expect(main(repo)).toBe(moved)
    assertSame(before, checkoutState(repo))
    assertNoTempWorktree(repo)
  })

  test('conflict', async () => {
    const {repo, branch} = await setup()
    put(repo, 'a.txt', 'user\n')
    const old = commitAll(repo, 'user')
    put(repo, 'b.txt', 'mine\n')
    const before = checkoutState(repo)
    let ran = false
    await expect(mergeLocal(never, repo, 'main', branch, () => {
      ran = true
    })).rejects.toThrow(`${errConflictText}: a.txt`)
    expect([ran, main(repo)]).toEqual([false, old])
    assertSame(before, checkoutState(repo))
    assertNoTempWorktree(repo)
  })

  test('gate fails', async () => {
    const {repo, branch} = await setup()
    put(repo, 'b.txt', 'mine\n')
    const before = checkoutState(repo)
    const cause = new Fault('测试没过', 'environment')
    const e = await thrown(() => mergeLocal(never, repo, 'main', branch, async () => {
      throw cause
    }))
    expect([e.message, [...chain(e)].includes(cause), isKind(e, 'environment')]).toEqual([`${errBaseGateText}: 测试没过`, true, true])
    assertSame(before, checkoutState(repo))
    assertNoTempWorktree(repo)
  })

  test('cancelled', async () => {
    const {repo, branch} = await setup()
    const before = checkoutState(repo)
    const stop = new AbortController()
    const e = await thrown(() => mergeLocal(stop.signal, repo, 'main', branch, () => {
      stop.abort()
      throw new Error('停了')
    }))
    expect([isKind(e, 'cancelled'), text(e).includes(errBaseGateText)]).toEqual([true, false])
    assertSame(before, checkoutState(repo))
    assertNoTempWorktree(repo)
  })

  test('gate leaves a read-only directory', async () => {
    const {repo, branch} = await setup()
    await mergeLocal(never, repo, 'main', branch, dir => {
      put(dir, 'cache/ro/f', 'x')
      chmodSync(join(dir, 'cache/ro'), 0o500)
      chmodSync(join(dir, 'cache'), 0)
    })
    assertNoTempWorktree(repo)
  })

  test('already merged', async () => {
    const {repo, branch} = await setup()
    const first = await mergeLocal(never, repo, 'main', branch, pass)
    expect(await mergeLocal(never, repo, 'main', branch, pass)).toBe(first)
  })
})

describe('updateBase', () => {
  const doc = '冲突 件.md'

  test('clean', async () => {
    const repo = newRepo()
    const {wt} = await newTask(repo, 1)
    put(wt, 'a.txt', 'agent\n')
    await commitTask(wt)
    put(repo, 'b.txt', 'other\n')
    const main = commitAll(repo, 'other')
    put(repo, 'c.txt', 'mine\n')
    const before = checkoutState(repo)
    expect(await updateBase(wt, repo, 'main')).toEqual({base: main, conflicts: []})
    expect(await diffStat(wt, main)).toEqual(stats(['a.txt', 1, 1])) // nothing of other people
    await unchanged(wt)
    assertSame(before, checkoutState(repo))
  })

  const conflict = async () => {
    const repo = newRepo()
    // Both sides keep a heading that looks like a marker.
    put(repo, doc, 'Title\n=======\nline\n')
    commitAll(repo, 'doc')
    const {wt} = await newTask(repo, 1)
    put(wt, doc, 'Title\n=======\nagent\n')
    await commitTask(wt)
    put(repo, doc, 'Title\n=======\nother\n', 'b.txt', 'other\n')
    const base = commitAll(repo, 'other')
    expect(await updateBase(wt, repo, 'main')).toEqual({base, conflicts: [doc]})
    expect(readFile(wt, doc)).toContain('<<<<<<< ')
    return {repo, wt, base}
  }

  test('conflict', async () => {
    const {repo, wt, base} = await conflict()
    await expect(updateBase(wt, repo, 'main')).rejects.toThrow('还没提交')
    for (const [name, content] of Object.entries({
      'all markers': readFile(wt, doc),
      'only start': 'Title\n=======\n<<<<<<< HEAD\nagent\n',
      'only middle': 'Title\n=======\nagent\n=======\nother\n',
      'only end': `Title\n=======\nother\n>>>>>>> ${base}\n`,
      'with carriage returns': 'Title\r\n=======\r\nagent\r\n=======\r\nother\r\n',
    })) {
      put(wt, doc, content)
      const before = head(wt)
      const e = await thrown(() => commit(wt, 'x'))
      expect([name, e.message]).toEqual([name, `还有没解决的冲突标记: ${doc}`])
      expect(head(wt)).toBe(before)
    }
    put(wt, doc, 'Title\n=======\nboth\n')
    await commitTask(wt)
    expect(gitRun(wt, 'rev-parse', 'HEAD^2')).toBe(base)
    expect(await diffStat(wt, base)).toHaveLength(1)
    put(wt, doc, '<<<<<<< HEAD\nan example, no longer that merge\n')
    await commitTask(wt)
  })

  test('marker line on both sides', async () => {
    const repo = newRepo()
    const example = '<<<<<<< HEAD\nan example\n'
    put(repo, 'a.txt', `${example}line\n`)
    commitAll(repo, 'doc')
    const {wt} = await newTask(repo, 1)
    put(wt, 'a.txt', `${example}agent\n`)
    await commitTask(wt)
    put(repo, 'a.txt', `${example}other\n`)
    commitAll(repo, 'other')
    expect((await updateBase(wt, repo, 'main')).conflicts).toHaveLength(1)
    put(wt, 'a.txt', `${example}<<<<<<< HEAD\nagent\n`)
    await expect(commit(wt, 'x')).rejects.toThrow('冲突标记')
    put(wt, 'a.txt', `${example}both\n`)
    await commitTask(wt)
  })

  test('heading only our side kept', async () => {
    const repo = newRepo()
    put(repo, 'a.txt', 'Title\n=======\n')
    commitAll(repo, 'doc')
    const {wt} = await newTask(repo, 1)
    put(wt, 'a.txt', 'Agent\n=======\n')
    await commitTask(wt)
    put(repo, 'a.txt', 'other\n')
    commitAll(repo, 'other')
    expect((await updateBase(wt, repo, 'main')).conflicts).toHaveLength(1)
    put(wt, 'a.txt', 'Agent\n=======\n')
    await commitTask(wt)
  })

  for (const mode of ['--mixed', '--hard']) test(`merge state dropped by the agent with reset ${mode}`, async () => {
    const {repo, wt, base} = await conflict()
    gitRun(wt, 'reset', '-q', mode)
    put(wt, doc, 'Title\n=======\nboth\n')
    const before = head(wt)
    await expect(commit(wt, 'x')).rejects.toThrow('重置')
    expect(head(wt)).toBe(before)
    await resetTo(wt, 'HEAD')
    expect(await updateBase(wt, repo, 'main')).toEqual({base, conflicts: [doc]})
  })

  test('merge concluded by the agent', async () => {
    const {wt, base} = await conflict()
    put(wt, doc, 'Title\n=======\nboth\n')
    commitAll(wt, 'agent')
    put(wt, 'b.txt', 'more\n')
    await commitTask(wt)
    gitRun(wt, 'merge-base', '--is-ancestor', base, 'HEAD')
  })

  test('markers staged or committed by the agent', async () => {
    const {wt} = await conflict()
    gitRun(wt, 'add', '-A')
    await expect(commit(wt, 'x')).rejects.toThrow('冲突标记')
    gitRun(wt, 'commit', '-q', '-m', 'agent')
    await expect(commit(wt, 'x')).rejects.toThrow('冲突标记')
  })

  test('resolved to our side', async () => {
    const repo = newRepo()
    const {wt} = await newTask(repo, 1)
    put(wt, 'a.txt', 'agent\n')
    await commitTask(wt)
    put(repo, 'a.txt', 'other\n')
    const base = commitAll(repo, 'other')
    expect((await updateBase(wt, repo, 'main')).conflicts).toHaveLength(1)
    put(wt, 'a.txt', 'agent\n')
    await commitTask(wt) // no file differs from HEAD, the merge still has to be concluded
    expect(gitRun(wt, 'rev-parse', 'HEAD^2')).toBe(base)
  })

  test('reset drops the merge', async () => {
    const {repo, wt} = await conflict()
    await resetTo(wt, 'HEAD')
    await unchanged(wt)
    expect((await updateBase(wt, repo, 'main')).conflicts).toHaveLength(1)
  })

  test('submodule moved by the base', async () => {
    const repo = newRepo()
    gitRun(repo, 'update-index', '--add', '--cacheinfo', `160000,${head(repo)},sub`)
    gitRun(repo, 'commit', '-q', '-m', 'sub')
    mkdirSync(join(repo, 'sub'))
    const {wt} = await newTask(repo, 1)
    put(wt, 'a.txt', 'agent\n')
    await commitTask(wt)
    put(repo, 'a.txt', 'other\n')
    gitRun(repo, 'add', 'a.txt')
    gitRun(repo, 'update-index', '--cacheinfo', `160000,${head(repo)},sub`)
    gitRun(repo, 'commit', '-q', '-m', 'other')
    expect((await updateBase(wt, repo, 'main')).conflicts).toHaveLength(1)
    put(wt, 'a.txt', 'both\n')
    await commitTask(wt)
  })
})

test('removeAll does not follow links', () => {
  const dir = tempDir()
  put(dir, 'keep/f', 'x', 'gone/ro/f', 'x')
  chmodSync(join(dir, 'keep'), 0o500)
  symlinkSync('../../keep', join(dir, 'gone/ro/l'))
  chmodSync(join(dir, 'gone/ro'), 0o500)
  symlinkSync('keep', join(dir, 'top'))
  for (const p of ['gone', 'top', 'none']) removeAll(join(dir, p))
  expect([readdirSync(dir), readFile(dir, 'keep/f'), statSync(join(dir, 'keep')).mode & 0o777]).toEqual([['keep'], 'x', 0o500])
})

test('a temporary worktree that cannot be made leaves nothing', async () => {
  const repo = newRepo()
  writeFileSync(join(repo, '.git/info/exclude'), '')
  await expect(tempWorktree(repo, 'proof-', 'nope')).rejects.toThrow('git worktree')
  expect(readdirSync(join(repo, '.worktrees'))).toEqual([])
})
