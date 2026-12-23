import {download, type ChatMessage} from 'work-agent/connector'
import {ThreadType, type Message} from 'zca-js'

const KINDS: Record<string, NonNullable<ChatMessage['file']>['kind']> = {
  'chat.photo': 'photo', 'chat.gif': 'photo', 'chat.doodle': 'photo', 'chat.sticker': 'sticker', 'chat.voice': 'audio', 'chat.video.msg': 'video',
    'share.file': 'document',
}

/** The size of a file, which is in a text of JSON. */
function sizeOf(params: unknown): number {
  try {
    return Number((JSON.parse(String(params)) as {fileSize?: unknown}).fileSize) || 0
  } catch {
    return 0
  }
}

/** Where Zalo keeps files. Another address was made up by the sender. */
const stored = (href: string): boolean => /^https:\/\/(?:[a-z0-9-]+\.)+(?:zdn|dlfl)\.vn\//i.test(href)

/** A message of Zalo as every chat service has it. name knows people and groups. Undefined for what nobody wrote. */
export async function messageOf(m: Message, me: string, name: (type: ThreadType, id: string) => Promise<string>): Promise<ChatMessage | undefined> {
  const {data: d, isSelf: self} = m
  const direct = m.type === ThreadType.User
  const content = (typeof d.content === 'object' && d.content !== null ? d.content : {}) as Record<string, unknown>
  if ('deleteMsg' in content) return undefined
  const [title, description, href] = ['title', 'description', 'href']
    .map(k => (typeof content[k] === 'string' ? content[k] : '')) as [string, string, string]
  const kind = KINDS[d.msgType]
  const size = sizeOf(content.params)
  let text = typeof d.content === 'string' ? d.content : kind === 'document' || kind === 'sticker' ? '' : title || description
  if (d.msgType === 'chat.location.new') text = `[位置] ${text}`.trim()
  else if (!kind && href && href !== text) text = `${text} ${href}`.trim()
  if (!text && !kind) return undefined
  return {
    id: d.msgId, text, time: new Date(Number(d.ts)), self,
    chat: {id: m.threadId, name: direct && !self ? d.dName || m.threadId : await name(m.type, m.threadId), direct},
    sender: {id: d.uidFrom, name: d.dName || d.uidFrom}, mention: !direct && !!m.data.mentions?.some(x => x.uid === me),
    ...(kind ? {file: {kind, ...(kind === 'document' && title ? {name: title} : {}), ...(size > 0 ? {size} : {}),
      ...(stored(href) ? {get: () => download(href)} : {})}} : {}),
  }
}
