import {createDecipheriv} from 'node:crypto'
import {connector, Denied, download, socket, Unsure, usable, type ChatMessage, type Context} from 'work-agent/connector'

interface Media { url: string; aeskey: string }
interface Part { msgtype: string; text?: {content: string}; voice?: {content: string}; image?: Media; file?: Media }
interface Body extends Part {
  msgid: string; chatid?: string; chattype: string; from: {userid: string}; create_time?: number
  mixed?: {msg_item: Part[]}; event?: {eventtype: string}
}
interface Frame { cmd?: string; headers?: {req_id?: string}; errcode?: number; errmsg?: string; body?: Body }

const KINDS: Record<string, 'photo' | 'audio' | 'video' | 'document'> = {image: 'photo', voice: 'audio', video: 'video', file: 'document'}
/** The system is busy, or was asked too often. */
const PASSING = new Set([-1, 45009])

/** What is not stored yet. The service sends nothing twice, so it has to be kept here until the next try. */
const left = new Set<ChatMessage>()

/** Files are encrypted, and filled up to a multiple of 32 bytes, which node cannot take away. */
async function fileOf(c: Context, {url, aeskey}: Media): Promise<Uint8Array> {
  const data = await download(url, {signal: c.signal})
  const key = Buffer.from(aeskey, 'base64')
  const d = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  const all = Buffer.concat([d.update(data), d.final()])
  return all.subarray(0, all.length - all.at(-1)!)
}

/** What Markdown would take for a mark. Lists are left out, because they look the same. */
const MARK = /[*`~\\<]|\]\(|(?<![^\W_])_|_(?![^\W_])|^\s*(?:#|>|-{3}|={3})|^[ \t]/m
/** A bot can only send Markdown, and nothing is said about how to escape a mark, so a text with one becomes a block of code. */
const literal = (text: string): string => {
  if (!MARK.test(text)) return text.replaceAll('\n', '  \n') // or lines could become one
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)))
  return `${fence}\n${text}\n${fence}`
}

function message(c: Context, b: Body): ChatMessage {
  const parts = b.mixed?.msg_item ?? [b]
  const part = parts.find(p => KINDS[p.msgtype])
  const kind = part && KINDS[part.msgtype]
  const media = part?.image ?? part?.file
  const text = parts.map(p => p.text?.content ?? p.voice?.content ?? '').filter(Boolean).join('\n')
  const direct = b.chattype !== 'group'
  return {
    id: b.msgid, chat: direct ? {id: b.from.userid, direct} : {id: b.chatid ?? '', name: `企业微信群 ${b.chatid?.slice(-6)}`},
    sender: {id: b.from.userid}, text: text || (kind ? '' : `[${b.msgtype}]`), mention: true,
    ...(kind ? {file: {kind, ...(media ? {get: () => fileOf(c, media)} : {})}} : {}),
    time: b.create_time ? new Date(b.create_time * 1000) : new Date(),
  }
}

await connector(async c => {
  const store = async (m: ChatMessage) => {
    await c.message(m)
    left.delete(m)
  }
  for (const m of left) await store(m)
  const hello = crypto.randomUUID()
  /** What was sent and has no answer yet. */
  const sent = new Map<string, {done: (id: string) => void; no: (e: Error) => void}>()
  let beat: Timer | undefined
  try {
    await socket('wss://openws.work.weixin.qq.com', c.signal, async (data, s) => {
      const {cmd, headers, errcode, errmsg, body} = JSON.parse(String(data)) as Frame
      if (headers?.req_id === hello) {
        const why = `企业微信不让连接: ${errcode} ${errmsg}`
        if (errcode && PASSING.has(errcode)) throw new Error(why)
        if (errcode) throw new Denied(`${why}。检查 Bot ID 和 Secret，并确认机器人选的是长连接`)
        beat = setInterval(() => s.send({cmd: 'ping', headers: {req_id: crypto.randomUUID()}}), 30_000)
        c.onSend(({chat, text}) => new Promise((done, no) => {
          const id = crypto.randomUUID()
          sent.set(id, {done, no})
          s.send({cmd: 'aibot_send_msg', headers: {req_id: id}, body: {chatid: chat, msgtype: 'markdown', markdown: {content: literal(text)}}})
        }))
        c.status('on')
      } else if (sent.has(headers?.req_id ?? '')) {
        const {done, no} = sent.get(headers!.req_id!)!
        sent.delete(headers!.req_id!)
        if (errcode) no(new Error(`企业微信没有发: ${errcode} ${errmsg}`))
        else done('') // it does not tell the id
      } else if (cmd === 'aibot_event_callback' && body?.event?.eventtype === 'disconnected_event') {
        throw new Denied('这个机器人在别处连上了，这里就断开了。停掉那一边，再启用这里')
      } else if (cmd === 'aibot_msg_callback' && body) {
        const m = await usable(() => message(c, body))
        if (m) {
          left.add(m)
          await store(m)
        }
      }
    }, {
      open: s => s.send({cmd: 'aibot_subscribe', headers: {req_id: hello}, body: {bot_id: c.settings.bot_id, secret: c.secrets.secret}}),
      idle: 100_000,
    })
  } finally {
    clearInterval(beat)
    for (const {no} of sent.values()) no(new Unsure('连接断了'))
  }
})
