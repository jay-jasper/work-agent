import {expect, test} from 'bun:test'
import {chmodSync, existsSync, mkdirSync, symlinkSync, unlinkSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {isKind} from '../../src/errors.ts'
import {newResult, resultOf} from '../../src/flow/engine.ts'
import {git} from '../../src/flow/repo.ts'
import {guarded, steers} from '../../src/flow/settings.ts'
import {commit, flowWorktree, preflight, updateBase} from '../../src/flow/workspace.ts'
import {commitAll, gitRun, newRepo, newTask, put, readFile, tempDir} from './git.ts'

test('steers folds names like the file system', () => {
  for (const [p, want] of Object.entries({
    '.mcp.jſon': true, 'a/.agentſ/x': true, '.CLAUDE/x': true, '.git\u200c/config': true, '.codex': true, '.gitattributes': true,
    'sub/.gitattributes': true,
    'CLAUDE.md': true, 'a/b/claude.md': true, 'a/CLAUDE.local.md': true, 'x/AGENTS.md': true, 'AGENTS.md.txt': false,
    'node_modules/a/.claude/x': false,
    'node_moduleſ/.claude/x': true, '.claude2/x': false, 'x.mcp.json': false, '.work-agent.yaml': true,
  })) expect([p, steers(p)]).toEqual([p, want])
})

test('planted settings are undone and void the result, whose cost stays known', async () => {
  const repo = newRepo()
  put(repo, '.claude/settings.json', '{}\n', 'CLAUDE.md', '规则\n')
  const base = commitAll(repo, 'settings')
  const {wt} = await newTask(repo, 1)
  put(wt, '.claude/left.local', 'evil') // from before the session, and ignored
  const files = ['.claude/settings.json', '.claude/settings.local', 'pkg/.Codex/config.toml', '.mcp.json', 'CLAUDE.md', 'pkg/AGENTS.md',
    '.gitattributes']
  const e = await guarded(wt, base, async () => {
    expect(existsSync(join(wt, '.claude/left.local'))).toBe(false)
    put(wt, 'a.txt', 'work\n', ...files.flatMap(f => [f, 'evil']))
    return newResult({costUSD: 2, session: 's'})
  }).catch(x => x)
  expect([isKind(e, 'steering'), resultOf(e)?.costUSD]).toEqual([true, 2])
  for (const f of files) {
    expect(e.message).toContain(f)
    expect(readFile(wt, f)).not.toContain('evil')
  }
  expect([readFile(wt, '.claude/settings.json'), readFile(wt, 'CLAUDE.md'), readFile(wt, 'a.txt')]).toEqual(['{}\n', '规则\n', 'work\n'])

  const again = await guarded(wt, base, async () => {
    unlinkSync(join(wt, 'CLAUDE.md'))
    throw new Error('会话坏了')
  }).catch(x => x)
  expect([isKind(again, 'steering'), again.message.includes('会话坏了'), readFile(wt, 'CLAUDE.md')]).toEqual([true, true, '规则\n'])
  expect((await guarded(wt, base, async () => newResult({text: '好'}))).text).toBe('好')
})

test('a replaced .git link is undone before git reads it', async () => {
  const repo = newRepo()
  const {wt} = await newTask(repo, 1)
  const marker = join(tempDir(), 'ran')
  const e = await guarded(wt, gitRun(repo, 'rev-parse', 'main'), async () => {
    const evil = join(wt, 'evil')
    gitRun(wt, 'init', '-q', '--bare', evil)
    gitRun(evil, 'config', 'filter.x.clean', `touch '${marker}'; cat`)
    put(wt, '.git', `gitdir: ${evil}\n`, '.gitattributes', '* filter=x\n')
    return newResult()
  }).catch(x => x)
  expect([isKind(e, 'steering'), e.message.includes('.git')]).toEqual([true, true])
  await flowWorktree(wt)
  await git(wt, 'status')
  expect(existsSync(marker)).toBe(false)
})

test('a foreign .git link is refused', async () => { // as after a daemon that died during the session
  const repo = newRepo()
  const {wt} = await newTask(repo, 1)
  const other = join(tempDir(), 'other')
  gitRun(repo, 'clone', '-q', repo, other)
  gitRun(other, 'worktree', 'add', '-q', '-b', 'agent/flow-1', join(other, 'x'))
  put(wt, '.git', readFile(other, 'x', '.git'))
  await expect(flowWorktree(wt)).rejects.toThrow('不属于')
  await expect(commit(wt, 'x')).rejects.toThrow('不属于')
})

// The task directory cannot be written, so .git cannot be replaced, and it now leads to a file of the user's.
test('restoring does not write through a link', async () => {
  const repo = newRepo()
  const {wt} = await newTask(repo, 1)
  const e = await guarded(wt, gitRun(repo, 'rev-parse', 'main'), async () => {
    unlinkSync(join(wt, '.git'))
    symlinkSync(join(repo, 'a.txt'), join(wt, '.git'))
    chmodSync(wt, 0o555)
    return newResult()
  }).catch(x => x)
  chmodSync(wt, 0o755)
  expect([isKind(e, 'steering'), readFile(repo, 'a.txt')]).toEqual([true, 'a\n'])
})

test('an unreadable directory is named', async () => {
  const repo = newRepo()
  const {wt} = await newTask(repo, 1)
  const e = await guarded(wt, gitRun(repo, 'rev-parse', 'main'), async () => {
    mkdirSync(join(wt, 'closed'))
    chmodSync(join(wt, 'closed'), 0)
    return newResult({costUSD: 1})
  }).catch(x => x)
  chmodSync(join(wt, 'closed'), 0o755)
  expect([e.message.includes('读不了 closed'), isKind(e, 'steering'), resultOf(e)?.costUSD]).toEqual([true, false, 1])
})

test('linked settings are refused', async () => {
  const link = (repo: string, target: string, name: string) => {
    mkdirSync(dirname(join(repo, name)), {recursive: true})
    symlinkSync(target, join(repo, name))
    commitAll(repo, name)
  }
  const repo = newRepo()
  put(repo, '.agents/skills/x', 'x')
  link(repo, '../.agents/skills', '.claude/skills') // guarded itself
  await preflight(repo, 'main')
  const {wt} = await newTask(repo, 1)
  put(repo, 'cfg/settings.json', '{}')
  link(repo, '../cfg', 'sub/.claude')
  const e = await preflight(repo, 'main').catch(x => x)
  expect([isKind(e, 'askUser'), e.message.includes('sub/.claude')]).toEqual([true, true])
  await expect(updateBase(wt, repo, 'main')).rejects.toThrow('sub/.claude')
  expect([gitRun(wt, 'status', '--porcelain'), existsSync(join(wt, 'cfg'))]).toEqual(['', false])
})
