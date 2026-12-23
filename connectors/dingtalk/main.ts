import {join} from 'node:path'
import {connector, Denied, download, HTTPError, json, keep, socket, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface Frame { type: string; headers: {topic: string; messageId: string}; data: string }
interface Robot {
  msgId: string; robotCode?: string; conversationId: string; conversationType: string; conversationTitle?: string
  senderId: string; senderStaffId?: string; senderNick?: string
  createAt?: number; msgtype?: string; text?: {content: string}; errorMessage?: string
  content?: {
    richText?: {text?: string; type?: string; downloadCode?: string}[]; recognition?: string; fileName?: string; downloadCode?: string
  }
}
/** Who is meant with a chat. staff is empty for a group, and for somebody who is not in the organisation. */
interface Known { robot: string; direct: boolean; staff: string }

const API = 'https://api.dingtalk.com/v1.0'
const TOPIC = '/v1.0/im/bot/messages/get'
const KINDS: Record<string, 'photo' | 'audio' | 'video' | 'document'> = {picture: 'photo', audio: 'audio', video: 'video', file: 'document'}

/** What is not stored yet. It is not certain that the service sends it again, so it has to be kept here until the next try. */
const left = new Set<ChatMessage>()

let token = {value: '', until: 0}
async function ask<T>(c: Context, path: string, body: object): Promise<T> {
  if (Date.now() > token.until) {
    const r = await json<{accessToken: string; expireIn: number}>(`${API}/oauth2/accessToken`, {
      method: 'POST', body: {appKey: c.settings.client_id, appSecret: c.secrets.client_secret}, signal: c.signal,
    })
    token = {value: r.accessToken, until: Date.now() + (r.expireIn - 300) * 1000}
  }
  return json<T>(`${API}/robot/${path}`, {
    method: 'POST', body, headers: {'x-acs-dingtalk-access-token': token.value}, signal: c.signal,
  }).catch((e: unknown) => {
    if (e instanceof Denied) throw new Error('钉钉不允许。看应用有没有「企业内机器人发送消息权限」，加上以后要再发布一次')
    if (!(e instanceof HTTPError)) throw e
    let why = e.message
    try {
      why = (JSON.parse(e.body) as {message?: string}).message || why
    } catch {
      // It is a page of something in between.
    }
    throw new Error(`钉钉出错: ${why}`)
  })
}

/** DingTalk gives the address with http, but answers to https too. */
async function fileOf(c: Context, robotCode: string, downloadCode: string): Promise<Uint8Array> {
  const {downloadUrl} = await ask<{downloadUrl: string}>(c, 'messageFiles/download', {robotCode, downloadCode})
  return download(downloadUrl.replace(/^http:/, 'https:'), {signal: c.signal})
}

/** Not through the address that comes with a message, because that one is good for less than two hours. */
async function send(c: Context, to: Known | undefined, {chat, text}: Outgoing): Promise<string> {
  if (!to) throw new Error('还不知道怎么回到这个聊天，要对方再给机器人发一条')
  if (to.direct && !to.staff) throw new Error('对方不在你的钉钉组织里，机器人不能给对方发')
  const what = {robotCode: to.robot, msgKey: 'sampleText', msgParam: JSON.stringify({content: text})}
  if (!to.direct) await ask(c, 'groupMessages/send', {...what, openConversationId: chat})
  else {
    const r = await ask<{invalidStaffIdList?: string[]; flowControlledStaffIdList?: string[]}>(
      c, 'oToMessages/batchSend', {...what, userIds: [to.staff]})
    if (r.invalidStaffIdList?.length) throw new Error('钉钉没有发: 找不到这个人，或者对方不能用这个机器人')
    if (r.flowControlledStaffIdList?.length) throw new Error('钉钉没有发: 给这个人发得太多了，过一会儿再试')
  }
  return '' // it tells only a key with which the message can be taken back
}

function message(c: Context, m: Robot): ChatMessage {
  const rich = m.content?.richText ?? []
  const kind = KINDS[m.msgtype ?? ''] ?? (rich.some(r => r.type === 'picture') ? 'photo' : undefined)
  const text = (m.text?.content ?? m.content?.recognition ?? rich.map(r => r.text ?? '').join('')).trim()
  const direct = m.conversationType === '1'
  const name = m.content?.fileName
  const code = m.content?.downloadCode ?? rich.find(r => r.type === 'picture')?.downloadCode
  return {
    id: m.msgId, chat: {id: m.conversationId, direct, ...(m.conversationTitle ? {name: m.conversationTitle} : {})},
    sender: {id: m.senderStaffId || m.senderId, name: m.senderNick ?? ''}, time: m.createAt ? new Date(m.createAt) : new Date(), mention: true,
    text: text || (kind ? '' : `[钉钉没有给出内容] ${m.errorMessage ?? m.msgtype ?? ''}`),
    ...(kind ? {file: {kind, ...(name ? {name} : {}), ...(code ? {get: () => fileOf(c, robotOf(c, m), code)} : {})}} : {}),
  }
}

const robotOf = (c: Context, m: Robot): string => m.robotCode || c.settings.client_id!

await connector(async c => {
  const chats = keep<Known>(join(c.data, 'chats.json'))
  c.onSend(m => send(c, chats.get(m.chat), m))
  const store = async (m: ChatMessage) => {
    await c.message(m)
    left.delete(m)
  }
  for (const m of left) await store(m)
  const {endpoint, ticket} = await json<{endpoint: string; ticket: string}>(`${API}/gateway/connections/open`, {
    method: 'POST', signal: c.signal, headers: {accept: 'application/json'}, body: {
      clientId: c.settings.client_id, clientSecret: c.secrets.client_secret, subscriptions: [{type: 'CALLBACK', topic: TOPIC}], ua: 'work-agent',
    },
  }).catch((e: unknown) => {
    if (e instanceof Denied || (e instanceof HTTPError && e.status === 400)) {
      throw new Denied('钉钉不认这个应用。检查 Client ID 和 Client Secret，并确认应用已经发布')
    }
    throw e
  })
  // After this computer slept the connection is dead, and nothing is ever sent on it that would show that.
  const ended = new AbortController()
  let seen = Date.now()
  const watch = setInterval(() => {
    if (Date.now() - seen > 90_000) ended.abort()
    seen = Date.now()
  }, 30_000)
  try {
    await socket(`${endpoint}?${new URLSearchParams({ticket})}`, AbortSignal.any([c.signal, ended.signal]), async (raw, s) => {
      const {type, headers: {topic, messageId}, data} = JSON.parse(String(raw)) as Frame
      const answer = (said: string) => s.send({code: 200, headers: {contentType: 'application/json', messageId}, message: 'OK', data: said})
      if (type === 'SYSTEM' && topic === 'ping') answer(data)
      if (type === 'SYSTEM' && topic === 'disconnect') ended.abort() // the server moves its connections about from time to time
      if (type !== 'CALLBACK' || topic !== TOPIC) return
      const m = await usable(() => {
        const r = JSON.parse(data) as Robot
        const direct = r.conversationType === '1'
        chats.set(r.conversationId, {robot: robotOf(c, r), direct, staff: direct ? r.senderStaffId ?? '' : ''})
        return message(c, r)
      })
      if (m) {
        left.add(m)
        await store(m)
      }
      answer('{"response":null}')
    }, {open: () => c.status('on'), idle: 120_000})
  } finally {
    clearInterval(watch)
  }
})
