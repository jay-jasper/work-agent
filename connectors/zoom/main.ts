// By hand, because the adapter for Chat SDK is hardly used and signs whatever a stranger sends as a challenge, which is
// enough to forge messages.
import {createHmac} from 'node:crypto'
import {connector, listen, same, type ChatMessage} from 'work-agent/connector'

/** A command, or anything that is written to the bot alone. */
interface Notification {
  cmd: string; channelName?: string; toJid: string; userId: string; userJid: string; userName: string; timestamp: number
}
interface Mention {
  operator?: string; operator_id?: string; operator_member_id: string
  object: {
    message_id: string; message: string; channel_id: string; channel_name?: string; timestamp?: number; reply_main_message_id?: string
    files?: {file_message_type: string; file_name: string; file_size: number}[]
  }
}
type Event = {event_ts?: number} & (
  {event: 'endpoint.url_validation'; payload: {plainToken: string}} | {event: 'bot_notification'; payload: Notification}
  | {event: 'team_chat.app_mention'; payload: Mention}
)

const kindOf = (type: string): 'photo' | 'audio' | 'document' =>
  (/image|screen shot/.test(type) ? 'photo' : type.startsWith('audio') ? 'audio' : 'document')

/** What a channel has after its id in a command, but not in a mention. */
const CHANNEL = '@conference.xmpp.zoom.us'

const messageOf = (e: Event): ChatMessage | undefined => {
  if (e.event === 'bot_notification') {
    const p = e.payload
    const direct = !p.toJid.endsWith(CHANNEL)
    return {
      id: `${p.timestamp}-${p.userId}`, // Zoom gives it no id
      chat: {id: direct ? p.userJid : p.toJid.slice(0, -CHANNEL.length), name: direct ? p.userName : p.channelName ?? '', direct},
      sender: {id: p.userId, name: p.userName}, text: p.cmd, time: new Date(p.timestamp), mention: true,
    }
  }
  if (e.event === 'team_chat.app_mention') {
    const {object: o, ...p} = e.payload
    const f = o.files?.[0]
    return {
      id: o.message_id, chat: {id: o.channel_id, name: o.channel_name ?? ''},
      sender: {id: p.operator_id || p.operator_member_id, name: p.operator || '外部成员'}, text: o.message,
      time: new Date(o.timestamp ?? e.event_ts ?? Date.now()), mention: true, ...(o.reply_main_message_id ? {thread: o.reply_main_message_id} : {}),
      ...(f ? {file: {kind: kindOf(f.file_message_type), name: f.file_name, size: f.file_size}} : {}),
    }
  }
  return undefined
}

await connector(c => {
  const sign = (text: string): string => createHmac('sha256', c.secrets.secret!).update(text).digest('hex')
  return listen(c, async req => {
    const body = await req.text()
    const at = req.headers.get('x-zm-request-timestamp') ?? ''
    const recent = Math.abs(Date.now() / 1000 - Number(at)) < 300
    if (!recent || !same(req.headers.get('x-zm-signature') ?? '', `v0=${sign(`v0:${at}:${body}`)}`)) return new Response('', {status: 401})
    const e = JSON.parse(body) as Event
    if (e.event === 'endpoint.url_validation') return Response.json({plainToken: e.payload.plainToken, encryptedToken: sign(e.payload.plainToken)})
    const m = messageOf(e)
    if (m) await c.message(m)
    return new Response()
  })
})
