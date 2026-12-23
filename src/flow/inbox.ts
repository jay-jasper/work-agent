import {Fault} from '../errors.ts'
import {shorten} from './api.ts'
import type {Desk} from './desk.ts'
import type {InboxMark, Message, Note, View, WorkTask} from './deskstore.ts'
import {words} from './page.ts'
import {addDays, openTodos, parseDue} from './todos.ts'
import {isSet, isWaiting, NEVER, type State} from './types.ts'

/** How far back messages that nobody handled stay in the inbox. */
const inboxDays = 14
const maxShown = 64 << 10 // bytes

/** One thing that waits for the user. Messages of one chat are one item. */
export interface BoxItem {
  /** What to mark when it is handled. */
  Keys: string[]
  /** message, task, todo or the kind of a stored item */
  Kind: string
  Title: string
  Body: string
  Link: string
  At: Date
  /** Of an item put off, else NEVER. */
  Until: Date
  /** The user has written in the chat since. */
  Answered: boolean
  TaskID: number
  TodoID: number
  /** Oldest first. */
  Messages?: Message[]
  /** What the model makes of the messages. */
  View?: View
}

/** Quiet has what mentions the user but, for the model, does not need them. */
export interface Inbox { Items: BoxItem[]; Later: BoxItem[]; Quiet: BoxItem[] }

const idOf = (m: Message): string => `${m.platform}|${m.chat_id}|${m.message_id}`
export const messageKey = (m: Message): string => `msg|${idOf(m)}`
/** Leads to the message in a link of the page. */
export const messageRef = (m: Message): string => `msg/${idOf(m)}`

/** The message that a key of the inbox names. */
export function messageOf(k: Desk, key: string): Message {
  const [, platform, chat, message] = /^msg\|([^|]*)\|([^|]*)\|(.+)$/s.exec(key) ?? []
  if (message === undefined) throw new Fault(`没有这条消息: ${JSON.stringify(key)}`, 'input')
  const [found] = k.store.findMessages({platform, chat, message, limit: 1})
  if (!found) throw new Fault('这条消息已经不在了', 'input')
  return found
}

export function inbox(k: Desk, now: Date): Inbox {
  const marks = k.store.inboxMarks()
  const box: Inbox = {Items: [], Later: [], Quiet: []}
  const isLater = (m: InboxMark | undefined): m is InboxMark & {Until: Date} => m?.Until !== undefined && m.Until > now
  const add = (given: Pick<BoxItem, 'Keys' | 'Kind' | 'Title' | 'At'> & Partial<BoxItem>, m = marks.get(given.Keys[0]!)) => {
    if (m?.Done) return
    const item: BoxItem = {Body: '', Link: '', Until: NEVER, Answered: false, TaskID: 0, TodoID: 0, ...given}
    if (isLater(m)) box.Later.push({...item, Until: m.Until})
    else if (item.View?.need === 'none') box.Quiet.push(item)
    else box.Items.push(item)
  }

  // What was put off until different times comes back at different times, so it is not one item.
  const waiting = k.store.forUser(addDays(now, -inboxDays)).filter(({message}) => !marks.get(messageKey(message))?.Done)
  const chats = Map.groupBy(waiting, ({message: m, view}) => {
    const at = marks.get(messageKey(m))
    return `${m.platform}|${m.chat_id}|${isLater(at) ? at.Until.getTime() : view?.need === 'none' ? 'quiet' : ''}`
  })
  for (const some of chats.values()) {
    const Messages = some.map(x => x.message)
    const last = Messages.at(-1)!
    const View = some.findLast(x => x.view?.need === 'act' || x.view?.need === 'reply')?.view ?? some.findLast(x => x.view)?.view
    add({
      Keys: Messages.map(messageKey), Kind: 'message', Title: last.chat_name, At: last.created_at, Messages, ...(View && {View}),
      Answered: k.store.answeredSince(last.platform, last.chat_id, last.created_at),
    })
  }
  for (const t of k.flow.listTasks()) {
    if (!isWaiting(t.State)) continue
    // Each stop is a new item. In nanoseconds, as the first version writes it; what that marked has other last digits.
    const stop = `task|${t.ID}|${t.UpdatedAt.getTime()}`
    const key = marks.has(`${stop}000000`) ? `${stop}000000` : marks.keys().find(m => m.startsWith(stop)) ?? `${stop}000000`
    add({Keys: [key], Kind: 'task', Title: t.Title, Body: words[t.State] ?? '', At: t.UpdatedAt, TaskID: t.ID})
  }
  for (const t of openTodos(k)) {
    if (t.due === '') continue
    let At: Date
    try {
      At = parseDue(t.due).at
    } catch {
      continue // of another program
    }
    if (At <= now) add({Keys: [`todo|${t.id}|${t.due}`], Kind: 'todo', Title: t.title, Body: t.description, At, TodoID: t.id})
  }
  for (const i of k.store.listInbox(addDays(now, -30))) {
    add({Keys: [i.Key], Kind: i.Kind, Title: i.Title, Body: shorten(i.Body, maxShown), Link: i.Link, At: i.CreatedAt, TaskID: i.TaskID})
  }
  box.Items.sort((a, b) => b.At.getTime() - a.At.getTime())
  box.Quiet.sort((a, b) => b.At.getTime() - a.At.getTime())
  box.Later.sort((a, b) => a.Until.getTime() - b.Until.getTime())
  return box
}

/** Settles items, puts them off until a time, or with neither brings them back. */
export function markInbox(k: Desk, q: {Keys: string[]; Done: boolean; Until: string}): void {
  if (q.Keys.length === 0 || q.Keys.length > 500) throw new Fault('没有选中要处理的事', 'input')
  const until = q.Until === '' ? NEVER : new Date(q.Until)
  if (Number.isNaN(until.getTime())) throw new Fault(`时间不对: ${JSON.stringify(q.Until)}`, 'input')
  if (!q.Done && isSet(until) && until <= new Date()) throw new Fault('稍后的时间已经过了', 'input')
  mark(k, q.Keys, {Done: q.Done, ...(isSet(until) && {Until: until})})
}

export function mark(k: Desk, keys: readonly string[], m: InboxMark): void {
  for (const key of keys) k.store.markInbox(key, m)
}

/** How many hits of each kind the palette gets. */
const searchLimit = 8

export interface Hits { Todos: WorkTask[]; Messages: Message[]; Notes: Note[]; Tasks: {ID: number; Title: string; Repo: string; State: State}[] }

/** Looks for all words of q, in any order and case. */
export function search(k: Desk, q: string, titleOf = (repo: string) => repo): Hits {
  const terms = q.toLowerCase().split(/\s+/u).filter(t => t !== '')
  if (terms.length === 0) return {Todos: [], Messages: [], Notes: [], Tasks: []}
  const match = (...texts: string[]) => {
    const all = texts.join('\n').toLowerCase()
    return terms.every(t => all.includes(t))
  }
  return {
    Todos: k.store.listTodos(2000).filter(t => match(t.title, t.description, t.project_name)).slice(0, searchLimit),
    Messages: k.store.findMessages({words: terms, limit: searchLimit}),
    Notes: k.store.listNotes().filter(n => match(n.title, n.content)).slice(0, searchLimit),
    Tasks: k.flow.listTasks().filter(t => match(t.Title, t.Request, t.Repo, titleOf(t.Repo), `#${t.ID}`)).slice(0, searchLimit)
      .map(({ID, Title, Repo, State}) => ({ID, Title, Repo, State})),
  }
}
