import type {FileDownloadLocation, Message, User} from '@mtcute/bun'
import type {ChatMessage} from 'work-agent/connector'

type File = NonNullable<ChatMessage['file']>
type Load = (file: FileDownloadLocation) => Promise<Uint8Array>

const about = (what: string, ...more: (string | null | undefined)[]): string => [`[${what}]`, ...more.filter(Boolean)].join(' ')

/** The library throws for what is not as it expects. One such message must not hold up all others. */
const attempt = <T>(fn: () => T): T | undefined => {
  try {
    return fn()
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    return undefined
  }
}

/** What a message has besides its text: a file, or what else to say about it. */
function mediaOf(m: Message, load: Load): {file?: File; says?: string} {
  const media = attempt(() => m.media)
  if (media === undefined) return {says: about('认不出的内容', '请在 Telegram 里看')}
  const file = (kind: File['kind'], name?: string | null, size?: number): {file: File} =>
    ({file: {kind, ...(name ? {name} : {}), ...(size ? {size} : {}), get: () => load(media as FileDownloadLocation)}})
  switch (media?.type) {
    case 'photo': return file('photo')
    case 'video': return file('video', media.fileName, media.fileSize)
    case 'voice': return file('audio', undefined, media.fileSize)
    case 'audio': return file('audio', media.fileName ?? ([media.performer, media.title].filter(Boolean).join(' - ')), media.fileSize)
    case 'document': return file('document', media.fileName, media.fileSize)
    case 'sticker': return file('sticker', media.emoji)
    case 'location': case 'live_location': return {says: about('位置', `${media.latitude},${media.longitude}`)}
    case 'venue': return {says: about('位置', media.title, media.address)}
    case 'contact': return {says: about('名片', media.firstName, media.lastName, media.phoneNumber)}
    case 'poll': return {says: about('投票', media.question)}
    case 'todo': return {says: about('清单', media.title.text)}
    case 'dice': return {says: media.emoji}
    case 'game': return {says: about('游戏', media.title)}
    case 'invoice': return {says: about('账单', media.title)}
    case 'story': return {says: about('动态')}
    case 'paid': return {says: about('付费内容')}
    default: return m.richMessage ? {says: about('长文', '请在 Telegram 里看')} : {}
  }
}

/** A chat by the id that Telegram gives it, without the marks that libraries add. */
export const idOf = (p: Message['raw']['peerId']): string => String(p._ === 'peerUser' ? p.userId : p._ === 'peerChat' ? p.chatId : p.channelId)

/** me is who is logged in, load downloads a file. Returns undefined for what nobody wrote. */
export function message(m: Message, me: User, load: Load): ChatMessage | undefined {
  if (m.isService) return undefined
  const {peerId, fromId = peerId} = m.raw
  const [chatID, myID] = [idOf(peerId), String(me.id)]
  const self = m.isOutgoing || idOf(fromId) === myID // messages to oneself are not outgoing
  const [chat, sender] = [attempt(() => m.chat), self ? me : attempt(() => m.sender)]
  const direct = peerId._ === 'peerUser' && chatID !== myID && !(chat?.type === 'user' && chat.isBot)
  const {file, says} = mediaOf(m, load)
  const reply = m.replyToMessage
  const thread = reply?.threadId ?? reply?.id
  return {
    id: String(m.id), chat: {id: chatID, name: chat?.displayName ?? chatID, direct},
    sender: {id: self ? myID : idOf(fromId), name: sender?.displayName ?? idOf(fromId)},
    text: m.text || says || '', time: m.date, self,
    mention: m.isMention && !m.isChannelPost, ...(thread ? {thread: String(thread)} : {}), ...(file ? {file} : {}),
  }
}
