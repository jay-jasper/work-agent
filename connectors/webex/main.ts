// By hand, because the adapter for Chat SDK tells Webex that all is well when it could not read a message.
import {createHmac} from 'node:crypto'
import {connector, Denied, download, HTTPError, json, listen, same, type ChatMessage} from 'work-agent/connector'

interface Message {
  id: string; roomId: string; roomType: 'direct' | 'group'; text?: string; personId: string; personEmail?: string; created: string; parentId?: string
  files?: string[]
}
interface Room { id: string; title?: string; type: 'direct' | 'group'; lastActivity: string }

const API = 'https://webexapis.com/v1/'
/** Webex may not send a message again, and turns a webhook off that failed too often. */
const EVERY = 300_000

const kindOf = (type: string): 'photo' | 'video' | 'audio' | 'document' =>
  type.startsWith('image/') ? 'photo' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'document'

await connector(async c => {
  const headers = {authorization: `Bearer ${c.secrets.token}`}
  const get = <T>(path: string): Promise<T> => json<T>(API + path, {headers, signal: c.signal, timeout: 8000})
  const me = await get<{id: string}>('people/me').catch((e: unknown) => {
    if (e instanceof Denied) throw new Denied('Webex 不认这个 access token。请在 developer.webex.com 的 My Webex Apps 里打开机器人，重新生成一个')
    throw e
  })
  c.onSend(async ({chat, thread, text}) => {
    const body = {roomId: chat, text, ...(thread ? {parentId: thread} : {})} // text, unlike markdown, is shown as it is
    const m = await json<{id: string}>(`${API}messages`, {method: 'POST', body, headers, signal: c.signal}).catch((e: unknown) => {
      if (e instanceof Denied) throw new Error('机器人没有权限在这里发，或者 token 失效了')
      throw e instanceof HTTPError ? new Error(`${e.message} ${/"message":\s*"([^"]*)/.exec(e.body)?.[1] ?? ''}`.trim()) : e
    })
    return m.id
  })

  const names = new Map<string, Promise<string>>()
  const named = (path: string, ask: () => Promise<string | undefined>): Promise<string> => {
    let known = names.get(path)
    if (!known) names.set(path, known = ask().then(n => n ?? '', () => { names.delete(path); return '' }))
    return known
  }
  /** What a file is, without getting it. */
  const fileOf = async (url: string): Promise<ChatMessage['file']> => {
    if (!url.startsWith(API)) return {kind: 'document'} // the token is for Webex only
    const get = () => download(url, {headers, signal: c.signal})
    const signal = AbortSignal.any([c.signal, AbortSignal.timeout(4000)])
    const res = await fetch(url, {method: 'HEAD', headers, redirect: 'manual', signal}).catch(() => undefined)
    if (!res?.ok) return {kind: 'document', get}
    const name = /filename="?([^";]+)/.exec(res.headers.get('content-disposition') ?? '')?.[1]
    return {kind: kindOf(res.headers.get('content-type') ?? ''), size: Number(res.headers.get('content-length')) || 0, ...(name ? {name} : {}), get}
  }
  const take = async (m: Message): Promise<void> => {
    if (m.personId === me.id) return
    const direct = m.roomType === 'direct'
    const [room, person] = await Promise.all([
      named(m.roomId, async () => (await get<Room>(`rooms/${encodeURIComponent(m.roomId)}`)).title),
      named(m.personId, async () => (await get<{displayName?: string}>(`people/${encodeURIComponent(m.personId)}`)).displayName),
    ])
    await c.message({
      id: m.id, chat: {id: m.roomId, name: room, direct}, sender: {id: m.personId, name: person || m.personEmail || ''}, text: m.text ?? '',
      time: new Date(m.created), mention: true, // a bot gets nothing else
      ...(m.parentId ? {thread: m.parentId} : {}), ...(m.files?.[0] ? {file: await fileOf(m.files[0])} : {}),
    })
  }

  let from = new Date((c.position as string | null) ?? c.since)
  /** Reads what is new in all rooms. shortcut: only the 1000 rooms that were used last, which matters if more are used within EVERY. */
  const catchUp = async (): Promise<void> => {
    const {items: rooms} = await get<{items: Room[]}>('rooms?sortBy=lastactivity&max=1000')
    const until = rooms.reduce((t, r) => (new Date(r.lastActivity) > t ? new Date(r.lastActivity) : t), from)
    for (const r of rooms) {
      if (new Date(r.lastActivity) <= from) continue
      if (r.title) names.set(r.id, Promise.resolve(r.title))
      const found: Message[] = []
      for (let before = ''; ; ) {
        const ask = new URLSearchParams({roomId: r.id, max: '100'})
        if (r.type === 'group') ask.set('mentionedPeople', 'me') // Webex demands it of a bot
        if (before) ask.set('beforeMessage', before)
        const {items} = await get<{items: Message[]}>(`messages?${ask}`)
        const recent = items.filter(m => new Date(m.created) > from)
        found.push(...recent)
        if (items.length === 0 || recent.length < items.length) break
        before = items.at(-1)!.id
      }
      for (const m of found.reverse()) await take(m)
    }
    if (until > from) c.save((from = until).toISOString())
  }

  const failed = new AbortController()
  let over = false
  const listening = listen({...c, signal: AbortSignal.any([c.signal, failed.signal])}, async req => {
    const body = await req.text()
    const newer = /SHA-256=([0-9a-f]{64})/i.exec(req.headers.get('x-webex-signature') ?? '')?.[1]
    const given = (newer ?? req.headers.get('x-spark-signature') ?? '').toLowerCase()
    if (!same(given, createHmac(newer ? 'sha256' : 'sha1', c.secrets.secret!).update(body).digest('hex'))) return new Response('', {status: 401})
    const {resource, event, data} = JSON.parse(body) as {resource: string; event: string; data: {id: string}}
    if (resource !== 'messages' || event !== 'created') return new Response()
    const m = await get<Message>(`messages/${encodeURIComponent(data.id)}`).catch((e: unknown) => {
      if (e instanceof HTTPError && e.status === 404) return undefined // taken back since
      throw e
    })
    if (m) await take(m)
    return new Response()
  }).finally(() => { over = true })
  const reading = (async () => {
    do await catchUp()
    while (await c.sleep(EVERY) && !over)
  })().catch((e: unknown) => {
    failed.abort()
    throw e
  })
  await Promise.all([listening, reading])
})
