import {createMessengerAdapter, type MessengerRawMessage} from '@chat-adapter/messenger'
import {bridge} from 'work-agent/chatsdk'
import {connector, Denied, HTTPError, json, type ChatMessage} from 'work-agent/connector'

const FILES: Record<string, NonNullable<ChatMessage['file']>['kind']> = {
  image: 'photo', video: 'video', audio: 'audio', file: 'document', sticker: 'sticker', reel: 'video', ig_reel: 'video',
}

interface Attachment { type: string; payload?: {sticker_id?: number; title?: string} }

await connector(async c => {
  const {secret, token, verify} = c.secrets
  // The adapter would go on without names if the token were wrong. Facebook answers 400 then.
  await json('https://graph.facebook.com/v21.0/me?fields=id', {headers: {authorization: `Bearer ${token}`}, signal: c.signal}).catch((e: unknown) => {
    if (e instanceof Denied || (e instanceof HTTPError && /"code":\s*(?:190|100|10|2\d\d)\b/.test(e.body))) {
      throw new Denied('Facebook 不认这个主页访问口令。请在应用的 Messenger API 设置里重新生成一个')
    }
    throw e
  })
  await bridge(c, createMessengerAdapter({appSecret: secret!, pageAccessToken: token!, verifyToken: verify!}), {
    longest: {size: 1999, unit: '字'},
    why: ({message}) => (/outside (?:of |the )*allowed window/i.test(message) ? '对方最后一条消息已经过了 24 小时，Facebook 不再让回。要等对方再发来一条'
      : /isn.t available right now|can.t receive your messages/i.test(message) ? '对方现在收不了这个主页的消息，可能屏蔽了它'
      : message.includes('pages_messaging') ? '应用没通过 pages_messaging 审核，只能发给在应用里有角色的人' : undefined),
    each: ({file, ...m}, from) => {
      const {message} = from.raw as MessengerRawMessage as {message?: {attachments?: Attachment[]}}
      const a = message?.attachments?.[0]
      const kind = a && (a.payload?.sticker_id ? 'sticker' : FILES[a.type])
      return {
        ...m, sender: {...m.sender, name: m.chat.name || m.sender.id}, // the adapter knows only the name of the chat
        text: m.text || (a && !kind ? a.payload?.title || '[分享的内容，请到 Messenger 里看]' : ''), ...(kind ? {file: {...file, kind}} : {}),
      }
    },
  })
})
