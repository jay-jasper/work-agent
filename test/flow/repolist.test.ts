import {expect, setDefaultTimeout, test} from 'bun:test'
import {mkdirSync, renameSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {configOf} from '../../src/config.ts'
import {applyChoices, choicesPath, readChoices, type RepoChoice} from '../../src/flow/choices.ts'
import {connect} from '../../src/flow/client.ts'
import {ownFile, project, repoFilePref} from '../../src/flow/repofile.ts'
import {repoNames, repoPath, resolveRepo} from '../../src/flow/repos.ts'
import {agentHomes, Transcripts} from '../../src/flow/sessions.ts'
import {listText, statusText} from '../../src/flow/terminal.ts'
import {newTask} from '../../src/flow/types.ts'
import {commitAll, never, newRepo, put, tempDir} from './git.ts'
import {eventually} from './rig.ts'
import {settingsRig} from './settingsrig.ts'

setDefaultTimeout(60_000)

const mine = (given: Partial<RepoChoice> = {}): RepoChoice =>
  ({Base: '', MRTarget: '', Aliases: [], Tests: [], Engines: [], Writes: [], TestSeconds: 0, Rules: [], Confirmed: false, ...given})
const money = {Name: '钱', Paths: ['pay/**'], Keywords: [], Risk: 'high'}

test('the user keeps a list of repositories', async () => {
  const {r, get, post, settled} = await settingsRig()
  await settled('start', () => true)
  const names = async () => (await get('/ui/repos')).Repos.map((x: {Name: string}) => x.Name)
  const page = await get('/ui/repos')
  expect(page).toMatchObject({Out: [], Common: {Engines: [], Rules: []}, Repos: [{Name: 'repo', Title: '', Lost: false}]})

  // Two of the same name, somewhere else.
  const [a, b] = [join(tempDir(), 'repo'), join(tempDir(), 'repo')]
  renameSync(newRepo(), a)
  renameSync(newRepo(), b)
  for (const Paths of [[], ['repo'], [join(a, 'nope')], [dirname(a)], [a, '/no/such/place']]) await post('/ui/repos/add', {Paths}, 400)
  expect(readChoices(r.home).List).toHaveLength(1)
  await post('/ui/repos/add', {Paths: [a, `${a}/`]})
  await settled('added', () => repoNames(r.current).length === 2)
  await post('/ui/repos/add', {Paths: [b]})
  await settled('added', () => repoNames(r.current).length === 3)
  expect(await names()).toEqual(['repo', 'repo-2', 'repo-3'])
  expect([repoPath(r.current, 'repo').path, repoPath(r.current, 'repo-2').path, resolveRepo(r.current, b)]).toEqual([r.repo, a, 'repo-3'])

  // A name of its own, by which everything finds it, while tasks and rules keep the old one.
  const save = (Repo: string, more: object, code = 200) => post('/ui/settings/repo', {Repo, ...mine({Tests: ['go vet ./...'], Rules: [money], Confirmed: true}), ...more}, code)
  await save('repo-2', {Title: 'Repo-3'}, 400)
  await save('repo-2', {Title: ' 商城 '})
  await settled('named', () => readChoices(r.home).List?.[1]?.Title === '商城')
  expect(resolveRepo(r.current, '商城')).toBe('repo-2')
  expect((await get('/ui/state')).Titles).toEqual({'repo-2': '商城'})
  expect((await get('/ui/repos')).Repos.find((x: {Name: string}) => x.Name === 'repo-2')).toMatchObject({Title: '商城', Confirmed: true, Tests: ['go vet ./...']})

  // Also outside of the pages, and in the search.
  r.store.createTask({...newTask(), Repo: 'repo-2', RepoPath: a, Request: '加限流', Title: '限流', State: 'DONE'})
  const {client} = await connect(r.home)
  expect(listText(await client.list())).toContain('商城')
  expect(statusText(await client.status(1))).toContain('（商城）')
  expect((await get('/ui/search?q=%E5%95%86%E5%9F%8E')).Tasks).toMatchObject([{ID: 1, Repo: 'repo-2'}])

  // It moves: the settings come along, but the rules count only after another look.
  const moved = join(tempDir(), 'mall')
  renameSync(a, moved)
  expect((await get('/ui/repos')).Repos.find((x: {Name: string}) => x.Name === 'repo-2').Lost).toBe(true)
  expect((await get('/ui/ready')).some((x: {Name: string}) => x.Name === '仓库的位置')).toBe(true)
  await save('repo-2', {Title: '商城', Path: b}, 400)
  await save('repo-2', {Title: '商城', Path: moved})
  await settled('moved', () => repoPath(r.current, '商城').path === moved)
  expect((await get('/ui/repos')).Repos.find((x: {Name: string}) => x.Name === 'repo-2')).toMatchObject({Lost: false, Confirmed: false, Tests: ['go vet ./...']})

  // Off the list it gets no work, and comes back as it was.
  await post('/ui/repos/out', {Repo: 'ghost', Out: true}, 400)
  await post('/ui/repos/out', {Repo: 'repo-2', Out: true})
  await settled('out', () => repoNames(r.current).length === 2)
  expect(() => resolveRepo(r.current, 'repo-2')).toThrow('没有仓库')
  expect((await get('/ui/repos')).Out).toEqual([{Name: 'repo-2', Title: '商城', Path: moved}])
  await post('/ui/repos/add', {Paths: [moved]})
  await settled('back', () => repoNames(r.current).length === 3)
  expect((await get('/ui/repos')).Repos.find((x: {Name: string}) => x.Name === 'repo-2')).toMatchObject({Title: '商城', Tests: ['go vet ./...']})
})

test('only what the user adds counts', async () => {
  const {r, get, post, settled} = await settingsRig()
  writeFileSync(choicesPath(r.home), '{}') // as at first
  r.cfg.dispatcher.repos = undefined
  await post('/ui/settings/common', {Engines: ['claude'], Rules: []}) // has it start again
  await settled('start', () => r.current.dispatcher.repos === undefined)
  expect((await get('/ui/repos')).Repos).toEqual([])
  expect(await get('/ui/code')).toEqual([])
  expect((await get('/ui/ready')).find((x: {Name: string}) => x.Name === '仓库')).toMatchObject({OK: false, Part: 'repos'})
  expect(await get('/ui/repos/found')).toEqual([{Path: r.repo, Used: false}])
  // What the config file says about a repository in that directory is for this one.
  await post('/ui/repos/add', {Paths: [r.repo]})
  await settled('added', () => repoNames(r.current).length === 1)
  expect(readChoices(r.home).List).toEqual([{Name: 'repo', Path: r.repo, Title: '', Out: false}])
})

test('what was there before the list stays', async () => {
  const {r, post, settled} = await settingsRig()
  await settled('start', () => true)
  const settings = mine({Tests: ['go vet ./...'], Rules: [money], Confirmed: true})
  await post('/ui/settings/repo', {Repo: 'repo', ...settings, Title: '', Path: ''})
  await settled('saved', () => readChoices(r.home).Repos.repo !== undefined)
  for (const Repo of ['repo', 'old']) r.store.createTask({...newTask(), Repo, RepoPath: Repo === 'repo' ? r.repo : '/gone/old', Request: 'x', Title: 'x', State: 'DONE'})
  const before = r.store.listTasks()

  const other = join(tempDir(), 'old')
  renameSync(newRepo(), other)
  await post('/ui/repos/add', {Paths: [other]})
  await settled('added', () => repoNames(r.current).length === 2)
  expect(repoNames(r.current)).toEqual(['old-2', 'repo']) // the tasks of old are of another repository
  expect(readChoices(r.home).Repos.repo).toEqual(settings)
  expect(r.store.listTasks()).toEqual(before)

  const moved = join(tempDir(), 'new')
  renameSync(r.repo, moved)
  await post('/ui/settings/repo', {Repo: 'repo', ...settings, Title: '', Path: moved})
  await settled('moved', () => repoPath(r.current, 'repo').path === moved)
  expect(r.store.listTasks().map(t => t.RepoPath)).toEqual(['/gone/old', moved])
})

test('what works in a repository keeps it on the list', async () => {
  const {r, post, settled} = await settingsRig()
  await settled('start', () => true)
  const job = {ID: 0, Title: '夜里跑', Repo: 'repo', Text: '看看', Kind: 'ask', Every: 'daily', Day: 0, At: '02:00', On: true}
  const {ID} = JSON.parse((await post('/ui/jobs', job)).body)
  expect((await post('/ui/repos/out', {Repo: 'repo', Out: true}, 400)).body).toContain('夜里跑')
  await post('/ui/jobs', {...job, ID, On: false})
  await r.c.start('repo', '加限流')
  await eventually('the task waits', () => r.task(1).State === 'NEEDS_YOU') // for a test command
  expect((await post('/ui/repos/out', {Repo: 'repo', Out: true}, 400)).body).toContain('#1')
  const other = newRepo()
  expect((await post('/ui/settings/repo', {Repo: 'repo', ...mine(), Title: '', Path: other}, 400)).body).toContain('#1')
})

test('the settings for all repositories', async () => {
  const {r, get, post, settled} = await settingsRig()
  await settled('start', () => true)
  await post('/ui/settings/common', {Engines: ['ghost'], Rules: []}, 400)
  await post('/ui/settings/common', {Engines: [], Rules: [{...money, Paths: []}]}, 400)
  await post('/ui/settings/common', {Engines: ['claude'], Rules: [money]})
  await settled('common', () => r.current.dispatcher.common !== undefined)
  expect((await get('/ui/repos')).Common).toEqual({Engines: ['claude'], Rules: [money]})

  const home = tempDir()
  const cfg = configOf({dispatcher: {workspace_root: dirname(r.repo)}})
  writeFileSync(choicesPath(home), JSON.stringify({
    Repos: {own: mine({Engines: ['claude'], Rules: [{...money, Name: '自己的'}], Confirmed: true}), repo: mine()}, Common: {Engines: ['codex'], Rules: [money]},
  }))
  applyChoices(cfg, home)
  const of = (name: string) => project({cfg, store: r.store}, name)
  // Not looked at stays not looked at.
  expect(await of('repo')).toMatchObject({allowed_engines: ['codex'], hard_rules: [{name: '钱'}], hard_rules_confirmed: false})
  expect(await of('own')).toMatchObject({allowed_engines: ['claude'], hard_rules: [{name: '自己的'}, {name: '钱'}], hard_rules_confirmed: true})
  // A look at the file of a repository is one, too.
  put(r.repo, '.work-agent.yaml', 'test_commands: [go vet ./...]\n')
  commitAll(r.repo, 'settings')
  const {Hash} = await ownFile({cfg, store: r.store}, 'repo')
  r.store.setPref(repoFilePref('repo'), Hash)
  expect(await of('repo')).toMatchObject({hard_rules: [{name: '钱'}], hard_rules_confirmed: true})
  // Nor does it get into the settings of the repository.
  expect(cfg.dispatcher.projects.repo).toMatchObject({allowed_engines: [], hard_rules: []})
})

test('repositories that could be added', async () => {
  const {r, get, settled} = await settingsRig()
  await settled('start', () => true)
  const root = dirname(r.repo)
  put(root, 'group/deep/one/.git/HEAD', 'x', 'group/deep/one/sub/.git/HEAD', 'x', 'node_modules/two/.git/HEAD', 'x', '.hidden/three/.git/HEAD', 'x',
    'a/b/c/d/far/.git/HEAD', 'x')
  symlinkSync(r.repo, join(root, 'group', 'link'))
  expect(await get('/ui/repos/found')).toEqual([{Path: join(root, 'group/deep/one'), Used: false}])
  const dir = tempDir()
  put(dir, 'x/.git/HEAD', 'x', 'y/z/.git/HEAD', 'x')
  const found = async (at: string) => (await get(`/ui/repos/found?in=${encodeURIComponent(at)}`)).map((x: {Path: string}) => x.Path).sort()
  expect(await found(dir)).toEqual([join(dir, 'x'), join(dir, 'y/z')])
  expect(await found(join(dir, 'x'))).toEqual([join(dir, 'x')])
  expect(await found(r.repo)).toEqual([])
  await expect(get('/ui/repos/found?in=x')).rejects.toThrow()
})

test('a session belongs to the repository of the list', async () => {
  const [dir, one] = [tempDir(), join(tempDir(), 'src', 'shop')]
  mkdirSync(join(one, '.git'), {recursive: true})
  const {claude, codex} = agentHomes.of()
  const line = (cwd: string) => `${JSON.stringify({type: 'user', sessionId: 's1', cwd, timestamp: new Date(Date.now() - 3_600_000).toISOString(), message: {role: 'user', content: '改限流'}})}\n`
  put(claude, 'projects/x/s1.jsonl', line(join(one, 'pkg')))
  const file = join(dir, 'sessions.db')
  const repoIn = async (t: Transcripts) => {
    try {
      return (await t.list(new Date())).map(s => s.Repo)
    } finally {
      t.close()
    }
  }
  const before = new Transcripts(file, claude, codex, '/w')
  await before.scan(never)
  expect(before.folders()).toEqual([join(one, 'pkg')])
  expect(await repoIn(before)).toEqual(['shop'])
  expect(await repoIn(new Transcripts(file, claude, codex, '/w', [{name: 'shop-2', path: one, title: '', out: false}]))).toEqual(['shop-2'])
})
