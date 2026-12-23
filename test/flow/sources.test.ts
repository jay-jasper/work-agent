import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {configOf} from '../../src/config.ts'
import {text} from '../../src/errors.ts'
import {calendarSecret, choicesPath} from '../../src/flow/choices.ts'
import {Daemon, desktop} from '../../src/flow/daemon.ts'
import {openDesk} from '../../src/flow/desk.ts'
import {inbox} from '../../src/flow/inbox.ts'
import {keychain} from '../../src/flow/secret.ts'
import {events, fillSecrets, plainLine, pullAll, pullCalendars, pullJira, pullSoon, remindEvents} from '../../src/flow/sources.ts'
import {Store} from '../../src/flow/store.ts'
import {addDays, midnight} from '../../src/flow/todos.ts'
import {messageOf} from './bench.ts'
import {never, tempDir} from './git.ts'
import {eventually, secrets} from './rig.ts'

setDefaultTimeout(60_000)
// What the user of this computer has set.
for (const v of Object.keys(process.env)) if (/^(?:JIRA|SLACK|TELEGRAM|FEISHU)_/.test(v)) delete process.env[v]

interface Given { key: string; fields: {summary: string; status?: {name: string}} }
const issue = (key: string, summary: string): Given => ({key, fields: {summary}})
const utc = (d: Date): string => d.toISOString().replace(/\.\d+Z/, 'Z').replace(/[-:]/g, '')

/** A daemon that does nothing by itself, with a server that is its Jira and its calendars. */
function office() {
  const home = tempDir()
  const now = new Date()
  const said = {issues: [] as Given[], total: 0, starts: new Date(now.getTime() + 3 * 60_000), asked: 0}
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: req => {
    if (new URL(req.url).pathname === '/cal') {
      said.asked++
      const event = `BEGIN:VEVENT\nSUMMARY:周会\nLOCATION:三楼\nDTSTART:${utc(said.starts)}\nDURATION:PT1H\nEND:VEVENT\n`
      return new Response(`BEGIN:VCALENDAR\n${event}END:VCALENDAR\n`)
    }
    return Response.json({issues: said.issues, total: said.total})
  }})
  const base = `http://127.0.0.1:${server.port}`
  const cfg = configOf({jira: {base_url: base, api_token: 't'}, storage: {db_path: join(home, 'own.db')}})
  const store = new Store(join(home, 'flow.db'))
  const desk = openDesk(cfg, store)!
  const d = new Daemon(never, store, {}, cfg, {path: '', hash: ''}, home, () => {}, desk)
  onTestFinished(async () => {
    d.stop()
    await server.stop(true)
    desk.store.close()
    store.close()
    secrets.clear()
  })
  const calendars = (...Calendars: {ID: number; Name: string}[]) => writeFileSync(choicesPath(home), JSON.stringify({Sources: {Calendars}}))
  return {d, now, said, server, base, store, desk, calendars}
}

test('issues come into the inbox once, and leave it when they are done', async () => {
  const {d, now, said, desk} = office()
  const items = () => inbox(desk, new Date(now.getTime() + 60_000)).Items.filter(i => i.Kind === 'jira')
  const open = () => items().map(i => i.Title).sort()
  said.issues = [{key: 'A-1', fields: {summary: '一 [x](https://evil)', status: {name: '待办'}}}, issue('A-2', '二')]
  said.total = 2
  expect(await pullJira(d, new Date())).toBe(2)
  await pullJira(d, new Date())
  expect(open()).toEqual(['A-1 一 [x](https://evil)', 'A-2 二'])
  expect(items().find(i => i.Title.startsWith('A-1'))).toMatchObject({Body: '待办', Link: expect.stringMatching(/\/browse\/A-1$/)})

  said.issues = [issue('A-2', '二')]
  said.total = 9
  await pullJira(d, new Date())
  expect(open(), 'an incomplete list settles nothing').toHaveLength(2)
  said.total = 1
  await pullJira(d, new Date())
  expect(open()).toEqual(['A-2 二'])

  said.issues = [0, 1, 2, 3, 4, 5, 6].map(i => issue(`B-${i}`, '[x](https://evil)'))
  said.total = 7
  await pullJira(d, new Date())
  expect(open()).toEqual(['Jira 里有 7 件你的事'])
  expect(items()[0]!.Body.split('\n')).toHaveLength(7)
  expect(items()[0]!.Body).not.toContain('[x]')
})

test('events are stored for a week, and stay while the calendar cannot be reached', async () => {
  const {d, now, said, server, base, store, calendars} = office()
  const told: string[] = []
  const notify = desktop.notify
  desktop.notify = async what => { told.push(what) }
  onTestFinished(() => { desktop.notify = notify })
  calendars({ID: 4711, Name: '工作'}, {ID: 5, Name: '没有地址'})
  secrets.set(calendarSecret(4711), `${base}/cal`)
  const noted: [string, number, string][] = []
  const pull = () => pullCalendars(d, now, (name, n, e) => { noted.push([name, n, e === undefined ? '' : text(e)]) })
  const near = () => events(store, midnight(now), addDays(midnight(now), 2))

  await pull()
  expect(noted).toEqual([['calendar@4711', 1, '']])
  expect(near()).toMatchObject([{Title: '周会', Where: '三楼', AllDay: false, Calendar: '工作', From: 4711}])
  expect(near()[0]!.Start.getTime()).toBe(Math.floor(said.starts.getTime() / 1000) * 1000)

  await server.stop(true)
  noted.length = 0
  await pull()
  expect(near()).toHaveLength(1)
  expect(noted.map(n => n.slice(0, 2))).toEqual([['calendar@4711', 1]])
  expect(noted[0]![2]).toContain(new URL(base).host)
  expect(noted[0]![2]).not.toContain('/cal')

  await remindEvents(d, now)
  await remindEvents(d, now)
  expect(told).toEqual([expect.stringMatching(/^\d\d:\d\d 周会 三楼$/)])

  calendars() // it is removed
  await pull()
  expect(near()).toEqual([])
})

test('events of both versions of the program are found by time', async () => {
  const {d, store} = office()
  const at = (s: string) => new Date(`2026-12-01T${s}Z`)
  expect(events(store, at('00:00:00'), at('23:00:00'))).toEqual([])
  store.setPref('events', null) // as Go writes no events
  expect(events(store, at('00:00:00'), at('23:00:00'))).toEqual([])
  const go = {Title: 'a', Where: '', Start: '2026-12-01T09:00:00+04:00', End: '2026-12-01T10:00:00+04:00', AllDay: false, Calendar: '工作', From: 1}
  store.setPref('events', [go, {...go, Title: 'moment', End: go.Start}, {...go, Title: 'day', AllDay: true}])
  const titles = (from: string, to: string) => events(store, at(from), at(to)).map(e => e.Title)
  expect(titles('05:00:00', '05:00:01')).toEqual(['a', 'moment', 'day'])
  expect(titles('05:00:01', '05:30:00')).toEqual(['a', 'day'])
  expect(titles('06:00:00', '07:00:00')).toEqual([])
  expect(titles('04:00:00', '05:00:00')).toEqual([])
  expect(events(store, at('05:00:00'), at('06:00:00'))[0]!.Start).toEqual(at('05:00:00'))

  // Neither a whole day nor what has begun is told.
  const told: string[] = []
  d.tell = async (_, what) => { told.push(what) }
  await remindEvents(d, at('05:00:01'))
  expect(told).toEqual([])
})

test('the user can have everything pulled now', async () => {
  const {d, said, base, calendars} = office()
  calendars({ID: 1, Name: '工作'})
  secrets.set(calendarSecret(1), `${base}/cal`)
  const done = pullAll(d)
  await eventually('the first pull', () => d.pulls.last.has('jira'))
  expect(Object.fromEntries(d.pulls.last)).toMatchObject({'calendar@1': {N: 1, Problem: ''}, jira: {N: 0, Problem: ''}})
  pullSoon(d)
  await eventually('the second', () => said.asked === 2)
  // A wish during a pull is not lost.
  const run = keychain.run
  onTestFinished(() => { keychain.run = run })
  const [entered, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  keychain.run = async (...args) => {
    entered.resolve()
    await go.promise
    return run(...args)
  }
  await eventually('it waits', async () => { pullSoon(d); return Promise.race([entered.promise.then(() => true), Bun.sleep(5).then(() => false)]) })
  const before = said.asked
  pullSoon(d)
  go.resolve()
  await eventually('two more', () => said.asked === before + 2)
  keychain.run = async () => { throw new Error('locked') }
  pullSoon(d)
  await eventually('the problem', () => d.pulls.last.get('calendar@1')!.Problem.includes('locked'))
  expect(d.pulls.last.get('calendar@1')!.N).toBe(1)
  d.stop()
  await done
})

test('secrets come from the keychain unless the config file has them', async () => {
  onTestFinished(() => secrets.clear())
  const run = keychain.run
  onTestFinished(() => { keychain.run = run })
  secrets.set('slack', 'from-keychain').set('telegram', 'hash').set('feishu@cli_1', 'feishu').set('jira@Jira.example', 'token')
  const given = {jira: {base_url: 'https://Jira.example/x'}, ingest: {slack: {user_token: 'own'}, feishu: {app_id: 'cli_1'}}}
  const c = configOf(given)
  await fillSecrets(c)
  expect([c.ingest.slack.user_token, c.ingest.telegram.api_hash, c.ingest.feishu.app_secret, c.jira.api_token])
    .toEqual(['own', 'hash', 'feishu', 'token'])
  const other = configOf({jira: {base_url: 'https://other.example'}})
  await fillSecrets(other)
  expect([other.jira.api_token, other.ingest.feishu.app_secret]).toEqual(['', ''])

  keychain.run = async (input, ...args) => {
    if (args.includes('telegram')) throw new Error('locked')
    return run(input, ...args)
  }
  const some = configOf(given)
  expect(await messageOf(fillSecrets(some))).toContain('locked')
  expect(some.jira.api_token).toBe('token')
})

test('a text from outside makes no link and no line', () => {
  expect(plainLine('a\n[b](https://evil) ]')).toBe('a ［b］(https://evil) ］')
})
