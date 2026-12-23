// By hand, because the adapter of Chat SDK brings 28 MB of packages, knows only the events of add-ons and not those of
// other Chat apps, and refuses a message for good when it cannot get Google's keys for a moment.
import {createPrivateKey, createPublicKey, sign, verify} from 'node:crypto'
import {connector, Denied, download, HTTPError, json, listen, type ChatMessage, type Outgoing} from 'work-agent/connector'

interface Space { name: string; type?: string; spaceType?: string; displayName?: string }
interface Message {
  name: string; text?: string; createTime: string; sender: {name: string; displayName?: string}; thread?: {name: string}; threadReply?: boolean
  attachment?: {contentName?: string; contentType?: string; attachmentDataRef?: {resourceName?: string}}[]; attachedGifs?: unknown[]
}
interface Payload { space: Space; message: Message }
/** What an add-on gets, or what any other Chat app gets. */
type Event = {chat?: {messagePayload?: Payload}} | ({type: string} & Payload)
interface Claims { iss?: string; aud?: string; exp?: number; iat?: number; email?: string; email_verified?: boolean }

const CHAT = 'chat@system.gserviceaccount.com'
const [MINUTE, DAY] = [60_000, 86_400_000]
/** How long a file may take, because Google waits 30 seconds for the answer. */
const PATIENCE = 20_000
const API = 'https://chat.googleapis.com/v1'
const TOKEN = 'https://oauth2.googleapis.com/token'

const part = <T>(s = ''): T => JSON.parse(Buffer.from(s, 'base64url').toString()) as T

/** Escapes what Markdown takes for a mark, but not inside of names and addresses such as a_b. */
const literal = (text: string): string => text.replace(/[\\`*~<[\]|]|(?<![^\W_])_|_(?![^\W_])|&(?=#?\w+;)/g, '\\$&')
  .replace(/^(\s*)([#>+=-])/gm, '$1\\$2').replace(/^(\s*\d+)(?=[.)])/gm, '$1\\')
  .replace(/^ +/gm, s => '\u00a0'.repeat(s.length)).replaceAll('\n', '  \n')

const fileOf = (m: Message, get?: (name: string) => Promise<Uint8Array>): ChatMessage['file'] => {
  const a = m.attachment?.[0]
  if (!a) return m.attachedGifs?.length ? {kind: 'photo'} : undefined
  const type = a.contentType?.split('/')[0]
  const kind = type === 'image' ? 'photo' : type === 'video' || type === 'audio' ? type : 'document'
  const of = a.attachmentDataRef?.resourceName // a file on Google Drive has none
  return {kind, ...(a.contentName ? {name: a.contentName} : {}), ...(of && get ? {get: () => get(of)} : {})}
}

await connector(async c => {
  const {project_number: number, endpoint} = c.settings
  const known = new Map<string, {keys: Record<string, string>; read: number}>()
  const keyOf = async (path: string, kid: string): Promise<string | undefined> => {
    let at = known.get(path)
    const age = Date.now() - (at?.read ?? 0)
    if (!at || age > DAY || (age > MINUTE && !at.keys[kid])) {
      at = {keys: await json<Record<string, string>>(`https://www.googleapis.com/${path}`, {signal: c.signal, timeout: 10_000}), read: Date.now()}
      known.set(path, at)
    }
    return at.keys[kid]
  }
  /** Google signs in two ways, depending on what the user chose as Authentication Audience. */
  const genuine = async (header: string): Promise<boolean> => {
    const [head, body, signature] = header.replace(/^Bearer /i, '').split('.')
    let of: {alg?: string; kid?: string}
    let claims: Claims
    try {
      of = part(head)
      claims = part(body)
    } catch {
      return false
    }
    const now = Date.now() / 1000
    if (of.alg !== 'RS256' || !of.kid || !(claims.exp! > now - 300) || !(claims.iat! < now + 300)) return false
    const own = claims.iss === CHAT
    // Anybody can have Google sign a token for this address, so what counts is whose it is.
    const meant = own ? claims.aud === number : /^(?:https:\/\/)?accounts\.google\.com$/.test(claims.iss ?? '') && claims.aud === endpoint
      && claims.email_verified === true && [CHAT, `service-${number}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`].includes(claims.email ?? '')
    if (!meant) return false
    const key = await keyOf(own ? `service_accounts/v1/metadata/x509/${CHAT}` : 'oauth2/v1/certs', of.kid)
    return !!key && verify('sha256', Buffer.from(`${head}.${body}`), createPublicKey(key), Buffer.from(signature ?? '', 'base64url'))
  }

  let token = {value: '', until: 0}
  /** Receiving needs no login. The one for the rest is made with the key of a service account. */
  const login = async (): Promise<{authorization: string}> => {
    if (Date.now() > token.until) {
      let assertion: string
      try {
        const {client_email: iss, private_key: key} = JSON.parse(c.secrets.key!) as {client_email: string; private_key: string}
        const iat = Math.floor(Date.now() / 1000)
        const claims = {iss, scope: 'https://www.googleapis.com/auth/chat.bot', aud: TOKEN, iat, exp: iat + 3600}
        const text = [{alg: 'RS256', typ: 'JWT'}, claims].map(o => Buffer.from(JSON.stringify(o)).toString('base64url')).join('.')
        assertion = `${text}.${sign('sha256', Buffer.from(text), createPrivateKey(key)).toString('base64url')}`
      } catch {
        throw new Error('服务账号密钥不对，要填 JSON 文件的全部内容') // without the cause, which can hold a part of the key
      }
      const body = new URLSearchParams({grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion})
      const ask = {method: 'POST', body, signal: c.signal}
      const r = await json<{access_token: string; expires_in: number}>(TOKEN, ask).catch((e: unknown) => {
        const refused = e instanceof Denied || (e instanceof HTTPError && e.status === 400)
        if (refused) throw new Error('Google 不认这个服务账号密钥，可能已经删掉了')
        throw e
      })
      token = {value: r.access_token, until: Date.now() + (r.expires_in - 300) * 1000}
    }
    return {authorization: `Bearer ${token.value}`}
  }
  c.onSend(async ({chat, thread, text}: Outgoing) => {
    if (!c.secrets.key) throw new Error('要先在设置里填服务账号密钥，才能从这里回')
    const more = thread ? '?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' : ''
    const body = {text: literal(text), markupSyntax: 'MARKUP_SYNTAX_MARKDOWN', ...(thread ? {thread: {name: thread}} : {})}
    const ask = {method: 'POST', body, headers: await login(), signal: c.signal}
    return (await json<{name: string}>(`${API}/${chat}/messages${more}`, ask).catch((e: unknown) => {
      if (e instanceof Denied) throw new Error('Google 不让应用在这里说话。它可能被移出去了，或者服务账号不是同一个项目的')
      throw e
    })).name
  })
  const attached = async (name: string): Promise<Uint8Array> => {
    const signal = AbortSignal.any([c.signal, AbortSignal.timeout(PATIENCE)])
    return download(`${API}/media/${encodeURI(name)}?alt=media`, {headers: await login(), signal})
  }

  await listen(c, async req => {
    if (!await genuine(req.headers.get('authorization') ?? '')) return new Response('', {status: 401})
    const e = await req.json() as Event
    const p = 'type' in e ? (e.type === 'MESSAGE' ? e : undefined) : e.chat?.messagePayload
    if (!p) return Response.json({})
    const {space, message: m} = p
    const [direct, name] = [space.spaceType === 'DIRECT_MESSAGE' || space.type === 'DM', m.sender.displayName ?? '']
    const file = fileOf(m, c.secrets.key ? attached : undefined)
    await c.message({
      id: m.name, chat: {id: space.name, name: space.displayName || (direct ? name : ''), direct}, sender: {id: m.sender.name, name},
      text: m.text ?? '', time: new Date(m.createTime), mention: true, // an app gets nothing else
      ...(m.threadReply && m.thread ? {thread: m.thread.name} : {}), ...(file ? {file} : {}),
    })
    return Response.json({})
  })
})
