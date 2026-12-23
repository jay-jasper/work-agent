import type {Config} from '../config.ts'
import {attempt, join, text} from '../errors.ts'
import {sleep, within} from '../sync.ts'
import type {Routes} from './api.ts'
import {between, fetchCalendar, type CalendarEvent} from './calendar.ts'
import {calendarSecret, saveSecret, saveSources, secretInput, sourceChoices, sourceInput, type SecretInput, type SourceChoices} from './choices.ts'
import type {Daemon} from './daemon.ts'
import {needDesk} from './desk.ts'
import {oneLine} from './history.ts'
import {mark} from './inbox.ts'
import {hostOf, jiraToken, jiraURL, search, type Issue} from './jira.ts'
import {getSecret} from './secret.ts'
import type {Store} from './store.ts'
import {addDays, clockText, midnight} from './todos.ts'

const EVENTS = 'events'
const JIRA = 'jira'

// Milliseconds.
const pullEvery = 10 * 60_000
/** Before an event starts. */
const remindFor = 5 * 60_000
/** More new issues than this come as one item. */
const fewIssues = 5

/** An event with the calendar that it is from. */
export interface Happening extends CalendarEvent { Calendar: string; From: number }

/** How the last try with a source went. */
export interface Pulled { At: Date; Problem: string; N: number }

/** What is known of the calendars and Jira, which are fetched in the background. */
export class Pulling {
  readonly last = new Map<string, Pulled>()
  /** Events that the user was reminded of. */
  readonly told = new Set<string>()
  /** Ends the wait for the next time. */
  soon = new AbortController()
}

type Note = (name: string, n: number, failed?: unknown) => void

/** Has the sources read now, or once more if that is going on. */
export function pullSoon(d: Daemon): void {
  d.pulls.soon.abort()
}

export async function pullAll(d: Daemon): Promise<void> {
  if (!d.desk) return
  const note: Note = (name, N, failed) => {
    if (!d.signal.aborted) d.pulls.last.set(name, {At: new Date(), Problem: failed === undefined ? '' : text(failed), N})
  }
  while (!d.signal.aborted) {
    d.pulls.soon = new AbortController()
    const failed = await attempt(() => pullCalendars(d, new Date(), note))
    if (failed !== undefined) note('calendar', 0, failed)
    const {cfg} = d.runner
    if (jiraURL(cfg) !== '' && jiraToken(cfg) !== '') {
      let n = 0
      const problem = await attempt(async () => { n = await pullJira(d, new Date()) })
      note('jira', n, problem)
    }
    await sleep(pullEvery, AbortSignal.any([d.signal, d.pulls.soon.signal]))
  }
}

/** The times are text in the store. The version in Go writes null for no events. */
const stored = (s: Store): Happening[] =>
  (s.pref<Happening[] | null>(EVENTS) ?? []).map(h => ({...h, Start: new Date(h.Start), End: new Date(h.End)}))

/** Stores the events from today on for a week. Those of a calendar that cannot be reached now stay. */
export async function pullCalendars(d: Daemon, now: Date, note: Note): Promise<void> {
  const old = stored(d.store)
  const all: Happening[] = []
  const today = midnight(now)
  for (const c of sourceChoices(d).Calendars) {
    const name = calendarSecret(c.ID)
    let found: Happening[]
    let failed: unknown
    try {
      const address = await getSecret('', name)
      if (address === '') continue
      found = between(await fetchCalendar(d.signal, address), today, addDays(today, 8)).map(e => ({...e, Calendar: c.Name, From: c.ID}))
    } catch (e) {
      failed = e
      found = old.filter(h => h.From === c.ID)
    }
    all.push(...found)
    note(name, found.length, failed)
  }
  all.sort((a, b) => a.Start.getTime() - b.Start.getTime())
  if (old.length + all.length > 0 && !d.signal.aborted) d.store.setPref(EVENTS, all)
}

/** What overlaps the time from from up to, but not including, to. */
export const events = (s: Store, from: Date, to: Date): Happening[] =>
  stored(s).filter(h => h.Start < to && (h.End > from || (h.End.getTime() === h.Start.getTime() && h.Start >= from)))

/** Tells the user about an event that starts soon. */
export async function remindEvents(d: Daemon, now: Date): Promise<void> {
  const {told} = d.pulls
  for (const h of events(d.store, now, new Date(now.getTime() + remindFor))) {
    const key = `${h.Start.getTime()}|${h.Title}`
    if (told.has(key)) continue
    told.add(key)
    if (h.AllDay || h.Start < now) continue
    await d.tell(0, `${clockText(h.Start)} ${h.Title} ${h.Where}`.trim())
  }
}

/** Keeps a text from outside from ending the line or making a link of its own. */
export const plainLine = (s: string): string => oneLine(s, 120).replaceAll('[', '［').replaceAll(']', '］')

const about = (i: Issue): string => [i.Kind, i.Status, i.Priority, i.Due && `${i.Due} 到期`].filter(s => s !== '').join('，')

/** Brings new issues of the user into the inbox and settles those that are done or belong to somebody else. Returns how many there are. */
export async function pullJira(d: Daemon, now: Date): Promise<number> {
  const desk = needDesk(d)
  const {issues, more} = await search(within(d.signal, 60_000), d.runner.cfg, sourceChoices(d).Jira.JQL)
  const known = new Map(Object.entries(d.store.pref<Record<string, string> | null>(JIRA) ?? {})) // issue -> its item
  const next = new Map<string, string>()
  const fresh = issues.filter(i => !known.has(i.Key))
  for (const i of issues) if (known.has(i.Key)) next.set(i.Key, known.get(i.Key)!)
  const put = (Key: string, Title: string, Body: string, Link = '') =>
    desk.store.putInbox({Key, Kind: 'jira', Title, Body, Link, TaskID: 0, CreatedAt: now})
  const id = `${now.getTime()}000000` // the version in Go counts nanoseconds
  if (fresh.length > fewIssues) {
    for (const i of fresh) next.set(i.Key, '') // together with the others
    put(`jira|${id}`, `Jira 里有 ${fresh.length} 件你的事`, fresh.map(i => `- [${i.Key}](${i.URL}) ${plainLine(i.Title)}：${about(i)}`).join('\n'))
  } else {
    for (const i of fresh) {
      const key = `jira|${i.Key}|${id}`
      next.set(i.Key, key)
      put(key, `${i.Key} ${i.Title}`, about(i), i.URL)
    }
  }
  const gone: string[] = []
  for (const [issue, key] of known) {
    if (next.has(issue)) continue
    if (more) next.set(issue, key) // it may be among those that did not come
    else if (key !== '') gone.push(key)
  }
  const failed = join(await attempt(() => mark(desk, gone, {Done: true})), await attempt(() => d.store.setPref(JIRA, Object.fromEntries(next))))
  if (failed) throw failed
  return issues.length
}

/** Reads the secrets that the config file does not have. Throws after it has read those that it can. */
export async function fillSecrets(cfg: Config): Promise<void> {
  const {slack, telegram, feishu} = cfg.ingest
  const failures: unknown[] = []
  const secret = async (given: string, env: string, name: string): Promise<string> => {
    if (given !== '') return given
    try {
      return await getSecret(env, name)
    } catch (e) {
      failures.push(e)
      return ''
    }
  }
  slack.user_token = await secret(slack.user_token, 'SLACK_USER_TOKEN', 'slack')
  telegram.api_hash = await secret(telegram.api_hash, 'TELEGRAM_API_HASH', 'telegram')
  if (feishu.app_id !== '') feishu.app_secret = await secret(feishu.app_secret, 'FEISHU_APP_SECRET', `feishu@${feishu.app_id}`)
  const host = hostOf(jiraURL(cfg))
  if (host !== '' && jiraToken(cfg) === '') cfg.jira.api_token = await secret('', '', `jira@${host}`)
  const failed = join(...failures)
  if (failed) throw failed
}

export const sourceRoutes = (d: Daemon): Routes => ({
  'POST /ui/settings/sources': q => saveSources(d, q.read<SourceChoices>(sourceInput)),
  'POST /ui/secret': q => saveSecret(d, q.read<SecretInput>(secretInput)),
  'POST /ui/pull': () => pullSoon(d),
})
