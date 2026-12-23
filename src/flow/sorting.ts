import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Fault, isKind, text} from '../errors.ts'
import {within} from '../sync.ts'
import {shorten} from './api.ts'
import {titles} from './connectors.ts'
import type {Daemon} from './daemon.ts'
import {needDesk, type Desk} from './desk.ts'
import {local, type Message, type Stored, type View} from './deskstore.ts'
import {runJSON} from './engine.ts'
import {saidIn} from './media.ts'
import {oneLine} from './history.ts'
import {block, listOf, strictObject} from './prompts.ts'
import {repoPlaces} from './repos.ts'
import {dayText, midnight, openTodos} from './todos.ts'
import {NEVER} from './types.ts'

// The model sorts messages only of chat services that the user has switched it on for, because it gets to read them.

const SMART = 'smart'
const MINUTE = 60_000
/** Older ones are not worth it any more, for example when it was just switched on. */
const maxAge = 24 * 60 * MINUTE
/** A session reads at most this many new messages. */
const maxNew = 60
/** How many a group has to write on one day before there is a summary. */
const longTalk = 15
const sortTimeout = 3 * MINUTE

/** The chat services whose messages the model may read. */
export const smart = (d: Daemon): string[] => d.store.pref<string[]>(SMART) ?? []

export function setSmart(d: Daemon, name: string, on: boolean): void {
  const rest = smart(d).filter(n => n !== name)
  d.store.setPref(SMART, on ? [...rest, name] : rest)
  d.sorting.again = NEVER
}

const sortPrompt = `整理用户聊天软件里的新消息，让用户只看要他处理的。chats 里按会话列出消息，“我”就是用户。标了 [编号] 的是新消息，标“·”的是前面看过的，只用来理解上下文。

判断每条新消息的 need：
- act：要用户做一件事。
- reply：在等用户回答或表态。
- know：和用户有关，但不用他做什么。
- none：不用用户管，例如别人之间的讨论、已经有人处理了、用户后来已经回过或做完了。

messages 里只写这些：need 是 act 或 reply 的；标了“提到我”的，每一条都要写。别的不用写。没有就给空数组。
- gist：一句话写清谁要什么、什么时候之前，不超过 60 个字，不要照抄原文。
- project：从 projects 里选一个，看不出就写空字符串。

标了“要摘要”的会话，在 summaries 里各写一份，chat 是会话的编号；别的会话不写。summary 用 Markdown：先一句话说结论或现状，再用列表写定下来的事、还没定的事、谁要做什么。有“之前的摘要”就在它的基础上更新成一份完整的，不要只写新增的。只写聊天里有的。`

const sortSchema = strictObject({
  messages: listOf({n: {type: 'integer'}, need: {type: 'string', enum: ['act', 'reply', 'know', 'none']}, gist: {type: 'string'}, project: {type: 'string'}}),
  summaries: listOf({chat: {type: 'integer'}, summary: {type: 'string'}}),
})
interface Sorted { messages: {n: number; need: View['need']; gist: string; project: string}[]; summaries: {chat: number; summary: string}[] }

const chatOf = (m: Message): string => `${m.platform}|${m.chat_id}`

/** The new messages of the chats where nobody is writing just now. */
export function settled(all: readonly Stored[], now: Date): Stored[] {
  const age = (s: Stored) => now.getTime() - s.message.created_at.getTime()
  const chats = [...Map.groupBy(all, s => chatOf(s.message)).values()]
  return chats.filter(c => c.length >= 40 || age(c.at(-1)!) >= 2 * MINUTE || age(c[0]!) >= 10 * MINUTE).flat().slice(0, maxNew)
}

/** Has the model look at new messages, in the background. */
export function understand(d: Daemon, now: Date): void {
  const k = needDesk(d)
  const on = smart(d)
  if (on.length === 0 || d.sorting.busy || now < d.sorting.again) return
  const some = settled(k.store.unseen(on, new Date(now.getTime() - maxAge)), now)
  const views = (all: readonly Stored[], need: View['need']) => k.store.together(() => {
    for (const s of all) k.store.setView(s.row, {need, project: '', gist: ''})
  })
  // A chat in which only the user wrote needs nobody.
  const others = new Set(some.filter(s => !s.message.is_self).map(s => chatOf(s.message)))
  views(some.filter(s => !others.has(chatOf(s.message))), 'none')
  const batch = some.filter(s => others.has(chatOf(s.message)))
  if (batch.length === 0) return
  d.sorting.busy = true
  d.work.go(async () => {
    try {
      await sort(d, k, batch, now)
      d.sorting.problem = ''
    } catch (e) {
      if (d.signal.aborted) return
      if (isKind(e, 'badAnswer')) views(batch, '') // it would cost the same again
      d.sorting.problem = text(e)
      d.sorting.again = new Date(Date.now() + 10 * MINUTE)
      console.error(`[flow] 模型没整理成消息: ${text(e)}`)
    } finally {
      d.sorting.busy = false
    }
  })
}

const digestKey = (m: Message, now: Date): string => `digest|${chatOf(m)}|${dayText(now)}`

async function sort(d: Daemon, k: Desk, batch: readonly Stored[], now: Date): Promise<void> {
  const claude = d.runner.engines.claude // the only engine that can go without tools
  if (!claude) throw new Fault('没有 claude，整理不了')
  const names = titles(d)
  const {cfg} = d.runner
  const repos = repoPlaces(cfg).filter(r => !r.out).map(r => r.title || r.name)
  const projects = [...new Set([...repos, ...openTodos(k).map(t => t.project_name)])].filter(p => p !== '')
  const numbers = new Map(batch.map((s, i) => [`${chatOf(s.message)}|${s.message.message_id}`, i + 1]))
  const chats = [...Map.groupBy(batch, s => chatOf(s.message)).values()].map(c => c[0]!.message)
  const long = new Map<number, number>()
  const shown = chats.map((m, i) => {
    const {platform, chat_id: chat} = m
    const before = k.store.getInbox(digestKey(m, now))
    const today = k.store.findMessages({platform, chat, since: before?.CreatedAt ?? midnight(now), limit: 150})
    if (today.length >= longTalk && today.some(t => t.sender_name !== today[0]!.sender_name)) long.set(i + 1, today.length)
    const all = long.has(i + 1) ? today : k.store.findMessages({platform, chat, limit: maxNew + 10})
    // Without the new ones that wait for the next session.
    const known = (t: Message) => numbers.get(`${chatOf(t)}|${t.message_id}`)
    const first = Math.min(all.findLastIndex(known) + 11, all.length)
    const lines = (long.has(i + 1) ? all : all.slice(0, first)).toReversed().map(t => {
      const n = known(t)
      const who = `${t.is_self ? '我' : t.sender_name}${t.is_mention_me && !t.is_self ? '（提到我）' : ''}`
      return `${n ? `[${n}]` : '·'} ${local(t.created_at).slice(5, 16).replace('T', ' ')} ${who}：${shorten(saidIn(t), 1500)}`
    })
    const wants = long.has(i + 1) ? `，要摘要${before ? `。之前的摘要：\n${before.Body}\n` : ''}` : ''
    return `会话 ${i + 1}：${names[platform] ?? platform} ${m.chat_name}${wants}\n${lines.join('\n')}`
  })
  const prompt = `${sortPrompt}\n\n现在是 ${local(now).slice(0, 16).replace('T', ' ')}。` +
    `${block('projects', '用户的项目', projects.join('\n'))}${block('chats', '聊天记录', shown.join('\n\n'))}`
  const dir = mkdtempSync(join(tmpdir(), 'flow-sort-'))
  try {
    const {value} = await runJSON<Sorted>(within(d.signal, sortTimeout), d.runner.budget.spare(claude),
      {role: 'sorter', dir, prompt, noTools: true, model: 'haiku'}, sortSchema)
    const said = new Map(value.messages.map(m => [m.n, m]))
    k.store.together(() => {
      batch.forEach(({row, message: m}, i) => {
        const v = said.get(i + 1)
        // What was said to the user stays in front of them unless the model says otherwise.
        const need = m.is_self ? 'none' : v?.need ?? (m.is_mention_me ? '' : 'none')
        k.store.setView(row, {need, gist: oneLine(v?.gist ?? '', 200), project: projects.includes(v?.project ?? '') ? v!.project : ''})
      })
    })
    for (const {chat, summary} of value.summaries) {
      const m = chats[chat - 1]
      if (!m || !long.has(chat) || summary.trim() === '') continue
      const Title = `${m.chat_name}：今天的讨论`
      d.put({Key: digestKey(m, now), Kind: 'digest', Title, Body: shorten(summary.trim(), 8 << 10), Link: '#messages', TaskID: 0})
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
