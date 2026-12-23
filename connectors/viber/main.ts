import {createHmac} from 'node:crypto'
import {connector, Denied, download, json, listen, same, type ChatMessage} from 'work-agent/connector'

interface Event {
  event: string; timestamp: number; message_token: string; sender?: {id: string; name?: string}; message?: {
    type: string; text?: string; media?: string; file_name?: string; file_size?: number
    location?: {lat: number; lon: number}; contact?: {name?: string; phone_number?: string}
  }
}

const KINDS: Record<string, 'photo' | 'video' | 'document' | 'sticker'> = {picture: 'photo', video: 'video', file: 'document', sticker: 'sticker'}
/** The token is wrong, or the bot is blocked, gone, suspended or not allowed. */
const WRONG = new Set([2, 7, 8, 9, 15])
/** Why a message was not sent, by the status that Viber gives. */
const REFUSED: Record<number, string> = {
  2: 'token 不对了', 5: '对方没有 Viber 了', 6: '对方没有订阅这个机器人，或者退订了', 7: '这个机器人被封了',
  9: '这个机器人被停用了', 11: '对方的设备或 Viber 版本收不了机器人的消息', 12: '发得太快了，过一会儿再发',
  15: '这个机器人没有得到 Viber 的许可', 21: 'Viber 不让发到对方所在的国家', 23: '这个月的免费消息用完了', 24: '机器人的余额用完了',
}

function message({message_token: id, timestamp, sender, message: m}: Event, signal: AbortSignal): ChatMessage | undefined {
  if (!sender || !m) return undefined
  const {type, text = '', media = '', location: at, contact, file_name: name, file_size: size} = m
  const kind = KINDS[type]
  return {
    id, chat: {id: sender.id, direct: true}, sender: {id: sender.id, name: sender.name ?? ''}, time: new Date(timestamp),
    text: at ? `[位置] ${at.lat}, ${at.lon}` : contact ? `[名片] ${contact.name ?? ''} ${contact.phone_number ?? ''}`.trim()
      : text || (type === 'url' ? media : ''),
    ...(kind ? {file: {kind, ...(name ? {name} : {}), ...(size ? {size} : {}), ...(media ? {get: () => download(media, {signal})} : {})}} : {}),
  }
}

await connector(async c => {
  const token = c.secrets.token!
  const {url = ''} = c.settings
  if (!url.startsWith('https://')) throw new Denied('公网地址要以 https:// 开头')
  const ask = <T>(method: string, body: object) => json<T & {status: number; status_message: string}>(`https://chatapi.viber.com/pa/${method}`, {
    method: 'POST', headers: {'x-viber-auth-token': token}, body, signal: c.signal,
  })
  let name = ''
  c.onSend(async ({chat, text}) => {
    if (text.length > 7000) throw new Error('太长了，一条最多 7000 字')
    name ||= (await ask<{name?: string}>('get_account_info', {})).name?.slice(0, 28) || 'bot' // Viber wants one with every message
    const {status, status_message: why} = await ask('send_message', {receiver: chat, type: 'text', sender: {name}, text})
    if (status !== 0) throw new Error(REFUSED[status] ?? `Viber 没有发: ${why}`)
    return '' // the id has more digits than json keeps, and Viber never hands over what the bot said
  })
  const stop = new AbortController()
  // The signature has no time that could be checked: Viber tries for an hour and a half. What comes twice has the same id.
  const heard = listen({...c, status: () => {}, signal: AbortSignal.any([c.signal, stop.signal])}, async req => {
    const body = await req.text()
    const signed = createHmac('sha256', token).update(body).digest('hex')
    if (!same(req.headers.get('x-viber-content-signature') ?? '', signed)) return new Response('', {status: 401})
    const e = JSON.parse(body.replace(/"message_token"\s*:\s*(\d+)/, '"message_token":"$1"')) as Event // more digits than a number keeps
    const m = e.event === 'message' ? message(e, c.signal) : undefined
    if (m) await c.message(m)
    return new Response('')
  })
  // Viber calls the address before it answers this.
  const register = async () => {
    const r = await ask('set_webhook', {url, event_types: [], send_name: true, send_photo: false})
    if (WRONG.has(r.status)) throw new Denied(`Viber 不认这个机器人: ${r.status_message}。检查 token`)
    if (r.status !== 0) throw new Error(`Viber 没有接受公网地址: ${r.status_message}。确认它转到了这台电脑的端口`)
    c.status('on')
  }
  try {
    await Promise.race([heard, register()])
    await heard
  } finally {
    stop.abort()
    await heard.catch(() => {})
  }
})
