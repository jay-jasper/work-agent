// By hand, because the adapter of Chat SDK brings 95 MB of packages and asks for Graph permissions to name a channel.
import {createPublicKey, verify, type webcrypto} from 'node:crypto'
import {join} from 'node:path'
import {connector, Denied, download, HTTPError, json, keep, listen, type ChatMessage} from 'work-agent/connector'

interface Activity {
  type: string; id: string; timestamp?: string; serviceUrl: string; channelId: string; text?: string
  from: {id: string; name?: string}; recipient: {id: string}
  conversation: {id: string; name?: string; conversationType?: 'personal' | 'groupChat' | 'channel'}
  channelData?: {team?: {id?: string; name?: string}; channel?: {id?: string; name?: string}}
  entities?: {type: string; mentioned?: {id?: string}}[]
  attachments?: {contentType?: string; contentUrl?: string; name?: string; content?: unknown}[]
}
type Key = webcrypto.JsonWebKey & {kid: string; endorsements?: string[]}
interface Claims { iss?: string; aud?: string; exp?: number; nbf?: number; serviceurl?: string }

const KEYS = 'https://login.botframework.com/v1/.well-known/keys'
const ISSUER = 'https://api.botframework.com'
const [MINUTE, DAY] = [60_000, 86_400_000]
/** How long a name and a picture may take, because Teams waits 15 seconds for the answer. */
const [PATIENCE, PICTURE] = [4000, 9000]

/** Where a chat can be answered. In a channel, what is not in the thread of a message is a new one. */
interface Known { url: string; channel: boolean }

const part = <T>(s = ''): T => JSON.parse(Buffer.from(s, 'base64url').toString()) as T
const plain = (url = ''): string => url.replace(/\/+$/, '').toLowerCase()

const ENTITIES: Record<string, string> = {'&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&amp;': '&'}
/** Teams writes <at>Name</at>, some tags for the format, and escapes the rest. */
const readable = (text: string): string => text.replace(/<at(?:\s[^>]*)?>@?(.*?)<\/at>/gis, '@$1')
  .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/gi, '\n')
  .replace(/<\/?(?:p|div|span|b|strong|i|em|u|s|strike|a|ul|ol|li|pre|code|blockquote|h[1-6]|font)(?:\s[^>]*)?>/gi, '')
  .replace(/&(?:lt|gt|quot|#39|nbsp|amp);/g, e => ENTITIES[e]!).trim()

/** get gets a picture that is in a message. For a document Microsoft soon wants a certificate instead of the password. */
const fileOf = (a: Activity, get: (url: string) => Promise<Uint8Array>): ChatMessage['file'] => {
  const html = (x: {contentType?: string}): number => Number(x.contentType === 'text/html') // it only repeats a picture, without its address
  for (const {contentType = '', contentUrl, name, content} of [...a.attachments ?? []].sort((x, y) => html(x) - html(y))) {
    if (contentType === 'text/html') {
      if (/<img\s(?![^>]*schema\.skype\.com\/Emoji)/i.test(String(content))) return {kind: 'photo'} // also a GIF or a sticker
    } else if (contentUrl) {
      const ours = contentType.startsWith('image/') && URL.parse(contentUrl)?.origin === new URL(a.serviceUrl).origin // the login goes nowhere else
      const of = `${contentType} ${name ?? ''}`
      const kind = /^image\/|\.(?:png|jpe?g|gif|webp|heic|bmp)$/i.test(of) ? 'photo' : /^video\/|\.(?:mp4|mov|webm|mkv)$/i.test(of) ? 'video'
        : /^audio\/|\.(?:mp3|m4a|wav|ogg)$/i.test(of) ? 'audio' : 'document'
      return {kind, ...(name ? {name} : {}), ...(ours ? {get: () => get(contentUrl)} : {})}
    }
  }
  return undefined
}

await connector(async c => {
  const app = c.settings.app_id!.toLowerCase()
  let token = {value: '', until: 0}
  const login = async (): Promise<string> => {
    if (Date.now() < token.until) return token.value
    const [client_secret, scope] = [c.secrets.password!, `${ISSUER}/.default`]
    const body = new URLSearchParams({grant_type: 'client_credentials', client_id: app, client_secret, scope})
    const url = `https://login.microsoftonline.com/${encodeURIComponent(c.settings.tenant || 'botframework.com')}/oauth2/v2.0/token`
    const r = await json<{access_token: string; expires_in: number}>(url, {method: 'POST', body, signal: c.signal}).catch((e: unknown) => {
      if (e instanceof Denied || (e instanceof HTTPError && e.status === 400)) {
        throw new Denied('Microsoft 不认这个应用 ID、客户端密码或租户 ID。密码要填“值”，不是“机密 ID”；也可能过期了')
      }
      throw e
    })
    token = {value: r.access_token, until: Date.now() + (r.expires_in - 300) * 1000}
    return token.value
  }
  await login()

  const chats = keep<Known>(join(c.data, 'chats.json'))
  c.onSend(async ({chat, thread, reply, text}) => {
    const to = chats.get(chat)
    if (!to) throw new Error('还不知道怎么回到这个聊天，要对方再给机器人发一条')
    const root = to.channel ? thread || reply : ''
    const id = encodeURIComponent(root ? `${chat};messageid=${root}` : chat)
    const headers = {authorization: `Bearer ${await login()}`}
    const r = await json<{id?: string}>(`${to.url}/v3/conversations/${id}/activities`, {
      method: 'POST', body: {type: 'message', text, textFormat: 'plain'}, headers, signal: c.signal,
    }).catch((e: unknown) => {
      if (e instanceof Denied) throw new Error('Teams 不让机器人在这里说话。它可能被移出去了，或者对方屏蔽了它')
      throw e
    })
    return r.id ?? ''
  })
  const picture = async (url: string): Promise<Uint8Array> =>
    download(url, {headers: {authorization: `Bearer ${await login()}`}, signal: AbortSignal.any([c.signal, AbortSignal.timeout(PICTURE)])})

  let keys: Key[] = []
  let read = 0
  const keyOf = async (kid: string): Promise<Key | undefined> => {
    const age = Date.now() - read
    if (age > DAY || (age > MINUTE && !keys.some(k => k.kid === kid))) {
      ;({keys} = await json<{keys: Key[]}>(KEYS, {signal: c.signal, timeout: PATIENCE}))
      read = Date.now()
    }
    return keys.find(k => k.kid === kid)
  }
  /** What Microsoft demands under “Authenticate requests from the Bot Connector service to your bot”, without what depends on the message. */
  const signed = async (header: string): Promise<{claims: Claims; channels: string[]} | undefined> => {
    const [head, body, signature] = header.replace(/^Bearer /i, '').split('.')
    let of: {alg?: string; kid?: string}
    let claims: Claims
    try {
      of = part(head)
      claims = part(body)
    } catch {
      return undefined
    }
    const key = of.alg === 'RS256' && of.kid ? await keyOf(of.kid) : undefined
    if (!key) return undefined
    const [text, by] = [Buffer.from(`${head}.${body}`), Buffer.from(signature ?? '', 'base64url')]
    if (!verify('sha256', text, createPublicKey({key, format: 'jwk'}), by)) return undefined
    const now = Date.now() / 1000
    const good = claims.iss === ISSUER && claims.aud?.toLowerCase() === app && claims.exp! > now - 300 && claims.nbf! < now + 300
    return good ? {claims, channels: key.endorsements ?? []} : undefined
  }

  const names = new Map<string, Promise<string>>()
  const named = (key: string, ask: () => Promise<string>): Promise<string> => {
    let known = names.get(key)
    if (!known) names.set(key, known = ask().catch(() => { names.delete(key); return '' }))
    return known
  }
  const chatName = (a: Activity, id: string): Promise<string> => {
    const get = async <T>(path: string): Promise<T> => json<T>(`${a.serviceUrl.replace(/\/+$/, '')}/v3/${path}`, {
      headers: {authorization: `Bearer ${await login()}`}, signal: AbortSignal.any([c.signal, AbortSignal.timeout(PATIENCE)]),
    })
    const {team, channel} = a.channelData ?? {}
    return named(id, async () => {
      if (a.conversation.name) return a.conversation.name
      if (!team?.id) {
        const {members} = await get<{members: {name?: string}[]}>(`conversations/${encodeURIComponent(id)}/pagedMembers`)
        return members.slice(0, 4).map(m => m.name).filter(Boolean).join('、')
      }
      const of = `teams/${encodeURIComponent(team.id)}`
      const [t, {conversations}] = await Promise.all([
        get<{name?: string}>(of), get<{conversations: {id: string; name?: string}[]}>(`${of}/conversations`),
      ])
      // The first channel of a team has its id and no name.
      return [t.name, channel?.name ?? conversations.find(x => x.id === id)?.name ?? '常规'].filter(Boolean).join(' / ')
    })
  }

  await listen(c, async req => {
    const by = await signed(req.headers.get('authorization') ?? '')
    if (!by) return new Response('', {status: 403})
    const a = await req.json() as Activity
    if (!by.channels.includes(a.channelId) || plain(by.claims.serviceurl) !== plain(a.serviceUrl)) return new Response('', {status: 403})
    // Without content it is a button of a card that someone pressed.
    if (a.channelId !== 'msteams' || a.type !== 'message' || (!a.text && !a.attachments?.length)) return new Response()
    const [id, root] = a.conversation.id.split(';messageid=') as [string, string?]
    const direct = a.conversation.conversationType === 'personal'
    const file = fileOf(a, picture)
    chats.set(id, {url: a.serviceUrl.replace(/\/+$/, ''), channel: a.conversation.conversationType === 'channel'})
    await c.message({
      id: a.id, chat: {id, name: direct ? a.from.name ?? '' : await chatName(a, id), direct}, sender: {id: a.from.id, name: a.from.name ?? ''},
      text: readable(a.text ?? ''), time: a.timestamp ? new Date(a.timestamp) : new Date(),
      mention: direct || !!a.entities?.some(e => e.type === 'mention' && e.mentioned?.id === a.recipient.id),
      ...(root && root !== a.id ? {thread: root} : {}), ...(file ? {file} : {}),
    })
    return new Response()
  })
})
