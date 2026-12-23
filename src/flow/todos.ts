import {Fault, isKind} from '../errors.ts'
import type {Daemon} from './daemon.ts'
import {needDesk, type Desk} from './desk.ts'
import {local, type WorkTask} from './deskstore.ts'
import type {State} from './types.ts'

export const repeats: readonly string[] = ['', 'daily', 'weekdays', 'weekly', 'monthly']
/** When a todo with a date but no time is due. */
const REMIND_AT = 'T09:00'

// Days are those of the local calendar. A day in it may have 23 or 25 hours, so nothing here counts in hours.

/** Like 2006-01-02. */
export const dayText = (d: Date): string => local(d).slice(0, 10)
/** Like 15:04. */
export const clockText = (d: Date): string => local(d).slice(11, 16)
export const midnight = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate())

/** The same time of the day, n days later. */
export function addDays(d: Date, n: number): Date {
  const later = new Date(d)
  later.setDate(later.getDate() + n)
  return later
}

/** Returns when to remind and whether due has a time of its own. */
export function parseDue(due: string): {at: Date; timed: boolean} {
  const timed = due.length > 10
  const full = timed ? due : due + REMIND_AT
  // In UTC every time exists, so what comes out differently was not a date.
  const utc = new Date(`${full}Z`)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(full) || Number.isNaN(utc.getTime()) || !utc.toISOString().startsWith(full)) {
    throw new Fault(`日期不对: ${JSON.stringify(due)}`, 'input')
  }
  return {at: new Date(full), timed}
}

/** The first date of the repetition after both due and today. */
export function nextDue(due: string, repeat: string, now: Date): string {
  const {at: start} = parseDue(due)
  const today = dayText(now)
  for (let i = 1; ; i++) {
    let at: Date
    if (repeat === 'daily' || repeat === 'weekdays') at = addDays(start, i)
    else if (repeat === 'weekly') at = addDays(start, 7 * i)
    else if (repeat === 'monthly') { // the 31st becomes the last day of a shorter month
      const [year, month] = [start.getFullYear(), start.getMonth() + i]
      at = new Date(year, month, Math.min(start.getDate(), new Date(year, month + 1, 0).getDate()))
    } else throw new Fault(`不认识的重复方式: ${JSON.stringify(repeat)}`, 'input')
    if (repeat === 'weekdays' && isWeekend(at)) continue
    if (dayText(at) > today) return dayText(at) + due.slice(10)
  }
}

export const isWeekend = (d: Date): boolean => d.getDay() === 0 || d.getDay() === 6

/** Marks t as done. A repeating todo hands its rule on to the next one. */
export function complete(k: Desk, t: WorkTask, now: Date): void {
  k.store.together(() => {
    if (t.repeat !== '') {
      k.store.saveTodo({
        ...t, id: 0, task_key: `DESK-${now.getTime()}-${t.id}`, status: 'TODO', due: nextDue(t.due, t.repeat, now), flow_task: 0, reminded: '',
        created_at: now, updated_at: now,
      })
      t.repeat = ''
    }
    t.status = 'DONE'
    t.updated_at = now
    k.store.saveTodo(t)
  })
}

export const openTodos = (k: Desk): WorkTask[] => k.store.listTodos(2000).filter(t => t.status !== 'DONE')

/** Ticks off the todos whose agent task is done. */
export function settleTodos(d: Daemon, now: Date): void {
  const k = needDesk(d)
  const stateOf = (id: number): State | undefined => {
    try {
      return d.store.getTask(id).State
    } catch (e) {
      if (!isKind(e, 'notFound')) throw e
    }
  }
  for (const t of openTodos(k)) if (t.flow_task !== 0 && stateOf(t.flow_task) === 'DONE') complete(k, t, now)
}

/** Tells the user once about each todo that is due. */
export async function remind(d: Daemon, now: Date): Promise<void> {
  const k = needDesk(d)
  const titles: string[] = []
  for (const t of openTodos(k)) {
    if (t.due === '' || t.reminded === t.due) continue
    let at: Date
    try {
      at = parseDue(t.due).at
    } catch {
      continue // of another program
    }
    if (at > now) continue
    k.store.setReminded(t.id, t.due)
    titles.push(t.title)
  }
  if (titles.length > 3) await d.tell(0, `${titles.length} 件待办到时间了：${titles.slice(0, 2).join('，')}……`)
  else if (titles.length > 0) await d.tell(0, `到时间了：${titles.join('，')}`)
}
