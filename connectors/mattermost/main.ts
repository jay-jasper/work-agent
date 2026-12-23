import {connector, Denied, download, HTTPError, json, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface Channel { id: string; name: string; display_name?: string; type: string; last_post_at: number }
interface User { id: string; username: string; first_name?: string; last_name?: string; nickname?: string; is_bot?: boolean }
interface Attachment { pretext?: string; title?: string; text?: string; fallback?: string }
interface Post {
  id: string; create_at: number; delete_at?: number; user_id: string; root_id?: string; message: string; type?: string
  props?: {from_webhook?: string; override_username?: string; attachments?: Attachment[]}
  metadata?: {files?: {id: string; name?: string; size?: number; mime_type?: string}[]}
}
/** The time of the newest post by channel, in ms. A channel that is not there is read from since. */
interface Position { since: number; channels: Record<string, number> }

const EVERY = 60_000
/** A channel that was not there before is read from this much before the last look, in case the clocks differ. */
const MARGIN = 300_000
const PAGE = 200 // the server gives no more
const kindOf = (type = ''): 'photo' | 'video' | 'audio' | 'document' =>
  type.startsWith('image/') ? 'photo' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'document'
const nameOf = (u: User): string => u.nickname || `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.username

/** As Markdown that shows text as it is. The invisible character keeps @all and the like from calling everybody. */
const literal = (text: string): string => text
  .replace(/https?:\/\/[!-~]+|[*`[]|~(?=~)|(?<![a-z\d])_|_(?![a-z\d])|\\(?=[^\w\s])|(?<=^[ \t]*)(?:#(?=#*\s)|>)/gim, m => (m.length > 1 ? m : `\\${m}`))
  .replace(/@(?=(?:all|channel|here)\b)/gi, '@\u200b')
/** Throws the reason that the server gives. */
const refused = (e: unknown): never => {
  if (e instanceof Denied) throw new Error('没有权限在这里发，或者登录失效了')
  throw e instanceof HTTPError ? new Error(`${e.message} ${/"message":\s*"([^"]*)/.exec(e.body)?.[1] ?? ''}`.trim()) : e
}

// Not its WebSocket: whoever opens one is shown as online, and gets no notifications on the phone then.
class Mattermost {
  readonly #base: string
  readonly #headers: Record<string, string>
  readonly #users = new Map<string, Promise<User>>()
  #me = ''
  #mention = /(?!)/

  constructor(readonly c: Context) {
    const {server} = c.settings
    this.#base = `${(server!.includes('://') ? server! : `https://${server}`).replace(/\/+$/, '')}/api/v4`
    this.#headers = {authorization: `Bearer ${c.secrets.token}`}
  }

  get<T>(path: string): Promise<T> {
    return json<T>(`${this.#base}${path}`, {headers: this.#headers, signal: this.c.signal})
  }

  async send({chat, thread, text}: Outgoing): Promise<string> {
    const body = {channel_id: chat, message: literal(text), ...(thread ? {root_id: thread} : {})}
    return (await json<{id: string}>(`${this.#base}/posts`, {method: 'POST', body, headers: this.#headers, signal: this.c.signal}).catch(refused)).id
  }

  async start(): Promise<void> {
    const {id, username} = await this.get<User>('/users/me')
    this.#me = id
    this.#mention = new RegExp(`(?<![\\w@.-])@${username.replace(/[.\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`, 'i')
  }

  user(id: string): Promise<User> {
    let known = this.#users.get(id)
    if (!known) this.#users.set(id, known = this.get<User>(`/users/${id}`).catch(() => ({id, username: id})))
    return known
  }

  async message(ch: Channel, p: Post): Promise<ChatMessage | undefined> {
    if (p.delete_at || (p.type ?? '').startsWith('system_')) return undefined
    const {props = {}} = p
    const f = p.metadata?.files?.[0]
    const attached = (props.attachments ?? []).map(a => [a.pretext, a.title, a.text].filter(Boolean).join('\n') || a.fallback)
    const text = p.message || attached.filter(Boolean).join('\n')
      || (p.type === 'burn_on_read' ? '[阅后即焚的消息]' : '')
    if (!text && !f) return undefined
    const direct = ch.type === 'D'
    const other = direct ? await this.user(ch.name.split('__').find(id => id !== this.#me) ?? this.#me) : undefined // <id>__<id>
    return {
      id: p.id,
      chat: {id: ch.id, name: other ? nameOf(other) : ch.display_name || ch.name, direct: !!other && other.id !== this.#me && !other.is_bot},
      sender: {id: p.user_id, name: props.override_username || nameOf(await this.user(p.user_id))}, text, time: new Date(p.create_at),
      self: p.user_id === this.#me && !props.from_webhook, mention: this.#mention.test(text), ...(p.root_id ? {thread: p.root_id} : {}),
      ...(f ? {file: {kind: kindOf(f.mime_type), ...(f.name ? {name: f.name} : {}), ...(f.size ? {size: f.size} : {}),
        get: () => download(`${this.#base}/files/${f.id}`, {headers: this.#headers, signal: this.c.signal})}} : {}),
    }
  }

  /** Returns the time of the newest post. */
  async read(ch: Channel, from: number): Promise<number> {
    const found: Post[] = []
    for (let page = 0; ; page++) {
      const {order, posts} = await this.get<{order: string[]; posts: Record<string, Post>}>(
        `/channels/${ch.id}/posts?page=${page}&per_page=${PAGE}&skipFetchThreads=true`,
      )
      const all = order.map(id => posts[id]!) // the newest first
      found.push(...all.filter(p => p.create_at > from))
      if (all.length < PAGE || all.at(-1)!.create_at <= from) break
    }
    for (const p of found.reverse()) {
      const given = await usable(() => this.message(ch, p))
      if (given) await this.c.message(given)
    }
    return found.at(-1)?.create_at ?? 0
  }

  async poll(position: Position): Promise<void> {
    const began = Date.now()
    for (const ch of await this.get<Channel[]>('/users/me/channels')) {
      const from = position.channels[ch.id] ?? position.since
      if (ch.last_post_at <= from) continue
      try {
        position.channels[ch.id] = Math.max(await this.read(ch, from), ch.last_post_at)
      } catch (e) {
        if (!(e instanceof Denied) && !(e instanceof HTTPError && e.status < 500)) throw e
        console.error(`${ch.display_name || ch.id}: ${e.message}`) // the others can still be read, and a wrong token fails above
        position.channels[ch.id] = from // since moves on
      }
      this.c.save(position)
    }
    position.since = began - MARGIN
    this.c.save(position)
  }
}

await connector(async c => {
  const mattermost = new Mattermost(c)
  await mattermost.start()
  c.onSend(m => mattermost.send(m))
  const position: Position = structuredClone(c.position as Position | null) ?? {since: c.since.getTime(), channels: {}}
  c.save(position) // c.since moves on with the messages that are stored
  do {
    await mattermost.poll(position)
    c.status('on')
  } while (await c.sleep(EVERY))
})
