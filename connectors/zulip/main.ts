import {connector, Denied, download, HTTPError, json, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface ZulipMessage {
  id: number; sender_id: number; sender_full_name: string; sender_email: string; timestamp: number; content: string; subject: string
  stream_id?: number; display_recipient: string | {id: number; full_name: string}[]; flags?: string[]
}

const PAGE = 1000 // more at once is not recommended
/** The server answers after some 90 s at the latest. */
const LONGPOLL = 180_000
const KINDS: Record<string, 'photo' | 'video' | 'audio'> = {
  png: 'photo', jpg: 'photo', jpeg: 'photo', gif: 'photo', webp: 'photo', heic: 'photo', bmp: 'photo', svg: 'photo', avif: 'photo', tiff: 'photo',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video',
  mp3: 'audio', m4a: 'audio', ogg: 'audio', wav: 'audio', aac: 'audio', flac: 'audio', opus: 'audio',
}
const UPLOAD = /!?\[([^\]]*)\]\((?:https?:\/\/[^/)]+)?\/user_uploads\/([^)\s]+)[^)]*\)/

/** What Zulip's Markdown has of its own: @**name|7**, @_**name**, @*group*, #**channel>topic**. And what literal makes. */
const readable = (text: string): string => text.replace(/@_?\*{1,2}([^*\n|]+)(?:\|\d+)?\*{1,2}/g, '@$1').replace(/#\*\*([^*\n]+)\*\*/g, '#$1')
  .replace(/&#(\d{2,3});/g, (_, n: string) => String.fromCharCode(Number(n)))

/** As Markdown that shows text as it is, and in which @**all** calls nobody. Zulip knows no backslashes, only the entities of HTML. */
const literal = (text: string): string => text.replace(
  /https?:\/\/[!-~]+|[*`[]|~(?=~)|\$(?=\$)|<(?=time:)|&(?=#?\w+;)|(?<=^[ \t]*)[>#]|^\/(?=(?:me|poll|todo)\b)/gm,
  m => (m.length > 1 ? m : `&#${m.charCodeAt(0)};`))

/** Throws the reason that the server gives. */
const refused = (e: unknown): never => {
  if (e instanceof Denied) throw new Error('没有权限在这里发，或者登录失效了')
  throw e instanceof HTTPError ? new Error(`${e.message} ${/"msg":\s*"([^"]*)/.exec(e.body)?.[1] ?? ''}`.trim()) : e
}

const decoded = (name: string): string => {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

class Zulip {
  readonly #base: string
  readonly #authorization: string
  #me = 0

  constructor(readonly c: Context) {
    const {server, email} = c.settings
    this.#base = `${(server!.includes('://') ? server! : `https://${server}`).replace(/\/+$/, '')}/api/v1`
    this.#authorization = `Basic ${Buffer.from(`${email}:${c.secrets.key}`).toString('base64')}`
  }

  get<T>(path: string, query: Record<string, string> = {}, timeout = 60_000): Promise<T> {
    return json<T>(`${this.#base}/${path}?${new URLSearchParams(query)}`, {
      headers: {authorization: this.#authorization}, signal: this.c.signal, timeout,
    })
  }

  async start(): Promise<void> { this.#me = (await this.get<{user_id: number}>('users/me')).user_id }

  post<T>(path: string, form: Record<string, string>): Promise<T> {
    return json<T>(`${this.#base}/${path}`, {
      method: 'POST', headers: {authorization: this.#authorization}, signal: this.c.signal, body: new URLSearchParams(form),
    })
  }

  /** From now on the server keeps what is new. */
  register(): Promise<{queue_id: string; last_event_id: number}> {
    return this.post('register', {event_types: '["message"]', fetch_event_types: '[]', apply_markdown: 'false'})
  }

  async send({chat, thread, text}: Outgoing): Promise<string> {
    const to: Record<string, string> = chat.startsWith('dm:') ? {type: 'direct', to: `[${chat.slice(3)}]`}
      : {type: 'stream', to: chat, topic: thread}
    return String((await this.post<{id: number}>('messages', {...to, content: literal(text)}).catch(refused)).id)
  }

  /** path is what somebody wrote. The server makes an address of it that needs no login. */
  async file(path: string): Promise<Uint8Array> {
    const uploads = new URL(`${this.#base}/user_uploads/`)
    if (!new URL(path, uploads).href.startsWith(uploads.href)) throw new Error('文件地址不对') // such as ../
    const {url} = await this.get<{url: string}>(`user_uploads/${path}`)
    return download(new URL(url, uploads), {signal: this.c.signal})
  }

  message(m: ZulipMessage): ChatMessage | undefined {
    if (m.sender_email.startsWith('notification-bot@')) return undefined // says who moved or renamed a topic
    const upload = UPLOAD.exec(m.content)
    const name = upload ? upload[1] || decoded(upload[2]!.split('/').at(-1)!) : ''
    const rest = m.content.replace(new RegExp(UPLOAD, 'g'), '').trim()
    const text = readable(upload && rest === '' ? '' : m.content.replace(new RegExp(UPLOAD, 'g'), '$1'))
    if (!text.trim() && !upload) return undefined
    const to = m.display_recipient
    let chat: ChatMessage['chat']
    if (typeof to === 'string') chat = {id: String(m.stream_id), name: to}
    else {
      const others = to.filter(who => who.id !== this.#me)
      const id = `dm:${to.map(who => who.id).sort((a, b) => a - b).join(',')}` // recipient_id is not the same on all versions
      chat = {id, name: others.map(who => who.full_name).join('、') || m.sender_full_name, direct: others.length === 1}
    }
    return {
      id: String(m.id), chat, sender: {id: String(m.sender_id), name: m.sender_full_name}, text, time: new Date(m.timestamp * 1000),
      self: m.sender_id === this.#me,
      mention: !!m.flags?.includes('mentioned'), ...(m.subject ? {thread: m.subject} : {}),
      ...(upload ? {file: {kind: KINDS[name.split('.').at(-1)!.toLowerCase()] ?? 'document', name, get: () => this.file(upload[2]!)}} : {}),
    }
  }

  async deliver(m: ZulipMessage): Promise<void> {
    const given = await usable(() => this.message(m))
    if (given) await this.c.message(given)
    this.c.save(m.id)
  }

  /** The id of the last message before the time to begin at. Only new servers find it themselves. */
  async first(): Promise<number> {
    const since = this.c.since.getTime() / 1000
    for (let anchor = 'newest'; ; ) {
      const {messages, found_oldest} = await this.get<{messages: ZulipMessage[]; found_oldest: boolean}>('messages',
        {anchor, num_before: String(PAGE), num_after: '0', apply_markdown: 'false'})
      const old = messages.findLast(m => m.timestamp < since)
      if (old) return old.id
      if (found_oldest || messages.length === 0) return 0
      anchor = String(messages[0]!.id)
    }
  }

  /** Delivers what came after the message with the id after. Returns the last id. */
  async catchUp(after: number): Promise<number> {
    for (;;) {
      const {messages, found_newest} = await this.get<{messages: ZulipMessage[]; found_newest: boolean}>('messages',
        {anchor: String(after), num_before: '0', num_after: String(PAGE), apply_markdown: 'false'})
      const fresh = messages.filter(m => m.id > after) // the anchor is among them
      for (const m of fresh) await this.deliver(m)
      after = fresh.at(-1)?.id ?? after
      if (found_newest || fresh.length === 0) return after
    }
  }
}

await connector(async c => {
  const zulip = new Zulip(c)
  await zulip.start()
  c.onSend(m => zulip.send(m))
  let last = (c.position as number | null) ?? await zulip.first()
  while (!c.signal.aborted) {
    const {queue_id, last_event_id} = await zulip.register()
    last = await zulip.catchUp(last)
    c.save(last)
    c.status('on')
    try {
      for (let event = last_event_id; !c.signal.aborted; ) {
        const {events} = await zulip.get<{events: {id: number; type: string; message?: ZulipMessage; flags?: string[]}[]}>('events',
          {queue_id, last_event_id: String(event)}, LONGPOLL)
        for (const e of events) {
          if (e.message && e.message.id > last) {
            await zulip.deliver({...e.message, flags: e.flags ?? []})
            last = e.message.id
          }
          event = Math.max(event, e.id)
        }
      }
    } catch (e) {
      // The server forgets who did not ask for 10 minutes, for example because the computer slept.
      if (!(e instanceof HTTPError && e.body.includes('BAD_EVENT_QUEUE_ID'))) throw e
    }
  }
})
