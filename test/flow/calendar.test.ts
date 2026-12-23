import {expect, onTestFinished, test} from 'bun:test'
import {messageOf} from './bench.ts'
import {between, fetchCalendar} from '../../src/flow/calendar.ts'
import {never} from './git.ts'

const event = (...lines: string[]): string => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n${lines.join('\r\n')}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`

/** Has the local time be that of zone until the test ends. */
function inZone(zone: string): void {
  const before = process.env.TZ
  process.env.TZ = zone
  onTestFinished(() => { process.env.TZ = before ?? 'UTC' })
}

const two = (n: number): string => String(n).padStart(2, '0')
/** Like 1201 0900, in local time. */
const shown = (d: Date): string => `${two(d.getMonth() + 1)}${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}`
/** Midnight of a day like 1201. */
const day = (s: string): Date => new Date(2026, Number(s.slice(0, 2)) - 1, Number(s.slice(2)))
const list = (ics: string, from: string, to: string): string =>
  between(ics, day(from), day(to)).map(e => `${shown(e.Start)} ${e.Title}`).join('|')

const nine = 'DTSTART;TZID=Asia/Shanghai:20261201T090000'

test.each([
  ['once', event('SUMMARY:周会\\, 长', ' 标题', 'LOCATION:A', nine, 'DTEND;TZID=Asia/Shanghai:20261201T100000', 'BEGIN:VALARM', 'SUMMARY:x', 'END:VALARM'),
    '1201', '1202', '1201 0900 周会, 长标题'],
  ['utc', event('SUMMARY:a', 'DTSTART:20261201T010000Z'), '1201', '1202', '1201 0900 a'],
  ['outlook zone', event('SUMMARY:a', 'DTSTART;TZID="China Standard Time":20261201T090000'), '1201', '1202', '1201 0900 a'],
  ['other day', event('SUMMARY:a', nine), '1202', '1203', ''],
  ['still going on', event('SUMMARY:a', nine, 'DURATION:P1DT2H'), '1202', '1203', '1201 0900 a'],
  ['all day', event('SUMMARY:a', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261203'), '1202', '1203', '1201 0000 a'],
  ['all day over', event('SUMMARY:a', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261203'), '1203', '1204', ''],
  ['daily', event('SUMMARY:a', nine, 'RRULE:FREQ=DAILY;INTERVAL=3'), '1203', '1209', '1204 0900 a|1207 0900 a'],
  ['count', event('SUMMARY:a', nine, 'RRULE:FREQ=DAILY;COUNT=3'), '1202', '1209', '1202 0900 a|1203 0900 a'],
  ['count that ended long ago', event('SUMMARY:a', 'DTSTART:20250101T090000Z', 'RRULE:FREQ=DAILY;COUNT=300'), '1201', '1209', ''],
  ['until', event('SUMMARY:a', nine, 'RRULE:FREQ=DAILY;UNTIL=20261203T010000Z'), '1202', '1209', '1202 0900 a|1203 0900 a'],
  ['until a day', event('SUMMARY:a', nine, 'RRULE:FREQ=DAILY;UNTIL=20261203'), '1202', '1209', '1202 0900 a|1203 0900 a'],
  ['weekdays', event('SUMMARY:a', nine, 'RRULE:FREQ=WEEKLY;BYDAY=MO,TH'), '1201', '1211', '1203 0900 a|1207 0900 a|1210 0900 a'],
  ['every other week', event('SUMMARY:a', nine, 'RRULE:FREQ=WEEKLY;INTERVAL=2'), '1202', '1230', '1215 0900 a|1229 0900 a'],
  ['last friday', event('SUMMARY:a', nine, 'RRULE:FREQ=MONTHLY;BYDAY=-1FR'), '1201', '1231', '1225 0900 a'],
  ['second tuesday', event('SUMMARY:a', nine, 'RRULE:FREQ=MONTHLY;BYDAY=2TU'), '1201', '1231', '1208 0900 a'],
  ['last day of the month', event('SUMMARY:a', nine, 'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'), '1201', '1232', '1231 0900 a'],
  ['birthday', event('SUMMARY:a', 'DTSTART;VALUE=DATE:19901205', 'RRULE:FREQ=YEARLY'), '1201', '1231', '1205 0000 a'],
  ['before 1970', event('SUMMARY:a', 'DTSTART;VALUE=DATE:19671205', 'RRULE:FREQ=YEARLY'), '1201', '1231', '1205 0000 a'],
  ['not this time', event('SUMMARY:a', nine, 'RRULE:FREQ=DAILY', 'EXDATE;TZID=Asia/Shanghai:20261202T090000,20261203T090000'), '1202', '1205',
    '1204 0900 a'],
  ['one more time', event('SUMMARY:a', nine, 'RRULE:FREQ=WEEKLY', 'RDATE;TZID=Asia/Shanghai:20261203T100000,20261208T090000'), '1202', '1209',
    '1203 1000 a|1208 0900 a'],
  ['cancelled', event('SUMMARY:a', nine, 'STATUS:CANCELLED'), '1201', '1202', ''],
  ['moved', event('UID:u', 'SUMMARY:a', nine, 'RRULE:FREQ=DAILY;COUNT=2') +
    event('UID:u', 'SUMMARY:b', 'RECURRENCE-ID:20261202T010000Z', 'DTSTART;TZID=Asia/Shanghai:20261202T150000'), '1202', '1203', '1202 1500 b'],
  ['not understood', event('SUMMARY:a', nine, 'RRULE:FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1'), '1202', '1231', ''],
  ['broken', 'BEGIN:VEVENT\nDTSTART:x\nEND:VEVENT\nEND:VEVENT\nnothing', '1201', '1202', ''],
  ['no such day', event('SUMMARY:a', 'DTSTART:20261131T090000'), '1130', '1203', ''],
  ['endless', event('SUMMARY:a', nine, `DURATION:P${'9'.repeat(400)}W`), '1201', '1202', '1201 0900 a'],
])('%s', (_, ics, from, to, want) => {
  inZone('Asia/Shanghai')
  expect(list(ics, from, to)).toBe(want)
})

test('a line may be folded inside a character', () => {
  inZone('UTC')
  const whole = Buffer.from('SUMMARY:周会')
  const ics = Buffer.concat([
    Buffer.from('BEGIN:VEVENT\r\nDTSTART:20261201T010000Z\r\n'), whole.subarray(0, 9), Buffer.from('\r\n '), whole.subarray(9),
    Buffer.from('\r\nEND:VEVENT\r\n'),
  ])
  expect(between(ics, day('1201'), day('1203')).map(e => e.Title)).toEqual(['周会'])
})

test('an event has the fields that are stored', () => {
  inZone('Asia/Shanghai')
  const ics = event('LOCATION:三楼\\; 左', nine, 'DTEND;TZID=Asia/Shanghai:20261201T103000')
  expect(JSON.parse(JSON.stringify(between(ics, day('1201'), day('1202'))))).toEqual([
    {Title: '（没有标题）', Where: '三楼; 左', Start: '2026-12-01T01:00:00.000Z', End: '2026-12-01T02:30:00.000Z', AllDay: false},
  ])
})

// Summer time in New York is from March 8 at 2:00 to November 1 at 2:00, in Berlin from March 29 at 2:00 to October 25 at 3:00.
test.each([
  ['the clock stays', 'America/New_York:20260301T090000', 'FREQ=WEEKLY', '0301', '0316', ['0301T14', '0308T13', '0315T13']],
  ['a time that is left out', 'America/New_York:20260307T023000', 'FREQ=DAILY', '0307', '0310', ['0307T07', '0308T07', '0309T06']],
  ['left out in Berlin', 'Europe/Berlin:20260328T023000', 'FREQ=DAILY', '0328', '0331', ['0328T01', '0329T01', '0330T00']],
  ['a time that comes twice', 'America/New_York:20261031T013000', 'FREQ=DAILY', '1031', '1103', ['1031T05', '1101T05', '1102T06']],
  ['twice in Berlin', 'Europe/Berlin:20261024T023000', 'FREQ=DAILY', '1024', '1027', ['1024T00', '1025T00', '1026T01']],
  ['until after the change', 'Europe/Berlin:20260327T090000', 'FREQ=DAILY;UNTIL=20260330T070000Z', '0329', '0403', ['0329T07', '0330T07']],
  ['a zone that is not known', 'Nowhere/City:20260327T090000', 'FREQ=DAILY;COUNT=2', '0326', '0403', ['0327T09', '0328T09']],
] as const)('summer time: %s', (_, start, rule, from, to, want) => {
  inZone('UTC')
  const got = between(event(`DTSTART;TZID=${start}`, 'DURATION:PT1H', `RRULE:${rule}`), day(from), day(to))
  expect(got.map(e => e.Start.toISOString().slice(5, 13).replace('-', ''))).toEqual([...want])
  expect(got.every(e => e.End.getTime() - e.Start.getTime() === 3_600_000)).toBe(true)
})

test('exceptions and moved dates are found after the change of the clock', () => {
  inZone('UTC')
  const daily = event('UID:u', 'SUMMARY:a', 'DTSTART;TZID=Europe/Berlin:20260327T090000', 'RRULE:FREQ=DAILY;COUNT=5',
    'EXDATE;TZID=Europe/Berlin:20260330T090000') + event('UID:u', 'SUMMARY:b', 'RECURRENCE-ID:20260331T070000Z', 'DTSTART:20260331T120000Z')
  expect(list(daily, '0327', '0403')).toBe('0327 0800 a|0328 0800 a|0329 0700 a|0331 1200 b')
})

test('whole days are whole when the clock changes', () => {
  inZone('America/Havana') // at midnight
  const got = between(event('SUMMARY:a', 'DTSTART;VALUE=DATE:20260301', 'RRULE:FREQ=WEEKLY'), day('0301'), day('0316'))
  expect(got.map(e => `${shown(e.Start)} ${shown(e.End)}`)).toEqual(['0301 0000 0302 0000', '0308 0100 0309 0000', '0315 0000 0316 0000'])
  expect(list(event('SUMMARY:a', 'DTSTART;VALUE=DATE:20260306', 'DTEND;VALUE=DATE:20260309'), '0309', '0310')).toBe('')
})

function serve(answer: (path: string, req: Request) => Response | Promise<Response>): string {
  const s = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: req => answer(new URL(req.url).pathname, req)})
  onTestFinished(() => s.stop(true))
  return `http://127.0.0.1:${s.port}`
}
const to = (Location: string): Response => new Response('', {status: 302, headers: {Location}})

test('the address of a calendar stays secret', async () => {
  const answers: Record<string, () => Response> = {
    '/s3cret/ok.ics': () => new Response(event('SUMMARY:a')), '/s3cret/gone': () => new Response('', {status: 404}),
    '/s3cret/away': () => to('http://git.example/s3cret'), '/s3cret/file': () => to('file:///s3cret'), '/s3cret/loop': () => to('/s3cret/loop'),
  }
  const base = serve(path => answers[path]?.() ?? new Response('<html>'))
  expect((await fetchCalendar(never, ` ${base}/s3cret/ok.ics\n`)).toString()).toContain('SUMMARY:a')
  for (const bad of [
    `${base}/s3cret/page`, `${base}/s3cret/gone`, `${base}/s3cret/away`, `${base}/s3cret/file`, `${base}/s3cret/loop`, 'http://git.example/s3cret',
    'file:///s3cret', 'file://127.0.0.1/s3cret', 'https://127.0.0.1:1/s3cret', `${base.replace('http', 'https')}/s3cret`,
    'webcal://127.0.0.1:1/s3cret', 's3cret', '',
  ]) {
    let failed: unknown
    await fetchCalendar(never, bad).catch((e: unknown) => { failed = e })
    expect(failed, bad).toBeInstanceOf(Error)
    expect(Bun.inspect(failed).split('\n').filter(l => !l.includes(' | ')).join('\n'), bad).not.toContain('s3cret')
  }
  expect(await messageOf(fetchCalendar(never, `${base}/s3cret/gone`))).toContain('404')
  const mute = serve(() => new Promise<Response>(() => {}))
  expect(await messageOf(fetchCalendar(AbortSignal.timeout(50), `${mute}/s3cret`))).toMatch(/^连不上日历 127.0.0.1:\d+: 超时$/)
})

test('a redirect is followed without telling where it was', async () => {
  const seen: (string | null)[] = []
  const base = serve((path, req) => {
    seen.push(req.headers.get('referer'))
    return path === '/s3cret' ? to('b/c') : path === '/b/c' ? new Response(`\ufeff${event('SUMMARY:a')}`) : new Response('')
  })
  expect((await fetchCalendar(never, `${base}/s3cret`)).toString()).toContain('SUMMARY:a')
  expect(seen).toEqual([null, null])
})

test('the name and password in an address go to its server only', async () => {
  const seen: (string | null)[] = []
  const see = (req: Request, res: Response) => {
    seen.push(req.headers.get('authorization'))
    return res
  }
  const other = serve((_, req) => see(req, new Response(event('SUMMARY:a'))))
  const base = serve((path, req) => see(req, path === '/a' ? to('/b') : to(`${other}/c`)))
  await fetchCalendar(never, base.replace('//', '//user:pa%40ss%C3%BC@') + '/a')
  const login = `Basic ${Buffer.from('user:pa@ssü').toString('base64')}`
  expect(seen).toEqual([login, login, null])
  seen.length = 0
  await fetchCalendar(never, `${other.replace('//', '//100%:@')}/c`)
  await fetchCalendar(never, `${other}/c`)
  expect(seen).toEqual([`Basic ${Buffer.from('100%:').toString('base64')}`, null])
  expect(await messageOf(fetchCalendar(never, 'https://user:s3cret@127.0.0.1:1/x'))).not.toContain('s3cret')
})

test('a calendar without end is cut off', async () => {
  const part = new TextEncoder().encode('X-NOTHING:x\r\n'.repeat(80_000))
  let sent = 0
  const base = serve(() => new Response(new ReadableStream({
    start: c => c.enqueue(new TextEncoder().encode('BEGIN:VCALENDAR\r\n')),
    pull: c => { sent += part.length; c.enqueue(part) },
  })))
  expect((await fetchCalendar(never, base)).length).toBe(20 << 20)
  expect(sent).toBeLessThan(60 << 20)
})
