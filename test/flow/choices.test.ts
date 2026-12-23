import {expect, setDefaultTimeout, test} from 'bun:test'
import {writeFileSync} from 'node:fs'
import {dirname} from 'node:path'
import {configOf} from '../../src/config.ts'
import {
  applyChoices, calendarSecret, choicesPath, readChoices, type RepoChoice, type SourceChoices,
} from '../../src/flow/choices.ts'
import {MINE} from '../../src/flow/jira.ts'
import {readFile, tempDir} from './git.ts'
import {secrets} from './rig.ts'
import {settingsRig} from './settingsrig.ts'

setDefaultTimeout(60_000)
// What the user of this computer has set.
for (const v of Object.keys(process.env)) if (/^(?:JIRA|SLACK|TELEGRAM|FEISHU)_/.test(v)) delete process.env[v]

const noSources = (): SourceChoices =>
  ({Jira: {URL: '', Email: '', JQL: ''}, Feishu: {Host: '', AppID: '', Me: ''}, Telegram: {APIID: '', Phone: ''}, Calendars: [], Hosts: []})

test('the settings of the work and of a repository', async () => {
  const {r, get, post, settled} = await settingsRig()
  const p = await settled('start', () => true)
  expect(p.Work).toMatchObject({Root: dirname(r.repo), Engines: {worker: 'claude'}})
  expect(p).toMatchObject({Sources: noSources(), JQL: MINE, Pulled: {}, Secrets: {slack: false, telegram: false, feishu: false, jira: false}})
  expect(Object.keys(p.Daily).sort()).toEqual(['Evening', 'Morning', 'Weekend'])
  expect(Object.keys(p).sort()).toEqual(['CIFix', 'Config', 'Daily', 'JQL', 'Limits', 'Out', 'Pulled', 'Restart', 'Secrets', 'Sources', 'StandIns', 'Steps', 'Today', 'Work'])
  for (const bad of [{Root: '/no/such/place'}, {Writers: 0}, {StepMinutes: 1}, {Engines: {worker: 'ghost'}}, {Engines: {boss: 'claude'}}]) {
    await post('/ui/settings/work', {...p.Work, ...bad}, 400)
  }
  await post('/ui/settings/work', {...p.Work, Writers: 3, StepMinutes: 7})
  await settled('work settings', q => q.Work.Writers === 3 && q.Work.StepMinutes === 7)

  const save = (given: Partial<RepoChoice>, code: number) => post('/ui/settings/repo', {Repo: 'repo', ...given}, code)
  const rule = {Name: 'a', Paths: [], Keywords: [], Risk: 'high'}
  for (const bad of [
    {Tests: ['go test ./... | tee x']}, {Base: '-x'}, {Engines: ['ghost']}, {Rules: [rule]}, {Rules: [{...rule, Risk: 'low', Keywords: ['x']}]},
  ]) await save(bad, 400)
  await save({Tests: ['go vet ./...'], Rules: [{...rule, Name: '钱', Keywords: ['钱包']}]}, 200)
  await settled('repo settings', () => {
    const c = readChoices(r.home)
    return c.Repos.repo?.Tests.length === 1 && c.Writers === 3
  })
  expect((await get('/ui/repos')).Repos).toMatchObject([{Name: 'repo', Tests: ['go vet ./...'], Confirmed: false, Rules: [{Name: '钱'}]}])
  const ready = await get('/ui/ready')
  expect(ready.length).toBeGreaterThanOrEqual(8)
  expect(ready[0].OK).toBe(true)
  await post('/ui/engines/check', {Name: 'ghost'}, 400)
})

test('the sources and their secrets', async () => {
  const {r, post, settled} = await settingsRig()
  await settled('start', () => true)
  const s = noSources()
  s.Jira.URL = 'http://jira.example'
  await post('/ui/settings/sources', s, 400)
  await post('/ui/secret', {Kind: 'jira', Value: 's3cret'}, 400) // no address yet
  s.Jira.URL = ' https://jira.example/ '
  for (const bad of [
    {Feishu: {Host: 'ftp://x'}}, {Feishu: {AppID: 'a/b'}}, {Telegram: {APIID: 'x'}}, {Telegram: {APIID: '12345678901'}},
    {Calendars: [{ID: 0, Name: ' '}]},
    {Calendars: Array.from({length: 21}, () => ({ID: 0, Name: 'x'}))}, {Jira: {URL: 'https:///x'}}, {Jira: {URL: 7}},
  ]) await post('/ui/settings/sources', {...s, ...bad}, 400)
  expect(readChoices(r.home).Sources).toBeUndefined()
  await post('/ui/settings/sources', {...s, Feishu: {AppID: 'cli_1'}, Telegram: {APIID: '42'}, Calendars: [{ID: 0, Name: '工作'}, {ID: 0, Name: '家'}]})
  let p = await settled('sources', q => q.Sources.Jira.URL === 'https://jira.example' && q.Sources.Calendars.length === 2)
  expect(p.Secrets.jira).toBe(false)
  expect(p.Sources).toMatchObject({Feishu: {AppID: 'cli_1'}, Telegram: {APIID: '42'}})
  expect(r.current.ingest).toMatchObject({feishu: {app_id: 'cli_1'}, telegram: {api_id: 42}})
  const [work, home] = p.Sources.Calendars.map(c => c.ID)
  expect(work).not.toBe(home)

  await post('/ui/secret', {Kind: 'jira', Value: ' s3cret\n'})
  p = await settled('token', q => q.Secrets.jira === true)
  expect(secrets.get('jira@jira.example')).toBe('s3cret')
  expect(JSON.stringify(p) + readFile(choicesPath(r.home))).not.toContain('s3cret')

  for (const bad of [{Kind: 'calendar', Of: '77'}, {Kind: 'calendar', Of: ''}, {Kind: 'gitlab'}, {Kind: 'other'}]) {
    await post('/ui/secret', {...bad, Value: 'x'}, 400)
  }
  await post('/ui/secret', {Kind: 'gitlab', Of: 'git.example', Value: 'x'})
  await post('/ui/secret', {Kind: 'gitlab', Of: 'git.example', Value: 'a b\u00e4'}, 400)
  expect(secrets.get('gitlab@git.example')).toBe('x')
  await post('/ui/secret', {Kind: 'gitlab', Of: 'git.example', Value: ''})
  expect(secrets.has('gitlab@git.example')).toBe(false)

  // The servers are only those that the user names, and a token goes with its server.
  for (const Hosts of [['a b'], ['ftp://x'], ['https://github.com/x']]) await post('/ui/settings/sources', {...p.Sources, Hosts}, 400)
  await post('/ui/settings/sources', {...p.Sources, Hosts: [' https://Git.Example/group/ ', 'git.example', '10.0.0.1:9099']})
  await settled('servers', q => q.Sources.Hosts.length === 2)
  await post('/ui/secret', {Kind: 'gitlab', Of: 'git.example', Value: 'x'})
  p = await settled('their tokens', q => q.Secrets['gitlab@git.example'] === true)
  expect(p.Sources.Hosts).toEqual(['git.example', '10.0.0.1:9099'])
  expect(p.Secrets['gitlab@10.0.0.1:9099']).toBe(false)
  await post('/ui/settings/sources', {...p.Sources, Hosts: ['10.0.0.1:9099']})
  await settled('one server', q => q.Sources.Hosts.length === 1)
  expect(secrets.has('gitlab@git.example')).toBe(false)

  // The address of a calendar has it pulled, and does not start the daemon again.
  const starts = r.starts
  const name = calendarSecret(work!)
  await post('/ui/secret', {Kind: 'calendar', Of: String(work), Value: 'https://127.0.0.1:1/x'})
  p = await settled('the calendar is tried', q => q.Pulled[name] !== undefined)
  expect(p.Pulled[name]).toMatchObject({N: 0, Problem: expect.stringContaining('127.0.0.1:1')})
  expect([p.Secrets[name], p.Secrets[calendarSecret(home!)]]).toEqual([true, false])
  const first = p.Pulled[name]!.At
  await post('/ui/pull', {})
  await settled('it is tried again', q => q.Pulled[name]?.At !== first)
  expect(r.starts).toBe(starts)

  // The address of a calendar that is gone is of no use.
  await post('/ui/settings/sources', {...s, Calendars: [{ID: home, Name: '家'}]})
  await settled('one calendar', q => q.Sources.Calendars.length === 1)
  expect(secrets.has(name)).toBe(false)
})

test('the sources of settings.json come before those of the config file', () => {
  const home = tempDir()
  const given = {
    jira: {base_url: 'https://jira.example', email: 'me@example.com'},
    ingest: {feishu: {host: 'https://old.example', app_id: 'old'}, telegram: {api_id: 1, phone: '+1'}, slack: {backfill_days: 3}},
  }
  const plain = configOf(given)
  applyChoices(plain, home)
  expect(plain).toEqual(configOf(given))
  // Calendars is null when the version in Go has none.
  writeFileSync(choicesPath(home), JSON.stringify({Sources: {
    Jira: {URL: 'https://new.example', Email: '', JQL: 'x'}, Feishu: {Host: '', AppID: 'cli', Me: 'me'}, Telegram: {APIID: '', Phone: ''},
    Calendars: null,
  }}))
  const c = configOf(given)
  applyChoices(c, home)
  expect(c.jira).toMatchObject({base_url: 'https://new.example', email: ''})
  expect(c.ingest.feishu).toMatchObject({host: '', app_id: 'cli', me: 'me'})
  expect(c.ingest.telegram).toMatchObject({api_id: 1, phone: '+1'})
  expect(c.ingest.slack.backfill_days).toBe(3)
  expect(readChoices(home).Sources).toMatchObject({Calendars: [], Hosts: []})
})
