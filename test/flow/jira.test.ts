import {afterEach, expect, onTestFinished, test} from 'bun:test'
import {configOf, type Config} from '../../src/config.ts'
import {writeChoices, applyChoices, type SourceChoices} from '../../src/flow/choices.ts'
import {hostOf, jiraEmail, jiraToken, jiraURL, MINE, search} from '../../src/flow/jira.ts'
import {messageOf} from './bench.ts'
import {never, tempDir} from './git.ts'

const VARS = ['JIRA_URL', 'JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'JIRA_TOKEN']
const forget = () => { for (const v of VARS) delete process.env[v] }
forget() // what the user of this computer has set
afterEach(forget)

const jira = (base_url: string, api_token = 't', email = ''): Config => configOf({jira: {base_url, api_token, email}})

function serve(answer: (req: Request, url: URL) => Response): string {
  const s = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: req => answer(req, new URL(req.url))})
  onTestFinished(() => s.stop(true))
  return `http://127.0.0.1:${s.port}`
}

test('the issues that match a query', async () => {
  const one = {
    key: 'SAAS-1',
    fields: {summary: '修限额', status: {name: '进行中'}, priority: {name: 'High'}, issuetype: {name: 'Bug'}, duedate: '2026-12-24'},
  }
  let cloud = false
  const base = serve((req, url) => {
    if (req.headers.get('authorization') !== 'Bearer t') return new Response('', {status: 302, headers: {Location: 'https://login.example/'}})
    if (url.searchParams.get('jql') !== MINE) return new Response('bad query', {status: 400})
    if (cloud) {
      return url.pathname === '/rest/api/3/search/jql'
        ? Response.json({issues: [one], isLast: false, nextPageToken: 'x'}) : new Response('', {status: 410})
    }
    return url.pathname === '/rest/api/2/search'
      ? Response.json({issues: [one, {key: 'SAAS-2', fields: {summary: 'b', priority: null, duedate: null}}], total: 2})
      : new Response('', {status: 404})
  })
  const got = await search(never, jira(`${base}/`), '')
  expect(got.more).toBe(false)
  expect(got.issues).toHaveLength(2)
  expect(got.issues[0])
    .toEqual({Key: 'SAAS-1', Title: '修限额', Status: '进行中', Priority: 'High', Kind: 'Bug', Due: '2026-12-24', URL: `${base}/browse/SAAS-1`})
  expect(got.issues[1]).toMatchObject({Priority: '', Due: ''})
  cloud = true
  expect(await search(never, jira(base), ' ')).toMatchObject({more: true, issues: [{Key: 'SAAS-1'}]})
  expect(await messageOf(search(never, jira(base), 'x'))).toBe('Jira 返回 400 Bad Request: bad query')
  expect(await messageOf(search(never, jira(base, 'bad'), ''))).toContain('不接受这个账号和 token')
})

test('a token goes to its own server and nowhere else', async () => {
  const other: string[] = []
  const elsewhere = serve(req => { other.push(req.url); return Response.json({issues: []}) })
  const base = serve(() => new Response('', {status: 307, headers: {Location: `${elsewhere}/`}}))
  expect(await messageOf(search(never, jira(base), ''))).toContain('307')
  expect(other).toEqual([])

  const {signal} = new AbortController()
  for (const bad of [jira('http://127.0.0.1:1', 's3cret'), jira(base, 's3cret 密钥')]) {
    const said = await messageOf(search(signal, bad, 'summary ~ s3cret'))
    expect(said).toContain('连不上 Jira')
    expect(said).not.toContain('s3cret')
  }
  expect(await messageOf(search(never, jira('file:///etc/hosts'), ''))).toBe('Jira 地址不对')
})

test('an account with an address, and answers that are no answers', async () => {
  let said = ''
  let body = '{"issues":null}'
  const base = serve(req => { said = req.headers.get('authorization') ?? ''; return new Response(body) })
  expect(await search(never, jira(base, 't', 'a@example.com'), '')).toEqual({issues: [], more: false})
  expect(said).toBe(`Basic ${btoa('a@example.com:t')}`)
  for (body of ['<html>', '[]', '{"issues":[{"key":1}]}']) expect(await messageOf(search(never, jira(base), ''))).toContain('读不懂')
})

test('what the config file does not say is in the environment', () => {
  const none = jira('', '')
  expect([jiraURL(none), jiraEmail(none), jiraToken(none)]).toEqual(['', '', ''])
  Object.assign(process.env, {JIRA_BASE_URL: 'https://b.example', JIRA_TOKEN: 'second', JIRA_EMAIL: 'me@example.com'})
  expect([jiraURL(none), jiraEmail(none), jiraToken(none)]).toEqual(['https://b.example', 'me@example.com', 'second'])
  Object.assign(process.env, {JIRA_URL: 'https://a.example', JIRA_API_TOKEN: 'first'})
  expect([jiraURL(none), jiraToken(none)]).toEqual(['https://a.example', 'first'])
  const own = jira('https://c.example', 'own', 'own@example.com')
  expect([jiraURL(own), jiraEmail(own), jiraToken(own)]).toEqual(['https://c.example', 'own@example.com', 'own'])
  // The token of the environment is for the server of the environment.
  expect(jiraToken(jira('https://c.example', ''))).toBe('')
  expect(jiraToken(jira('https://A.example/jira', ''))).toBe('first')
  delete process.env.JIRA_URL
  delete process.env.JIRA_BASE_URL
  expect(jiraToken(jira('https://c.example', ''))).toBe('first')
})

test('the token of the config file is not for a server that is set on the page', () => {
  const home = tempDir()
  const sources: SourceChoices = {
    Jira: {URL: 'https://jira.example', Email: '', JQL: ''}, Feishu: {Host: '', AppID: '', Me: ''}, Telegram: {APIID: '', Phone: ''}, Calendars: [], Hosts: [],
  }
  writeChoices(home, {Root: '', Engines: {}, Writers: 0, StepMinutes: 0, Repos: {}, Sources: sources})
  for (const [given, want] of [['https://jira.example/', 't'], ['', 't'], ['https://old.example', '']] as const) {
    const c = jira(given)
    applyChoices(c, home)
    expect([c.jira.base_url, c.jira.api_token], given).toEqual(['https://jira.example', want])
  }
})

test('the host that a token is for', () => {
  for (const [address, want] of Object.entries({
    'https://jira.example/x': 'jira.example', 'https://Jira.Example:443': 'Jira.Example:443', 'http://127.0.0.1:80/': '127.0.0.1',
    'https://me@jira.example?x@evil.example': 'jira.example', 'https://jira.example\\@evil.example': 'jira.example',
    '': '', 'jira.example': '', 'ftp://jira.example': '', 'https:///x': '', 'https:jira.example': '',
  })) expect(hostOf(address), address).toBe(want)
})
