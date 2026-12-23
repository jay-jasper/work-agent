import {connector, Denied, download, HTTPError, json, usable, type Ask, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface Item {
  tag?: string; text?: string; href?: string; user_id?: string; user_name?: string; emoji_type?: string; image_key?: string; elements?: Item[]
}
interface Content {
  text?: string; title?: string; file_name?: string; image_key?: string; file_key?: string; content?: Item[][] | string; elements?: Item[][]
  summary?: string | Content; name?: string; topic?: string; options?: string[]
}
interface FeishuMessage {
  message_id: string; root_id?: string; msg_type: string; create_time: string; deleted?: boolean; body?: {content?: string}
  sender: {id: string; sender_type?: string}; mentions?: {key: string; id: string; name: string}[]
}
interface Page<T> { data: {items?: T[]; has_more?: boolean; page_token?: string} }
/** The time of the newest message by chat, in ms. A chat that is not there is read from since. */
interface Position { since: number; chats: Record<string, number> }

const EVERY = 60_000
/** A chat that was not there before is read from this much before the last look, in case the clocks differ. */
const MARGIN = 300_000
/** The app does not exist, is not in use, is no bot, lacks a permission or may not be used from here. */
const DENIED = new Set([10003, 10014, 10015, 99991401, 99991543, 99991662, 99991672, 230006, 230027, 232025, 232034])
const FILES: Record<string, NonNullable<ChatMessage['file']>['kind']> = {
  image: 'photo', media: 'video', audio: 'audio', file: 'document', folder: 'document', sticker: 'sticker',
}

class APIError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

const inline = (i: Item): string => {
  if (i.elements) return i.elements.map(inline).join('')
  if (i.tag === 'at') return i.user_name ? `@${i.user_name}` : i.user_id === 'all' ? '@_all' : i.user_id ?? ''
  if (i.tag === 'a' && i.href && i.href !== i.text) return `${i.text ?? ''} ${i.href}`.trim()
  return i.tag === 'emotion' ? `[${i.emoji_type}]` : typeof i.text === 'string' ? i.text : ''
}
const lines = (title = '', rows: Item[][] = []): string =>
  [title, ...rows.map(row => row.map(inline).join(''))].filter(l => l.trim() !== '').join('\n')
const rowsOf = (c: Content): Item[][] => (Array.isArray(c.content) ? c.content : c.elements ?? [])

/** The readable part of a message. That of a file is empty. */
function readable(kind: string, c: Content): string {
  switch (kind) {
    case 'text': case 'hongbao': return c.text ?? ''
    case 'post': return lines(c.title, rowsOf(c))
    case 'interactive': return `[卡片] ${lines(c.title, rowsOf(c))}`.trim()
    case 'share_calendar_event': case 'calendar': case 'general_calendar': return `[日程] ${typeof c.summary === 'string' ? c.summary : ''}`.trim()
    case 'todo': return `[任务] ${typeof c.summary === 'object' ? lines(c.summary.title, rowsOf(c.summary)) : ''}`.trim()
    case 'vote': return `[投票] ${[c.topic, ...(c.options ?? [])].join('\n')}`
    case 'video_chat': return `[视频会议] ${c.topic ?? ''}`.trim()
    case 'location': return `[位置] ${c.name ?? ''}`.trim()
    case 'share_chat': return '[群名片]'
    case 'share_user': return '[个人名片]'
    case 'merge_forward': return '[合并转发的聊天记录]'
    default: return FILES[kind] ? '' : `[${kind}]`
  }
}

function fileOf(kind: string, c: Content, get: (key: string, type: 'image' | 'file') => Promise<Uint8Array>): Pick<ChatMessage, 'file'> {
  const inside = kind === 'post' ? rowsOf(c).flat().find(i => i.tag === 'img' || i.tag === 'media') : undefined
  const found = FILES[inside?.tag === 'img' ? 'image' : inside?.tag ?? kind]
  const [key, type] = found === 'photo' ? [(inside ?? c).image_key, 'image'] as const : [kind === 'folder' ? '' : c.file_key, 'file'] as const
  return found ? {file: {kind: found, ...(c.file_name ? {name: c.file_name} : {}), ...(key ? {get: () => get(key, type)} : {})}} : {}
}

class Feishu {
  readonly #base: string
  readonly #names = new Map<string, Promise<string>>()
  #token = ''
  #expires = 0
  #bot = ''

  constructor(readonly c: Context) {
    const host = c.settings.host || 'open.feishu.cn'
    this.#base = `${(host.includes('://') ? host : `https://${host}`).replace(/\/+$/, '')}/open-apis`
  }

  async #ask<T>(path: string, query: Record<string, string>, ask: Ask): Promise<T> {
    let r: {code: number; msg?: string} & T
    try {
      r = await json(`${this.#base}${path}?${new URLSearchParams(query)}`, {...ask, signal: this.c.signal})
    } catch (e) {
      // Most errors come with status 400.
      if (!(e instanceof HTTPError) || !e.body.startsWith('{')) throw e
      r = JSON.parse(e.body) as typeof r
      if (!r.code) throw e
    }
    if (r.code === 0) return r
    const why = (r.msg ?? '').replace(/https?:\/\/\S+/g, '').slice(0, 300)
    throw new APIError(r.code, `飞书 ${path.replace(/\/o[mu]_[^/]*/, '')} 出错 ${r.code}: ${why}`)
  }

  async #headers(): Promise<{authorization: string}> {
    if (Date.now() > this.#expires) {
      const {app_id} = this.c.settings
      const r = await this.#ask<{tenant_access_token: string; expire: number}>('/auth/v3/tenant_access_token/internal', {},
        {method: 'POST', body: {app_id, app_secret: this.c.secrets.app_secret}})
      this.#token = r.tenant_access_token
      this.#expires = Date.now() + (r.expire - 300) * 1000
    }
    return {authorization: `Bearer ${this.#token}`}
  }

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    return this.#ask<T>(path, query, {headers: await this.#headers()})
  }

  /** As a post, because in the text of a text message <at user_id="all"></at>, ** and links mean something. */
  async send({reply, text}: Outgoing): Promise<string> {
    const body = {msg_type: 'post', content: JSON.stringify({zh_cn: {content: text.split('\n').map(line => [{tag: 'text', text: line}])}})}
    const headers = await this.#headers()
    const path = `/im/v1/messages/${encodeURIComponent(reply)}/reply`
    return (await this.#ask<{data: {message_id: string}}>(path, {}, {method: 'POST', body, headers})).data.message_id
  }

  async file(message: string, key: string, type: string): Promise<Uint8Array> {
    const path = `/im/v1/messages/${encodeURIComponent(message)}/resources/${encodeURIComponent(key)}?type=${type}`
    return download(`${this.#base}${path}`, {headers: await this.#headers(), signal: this.c.signal})
  }

  async *all<T>(path: string, query: Record<string, string>): AsyncGenerator<T[]> {
    for (let page = ''; ; ) {
      const {data} = await this.get<Page<T>>(path, {...query, ...(page ? {page_token: page} : {})})
      yield data.items ?? []
      page = data.page_token ?? ''
      if (!data.has_more || page === '') return
    }
  }

  async start(): Promise<void> {
    this.#bot = (await this.get<{bot?: {open_id?: string}}>('/bot/v3/info')).bot?.open_id ?? ''
  }

  me(id: string, name: string): boolean {
    const {me} = this.c.settings
    return !!me && (id === me || name.toLowerCase() === me.toLowerCase())
  }

  /** Without the permission to read contacts the id has to do. */
  name(id: string, kind = 'user'): Promise<string> {
    if (kind === 'app') return Promise.resolve('机器人')
    if (kind === 'anonymous' || !id) return Promise.resolve('未知')
    let known = this.#names.get(id)
    if (!known) {
      const other = `飞书用户 ${id.slice(-6)}`
      known = this.get<{data: {user?: {name?: string}}}>(`/contact/v3/users/${encodeURIComponent(id)}`, {user_id_type: 'open_id'})
        .then(r => r.data.user?.name || other, () => other)
      this.#names.set(id, known)
    }
    return known
  }

  async message(chat: {id: string; name: string}, m: FeishuMessage): Promise<ChatMessage | undefined> {
    const {sender, mentions = [], msg_type: kind} = m
    if (m.deleted || kind === 'system' || sender.id === this.c.settings.app_id) return undefined
    let content: Content
    try {
      content = JSON.parse(m.body?.content ?? '') as Content
    } catch {
      return undefined
    }
    for (const who of mentions) this.#names.set(who.id, Promise.resolve(who.name))
    const names = new Map(mentions.map(who => [who.key, who.name]))
    const text = readable(kind, content).replace(/@_(?:user_\d+|all)/g, key =>
      (key === '@_all' ? '@所有人' : names.has(key) ? `@${names.get(key)}` : key))
    const name = await this.name(sender.id, sender.sender_type)
    return {
      id: m.message_id, chat, sender: {id: sender.id, name}, text, time: new Date(Number(m.create_time)), self: this.me(sender.id, name),
      mention: text.includes('@所有人') || mentions.some(who => who.id === this.#bot || this.me(who.id, who.name)),
      ...(m.root_id ? {thread: m.root_id} : {}), ...fileOf(kind, content, (key, type) => this.file(m.message_id, key, type)),
    }
  }

  async read(chat: {id: string; name: string}, position: Position): Promise<void> {
    const from = position.chats[chat.id] ?? position.since
    const query = {
      container_id_type: 'chat', container_id: chat.id, sort_type: 'ByCreateTimeAsc', page_size: '50', start_time: String(Math.floor(from / 1000)),
    }
    for await (const items of this.all<FeishuMessage>('/im/v1/messages', query)) {
      const fresh = items.filter(m => Number(m.create_time) > from) // start_time knows only seconds
      for (const m of fresh) {
        const given = await usable(() => this.message(chat, m))
        if (given) await this.c.message(given)
        position.chats[chat.id] = Number(m.create_time)
      }
      if (fresh.length > 0) this.c.save(position)
    }
  }

  /** Reads what is new in all chats, and says which of them cannot be read. */
  async poll(position: Position): Promise<string> {
    const began = Date.now()
    const problems: {name: string; e: APIError}[] = []
    let n = 0
    for await (const chats of this.all<{chat_id: string; name?: string}>('/im/v1/chats', {page_size: '100'})) {
      for (const ch of chats) {
        n++
        const chat = {id: ch.chat_id, name: ch.name || ch.chat_id}
        try {
          await this.read(chat, position)
        } catch (e) {
          if (!(e instanceof APIError)) throw e
          problems.push({name: chat.name, e}) // the others can still be read
          position.chats[chat.id] ??= position.since // which moves on
        }
      }
    }
    if (n === 0) return '机器人还不在任何群里'
    if (problems.length === n) throw problems[0]!.e
    position.since = began - MARGIN
    this.c.save(position)
    return problems.map(p => `${p.name}: ${p.e.message}`).join('；')
  }
}

await connector(async c => {
  const feishu = new Feishu(c)
  const position: Position = structuredClone(c.position as Position | null) ?? {since: c.since.getTime(), chats: {}}
  c.save(position) // c.since moves on with the messages that are stored
  try {
    await feishu.start()
    c.onSend(m => feishu.send(m))
    do c.status('on', await feishu.poll(position))
    while (await c.sleep(EVERY))
  } catch (e) {
    throw e instanceof APIError && DENIED.has(e.code) ? new Denied(e.message) : e
  }
})
