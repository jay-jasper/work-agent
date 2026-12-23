import {Fault} from '../errors.ts'
import {timedOut, within} from '../sync.ts'

/** One date of an event in a calendar. The names are stored and go to the page. See Event in internal/calendar. */
export interface CalendarEvent { Title: string; Where: string; Start: Date; End: Date; AllDay: boolean }

const DAY = 24 * 3_600_000
/** Bytes. What is longer is not read. */
const maxCalendar = 20 << 20
const maxRedirects = 10

// Asking other servers. Their addresses can be secrets, so no error has one.

/** Why a request failed. The messages of fetch can have headers and addresses in them, so only the name of the error is used. */
export function reason(e: unknown, signal: AbortSignal): string {
  if (timedOut(signal)) return '超时'
  const {code, name} = e as {code?: unknown; name?: unknown}
  return String(typeof code === 'string' ? code : name)
}

/** Asks for url. A redirect is not followed, because it would carry the headers to another place. */
export async function ask(signal: AbortSignal, url: string | URL, headers: Record<string, string> = {}): Promise<Response> {
  try {
    return await fetch(url, {headers, redirect: 'manual', signal})
  } catch (e) {
    throw new Fault(reason(e, signal), 'environment')
  }
}

/** The first limit bytes of an answer. */
export async function read(signal: AbortSignal, res: Response, limit: number): Promise<Buffer> {
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for await (const part of res.body ?? []) {
      parts.push(part)
      if ((size += part.length) >= limit) break
    }
  } catch (e) {
    throw new Fault(reason(e, signal), 'environment')
  }
  return Buffer.concat(parts).subarray(0, limit)
}

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s // has a % that stands for itself
  }
}

/** Reads the calendar at address, which is a secret: whoever has it can read the calendar. It is not in the errors. */
export async function fetchCalendar(outer: AbortSignal, address: string): Promise<Buffer> {
  const signal = within(outer, 30_000)
  const given = address.trim().replace(/^webcal:\/\//, 'https://')
  let url = URL.canParse(given) ? new URL(given) : undefined
  const here = url?.hostname === '127.0.0.1' // only a calendar on this computer may be without https
  const safe = (u: URL) => u.protocol === 'https:' || (here && u.protocol === 'http:' && u.hostname === '127.0.0.1')
  if (!url || !safe(url)) throw new Fault('日历地址要以 https:// 或 webcal:// 开头')
  const {host, origin} = url
  // fetch leaves out a name and password that are part of an address.
  const login = Buffer.from(`${decode(url.username)}:${decode(url.password)}`).toString('base64')
  const headers: Record<string, string> = url.username || url.password ? {Authorization: `Basic ${login}`} : {}
  const failed = (e: unknown) => new Fault(`连不上日历 ${host}: ${(e as Error).message}`, 'environment')
  let res: Response
  for (let n = 0; ; n++) {
    url.username = url.password = ''
    res = await ask(signal, url, url.origin === origin ? headers : {}).catch((e: unknown) => { throw failed(e) })
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location')
    if (!next) break
    await res.body?.cancel()
    if (n === maxRedirects) throw failed(new Error('转了太多次'))
    if (!URL.canParse(next, url.href)) throw failed(new Error('转到的地址不对'))
    url = new URL(next, url.href)
    if (!safe(url)) throw failed(new Error('转到的地址不是 https'))
  }
  if (res.status !== 200) {
    await res.body?.cancel()
    throw new Fault(`日历 ${host} 返回 ${`${res.status} ${res.statusText}`.trim()}`, 'environment')
  }
  const b = await read(signal, res, maxCalendar).catch((e: unknown) => { throw new Fault(`日历 ${host} 没读完: ${(e as Error).message}`, 'environment') })
  if (!/^(?:\xef\xbb\xbf)?BEGIN:VCALENDAR/.test(b.toString('latin1', 0, 32))) throw new Fault(`${host} 给出的不是日历`)
  return b
}

// Times.

/** A moment and what a clock in zone shows then, as if that was UTC. A zone of '' is the local one. */
interface Moment { at: number; wall: number; zone: string }

/** Nothing repeats from before it until today, and Date.UTC takes the year 26 for 1926. */
const LONG_AGO = Date.UTC(1900, 0)

const clocks = new Map<string, Intl.DateTimeFormat | undefined>()

/** Undefined for a zone that is not known. */
function clock(zone: string): Intl.DateTimeFormat | undefined {
  if (!clocks.has(zone)) {
    let f: Intl.DateTimeFormat | undefined
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      })
    } catch {
      // Such as a zone that the calendar describes itself.
    }
    clocks.set(zone, f)
  }
  return clocks.get(zone)
}

/** Milliseconds that a clock in zone is ahead of UTC. */
function offset(zone: string, at: number): number {
  if (zone === 'UTC' || at < LONG_AGO) return 0
  if (zone === '') return -new Date(at).getTimezoneOffset() * 60_000
  const [month, day, year, ...time] = clock(zone)!.format(at).match(/\d+/g)!.map(Number) as [number, number, number, number, number, number]
  return Date.UTC(year, month - 1, day, ...time) - Math.floor(at / 1000) * 1000
}

/**
 * The moment when a clock in zone shows wall. Of the two in autumn it is the first. A time that is left out in spring
 * counts as if the clock had not been changed yet. RFC 5545 wants both.
 */
function moment(wall: number, zone: string): Moment {
  const before = wall - offset(zone, wall - DAY)
  const after = wall - offset(zone, wall + DAY)
  const at = before !== after && offset(zone, before) !== wall - before && offset(zone, after) === wall - after ? after : before
  return {at, wall, zone}
}

/** Names that Outlook and Exchange use instead of those of the time zone database. */
const zones = new Map([
  ['China Standard Time', 'Asia/Shanghai'], ['Taipei Standard Time', 'Asia/Taipei'], ['Tokyo Standard Time', 'Asia/Tokyo'],
  ['Singapore Standard Time', 'Asia/Singapore'], ['India Standard Time', 'Asia/Kolkata'], ['Arabian Standard Time', 'Asia/Dubai'],
  ['SE Asia Standard Time', 'Asia/Bangkok'], ['GMT Standard Time', 'Europe/London'], ['W. Europe Standard Time', 'Europe/Berlin'],
  ['Eastern Standard Time', 'America/New_York'], ['Pacific Standard Time', 'America/Los_Angeles'],
])

interface Property { params: Map<string, string>; value: string }

function when(p: Property | undefined): {time: Moment; allDay: boolean} | undefined {
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?$/.exec(p?.value.trim() ?? '')
  if (!m) return undefined
  const [, year, month, day, hour, minute, second, utc] = m
  const shown = `${year}-${month}-${day}T${hour ?? '00'}:${minute ?? '00'}:${second ?? '00'}.000Z`
  const wall = Date.parse(shown)
  if (Number.isNaN(wall) || new Date(wall).toISOString() !== shown) return undefined // such as the 30th of February
  const id = p!.params.get('TZID') ?? ''
  const zone = zones.get(id) ?? id.replace(/^\//, '')
  return {time: moment(wall, utc ? 'UTC' : hour !== undefined && zone !== '' && clock(zone) ? zone : ''), allDay: hour === undefined}
}

const UNITS: Record<string, number> = {W: 7 * DAY, D: DAY, H: 3_600_000, M: 60_000, S: 1000}

/** Reads P1DT2H30M. More than a century is a mistake, and dates have an end. */
function duration(s: string): number {
  let sum = 0
  for (const [, n, unit] of s.matchAll(/(\d+)([WDHMS])/g)) sum += Number(n) * UNITS[unit!]!
  return sum < 36_525 * DAY ? sum : 0
}

// Events.

interface Entry {
  title: string
  where: string
  start: Moment
  end: number
  allDay: boolean
  uid: string
  rule: Map<string, string>
  except: Property[]
  extra: Property[]
  /** The occurrence that this one is instead of. */
  replaces: number | undefined
  cancelled: boolean
}

const momentsOf = (all: readonly Property[]): Moment[] =>
  all.flatMap(p => p.value.split(',').flatMap(value => when({params: p.params, value})?.time ?? []))

/** The events that overlap the time from from up to, but not including, to, the earliest first. */
export function between(ics: string | Buffer, from: Date, to: Date): CalendarEvent[] {
  const [first, end] = [from.getTime(), to.getTime()]
  const all = entries(ics)
  const replaced = new Set(all.filter(e => e.replaces !== undefined).map(e => `${e.uid}|${e.replaces}`))
  const out: CalendarEvent[] = []
  for (const e of all) {
    if (e.cancelled) continue
    const length = e.end - e.start.at
    const days = Math.max(1, Math.round(length / DAY)) // not all days have 24 hours
    const skip = new Set(momentsOf(e.except).map(t => t.at))
    for (const t of [...occurrences(e, first - length, end), ...momentsOf(e.extra)]) {
      if (skip.has(t.at) || (e.replaces === undefined && replaced.has(`${e.uid}|${t.at}`))) continue
      skip.add(t.at) // RDATE may repeat a date that the rule has too
      const over = e.allDay ? moment(t.wall + days * DAY, t.zone).at : t.at + length
      if (t.at < end && (over > first || (over === t.at && t.at >= first))) {
        out.push({Title: e.title, Where: e.where, Start: new Date(t.at), End: new Date(over), AllDay: e.allDay})
      }
    }
  }
  return out.sort((a, b) => a.Start.getTime() - b.Start.getTime())
}

function entries(ics: string | Buffer): Entry[] {
  // By bytes, because a line may be folded in the middle of a character.
  const bytes = typeof ics === 'string' ? Buffer.from(ics) : ics
  const lines = Buffer.from(bytes.toString('latin1').replace(/\r?\n[ \t]/g, ''), 'latin1').toString().split('\n')
  const all: Entry[] = []
  let props: Map<string, Property[]> | undefined
  let depth = 0 // of alarms inside an event
  for (const line of lines) {
    const found = parse(line.replace(/\r+$/, ''))
    if (!found) continue
    const [name, p] = found
    if (name === 'BEGIN' && p.value === 'VEVENT') {
      props = new Map()
      depth = 0
    } else if (!props) continue
    else if (name === 'BEGIN') depth++
    else if (name === 'END' && p.value === 'VEVENT') {
      const e = entryOf(props)
      if (e) all.push(e)
      props = undefined
    } else if (name === 'END') depth--
    else if (depth === 0) {
      const known = props.get(name)
      if (known) known.push(p)
      else props.set(name, [p])
    }
  }
  return all
}

/** Splits NAME;PARAM="a:b":value. */
function parse(line: string): [name: string, p: Property] | undefined {
  const m = /^((?:[^":]|"[^"]*")*):(.*)$/s.exec(line)
  if (!m) return undefined
  const [name = '', ...params] = m[1]!.split(';')
  return [name.toUpperCase(), {
    value: m[2]!,
    params: new Map(params.map(s => {
      const [k = '', ...v] = s.split('=')
      return [k.toUpperCase(), v.join('=').replace(/^"+|"+$/g, '')]
    })),
  }]
}

const plainText = (p: Property | undefined): string => (p?.value ?? '').replace(/\\([nN,;\\])/g, (_, c: string) => (/n/i.test(c) ? ' ' : c)).trim()

function entryOf(props: Map<string, Property[]>): Entry | undefined {
  const first = (name: string) => props.get(name)?.[0]
  const start = when(first('DTSTART'))
  if (!start) return undefined
  const {time, allDay} = start
  const end = when(first('DTEND'))?.time.at ?? time.at
  const lasts = duration(first('DURATION')?.value ?? '')
  const replaces = when(first('RECURRENCE-ID'))?.time.at
  const rule = replaces === undefined ? first('RRULE')?.value ?? '' : ''
  return {
    title: plainText(first('SUMMARY')) || '（没有标题）', where: plainText(first('LOCATION')), start: time, allDay,
    end: end > time.at ? end : lasts > 0 ? time.at + lasts : allDay ? moment(time.wall + DAY, time.zone).at : time.at,
    uid: first('UID')?.value ?? '', cancelled: first('STATUS')?.value.toUpperCase() === 'CANCELLED', replaces,
    except: props.get('EXDATE') ?? [], extra: props.get('RDATE') ?? [],
    rule: new Map(rule.split(';').map(part => {
      const [k = '', v = ''] = part.toUpperCase().split('=')
      return [k, v]
    })),
  }
}

// Repeating.

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const maxDays = 366 * 60

const numberIn = (s: string | undefined): number | undefined => (/^[+-]?\d+$/.test(s ?? '') ? Number(s) : undefined)

/**
 * The starts of e in [from, to).
 * shortcut: BYSETPOS, BYWEEKNO, BYYEARDAY and rules by the hour are not understood, such an event only shows at its
 * first time, and every week begins on Monday; extend repeats when a calendar in use has one.
 */
function occurrences(e: Entry, from: number, to: number): Moment[] {
  const {start, rule} = e
  const fits = repeats(e)
  if (!fits) return start.at >= from && start.at < to ? [start] : []
  const out: Moment[] = []
  const count = numberIn(rule.get('COUNT'))
  const last = when({params: new Map(), value: rule.get('UNTIL') ?? ''})
  const until = Math.min(to, last ? (last.allDay ? moment(last.time.wall + DAY, '').at : last.time.at + 1000) : to)
  // A clock is never two days away from UTC, so most days need no look at the time zone. Only COUNT needs those before from.
  let left = count ?? -1
  for (let i = count === undefined ? Math.max(0, Math.floor((from - start.wall) / DAY) - 2) : 0; left !== 0 && i < maxDays; i++) {
    const wall = start.wall + i * DAY // keeps its clock when summer time starts
    if (wall > until + 2 * DAY) break
    if (!fits(new Date(wall))) continue
    left--
    if (wall < from - 2 * DAY) continue
    const t = moment(wall, start.zone)
    if (t.at >= until) break
    if (t.at >= from) out.push(t)
  }
  return out
}

const dayOf = (t: Date): number => Math.floor(t.getTime() / DAY)
const mondayOf = (t: Date): number => dayOf(t) - ((t.getUTCDay() + 6) % 7)
const lastOf = (t: Date): number => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()

/** Which days the rule of e names, undefined without a rule that is understood. The days are clocks as if in UTC. */
function repeats({rule, start}: Entry): ((t: Date) => boolean) | undefined {
  if (['BYSETPOS', 'BYWEEKNO', 'BYYEARDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND'].some(k => rule.get(k))) return undefined
  const every = Math.max(1, numberIn(rule.get('INTERVAL')) ?? 1)
  const list = (k: string) => (rule.get(k) ?? '').split(',').filter(s => s !== '')
  const first = new Date(start.wall)
  const weekdays = list('BYDAY').map(s => ({day: WEEKDAYS.indexOf(s.slice(-2)), n: numberIn(s.slice(0, -2)) ?? 0}))
  const dates = list('BYMONTHDAY').map(s => numberIn(s) ?? 0)
  const months = list('BYMONTH').map(Number)
  /** BYDAY has the weekday of t, with its number in the month if one is given. */
  const named = (t: Date) => weekdays.some(({day, n}) => day === t.getUTCDay() &&
    (n === 0 || (n > 0 ? Math.floor((t.getUTCDate() - 1) / 7) + 1 === n : Math.floor((lastOf(t) - t.getUTCDate()) / 7) + 1 === -n)))
  const dated = (t: Date) => dates.some(n => n === t.getUTCDate() || (n < 0 && lastOf(t) + 1 + n === t.getUTCDate()))
  const inMonth = (t: Date) => months.length === 0 || months.includes(t.getUTCMonth() + 1)
  const monthly = (t: Date) => (weekdays.length === 0 && dates.length === 0 ? t.getUTCDate() === first.getUTCDate()
    : (weekdays.length === 0 || named(t)) && (dates.length === 0 || dated(t)))
  switch (rule.get('FREQ')) {
    case 'DAILY':
      return t => (dayOf(t) - dayOf(first)) % every === 0 && inMonth(t) && (weekdays.length === 0 || named(t))
    case 'WEEKLY':
      return t => ((mondayOf(t) - mondayOf(first)) / 7) % every === 0 && inMonth(t) &&
        (weekdays.length === 0 ? t.getUTCDay() === first.getUTCDay() : named(t))
    case 'MONTHLY':
      return t => ((t.getUTCFullYear() - first.getUTCFullYear()) * 12 + t.getUTCMonth() - first.getUTCMonth()) % every === 0 &&
        inMonth(t) && monthly(t)
    case 'YEARLY':
      if (weekdays.length > 0 && months.length === 0) return undefined // the nth weekday of the year
      return t => (t.getUTCFullYear() - first.getUTCFullYear()) % every === 0 &&
        (months.length === 0 ? t.getUTCMonth() === first.getUTCMonth() : inMonth(t)) && monthly(t)
    default:
      return undefined
  }
}
