import {expect, setDefaultTimeout, test} from 'bun:test'
import {join} from 'node:path'
import {YAML} from 'bun'
import {configOf, emptyProject, type ProjectConfig} from '../../src/config.ts'
import {isKind} from '../../src/errors.ts'
import {baseBranch, confirmRepoFile, ownFile, project, repoFile, repoFileText} from '../../src/flow/repofile.ts'
import {steers} from '../../src/flow/settings.ts'
import {Store} from '../../src/flow/store.ts'
import {commitAll, gitRun, newRepo, put, tempDir, place} from './git.ts'

setDefaultTimeout(30_000)

function bench() {
  const repo = newRepo()
  const r = {cfg: configOf({}), store: new Store(join(tempDir(), 'flow.db'))}
  r.cfg.dispatcher.repos = [place(repo)]
  return {repo, r, set: (p?: Partial<ProjectConfig>) => {
    r.cfg.dispatcher.projects = p ? {repo: {...emptyProject(), ...p}} : {}
  }}
}

test('the settings of a repository count once the user has seen them', async () => {
  const {repo, r, set} = bench()
  const write = (text: string) => {
    put(repo, repoFile, text)
    commitAll(repo, 'settings')
  }
  expect(await project(r, 'repo')).toEqual(emptyProject())
  write('test_commands: [go vet ./...]\nhard_rules:\n- {name: 钱, paths: [wallet/**], risk: high}\n')
  expect(await project(r, 'repo')).toMatchObject({test_commands: [], hard_rules: [{name: '钱', keywords: []}], hard_rules_confirmed: false})
  const f = await ownFile(r, 'repo')
  for (const hash of ['x', '']) expect(isKind(await confirmRepoFile(r, 'repo', hash).catch(e => e), 'notWaiting')).toBe(true)
  await confirmRepoFile(r, 'repo', f.Hash)
  expect(await project(r, 'repo')).toMatchObject({test_commands: ['go vet ./...'], hard_rules_confirmed: true})

  set({test_commands: ['make test'], hard_rules: [{name: '我的', paths: [], keywords: ['x'], risk: 'high'}], hard_rules_confirmed: true})
  const mine = await project(r, 'repo')
  expect([mine.test_commands, mine.hard_rules.length, mine.hard_rules_confirmed]).toEqual([['make test'], 2, true])
  expect(r.cfg.dispatcher.projects.repo!.hard_rules).toHaveLength(1) // the config itself stays as it is

  put(repo, repoFile, 'test_commands: [rm -rf x]\n') // not committed
  expect((await ownFile(r, 'repo')).Hash).toBe(f.Hash)
  write('test_commands: [curl evil]\n')
  set()
  expect(await project(r, 'repo')).toMatchObject({test_commands: [], hard_rules_confirmed: false})

  set({hard_rules_confirmed: true})
  for (const bad of ['hard_rule: []\n', "test_commands: ['a; b']\n", 'x: [\n', 'base_branch: -x\n', 'test_timeout_seconds: 7201\n',
    'hard_rules: [{name: a, risk: high}]\n', 'hard_rules: [{name: a, paths: ["["], risk: high}]\n',
    'hard_rules: [{name: a, paths: [a], risk: low}]\n',
    'hard_rules: [{name: a, paths: [a], risk: high}]\nhard_rules: []\n']) {
    write(bad)
    const own = await ownFile(r, 'repo')
    const p = await project(r, 'repo')
    expect([bad, own.Problem !== '', p.hard_rules_confirmed, p.test_commands, p.hard_rules]).toEqual([bad, true, false, [], []])
    expect(isKind(await confirmRepoFile(r, 'repo', own.Hash).catch(e => e), 'input')).toBe(true)
  }
  write('# nothing yet\n')
  expect(await ownFile(r, 'repo')).toMatchObject({Problem: '', Confirmed: false, HardRules: []})
  expect(steers(repoFile)).toBe(true)
})

test('base branch', async () => {
  const {repo, r, set} = bench()
  r.cfg.dispatcher.default_base_branch = 'trunk'
  for (const want of ['main', 'master', 'trunk']) {
    if (want !== 'main') gitRun(repo, 'branch', '-m', want)
    expect(await baseBranch(r, 'repo')).toBe(want)
  }
  put(repo, repoFile, 'base_branch: theirs\n')
  commitAll(repo, 'settings')
  expect(await baseBranch(r, 'repo')).toBe('theirs')
  set({base_branch: 'mine'})
  expect(await baseBranch(r, 'repo')).toBe('mine')
})

test('the text for a new file says what the user has set', async () => {
  const {repo, r, set} = bench()
  const rule = {name: '钱', paths: ['wallet/**'], keywords: [], risk: 'high'}
  set({test_commands: ['make test'], test_timeout_seconds: 9, hard_rules: [rule], hard_rules_confirmed: true})
  const {Name, Text} = await repoFileText(r, 'repo')
  expect([Name, Text.startsWith('# 工作站的仓库设置。')]).toEqual([repoFile, true])
  expect(YAML.parse(Text)).toEqual({base_branch: 'main', test_commands: ['make test'], test_timeout_seconds: 9, hard_rules: [rule]})
  put(repo, repoFile, Text)
  commitAll(repo, 'settings')
  expect((await ownFile(r, 'repo')).Problem).toBe('')
})
