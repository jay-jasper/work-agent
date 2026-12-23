import {connector, Denied, download, json, socket, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface Channel { id: string; name?: string; is_im?: boolean; user?: string }
interface SlackMessage {
  ts?: string; thread_ts?: string; user?: string; username?: string; bot_id?: string; text?: string; subtype?: string; channel?: string
  files?: {name?: string; mimetype?: string; size?: number; url_private_download?: string}[]
}
/** The newest message of each channel, and from when a channel is read that is not there. */
type Position = {since: string; seen: Record<string, string>}

const EVERY = 60_000
/** Before the last look, in case the clocks differ. */
const MARGIN = 300_000
/** What says that somebody did something, not what they said. */
const SILENT = new Set(['channel_join', 'channel_leave', 'group_join', 'group_leave', 'message_changed', 'message_deleted', 'message_replied'])
const kindOf = (type = ''): 'photo' | 'video' | 'audio' | 'document' =>
  type.startsWith('image/') ? 'photo' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'document'

/** 1729570000.100000 as a time and back. */
const timeOf = (ts: string): Date => new Date(Math.floor(Number(ts) * 1000))
const tsOf = (d: Date): string => (d.getTime() / 1000).toFixed(6)

class Slack {
  me = ''
  readonly #names = new Map<string, Promise<string>>()
  readonly #channels = new Map<string, Channel>()

  constructor(readonly c: Context) {}

  async call<T>(method: string, args: Record<string, string> = {}, token = this.c.secrets.token!): Promise<T> {
    const r = await json<{ok: boolean; error?: string} & T>(`https://slack.com/api/${method}`, {
      method: 'POST', body: new URLSearchParams(args), headers: {authorization: `Bearer ${token}`}, signal: this.c.signal,
    })
    if (r.ok) return r
    const why = `Slack ${method} 出错: ${r.error}`
    if (/^(?:invalid_auth|not_authed|account_inactive|token_revoked|token_expired|missing_scope|not_allowed_token_type)$/.test(r.error ?? '')) throw new Denied(why)
    throw new Error(why)
  }

  name(user: string): Promise<string> {
    let known = this.#names.get(user)
    if (!known) {
      const ask = async () => {
        const {user: u} = await this.call<{user: {name?: string; real_name?: string}}>('users.info', {user})
        return u.real_name || u.name || user
      }
      this.#names.set(user, known = ask().catch(() => user))
    }
    return known
  }

  async channels(): Promise<Channel[]> {
    const all: Channel[] = []
    for (let cursor = ''; ; ) {
      const r = await this.call<{channels: Channel[]; response_metadata?: {next_cursor?: string}}>('users.conversations', {
        types: 'public_channel,private_channel,mpim,im', exclude_archived: 'true', limit: '200', ...(cursor ? {cursor} : {}),
      })
      all.push(...r.channels)
      cursor = r.response_metadata?.next_cursor ?? ''
      if (cursor === '') break
    }
    for (const ch of all) this.#channels.set(ch.id, ch)
    return all
  }

  /** Slack writes <@U1>, <#C1|name> and <https://…|label>, and escapes the rest. */
  async readable(text: string): Promise<string> {
    const names = new Map(await Promise.all([...new Set([...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map(m => m[1]!))].map(async u => [u, await this.name(u)] as const)))
    return text.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, u: string) => `@${names.get(u)}`).replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
      .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/g, '@$1').replace(/<((?:https?|mailto):[^|>]+)\|([^>]*)>/g, (_, url: string, label: string) => (url.endsWith(label) ? label : `${label} ${url}`))
      .replace(/<((?:https?|mailto):[^>]+)>/g, '$1').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  }

  async message(ch: Channel, m: SlackMessage): Promise<ChatMessage | undefined> {
    if (!m.ts || SILENT.has(m.subtype ?? '')) return undefined
    const {text = '', user = ''} = m
    const sender = user ? await this.name(user) : m.username || '机器人'
    const f = m.files?.[0]
    return {
      id: m.ts, chat: {id: ch.id, name: ch.is_im ? await this.name(ch.user ?? '') : ch.name ?? ch.id, direct: !!ch.is_im && !m.bot_id && ch.user !== this.me},
      sender: {id: user || m.bot_id || '', name: sender}, text: await this.readable(text), time: timeOf(m.ts), self: user !== '' && user === this.me,
      mention: text.includes(`<@${this.me}`), ...(m.thread_ts ? {thread: m.thread_ts} : {}),
      ...(f ? {file: {kind: kindOf(f.mimetype), ...(f.name ? {name: f.name} : {}), ...(f.size ? {size: f.size} : {}), ...(f.url_private_download ? {get: () => this.file(f.url_private_download!)} : {})}} : {}),
    }
  }

  /** Slack answers with a page to log in when the token may not read files. */
  async file(url: string): Promise<Uint8Array> {
    if (!/(?:^|\.)slack\.com$/.test(new URL(url).hostname)) throw new Error('文件不在 Slack 上')
    const data = await download(url, {headers: {authorization: `Bearer ${this.c.secrets.token}`}, signal: this.c.signal})
    if (/^\s*<!doctype html/i.test(new TextDecoder().decode(data.subarray(0, 100)))) throw new Error('token 没有 files:read 权限')
    return data
  }

  async send({chat, thread, text}: Outgoing): Promise<string> {
    const plain = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    return (await this.call<{ts: string}>('chat.postMessage', {channel: chat, text: plain, ...(thread ? {thread_ts: thread} : {})})).ts
  }

  /** Reads what is new in all channels. */
  async poll(position: Position): Promise<void> {
    const began = Date.now()
    const channels = await this.channels()
    const problems: string[] = []
    for (const ch of channels) {
      const oldest = position.seen[ch.id] ?? position.since
      const found: SlackMessage[] = []
      try {
        for (let cursor = ''; ; ) {
          const r = await this.call<{messages: SlackMessage[]; response_metadata?: {next_cursor?: string}}>('conversations.history',
            {channel: ch.id, oldest, limit: '200', ...(cursor ? {cursor} : {})})
          found.push(...r.messages)
          cursor = r.response_metadata?.next_cursor ?? ''
          if (cursor === '') break
        }
      } catch (e) {
        if (this.c.signal.aborted || e instanceof Denied) throw e
        problems.push(`${ch.name ?? ch.id}: ${(e as Error).message}`) // the others can still be read
        position.seen[ch.id] = oldest
        continue
      }
      for (const m of found.reverse()) {
        const given = await usable(() => this.message(ch, m))
        if (given) await this.c.message(given)
      }
      position.seen[ch.id] = found.at(-1)?.ts ?? oldest
      if (found.length > 0) this.c.save(position)
    }
    if (problems.length === channels.length && problems.length > 0) throw new Error(problems[0])
    for (const p of problems) console.error(p)
    position.since = tsOf(new Date(began - MARGIN))
    this.c.save(position)
  }

  /** Gets messages as they are written. Slack closes a connection after some hours. */
  async live(position: Position): Promise<void> {
    const {url} = await this.call<{url: string}>('apps.connections.open', {}, this.c.secrets.app_token)
    await socket(url, this.c.signal, async (data, s) => {
      const e = JSON.parse(String(data)) as {type: string; envelope_id?: string; payload?: {event?: SlackMessage & {type: string}}}
      if (e.type === 'hello') {
        await this.poll(position) // what was written while nobody was connected
        this.c.status('on')
      }
      if (e.type === 'disconnect') return s.close()
      const m = e.payload?.event
      if (m?.type === 'message' && m.channel) {
        if (!this.#channels.has(m.channel)) await this.channels()
        const given = await usable(() => this.message(this.#channels.get(m.channel!) ?? {id: m.channel!}, m))
        if (given) await this.c.message(given)
        if (given && !m.thread_ts && m.ts! > (position.seen[m.channel] ?? '')) {
          position.seen[m.channel] = m.ts!
          this.c.save(position)
        }
      }
      if (e.envelope_id) s.send({envelope_id: e.envelope_id}) // only now, so that Slack sends it again if it was not stored
    }, {idle: 120_000})
  }
}

await connector(async c => {
  const slack = new Slack(c)
  slack.me = (await slack.call<{user_id: string}>('auth.test')).user_id
  const position: Position = structuredClone(c.position as Position | null) ?? {since: tsOf(c.since), seen: {}}
  c.save(position) // c.since moves on with the messages that are stored
  c.onSend(m => slack.send(m))
  if (c.secrets.app_token) return slack.live(position)
  do {
    await slack.poll(position)
    c.status('on')
  } while (await c.sleep(EVERY))
})
