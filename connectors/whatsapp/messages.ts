import {
  DisconnectReason, extractMessageContent, isJidBroadcast, isJidGroup, isJidNewsletter, isJidStatusBroadcast, isPnUser, jidDecode, jidNormalizedUser,
    type Contact, type WAMessage,
} from 'baileys'
import {Denied, type ChatMessage} from 'work-agent/connector'

type Kind = NonNullable<ChatMessage['file']>['kind']
/** What is read of the many kinds of content. */
interface Part {
  text?: string; caption?: string; name?: string; title?: string; description?: string; address?: string; displayName?: string; groupName?: string
  fileName?: string; fileLength?: unknown
  selectedDisplayText?: string; body?: {text?: string}; contextInfo?: {mentionedJid?: string[]}
}

const FILES: Record<string, Kind> = {
  imageMessage: 'photo', videoMessage: 'video', ptvMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker',
    lottieStickerMessage: 'sticker', stickerPackMessage: 'sticker',
}
/** Content that needs a word before it. */
const WORDS: Record<string, string> = {
  locationMessage: '位置', liveLocationMessage: '实时位置', contactMessage: '名片', contactsArrayMessage: '名片', eventMessage: '活动', groupInviteMessage: '群邀请',
  pollCreationMessage: '投票', pollCreationMessageV2: '投票', pollCreationMessageV3: '投票', pollCreationMessageV5: '投票',
}
/** What people wrote otherwise. Everything that is in none of the three is a reaction, a recall, an edit or the business of devices. */
const TEXTS = new Set(['extendedTextMessage', 'interactiveMessage', 'listMessage', 'buttonsResponseMessage', 'templateButtonReplyMessage',
  'listResponseMessage'])

/** An address without its device. WhatsApp has two for a person, one of them with the phone number, which is preferred. */
const idOf = (...jids: (string | null | undefined)[]): string => {
  const all = jids.filter((j): j is string => !!j).map(jidNormalizedUser)
  return all.find(j => isPnUser(j)) ?? all[0] ?? ''
}

/** Names of people by their addresses: what the user calls them, or what they call themselves. */
export class Names {
  constructor(readonly known: Record<string, {name?: string | undefined; notify?: string | undefined}> = {}) {}

  /** Returns whether there was something new. */
  learn(contacts: Partial<Contact>[]): boolean {
    let changed = false
    for (const {id, lid, phoneNumber, name, notify, verifiedName} of contacts) {
      for (const jid of [id, lid, phoneNumber].filter(j => j !== undefined).map(jidNormalizedUser)) {
        const old = this.known[jid] ?? {}
        const now = {name: name || old.name, notify: notify || verifiedName || old.notify}
        if (now.name === old.name && now.notify === old.notify) continue
        this.known[jid] = now
        changed = true
      }
    }
    return changed
  }

  of(jids: (string | null | undefined)[], push = ''): string {
    const all = jids.filter((j): j is string => !!j).map(jidNormalizedUser)
    const found = all.map(j => this.known[j]).filter(k => k !== undefined)
    const id = idOf(...all)
    return found.find(k => k.name)?.name || push || found.find(k => k.notify)?.notify || (isPnUser(id) ? `+${jidDecode(id)?.user}` : id)
  }
}

/** Which chats are not read: the status of people, and channels. */
export const ignored = (jid: string): boolean => isJidStatusBroadcast(jid) || !!isJidNewsletter(jid)

/** A message of WhatsApp as every chat service has it. me has all addresses of the user. get downloads its file. Undefined for what nobody wrote. */
export async function messageOf(
  m: WAMessage, me: string[], names: Names, group: (jid: string) => Promise<string>, get: () => Promise<Uint8Array>,
): Promise<ChatMessage | undefined> {
  const {key: k} = m
  if (!k?.id || !k.remoteJid || ignored(k.remoteJid)) return undefined
  const content = extractMessageContent(m.message) as Record<string, unknown> | undefined
  const type = Object.keys(content ?? {}).find(t => content![t] && (t === 'conversation' || FILES[t] || WORDS[t] || TEXTS.has(t)))
  const part = (type && type !== 'conversation' ? content![type] : {}) as Part
  const mentioned = part.contextInfo?.mentionedJid ?? []
  const mine = new Set(me.map(jidNormalizedUser))
  let text = type === 'conversation' ? String(content!.conversation)
    : part.text || part.caption || part.selectedDisplayText || part.body?.text || part.displayName || part.groupName
      || (type && !FILES[type] ? part.name || part.title || part.description || part.address : '') || ''
  if (type && WORDS[type]) text = `[${WORDS[type]}] ${text}`.trim()
  // The text has the first half of the address of who is mentioned.
  for (const jid of mentioned) text = text.replaceAll(`@${jidDecode(jid)?.user}`, `@${mine.has(jidNormalizedUser(jid)) ? '我' : names.of([jid])}`)
  if (!type && k.isViewOnce) text = '（只能看一次的消息，要在手机上看）'
  const kind = type ? FILES[type] : undefined
  if (!text && !kind) return undefined

  const self = !!k.fromMe
  const inGroup = !!isJidGroup(k.remoteJid)
  // A message to a list of people arrives as if it was written to each of them alone.
  const other = isJidBroadcast(k.remoteJid) && !self ? [k.participant, k.participantAlt] : [k.remoteJid, k.remoteJidAlt]
  const from = self ? [me[0]] : inGroup ? [k.participant, k.participantAlt] : other
  const size = Number(part.fileLength ?? 0)
  return {
    id: k.id, text, time: new Date(Number(m.messageTimestamp) * 1000), self, mention: mentioned.some(j => mine.has(jidNormalizedUser(j))),
    chat: inGroup ? {id: k.remoteJid, name: await group(k.remoteJid)}
      : {id: idOf(...other), name: names.of(other, self ? '' : m.pushName ?? ''), direct: true},
    sender: {id: idOf(...from), name: self ? '我' : names.of(from, m.pushName ?? '')},
    ...(kind ? {file: {kind, ...(part.fileName || part.title ? {name: (part.fileName || part.title)!} : {}), ...(size > 0 ? {size} : {}), get}} : {}),
  }
}

/** What to do after a connection has ended: connect again at once, or give an error. forget: the login is of no use any more. */
export function ended(code: number | undefined, why: string): {again?: boolean; forget?: boolean; error: Error} {
  switch (code) {
    case DisconnectReason.restartRequired: // always once after the code was scanned
      return {again: true, error: new Error(why)}
    case DisconnectReason.loggedOut:
      return {forget: true, error: new Denied('手机上退出了这台已关联的设备。重新打开连接器，会出现新的二维码。')}
    case DisconnectReason.multideviceMismatch:
      return {forget: true, error: new Denied('WhatsApp 说这个账号的多设备功能有问题。更新手机上的 WhatsApp，再重新打开连接器扫码。')}
    case DisconnectReason.forbidden:
      return {error: new Denied('WhatsApp 拒绝了这个账号，可能是被限制或封掉了。打开手机上的 WhatsApp 看看它怎么说。')}
    case DisconnectReason.connectionReplaced:
      return {error: new Denied('同一份登录在别的地方用了。关掉另一个工作台，再重新打开连接器。')}
    case 405:
      return {error: new Error('WhatsApp 不接受这个版本，要等连接器更新（405）')}
    default:
      return {error: new Error(`WhatsApp 断开了（${[code, why].filter(Boolean).join(' ')}）`)}
  }
}
