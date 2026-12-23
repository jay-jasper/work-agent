// Makes a connector out of an adapter of Chat SDK (https://chat-sdk.dev), of which there are many. It is copied next to
// installed connectors like kit.ts. Such a connector has chat, @chat-adapter/state-memory and the adapter as packages.
import {createMemoryState} from '@chat-adapter/state-memory'
import {Chat, type Adapter, type Attachment, type Message, type WebhookOptions} from 'chat'
import {listen, usable, type ChatMessage, type Context} from './kit.ts'

const FILES = {image: 'photo', video: 'video', audio: 'audio', file: 'document'} as const

/** Why a message was not sent, by the code that all adapters give their errors. */
const REFUSED: Record<string, string> = {
  AUTH_FAILED: '登录失效了，要在设置里换一个访问口令', RATE_LIMITED: '发得太多或太快了，过一会儿再发', PERMISSION_DENIED: '这个登录没有发消息的权限',
}

const fileOf = (a: Attachment | undefined): Pick<ChatMessage, 'file'> => {
  if (!a) return {}
  const {name, size, fetchData} = a
  return {file: {
    kind: FILES[a.type as keyof typeof FILES] ?? 'document', ...(name ? {name} : {}), ...(size ? {size} : {}),
    ...(fetchData ? {get: async () => new Uint8Array(await fetchData() as ArrayBuffer)} : {}),
  }}
}

export interface Bridge {
  /** The name that people mention the bot with, if the adapter does not know it itself. */
  userName?: string
  /** Changes a message or, with undefined, leaves it out. */
  each?: (m: ChatMessage, from: Message) => ChatMessage | undefined | Promise<ChatMessage | undefined>
  /** The longest text that the service takes. Adapters cut a longer one off or make several messages of it. */
  longest?: {size: number; unit: '字' | '字节'}
  /** Says in the words of the user why something was not sent. Without an answer it is what the adapter says. */
  why?: (e: Error) => string | undefined
}

/** Brings the messages that the service sends to the port in the settings to the workstation, and sends what the user writes. */
export async function bridge(c: Context, adapter: Adapter, o: Bridge = {}): Promise<void> {
  const {name} = adapter
  const state = createMemoryState()
  // The workstation knows its messages. Here one that could not be stored would count as known when it is sent again.
  const once = state.setIfNotExists.bind(state)
  state.setIfNotExists = async (key, ...rest) => (key.startsWith('dedupe:') ? true : once(key, ...rest))
  const bot = new Chat({
    userName: o.userName ?? 'work-agent', adapters: {[name]: adapter}, state, logger: 'warn',
    concurrency: 'concurrent', // the default leaves out what arrives while another message is stored
  })
  const names = new Map<string, Promise<string>>()
  const named = (key: string, ask: () => Promise<string | undefined>): Promise<string> => {
    let known = names.get(key)
    if (!known) {
      names.set(key, known = ask().then(n => n ?? '', () => {
        names.delete(key) // the next message asks again
        return ''
      }))
    }
    return known
  }
  const take = async (thread: {channelId: string; isDM: boolean}, m: Message): Promise<void> => {
    const {author} = m
    const given = author.fullName || author.userName
    const user = async () => (await adapter.getUser?.(author.userId))?.fullName
    const sender = {id: author.userId, name: given && given !== author.userId ? given : (await named(`user ${author.userId}`, user)) || given}
    const direct = thread.isDM
    const chat = await named(`chat ${thread.channelId}`, async () => (await adapter.fetchChannelInfo?.(thread.channelId))?.name)
    const first = m.attachments?.[0]
    const all: ChatMessage = {
      id: m.id, chat: {id: thread.channelId, name: chat || (direct ? sender.name : ''), direct}, sender, text: m.text,
      time: m.metadata.dateSent, self: author.isMe, mention: m.isMention === true, ...(m.threadId && m.threadId !== thread.channelId ? {thread: m.threadId} : {}), ...fileOf(first),
    }
    const wanted = o.each ? await usable(() => o.each!(all, m)) : all
    if (wanted) await c.message(wanted)
  }
  bot.onDirectMessage((thread, m) => take(thread, m))
  bot.onNewMention((thread, m) => take(thread, m))
  bot.onNewMessage((thread, m) => take(thread, m))
  await bot.initialize()
  c.onSend(async ({chat, thread, reply, text}) => {
    const {size, unit} = o.longest ?? {size: Infinity, unit: '字'}
    if ((unit === '字' ? text.length : Buffer.byteLength(text)) > size) throw new Error(`太长了，一条最多 ${size} ${unit}`)
    const to = thread || chat // take leaves the thread out when the chat has the same id
    try {
      return (await (reply && adapter.reply ? adapter.reply(to, reply, {raw: text}) : adapter.postMessage(to, {raw: text}))).id
    } catch (e) {
      const why = e instanceof Error ? o.why?.(e) ?? REFUSED[(e as {code?: string}).code ?? ''] : undefined
      throw why ? new Error(why) : e
    }
  })
  try {
    const answer = (bot.webhooks as Record<string, (req: Request, o: WebhookOptions) => Promise<Response>>)[name]!
    await listen(c, async req => {
      const tasks: Promise<unknown>[] = []
      const res = await answer(req, {propagateHandlerErrors: true, waitUntil: p => { tasks.push(p) }})
      for (const t of tasks) await t // may add more. The service hears of success only when everything is stored; else listen answers 500.
      return res
    })
  } finally {
    await bot.shutdown()
  }
}
