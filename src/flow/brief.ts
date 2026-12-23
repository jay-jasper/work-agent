import {attempt, Fault, join} from '../errors.ts'
import type {Daemon} from './daemon.ts'
import {needDesk} from './desk.ts'
import type {InboxItem} from './deskstore.ts'
import {oneLine} from './history.ts'
import {inbox, mark, messageRef} from './inbox.ts'
import {words} from './page.ts'
import {events, plainLine} from './sources.ts'
import {addDays, clockText, dayText, isWeekend, midnight, openTodos} from './todos.ts'
import {repoTitle} from './repos.ts'
import {isWaiting, type Task} from './types.ts'

const PREF = 'daily'

/** When the morning brief and the report of the day are made. */
export interface DailyPlan {
  /** Like 08:30, '' for never. */
  Morning: string
  Evening: string
  Weekend: boolean
}

export const dailyPlan = (d: Daemon): DailyPlan => ({Morning: '08:30', Evening: '18:30', Weekend: false, ...d.store.pref<DailyPlan>(PREF)})

export function setDailyPlan(d: Daemon, p: DailyPlan): DailyPlan {
  if ([p.Morning, p.Evening].some(s => s !== '' && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s))) throw new Fault('时间要写成 08:30 这样', 'input')
  d.store.setPref(PREF, p)
  return p
}

/** What the inbox gets. The user is not told of one with nothing in it. */
type Made = Pick<InboxItem, 'Title' | 'Body' | 'Link'> & {empty: boolean}

/**
 * Makes the brief and the report once a day. A workstation that starts late in the morning still makes the brief, after
 * noon it is of no use any more.
 */
export async function daily(d: Daemon, now: Date): Promise<void> {
  const k = needDesk(d)
  const p = dailyPlan(d)
  if (!p.Weekend && isWeekend(now)) return
  const [date, clock] = [dayText(now), clockText(now)]
  const once = async (kind: string, make: () => Made) => {
    const Key = `${kind}|${date}`
    if (k.store.getInbox(Key)) return
    const {empty, ...made} = make()
    k.store.putInbox({...made, Key, Kind: kind, TaskID: 0, CreatedAt: now})
    if (empty) mark(k, [Key], {Done: true}) // only kept so that it is not made again
    else await d.tell(0, made.Title)
  }
  const failed = join(
    await attempt(() => p.Morning !== '' && clock >= p.Morning && clock < '12:00' && once('brief', () => brief(d, now))),
    await attempt(() => p.Evening !== '' && clock >= p.Evening && once('report', () =>
      k.store.getReport(date)?.content_markdown
        ? {Title: '今天的日报已经写好', Body: '', Link: '', empty: true}
        : {Title: '今天的日报成稿了，看一眼就能用', Body: '', Link: `#report/${date}`, empty: false})))
  if (failed) throw failed
}

/** What the user needs to know in the morning. Every line leads to where it comes from. */
function brief(d: Daemon, now: Date): Made {
  const k = needDesk(d)
  const today = midnight(now)
  const meetings = events(d.store, today, addDays(today, 1)).map(h =>
    `- ${h.AllDay ? '全天' : clockText(h.Start)} ${plainLine(h.Title)}，${plainLine(h.Where)}`.replace(/，+$/, ''))

  const due = openTodos(k).filter(t => t.due !== '' && t.due.slice(0, 10) <= dayText(now)).map(t => {
    const [day, clock] = [t.due.slice(0, 10), t.due.slice(11)]
    return `- ${link(t.title, `todo/${t.id}`)}${day < dayText(now) ? `，${day} 就到期了` : clock && `，${clock}`}`
  })

  const since = addDays(today, -1)
  since.setHours(18)
  const tasks = k.flow.listTasks()
  const line = (t: Task) => `- ${link(t.Title, `task/${t.ID}`)}，${repoTitle(d.runner.cfg, t.Repo)}`

  const said = inbox(k, now).Items.filter(i => i.Kind === 'message' && !i.Answered).map(i => {
    const last = i.Messages!.at(-1)!
    return `- ${link(oneLine(last.text, 60), messageRef(last))}，${plainLine(`${last.sender_name} ${last.chat_name}`)}`
  })

  const sections = ([
    ['今天的日程', meetings],
    ['今天到期', due],
    ['agent 等你拍板', tasks.filter(t => isWaiting(t.State)).map(t => `${line(t)}，${words[t.State]}`)],
    ['昨晚到现在 agent 做完的', tasks.filter(t => t.State === 'DONE' && t.UpdatedAt > since).map(line)],
    ['还没回的消息', said],
  ] as const).filter(([, lines]) => lines.length > 0)
  const n = sections.reduce((sum, [, lines]) => sum + lines.length, 0)
  return {
    Title: `早报：${n} 件事`, Body: sections.map(([title, lines]) => `### ${title}\n${lines.join('\n')}`).join('\n\n'), Link: '', empty: n === 0,
  }
}

/** A Markdown link inside the workstation. */
export function link(text: string, ref: string): string {
  const shown = text.trim().replaceAll('[', '［').replaceAll(']', '］').replaceAll('\n', ' ')
  return `[${shown || '没有文字'}](#${ref.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll(' ', '%20')})`
}
