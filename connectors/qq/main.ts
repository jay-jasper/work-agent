import {join} from 'node:path'
import {
  connector, Denied, download, HTTPError, json, keep, reason, socket, usable, type ChatMessage, type Context, type Outgoing,
} from 'work-agent/connector'

interface User { id?: string; username?: string; bot?: boolean; user_openid?: string; member_openid?: string; member_nickname?: string }
interface QQMessage {
  id: string; author?: User; content?: string; timestamp: string; group_openid?: string; channel_id?: string; guild_id?: string
  attachments?: {content_type?: string; filename?: string; size?: number; url?: string; voice_wav_url?: string; asr_refer_text?: string}[]
  mentions?: (User & {is_you?: boolean})[]; msg_elements?: {content?: string}[]
}
interface Frame { op: number; s?: number; t?: string; d?: unknown }
/** Where to go on. me is the name of the bot. */
interface Position { session: string; seq: number; me: string }

const API = 'https://api.bot.qq.com'
/** Mentions in channels, direct messages in channels, groups and single chats. */
const INTENTS = (1 << 30) | (1 << 12) | (1 << 25)
/** The id or the secret is wrong. */
const WRONG = new Set([10004, 100007, 100016])
/** Where the answers to an event go. */
const WHERE: Record<string, string> = {
  C2C_MESSAGE_CREATE: '/v2/users', GROUP_MESSAGE_CREATE: '/v2/groups', GROUP_AT_MESSAGE_CREATE: '/v2/groups',
  AT_MESSAGE_CREATE: '/channels', DIRECT_MESSAGE_CREATE: '/dms',
}
/** The message is too old, was answered too often, or cannot be answered. */
const LATE = new Set([304026, 304027, 304103, 40034005, 40034024, 40034128])
/** It is sent as soon as somebody at QQ has looked at it. */
const CHECKED = new Set([304023, 304024])
const CLOSED: Record<string, string> = {
  4013: '事件权限不对', 4014: '机器人没有接收消息的权限，到 QQ 开放平台看它的状态',
  4914: '机器人已经下架，只能连沙箱环境', 4915: '机器人被封禁了，要先向 QQ 申请解封',
}

let token = {value: '', until: 0}
async function login(c: Context): Promise<string> {
  if (Date.now() > token.until) {
    const r = await json<{access_token?: string; expires_in?: string; code?: number; message?: string}>(`${API}/app/getAppAccessToken`, {
      method: 'POST', body: {appId: c.settings.app_id, clientSecret: c.secrets.secret}, signal: c.signal,
    })
    if (r.code && WRONG.has(r.code)) throw new Denied('QQ 不认这个机器人，检查 AppID 和 AppSecret')
    if (!r.access_token) throw new Error(`QQ 没有给出登录: ${r.code} ${r.message}`)
    token = {value: r.access_token, until: Date.now() + (Number(r.expires_in) - 60) * 1000}
  }
  return `QQBot ${token.value}`
}
const get = async <T>(c: Context, path: string): Promise<T> => json<T>(API + path, {headers: {authorization: await login(c)}, signal: c.signal})

interface Sent { id?: string; code?: number; err_code?: number; message?: string }

async function send(c: Context, where: string | undefined, {chat, reply, text}: Outgoing): Promise<string> {
  if (!where) throw new Error('还不知道怎么回到这个聊天，要对方再给机器人发一条')
  // In channels marks can be escaped. Elsewhere a space without width keeps them from being one.
  const channel = !where.startsWith('/v2/')
  const plain = channel ? text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') : text.replace(/<(?=@|qqbot-)/g, '<\u200b')
  const content = plain.replaceAll('@everyone', '@\u200beveryone')
  const seq = channel ? {} : {msg_seq: crypto.getRandomValues(new Uint16Array(1))[0]! + 1} // the same one twice is refused
  const codeOf = (r: Sent): number => r.err_code || r.code || 0
  const post = async (more: object): Promise<Sent> => json<Sent>(`${API}${where}/${encodeURIComponent(chat)}/messages`, {
    method: 'POST', body: {content, ...(channel ? {} : {msg_type: 0}), ...more}, headers: {authorization: await login(c)}, signal: c.signal,
  }).catch((e: unknown) => {
    let said: Sent = {}
    try {
      if (e instanceof HTTPError) said = JSON.parse(e.body) as Sent
    } catch {
      // It is a page of something in between.
    }
    if (codeOf(said) === 0) throw e
    return said
  })
  let r = await post(reply ? {msg_id: reply, ...seq} : {})
  const late = LATE.has(codeOf(r))
  if (late) r = await post({}) // QQ has refused it for certain, and allows a few messages that are no answer
  const code = codeOf(r)
  if (code === 0 || CHECKED.has(code)) return r.id ?? ''
  throw new Error(`${late ? '这条消息太久了，或者回过太多次，QQ 不让机器人再回' : 'QQ 没有发'}: ${r.message ?? ''}（${code}）`)
}

const names = new Map<string, string>()
/** Not every bot may ask for the name of a group. */
async function nameOf(c: Context, path: string, key: string, instead: string): Promise<string> {
  if (!names.has(path)) names.set(path, await get<Record<string, string>>(c, path).then(r => r[key] || instead, () => instead))
  return names.get(path)!
}

const kindOf = (type = '') =>
  (type.startsWith('image') ? 'photo' : type.startsWith('video') ? 'video' : /^(?:voice|audio)/.test(type) ? 'audio' : 'document')

/** QQ writes <@id>, and faces as <faceType=1,faceId="13",ext="base64 of JSON">. */
function readable(m: QQMessage): string {
  const who = new Map((m.mentions ?? []).flatMap(u =>
    [u.member_openid, u.id].filter(Boolean).map(id => [id!, u.member_nickname || u.username || id!])))
  return (m.content ?? '').replace(/<@!?([^>]+)>/g, (_, id: string) => `@${id === 'all' ? '全体成员' : who.get(id) ?? id}`)
    .replace(/<faceType=\d+,faceId="[^"]*",ext="([^"]*)">/g, (_, ext: string) => {
      try {
        return `[${(JSON.parse(Buffer.from(ext, 'base64').toString()) as {text?: string}).text || '表情'}]`
      } catch {
        return '[表情]'
      }
    }).replace(/<emoji:\d+>/g, '[表情]').trim()
}

async function message(c: Context, type: string, m: QQMessage, me: string): Promise<ChatMessage | undefined> {
  const a = m.author
  if (!a || (a.bot && a.username === me)) return undefined
  const id = a.member_openid || a.user_openid || a.id || ''
  let chat: ChatMessage['chat']
  let mention = true
  switch (type) {
    case 'C2C_MESSAGE_CREATE':
      chat = {id, direct: true}
      break
    case 'DIRECT_MESSAGE_CREATE':
      chat = {id: m.guild_id ?? id, direct: true}
      break
    case 'GROUP_MESSAGE_CREATE':
    case 'GROUP_AT_MESSAGE_CREATE':
      mention = type === 'GROUP_AT_MESSAGE_CREATE' || !!m.mentions?.some(u => u.is_you)
      chat = {id: m.group_openid!, name: await nameOf(c, `/v2/groups/${m.group_openid}/info`, 'group_name', `QQ 群 ${m.group_openid?.slice(0, 6)}`)}
      break
    case 'AT_MESSAGE_CREATE':
      chat = {id: m.channel_id!, name: await nameOf(c, `/channels/${m.channel_id}`, 'name', `QQ 频道 ${m.channel_id}`)}
      break
    default:
      return undefined
  }
  const f = m.attachments?.[0]
  const url = f?.voice_wav_url || f?.url
  return {
    id: m.id, chat, sender: {id, name: a.member_nickname || a.username || `QQ 用户 ${id.slice(0, 6)}`}, time: new Date(m.timestamp), mention,
    text: readable(m) || f?.asr_refer_text || (f ? '' : m.msg_elements?.[0]?.content ?? ''),
    ...(f ? {file: {kind: kindOf(f.content_type), ...(f.filename ? {name: f.filename} : {}), ...(f.size ? {size: f.size} : {}),
      ...(url ? {get: () => download(url.replace(/^(?:https?:)?(?:\/\/)?/, 'https://'), {signal: c.signal})} : {})}} : {}), // some lack the https
  }
}

await connector(async c => {
  const chats = keep<string>(join(c.data, 'chats.json'))
  c.onSend(m => send(c, chats.get(m.chat), m))
  const {url} = await get<{url: string}>(c, '/gateway')
  const authorization = await login(c)
  const old = c.position as Position | null
  const at: Position = {session: '', seq: 0, me: '', ...old}
  let beat: Timer | undefined
  let stuck = false
  try {
    await socket(url, c.signal, async (data, s) => {
      const {op, s: seq, t = '', d} = JSON.parse(String(data)) as Frame
      if (op === 10) {
        s.send(at.session ? {op: 6, d: {token: authorization, session_id: at.session, seq: at.seq}}
          : {op: 2, d: {token: authorization, intents: INTENTS, shard: [0, 1], properties: {}}})
        beat = setInterval(() => s.send({op: 1, d: at.seq || null}), (d as {heartbeat_interval: number}).heartbeat_interval)
      }
      if (op === 7) throw new Error('QQ 要求重新连接')
      if (op === 9) {
        if (d !== true) c.save(null)
        throw new Error('QQ 的会话过期了')
      }
      if (op !== 0 || stuck) return
      stuck = true // until this is stored: what comes behind it would otherwise move the position past it
      if (t === 'READY') {
        const {session_id: session, user} = d as {session_id: string; user: User}
        Object.assign(at, {session, me: user.username ?? ''})
      }
      if (t === 'READY' || t === 'RESUMED') c.status('on')
      const m = await usable(() => message(c, t, d as QQMessage, at.me))
      if (m) {
        chats.set(m.chat.id, WHERE[t]!)
        await c.message(m)
      }
      at.seq = seq ?? at.seq // only now, so that QQ sends it again after a break if it was not stored
      c.save({...at})
      stuck = false
    }, {idle: 120_000})
  } catch (e) {
    const code = /（(4\d{3})/.exec(reason(e))?.[1] ?? ''
    if (CLOSED[code]) throw new Denied(CLOSED[code])
    if (code === '4004') token.until = 0
    if (/^(?:400[1267]|49)/.test(code)) c.save(null) // this session cannot go on
    throw e
  } finally {
    clearInterval(beat)
  }
})
