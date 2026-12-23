import {connector, Denied, download, HTTPError, json, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface Room { _id: string; t: string; name?: string; fname?: string; usernames?: string[]; uids?: string[]; _updatedAt: string }
interface Attachment { description?: string; pretext?: string; title?: string; text?: string; message_link?: string }
interface File { _id?: string; name?: string; type?: string; size?: number }
interface RocketMessage {
  _id: string; msg?: string; ts: string; t?: string; tmid?: string; alias?: string; u: {_id: string; username?: string; name?: string}
  mentions?: {_id: string}[]; file?: File; files?: File[]; attachments?: Attachment[]
}

const EVERY = 60_000
/** Rooms are read from this much before the last look, for messages that were being written then. */
const MARGIN = 60_000
const PAGE = 50
/** Where the messages of a kind of room are. Others are of the customer chat. */
const HISTORY: Record<string, string> = {c: 'channels.history', p: 'groups.history', d: 'im.history'}
/** All other messages with a type say that somebody did something. */
const TYPES: Record<string, string> = {e2e: '[加密消息，看不到内容]', videoconf: '[视频会议]'}
const kindOf = (type = ''): 'photo' | 'video' | 'audio' | 'document' =>
  type.startsWith('image/') ? 'photo' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'document'

/** A quote begins with an invisible link to the message. */
const textOf = (m: RocketMessage): string => TYPES[m.t ?? ''] || (m.msg ?? '').replace(/^(?:\[ \]\([^)]*\)\s*)+/, '')
  || (m.attachments ?? []).filter(a => !a.message_link)
    .map(a => a.description || [a.pretext, m.file ? '' : a.title, a.text].filter(Boolean).join('\n')).filter(Boolean).join('\n')

/** As Markdown that shows text as it is. What has no escape is broken by an invisible character, also @all, which would call everybody. */
const literal = (text: string): string => text
  .replace(/https?:\/\/[!-~]+|[*~`]|(?<![a-z\d])_|_(?![a-z\d])|\\(?=[.#])|^#/gim, m => (m.length > 1 ? m : `\\${m}`))
  .replace(/(?<=\])\(|(?<=\|)\||^>/gm, '\u200b$&').replace(/@(?=(?:all|here)\b)/gi, '@\u200b')
/** Throws the reason that the server gives. */
const refused = (e: unknown): never => {
  if (e instanceof Denied) throw new Error('没有权限在这里发，或者登录失效了')
  throw e instanceof HTTPError ? new Error(`${e.message} ${/"error":\s*"([^"]*)/.exec(e.body)?.[1] ?? ''}`.trim()) : e
}

// Not its Realtime API: one logs in there with a method call, which are deprecated, and is shown as online then.
class Rocket {
  readonly #base: string
  readonly #headers: Record<string, string>
  /** The time of the newest message by room, since the start. */
  readonly #read = new Map<string, string>()
  #me = ''
  #username = ''

  constructor(readonly c: Context) {
    const {server} = c.settings
    this.#base = (server!.includes('://') ? server! : `https://${server}`).replace(/\/+$/, '')
    this.#headers = {'x-auth-token': c.secrets.token!, 'x-user-id': c.settings.user_id!}
  }

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    for (;;) {
      try {
        return await json<T>(`${this.#base}/api/v1/${path}?${new URLSearchParams(query)}`, {headers: this.#headers, signal: this.c.signal})
      } catch (e) {
        // 10 calls of each kind per minute are allowed unless the server was set up differently.
        if (!(e instanceof HTTPError && e.status === 429) || !await this.c.sleep(60_000)) throw e
      }
    }
  }

  async send({chat, thread, text}: Outgoing): Promise<string> {
    const body = {message: {rid: chat, msg: literal(text), ...(thread ? {tmid: thread} : {})}}
    const {message} = await json<{message: {_id: string}}>(`${this.#base}/api/v1/chat.sendMessage`,
      {method: 'POST', body, headers: this.#headers, signal: this.c.signal}).catch(refused)
    return message._id
  }

  /** The login is a cookie here, because the server may redirect to where it stores files, and only a cookie does not go there. */
  file(id: string, name = 'file'): Promise<Uint8Array> {
    const cookie = `rc_uid=${this.c.settings.user_id}; rc_token=${this.c.secrets.token}`
    return download(`${this.#base}/file-upload/${encodeURIComponent(id)}/${encodeURIComponent(name)}`, {headers: {cookie}, signal: this.c.signal})
  }

  async start(): Promise<void> {
    const {_id, username} = await this.get<{_id: string; username: string}>('me')
    this.#me = _id
    this.#username = username
  }

  message(room: Room, m: RocketMessage): ChatMessage | undefined {
    if (m.t && !TYPES[m.t]) return undefined
    const text = textOf(m)
    const f = m.files?.[0] ?? m.file
    if (!text && !f) return undefined
    const others = (room.usernames ?? []).filter(n => n !== this.#username)
    const name = room.t === 'd' ? others.join('、') || this.#username : room.fname || room.name || room._id
    return {
      id: m._id, chat: {id: room._id, name, direct: room.t === 'd' && others.length === 1},
      sender: {id: m.u._id, name: m.alias || m.u.name || m.u.username || m.u._id}, text, time: new Date(m.ts), self: m.u._id === this.#me,
      mention: (m.mentions ?? []).some(who => who._id === this.#me), ...(m.tmid ? {thread: m.tmid} : {}),
      ...(f ? {file: {kind: kindOf(f.type), ...(f.name ? {name: f.name} : {}), ...(f.size ? {size: f.size} : {}),
        ...(f._id ? {get: () => this.file(f._id!, f.name)} : {})}} : {}),
    }
  }

  async read(room: Room, since: string): Promise<void> {
    const oldest = this.#read.get(room._id) ?? new Date(Date.parse(since) - MARGIN).toISOString()
    this.#read.set(room._id, oldest) // since moves on even if this fails
    const found: RocketMessage[] = []
    for (;;) {
      const {messages} = await this.get<{messages: RocketMessage[]}>(HISTORY[room.t]!,
        {roomId: room._id, oldest, count: String(PAGE), offset: String(found.length)})
      found.push(...messages) // the newest first
      // shortcut: loses messages if the server gives less than PAGE at once (API_Upper_Count_Limit, normally 100), ask until nothing comes then
      if (messages.length < PAGE) break
    }
    for (const m of found.reverse()) {
      const given = await usable(() => this.message(room, m))
      if (given) await this.c.message(given)
      this.#read.set(room._id, m.ts)
    }
  }

  /** Reads the rooms that changed after since, and returns when the last one did. A reply in a thread changes only the time of the update. */
  async poll(since: string): Promise<string> {
    const {update} = await this.get<{update: Room[]}>('rooms.get', {updatedSince: since})
    for (const room of update) {
      if (!HISTORY[room.t]) continue
      try {
        await this.read(room, since)
      } catch (e) {
        if (!(e instanceof Denied) && !(e instanceof HTTPError && e.status < 500)) throw e
        console.error(`${room.fname || room.name || room._id}: ${e.message}`) // the others can still be read, and a wrong token fails above
      }
    }
    return update.reduce((last, room) => (room._updatedAt > last ? room._updatedAt : last), since)
  }
}

await connector(async c => {
  const rocket = new Rocket(c)
  await rocket.start()
  c.onSend(m => rocket.send(m))
  let since = (c.position as string | null) ?? c.since.toISOString()
  c.save(since) // c.since moves on with the messages that are stored
  do {
    since = await rocket.poll(since)
    c.save(since)
    c.status('on')
  } while (await c.sleep(EVERY))
})
