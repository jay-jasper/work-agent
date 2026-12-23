import {attempt, chain, Fault, isKind, text} from '../errors.ts'
import type {Engine} from './engine.ts'
import type {Store} from './store.ts'

// A quota belongs to an engine, not to a task: once one session has hit it, no other needs to find out.

const MINUTE = 60_000
/** How often a used up quota is tried without a time to wait for, and how long after such a time. In ms; tests shorten it. */
export const waiting = {guess: 30 * MINUTE, after: MINUTE}
const maxWait = 8 * 24 * 60 * MINUTE // a weekly limit and a day
/** A time without a date that passed less than this ago means that the limit has just ended, not that it ends tomorrow. */
const justOver = 10 * MINUTE

const UNITS: Record<string, number> = {d: 24 * 60 * MINUTE, h: 60 * MINUTE, m: MINUTE, s: 1000}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** How far the clocks of a time zone are ahead of those here, in ms. */
function ahead(zone: string | undefined, now: number): number {
  if (!zone) return 0
  const wall = (timeZone?: string) => Date.parse(`${new Date(now).toLocaleString('sv', {timeZone}).replace(' ', 'T')}Z`)
  try {
    return wall(zone) - wall()
  } catch {
    return 0 // no zone that this computer knows
  }
}

/** Finds in the message of an engine when its limit ends, in ms. The engines say it in several ways, and each may change. */
export function resetTime(said: string, now: number): number | undefined {
  const stamp = /\|(\d{10})\b/.exec(said)
  if (stamp) return Number(stamp[1]) * 1000
  const span = /again in\s+((?:\d+\s*(?:days?|hours?|minutes?|mins?|seconds?|secs?|[dhms])\b[\s,]*(?:and\s+)?)+)/i.exec(said)
  if (span) return now + [...span[1]!.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, n, u]) => sum + Number(n) * UNITS[u!.toLowerCase()]!, 0)
  const clock = /(?:resets?|again)(?:\s+(?:at|on))?\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?(?:\s+\d{4},?)?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])m(?:\s*\(([\w+/-]+)\))?/i.exec(said)
  if (!clock) return undefined
  const [, month, day, hour, minute, half, zone] = clock
  const shift = ahead(zone, now)
  const there = now + shift // as if it were the time here
  const at = new Date(there)
  at.setHours((Number(hour) % 12) + (half!.toLowerCase() === 'p' ? 12 : 0), Number(minute ?? 0), 0, 0)
  if (month !== undefined) {
    const m = MONTHS.indexOf(month.toLowerCase())
    if (m < 0) return undefined
    at.setMonth(m, Number(day))
    if (at.getTime() < there - 180 * UNITS.d!) at.setFullYear(at.getFullYear() + 1) // said in December of January
  } else if (at.getTime() <= there - justOver) at.setDate(at.getDate() + 1)
  return at.getTime() - shift
}

export const clockOf = (ms: number, now: number): string => {
  const at = new Date(ms)
  const time = `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.getMonth() + 1}月${at.getDate()}日 ${time}`
}

/** Until when an engine starts no session, in ms. Guess: it did not say when its quota comes back. */
export interface Limit { Until: number; Guess: boolean }

export function limitFrom(said: string, now: number, before?: Limit): Limit {
  const known = resetTime(said, now)
  if (known !== undefined && known > now && known - now <= maxWait) return {Until: known + waiting.after, Guess: false}
  const over = known !== undefined && known <= now && !before?.Guess
  return {Until: now + (over ? waiting.after : waiting.guess), Guess: true}
}

/** A session that an engine without quota did not take, or did not finish. */
export class LimitFault extends Fault {
  constructor(readonly engine: string, readonly limit: Limit, cause?: unknown) {
    const when = `${clockOf(limit.Until, Date.now())} ${limit.Guess ? '再试（它没说什么时候恢复）' : '恢复'}`
    super(`${engine} 的额度用完了，${when}${cause === undefined ? '' : `。\n${text(cause)}`}`, ['environment', 'quota'], cause)
  }
}

export function limitOf(e: unknown): LimitFault | undefined {
  for (const x of chain(e)) if (x instanceof LimitFault) return x
}

const LIMIT = (engine: string): string => `limit/${engine}`
const STAND_INS = 'standins'

/** Knows which engines have used up their quota. */
export class Quotas {
  /** Is told once when an engine has no quota left. */
  onLimit?: (engine: string, l: Limit) => void | Promise<void>
  constructor(readonly store: Store) {}

  /** The limit that holds now. */
  of(engine: string, now = Date.now()): Limit | undefined {
    const l = this.store.pref<Limit | null>(LIMIT(engine))
    return l && l.Until > now ? l : undefined
  }

  /** Has the next session of an engine try again. */
  clear(engine: string): void {
    if (this.store.pref(LIMIT(engine))) this.store.setPref(LIMIT(engine), null)
  }

  /** The engine that the user wants for the work of another one while that has no quota, by engine. */
  standIns(): Record<string, string> {
    return this.store.pref<Record<string, string>>(STAND_INS) ?? {}
  }

  setStandIns(all: Record<string, string>): void {
    this.store.setPref(STAND_INS, Object.fromEntries(Object.entries(all).filter(([, to]) => to !== '')))
  }

  /** e as everything here has to use it. */
  guarded(name: string, e: Engine): Engine {
    return {
      name: e.name,
      run: async (signal, req) => {
        const l = this.of(name)
        if (l) throw new LimitFault(name, l)
        try {
          const r = await e.run(signal, req)
          if (!this.of(name)) this.clear(name) // else this session is older than the limit and proves nothing
          return r
        } catch (failed) {
          if (signal.aborted || !isKind(failed, 'quota')) throw failed
          throw new LimitFault(name, await this.#hit(name, text(failed)), failed)
        }
      },
    }
  }

  /** e, which stands in for own. When both are used up, the work goes on as soon as either comes back. */
  standing(e: Engine, own: string): Engine {
    return {
      name: e.name,
      run: async (signal, req) => {
        try {
          return await e.run(signal, req)
        } catch (failed) {
          const l = limitOf(failed)?.limit
          const first = this.of(own) ?? {Until: Date.now(), Guess: false}
          if (!l || l.Until <= first.Until) throw failed
          throw new LimitFault(own, first, failed)
        }
      },
    }
  }

  async #hit(name: string, said: string): Promise<Limit> {
    const before = this.store.pref<Limit | null>(LIMIT(name)) ?? undefined
    const l = limitFrom(said, Date.now(), before)
    if (before && !before.Guess && l.Guess && before.Until > Date.now()) return before // another session was told the time
    this.store.setPref(LIMIT(name), l)
    if (!before) {
      const untold = await attempt(() => this.onLimit?.(name, l))
      if (untold !== undefined) console.error(`[flow] ${name} 额度用完的提醒出错: ${text(untold)}`)
    }
    return l
  }
}
