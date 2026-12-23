import {Fault} from '../errors.ts'
import {resultOf, type Engine, type RunResult} from './engine.ts'
import type {Store} from './store.ts'
import {dayText, midnight} from './todos.ts'
import type {State} from './types.ts'

/** What agents may use up; 0 is no limit. Dollars are list prices. Not every engine tells them, so sessions count too. */
export interface Limits { DayUSD: number; TaskUSD: number; DayRuns: number; TaskRuns: number }
/** Unknown is how many of Runs did not tell what they cost. */
export interface Spent { USD: number; Runs: number; Unknown: number }

const LIMITS = 'limits'
const NONE: Limits = {DayUSD: 0, TaskUSD: 0, DayRuns: 0, TaskRuns: 0}
/** The reason of a task that stopped here begins with it. */
const REACHED = '用到上限了'
/** Only these start sessions. What comes after them is cheap, and holding it up would save nothing. */
const COSTLY: readonly State[] = ['ASSESSING', 'WRITING_TESTS', 'IMPLEMENTING', 'REVIEWING']

const usd = (n: number): string => `$${n.toFixed(2)}`

interface Bound { key: string; what: string; limit: number; times: number; used: number; show: (n: number) => string }

/** Counts what sessions use up and says when that is too much. */
export class Budget {
  constructor(readonly store: Store) {}

  limits(): Limits {
    return {...NONE, ...this.store.pref<Limits>(LIMITS)}
  }

  setLimits(l: Limits): void {
    const bad = Object.values(l).some(n => !Number.isFinite(n) || n < 0 || n > 100_000) || !Number.isInteger(l.DayRuns) || !Number.isInteger(l.TaskRuns)
    if (bad) throw new Fault('上限要在 0 到 100000 之间，次数要是整数', 'input')
    this.store.setPref(LIMITS, l)
  }

  today(now = new Date()): Spent {
    return this.store.spent({since: midnight(now)})
  }

  /** The limits that are used up. task 0 is work without a task. */
  #reached(task: number, now: Date): Bound[] {
    const l = this.limits()
    const day = this.today(now)
    const own = task === 0 ? {USD: 0, Runs: 0} : this.store.spent({task})
    const today = `more/day/${dayText(now)}`
    const runs = (n: number) => `${n} 次会话`
    const all = [
      {key: `${today}/usd`, what: '今天', limit: l.DayUSD, used: day.USD, show: usd}, {key: `${today}/runs`, what: '今天', limit: l.DayRuns, used: day.Runs, show: runs},
      ...(task === 0 ? [] : [
        {key: `more/task/${task}/usd`, what: '这个任务', limit: l.TaskUSD, used: own.USD, show: usd},
        {key: `more/task/${task}/runs`, what: '这个任务', limit: l.TaskRuns, used: own.Runs, show: runs},
      ]),
    ]
    return all.map(b => ({...b, times: 1 + (this.store.pref<number>(b.key) ?? 0)})).filter(b => b.limit > 0 && b.used >= b.limit * b.times)
  }

  /** Why no session may start now, '' if one may. */
  over(task: number, now = new Date()): string {
    const said = this.#reached(task, now).map(b => `${b.what}已经用了 ${b.show(b.used)}，上限是 ${b.show(b.limit * b.times)}`)
    return said.length === 0 ? '' : `${REACHED}：${said.join('；')}`
  }

  /** Why a task may not take the step of state now, '' if it may. */
  stop(task: number, state: State): string {
    const why = COSTLY.includes(state) ? this.over(task) : ''
    return why && `${why}。所以做完上一步就停下了，做好的都在。\n点“重试”就再加一份同样多的额度，接着做；上限在“设置”的“用量上限”里改。`
  }

  /** Raises what stopped a task for reason, because the user wants it to go on. */
  allowMore(task: number, reason: string, now = new Date()): void {
    if (!reason.includes(REACHED)) return
    for (const b of this.#reached(task, now)) this.store.setPref(b.key, Math.floor(b.used / b.limit))
  }

  /** Counts the sessions of e. One that is running is let finish, because its work would be lost and paid for again. */
  counted(e: Engine, task: number): Engine {
    return {
      name: e.name,
      run: async (signal, req) => {
        const add = (r: RunResult | undefined) => { if (r) this.store.addSpending(task, e.name, req.role, r.costUSD, r.costKnown) }
        try {
          const r = await e.run(signal, req)
          add(r)
          return r
        } catch (failed) {
          add(resultOf(failed)) // without one it did not get as far as a session
          throw failed
        }
      },
    }
  }

  /** Like counted, for work without a task: no session starts when the day is used up. */
  spare(e: Engine): Engine {
    const counted = this.counted(e, 0)
    return {
      name: e.name,
      run: async (signal, req) => {
        const why = this.over(0)
        if (why !== '') throw new Fault(`${why}。可以在“设置”的“用量上限”里改。`, 'askUser')
        return counted.run(signal, req)
      },
    }
  }
}
