import {InstagramAdapter, type InstagramRawMessage} from '@chat-adapter/instagram'
import {ConsoleLogger} from 'chat'
import {bridge} from 'work-agent/chatsdk'
import {connector, Denied, HTTPError, json, type ChatMessage} from 'work-agent/connector'

type Quick = Parameters<InstagramAdapter['handleQuickReply']>

class Adapter extends InstagramAdapter {
  /** Whoever taps an answer that the account offered has written it. The adapter would make a click out of it. */
  protected override handleQuickReply(...all: Quick): void { this.handleIncomingMessage(...all) }
}

const FILES: Record<string, NonNullable<ChatMessage['file']>['kind']> = {
  image: 'photo', video: 'video', audio: 'audio', file: 'document', reel: 'video', ig_reel: 'video',
}

interface Message { is_deleted?: boolean; is_unsupported?: boolean; attachments?: {type: string}[] }

await connector(async c => {
  const {secret, token, verify} = c.secrets
  const me = await json<{user_id: string} | {data: {user_id: string}[]}>('https://graph.instagram.com/v26.0/me?fields=user_id,username', {
    headers: {authorization: `Bearer ${token}`}, signal: c.signal,
  }).catch((e: unknown) => {
    if (e instanceof Denied || (e instanceof HTTPError && /"code":\s*(?:190|100|10|2\d\d)\b/.test(e.body))) {
      throw new Denied('Instagram 不认这个访问口令，它 60 天就会过期。请在应用的 Instagram 设置里重新生成一个')
    }
    throw e
  })
  const adapter = new Adapter({
    appSecret: secret!, accessToken: token!, verifyToken: verify!,
    accountId: 'data' in me ? me.data[0]!.user_id : me.user_id, // the documentation shows a list, other sources do not
    logger: new ConsoleLogger('warn'),
  })
  await bridge(c, adapter, {
    longest: {size: 1000, unit: '字节'},
    why: ({message}) => (/messaging window|outside (?:of |the )*allowed window/i.test(message)
      ? '对方最后一条消息已经过了 24 小时，Instagram 不再让回。要等对方再发来一条' : undefined),
    each: ({file, ...m}, from) => {
      const {message} = from.raw as InstagramRawMessage as {message?: Message}
      if (message?.is_deleted) return undefined
      const a = message?.attachments?.[0]
      const kind = a && FILES[a.type]
      const other = a?.type === 'story_mention' ? '[在快拍里提到了你]'
        : (a && !kind) || message?.is_unsupported ? '[分享或其他内容，请到 Instagram 里看]' : ''
      return {
        ...m, sender: {...m.sender, name: m.chat.name || m.sender.id}, // the adapter knows only the name of the chat
        text: m.text || other, ...(kind ? {file: {...file, kind}} : {}),
      }
    },
  })
})
