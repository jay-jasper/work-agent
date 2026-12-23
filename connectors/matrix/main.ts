import {connector, Denied, download, HTTPError, json, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface Content {
  msgtype?: string; body?: string; filename?: string; formatted_body?: string; url?: string; info?: {size?: number}; 'm.mentions'?: {user_ids?: string[]}
  'm.relates_to'?: {rel_type?: string; event_id?: string; 'm.in_reply_to'?: object}
}
interface Event { type: string; event_id: string; sender: string; origin_server_ts: number; content: Content }
interface Room { timeline?: {events?: Event[]; limited?: boolean; prev_batch?: string} }
interface Sync {
  next_batch: string; account_data?: {events?: {type: string; content: Record<string, string[]>}[]}
  rooms?: {join?: Record<string, Room>; leave?: Record<string, Room>}
}
/** What the last sync returned, or the time to begin at, in ms. */
type Position = string | number

const WAIT = 30_000
const MESSAGES = ['m.room.message', 'm.room.encrypted', 'm.sticker']
const NAMING = ['m.room.name', 'm.room.canonical_alias', 'm.room.member']
const NOTHING = {not_types: ['*']}
const FILTER = JSON.stringify({
  presence: NOTHING, account_data: {types: ['m.direct']},
  room: {timeline: {types: [...MESSAGES, ...NAMING], limit: 50}, state: NOTHING, ephemeral: NOTHING, account_data: NOTHING},
})
const FILES: Record<string, NonNullable<ChatMessage['file']>['kind']> = {
  'm.image': 'photo', 'm.video': 'video', 'm.audio': 'audio', 'm.file': 'document',
}

/** Throws the reason that the server gives. */
const refused = (e: unknown): never => {
  if (e instanceof Denied) throw new Error('没有权限在这里发，或者登录失效了')
  throw e instanceof HTTPError ? new Error(`${e.message} ${/"error":\s*"([^"]*)/.exec(e.body)?.[1] ?? ''}`.trim()) : e
}

class Matrix {
  readonly #base: string
  readonly #headers: Record<string, string>
  readonly #known = new Map<string, Promise<string>>()
  #me = ''
  #name = ''
  #direct = new Map<string, string>()

  constructor(readonly c: Context) {
    const {server} = c.settings
    this.#base = `${(server!.includes('://') ? server! : `https://${server}`).replace(/\/+$/, '')}/_matrix/client`
    this.#headers = {authorization: `Bearer ${c.secrets.token}`}
  }

  get<T>(path: string, query: Record<string, string> = {}, timeout = 60_000): Promise<T> {
    return json<T>(`${this.#base}/v3${path}?${new URLSearchParams(query)}`, {headers: this.#headers, signal: this.c.signal, timeout})
  }

  async send({chat, thread, reply, text}: Outgoing): Promise<string> {
    const room = `/rooms/${encodeURIComponent(chat)}`
    // The server would take it, and everybody would see that it was not encrypted.
    const open = await this.get(`${room}/state/m.room.encryption`)
      .then(() => false, (e: unknown) => (e instanceof HTTPError && e.status === 404) || refused(e))
    if (!open) throw new Error('这个房间是端到端加密的，请在 Element 里回')
    const relates = {...(thread ? {rel_type: 'm.thread', event_id: thread} : {}), ...(reply ? {'m.in_reply_to': {event_id: reply}} : {})}
    const {event_id} = await json<{event_id: string}>(`${this.#base}/v3${room}/send/m.room.message/${crypto.randomUUID()}`, {
      method: 'PUT', headers: this.#headers, signal: this.c.signal,
      // Without m.mentions old servers look for names and @room in the text.
      body: {msgtype: 'm.text', body: text, 'm.mentions': {}, 'm.relates_to': relates},
    }).catch(refused)
    return event_id
  }

  /** url is mxc://server/id. Servers older than version 1.11 of the specification do not know this. */
  file(url: string): Promise<Uint8Array> {
    const [, server, id] = /^mxc:\/\/([^/]+)\/([\w-]+)$/.exec(url) ?? []
    if (!server || !id) throw new Error('文件地址不对')
    return download(`${this.#base}/v1/media/download/${encodeURIComponent(server)}/${id}`, {headers: this.#headers, signal: this.c.signal})
  }

  async start(): Promise<void> {
    this.#me = (await this.get<{user_id: string}>('/account/whoami')).user_id
    this.#name = await this.name(this.#me)
    const path = `/user/${encodeURIComponent(this.#me)}/account_data/m.direct`
    this.#directs(await this.get<Record<string, string[]>>(path).catch(() => ({}))) // 404 without any
  }

  #directs(content: Record<string, string[]>): void {
    this.#direct = new Map(Object.entries(content).flatMap(([who, rooms]) => rooms.map(room => [room, who] as const)))
  }

  #once(key: string, ask: () => Promise<string>): Promise<string> {
    let known = this.#known.get(key)
    if (!known) this.#known.set(key, known = ask())
    return known
  }

  name(user: string): Promise<string> {
    return this.#once(user, () => this.get<{displayname?: string}>(`/profile/${encodeURIComponent(user)}/displayname`)
      .then(r => r.displayname || user, () => user))
  }

  /** Its name, else its address, else who is in it. */
  roomName(room: string): Promise<string> {
    const path = `/rooms/${encodeURIComponent(room)}`
    return this.#once(room, async () => {
      const named = await this.get<{name?: string}>(`${path}/state/m.room.name`).catch(() => undefined)
      const alias = named?.name ? undefined : await this.get<{alias?: string}>(`${path}/state/m.room.canonical_alias`).catch(() => undefined)
      if (named?.name || alias?.alias) return named?.name || alias!.alias!
      const with_ = this.#direct.get(room)
      if (with_) return this.name(with_)
      const none: {joined: Record<string, {display_name?: string}>} = {joined: {}}
      const {joined} = await this.get<typeof none>(`${path}/joined_members`).catch(() => none)
      const others = Object.entries(joined).filter(([id]) => id !== this.#me)
      const names = others.slice(0, 5).map(([id, who]) => who.display_name || id).join('、')
      return others.length > 5 ? `${names} 等 ${others.length} 人` : names || room
    })
  }

  async message(room: string, e: Event): Promise<ChatMessage | undefined> {
    const {content, sender} = e
    const relates = content['m.relates_to']
    const encrypted = e.type === 'm.room.encrypted'
    // A message that was deleted has no body any more.
    if (!MESSAGES.includes(e.type) || relates?.rel_type === 'm.replace' || (!encrypted && !content.body)) return undefined
    if (content.msgtype === 'm.key.verification.request') return undefined
    const kind = e.type === 'm.sticker' ? 'sticker' : FILES[content.msgtype ?? '']
    let {body = ''} = content
    if (relates?.['m.in_reply_to']) body = body.replace(/^(?:> .*\n)+\n?/, '') // old programs repeat what they answer
    const name = await this.name(sender)
    const words = content.msgtype === 'm.emote' ? `* ${name} ${body}` : content.msgtype === 'm.location' ? `[位置] ${body}` : body
    const caption = content.filename && content.filename !== body ? body : '' // without filename the body is the name
    const mentions = content['m.mentions']
    return {
      id: e.event_id, chat: {id: room, name: await this.roomName(room), direct: this.#direct.has(room)}, sender: {id: sender, name},
      text: encrypted ? '[加密消息，看不到内容]' : kind ? caption : words, time: new Date(e.origin_server_ts), self: sender === this.#me,
      mention: mentions ? !!mentions.user_ids?.includes(this.#me)
        : body.includes(this.#me) || body.includes(`@${this.#name}`) || !!content.formatted_body?.includes(`https://matrix.to/#/${this.#me}`),
      ...(relates?.rel_type === 'm.thread' && relates.event_id ? {thread: relates.event_id} : {}),
      ...(kind ? {file: {kind, name: content.filename ?? body, ...(content.info?.size ? {size: content.info.size} : {}),
        ...(content.url ? {get: async () => this.file(content.url!)} : {})}} : {}),
    }
  }

  /** The messages before those that a sync brought, back to the last sync or to the time to begin at. The newest first. */
  async before(room: string, from: string, last: Position): Promise<Event[]> {
    const found: Event[] = []
    for (let at: string | undefined = from; at; ) {
      const r: {chunk: Event[]; end?: string} = await this.get(`/rooms/${encodeURIComponent(room)}/messages`,
        {dir: 'b', from: at, limit: '100', filter: JSON.stringify({types: MESSAGES}), ...(typeof last === 'string' ? {to: last} : {})})
      found.push(...r.chunk)
      if (typeof last === 'number' && r.chunk.some(e => e.origin_server_ts < last)) break
      at = r.end === at ? undefined : r.end
    }
    return found
  }

  async sync(last: Position): Promise<string> {
    const first = typeof last === 'number'
    const since = first ? last : 0
    const query = {filter: FILTER, set_presence: 'offline', timeout: String(first ? 0 : WAIT), ...(first ? {} : {since: last})}
    const s = await this.get<Sync>('/sync', query, 300_000) // the first one takes long with many rooms
    const direct = s.account_data?.events?.find(e => e.type === 'm.direct')
    if (direct) this.#directs(direct.content)
    for (const [id, room] of Object.entries({...s.rooms?.leave, ...s.rooms?.join})) {
      const {events = [], limited, prev_batch} = room.timeline ?? {}
      if (!first && events.some(e => NAMING.includes(e.type))) this.#known.delete(id)
      const complete = !limited || !prev_batch || (events[0] && events[0].origin_server_ts < since)
      const missed = complete ? [] : await this.before(id, prev_batch, last).catch(async (e: unknown) => {
        if (!(e instanceof Denied)) throw e
        await this.get('/account/whoami') // throws if it is the token, else only this room may not be read any more
        console.error(`${id}: ${e.message}`)
        return []
      })
      for (const e of [...missed.reverse(), ...events]) {
        const given = e.origin_server_ts < since ? undefined : await usable(() => this.message(id, e))
        if (given) await this.c.message(given)
      }
    }
    return s.next_batch
  }
}

await connector(async c => {
  const matrix = new Matrix(c)
  await matrix.start()
  c.onSend(m => matrix.send(m))
  let last = (c.position as Position | null) ?? c.since.getTime()
  c.save(last) // c.since moves on with the messages that are stored
  while (!c.signal.aborted) {
    const next = await matrix.sync(last)
    if (next !== last) c.save(last = next)
    c.status('on')
  }
})
