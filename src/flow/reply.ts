import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Fault} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {Mutex, within} from '../sync.ts'
import {checkLength, shorten, type Routes} from './api.ts'
import {extension} from './attach.ts'
import type {Daemon} from './daemon.ts'
import {needDesk} from './desk.ts'
import {local, newMessage, type Message} from './deskstore.ts'
import {mark, messageOf} from './inbox.ts'
import {saidIn, setVoiceCommand, voiceCommand} from './media.ts'
import {block} from './prompts.ts'
import {smart} from './sorting.ts'

// Answers to chat messages. Only a page with a session gets here, so no agent can send anything, and nothing is sent
// that the user has not seen and clicked. Approving and merging are not possible from a chat.

const maxReply = 4000

const draftPrompt = `替用户起草一条聊天回复。conversation 是会话最近的内容，“我”是用户，最后标了“要回这条”的是要回的消息。wish 是用户想表达的意思，可能是空的。
- 用用户平时在这个会话里的口气和语言，短，像人在聊天里说的话。
- 只说 conversation 和 wish 里有依据的。不知道的事不要编，也不要替用户答应时间或结果；缺了关键信息就写成一句反问。
- 只输出回复的正文，不要引号，不要解释。`

async function draft(d: Daemon, m: Message, wish: string): Promise<string> {
  if (!smart(d).includes(m.platform)) throw new Fault('这个聊天软件没有让模型看，起草不了。可以在设置里打开', 'input')
  const {claude} = d.runner.engines
  if (!claude) throw new Fault('没有 claude，起草不了')
  const all = needDesk(d).store.findMessages({platform: m.platform, chat: m.chat_id, limit: 40}).toReversed()
  if (!all.some(x => x.message_id === m.message_id)) all.unshift(m)
  const lines = all.map(x => `${local(x.created_at).slice(5, 16).replace('T', ' ')} ${x.is_self ? '我' : x.sender_name}` +
    `${x.message_id === m.message_id ? '（要回这条）' : ''}：${shorten(saidIn(x), 1500)}`)
  const prompt = `${draftPrompt}${block('conversation', '聊天记录', lines.join('\n'))}${block('wish', '用户想表达的意思', wish)}`
  const dir = mkdtempSync(join(tmpdir(), 'flow-reply-'))
  try {
    const {text} = await d.runner.budget.spare(claude).run(within(d.signal, 2 * 60_000), {role: 'reply', dir, prompt, noTools: true})
    return shorten(text.trim(), maxReply)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

/** Answers the last of the messages and settles all of them. One at a time, so that a second click finds the first one done. */
const sending = new Mutex()
const last = {key: '', text: '', at: 0}

const send = (d: Daemon, keys: string[], given: string): Promise<void> => sending.with(async () => {
  const k = needDesk(d)
  const key = keys.at(-1) ?? ''
  const m = messageOf(k, key)
  const text = given.trim()
  if (text === '') throw new Fault('还没写内容', 'input')
  checkLength('回复', text, maxReply)
  if (last.key === key && last.text === text && Date.now() - last.at < 60_000) throw new Fault('同样的话刚刚发过了', 'input')
  const c = d.connectors?.manager.all.get(m.platform)
  if (!c) throw new Fault('没有这个聊天软件的连接器', 'input')
  const id = await c.send({chat: m.chat_id, thread: m.thread_id, reply: m.message_id, text})
  Object.assign(last, {key, text, at: Date.now()})
  // Services that show the user's own messages bring it again with the same id.
  k.store.saveMessage(newMessage({
    platform: m.platform, chat_id: m.chat_id, chat_name: m.chat_name, sender_name: '我', message_id: id || `sent-${crypto.randomUUID()}`, thread_id: m.thread_id,
    text, is_self: true, created_at: new Date(),
  }))
  mark(k, keys, {Done: true})
})

const PICTURES: Record<string, string> = {'.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'}

/** The picture in a message. Other files are not shown, because a browser might run them. */
function picture(m: Message): Response {
  let data: Uint8Array | undefined
  try {
    data = readFileSync(m.media_path)
  } catch {
    // It was dropped after some time.
  }
  const type = data && PICTURES[extension(data)]
  return type ? new Response(data, {headers: {'Content-Type': type}}) : new Response('没有这张图片', {status: 404})
}

const str: Schema = {type: 'string'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

export const replyRoutes = (d: Daemon): Routes => ({
  'POST /ui/replies': q => {
    const {Keys, Text} = q.read<{Keys: string[]; Text: string}>(obj({Keys: {type: 'array', items: str}, Text: str}))
    return send(d, Keys, Text)
  },
  'POST /ui/replies/draft': async q => {
    const {Key, Wish} = q.read<{Key: string; Wish: string}>(obj({Key: str, Wish: str}))
    checkLength('意思', Wish, maxReply)
    return {Text: await draft(d, messageOf(needDesk(d), Key), Wish)}
  },
  'GET /ui/media': q => picture(messageOf(needDesk(d), q.query.get('key') ?? '')),
  'GET /ui/voice': () => ({Command: voiceCommand(d)}),
  'POST /ui/voice': q => setVoiceCommand(d, q.read<{Command: string}>(obj({Command: str})).Command),
})
