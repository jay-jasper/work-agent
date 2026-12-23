import {connector, Denied, download, HTTPError, json, reason, socket, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface User { id: string; username: string; global_name?: string | null }
interface Channel {
  id: string; type: number; name?: string; parent_id?: string | null; last_message_id?: string | null; guild_id?: string; flags?: number
}
interface Said {
  content?: string; attachments?: {url: string; filename: string; size: number; content_type?: string}[]
  embeds?: {title?: string; description?: string}[]; sticker_items?: {name: string}[]
}
interface DiscordMessage extends Said {
  id: string; channel_id: string; guild_id?: string; author: User; member?: {nick?: string | null}; timestamp: string; type: number; mentions?: User[]
  message_snapshots?: {message: Said}[]; poll?: {question: {text?: string}}
}
interface Guild { id: string; name: string; unavailable?: boolean; channels: Channel[]; threads: Channel[]; roles: {id: string; name: string}[] }
interface Frame { op: number; s?: number | null; t?: string; d: unknown }
/** last is the newest message that is stored. dms are the direct chats, which a bot cannot list. */
interface Position { last: string; dms: string[] }

const API = 'https://discord.com/api/v10'
/** Servers, their messages, direct messages, and what the messages say. */
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)
/** Written by somebody, also as a reply or as the answer to a command. All others say what somebody did. */
const WRITTEN = new Set([0, 19, 20, 23])
const [DM, THREADS] = [1, new Set([10, 11, 12])]
/** Channels that can have public threads. */
const PARENTS = new Set([0, 5, 15, 16])
/** A channel that the bot may not see. Only its id and type are true. */
const HIDDEN = 1 << 17
/** Threads leave the list of active ones after an hour without messages at the earliest. */
const HOUR = 3_600_000
const CLOSED: Record<string, string> = {
  4004: '机器人 token 不对，到 Bot 页点 Reset Token 换一个', 4011: '机器人所在的服务器太多了', 4013: 'Discord 不认要接收的事件类型',
  4014: '没有打开 Message Content Intent，到 Discord 开发者网站的 Bot 页打开它并保存',
}

/** An id holds the time when it was made. */
const EPOCH = 1_420_070_400_000
const idAt = (ms: number): string => String(BigInt(Math.max(0, Math.floor(ms) - EPOCH)) << 22n)
const timeOf = (id: string): number => Number(BigInt(id) >> 22n) + EPOCH
const newer = (a: string, b: string): boolean => BigInt(a) > BigInt(b)
const kindOf = (type = '') =>
  (type.startsWith('image/') ? 'photo' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'document')

/** What a new connection needs to go on where the last one broke. open are the servers of which it is not known yet what was missed. */
let session: {id: string; url: string; seq: number; open: Set<string>} | undefined
let me = ''
const channels = new Map<string, Channel>()
const guilds = new Map<string, string>()
const roles = new Map<string, string>()

const get = <T>(c: Context, path: string, body?: object): Promise<T> => json<T>(API + path, {
  headers: {authorization: `Bot ${c.secrets.token}`, 'user-agent': 'DiscordBot (https://example.com, 1.0)'}, signal: c.signal,
  ...(body ? {method: 'POST', body} : {}),
})

/** As Markdown that shows text as it is. */
const literal = (text: string): string =>
  text.replace(/https?:\/\/[!-~]+|[\\*_`|~[<]|(?<=^\s*)(?:[>#]|-(?=#))/gm, m => (m.length > 1 ? m : `\\${m}`))

/** A thread is a channel of its own. Only the author of the message that is answered is told. */
async function send(c: Context, {chat, thread, reply, text}: Outgoing): Promise<string> {
  const content = literal(text)
  if (content.length > 2000) throw new Error('太长了，Discord 一条最多 2000 个字符')
  const m = await get<{id: string}>(c, `/channels/${thread || chat}/messages`, {
    content, allowed_mentions: {parse: [], replied_user: true}, ...(reply ? {message_reference: {message_id: reply, fail_if_not_exists: false}} : {}),
  }).catch((e: unknown) => {
    if (e instanceof Denied) throw new Error('机器人没有权限在这里发，要给它 Send Messages 权限')
    throw e instanceof HTTPError ? new Error(`${e.message} ${/"message":\s*"([^"]*)/.exec(e.body)?.[1] ?? ''}`.trim()) : e
  })
  return m.id
}

async function channel(c: Context, id: string): Promise<Channel> {
  if (!channels.has(id)) channels.set(id, await get<Channel>(c, `/channels/${id}`).catch(() => ({id, type: 0})))
  return channels.get(id)!
}

async function message(c: Context, m: DiscordMessage): Promise<ChatMessage | undefined> {
  if (m.author.id === me || !WRITTEN.has(m.type)) return undefined
  const at = await channel(c, m.channel_id)
  // A thread is part of the channel that it was begun in, and has the id of its first message.
  const home = THREADS.has(at.type) && at.parent_id ? await channel(c, at.parent_id) : at
  const guild = guilds.get(home.guild_id ?? m.guild_id ?? '')
  const said: Said = m.message_snapshots?.[0]?.message ?? m
  const who = new Map(m.mentions?.map(u => [u.id, u.global_name || u.username]))
  let text = said.content || m.poll?.question.text
    || said.embeds?.map(e => [e.title, e.description].filter(Boolean).join('\n')).join('\n') || ''
  for (const [, id] of text.matchAll(/<#(\d+)>/g)) await channel(c, id!)
  text = text.replace(/<@!?(\d+)>/g, (_, id: string) => `@${who.get(id) ?? id}`).replace(/<@&(\d+)>/g, (_, id: string) => `@${roles.get(id) ?? id}`)
    .replace(/<#(\d+)>/g, (_, id: string) => `#${channels.get(id)?.name ?? id}`).replace(/<a?(:\w+:)\d+>/g, '$1').replace(/<(\/[^:>]+):\d+>/g, '$1')
    .replace(/<t:(\d+)(?::\w)?>/g, (_, s: string) => new Date(Number(s) * 1000).toLocaleString('zh-CN'))
  const [f, sticker] = [said.attachments?.[0], said.sticker_items?.[0]]
  return {
    id: m.id, chat: at.type === DM ? {id: at.id, direct: true} : {id: home.id, name: `${guild ? `${guild} ` : ''}#${home.name ?? home.id}`},
    sender: {id: m.author.id, name: m.member?.nick || m.author.global_name || m.author.username},
    text: said === m ? text : `[转发] ${text}`.trim(), time: new Date(m.timestamp),
    mention: !!m.mentions?.some(u => u.id === me), ...(home === at ? {} : {thread: at.id}),
    ...(f ? {file: {kind: kindOf(f.content_type), name: f.filename, size: f.size, get: () => download(f.url, {signal: c.signal})}}
      : sticker ? {file: {kind: 'sticker', name: sticker.name}} : {}),
  }
}

/** Hands over what was written in a channel after a message. */
async function catchUp(c: Context, id: string, after: string): Promise<void> {
  for (let from = after; ; ) {
    let found: DiscordMessage[]
    try {
      found = await get<DiscordMessage[]>(c, `/channels/${id}/messages?limit=100&after=${from}`)
    } catch (e) {
      // The bot may see this channel, but not what was written in it, or it is gone.
      if (e instanceof Denied || (e instanceof HTTPError && e.status === 404)) return
      throw e
    }
    found.sort((a, b) => (newer(a.id, b.id) ? 1 : -1))
    for (const m of found) {
      const given = await usable(() => message(c, m))
      if (given) await c.message(given)
    }
    if (found.length < 100) return
    from = found.at(-1)!.id
  }
}

async function missed(c: Context, g: Guild, after: string): Promise<void> {
  const all = [...g.channels, ...g.threads]
  if (Date.now() - timeOf(after) > HOUR) {
    for (const {id} of g.channels.filter(ch => PARENTS.has(ch.type))) {
      // shortcut: the last 100 public threads of a channel, more only if somebody is away for long from a very busy server.
      const old = await get<{threads: Channel[]}>(c, `/channels/${id}/threads/archived/public?limit=100`).catch((e: unknown) => {
        if (e instanceof Denied) return {threads: []}
        throw e
      })
      all.push(...old.threads)
    }
  }
  for (const ch of all) {
    channels.set(ch.id, {...ch, guild_id: g.id})
    if (ch.last_message_id && newer(ch.last_message_id, after)) await catchUp(c, ch.id, after)
  }
}

await connector(async c => {
  const at: Position = {last: idAt(c.since.getTime()), dms: [], ...(c.position as Position | null)}
  // Messages of two channels can arrive in another order than they were written in.
  const after = idAt(timeOf(at.last) - 60_000)
  const wrong = (e: unknown) => { throw e instanceof Denied ? new Denied(CLOSED[4004]) : e }
  const url = session?.url ?? (await get<{url: string}>(c, '/gateway/bot').catch(wrong)).url
  c.onSend(m => send(c, m))
  let first: Timer | undefined
  let beat: Timer | undefined
  let stuck = false
  let last = at.last
  const save = () => { if (session?.open.size === 0) c.save({...at, last}) }
  try {
    await socket(`${url}?v=10&encoding=json`, c.signal, async (data, s) => {
      const {op, s: seq, t, d} = JSON.parse(String(data)) as Frame
      const pulse = () => s.send({op: 1, d: session?.seq ?? null})
      if (op === 10) {
        const every = (d as {heartbeat_interval: number}).heartbeat_interval
        first = setTimeout(() => { pulse(); beat = setInterval(pulse, every) }, every * Math.random())
        s.send(session ? {op: 6, d: {token: c.secrets.token, session_id: session.id, seq: session.seq}} : {op: 2, d: {
          token: c.secrets.token, intents: INTENTS, properties: {os: process.platform, browser: 'work-agent', device: 'work-agent'},
        }})
      }
      if (op === 1) pulse()
      if (op === 7) throw new Error('Discord 要求重新连接')
      if (op === 9) {
        if (d !== true) session = undefined
        throw new Error('Discord 的会话过期了')
      }
      if (op !== 0 || stuck) return
      stuck = true // until this is stored: what comes behind it would otherwise move the position past it
      switch (t) {
        case 'READY': {
          const r = d as {session_id: string; resume_gateway_url: string; user: User; guilds: {id: string}[]}
          me = r.user.id
          for (const id of at.dms) await catchUp(c, id, after)
          session = {id: r.session_id, url: r.resume_gateway_url, seq: 0, open: new Set(r.guilds.map(g => g.id))}
          if (r.guilds.length === 0) c.status('on')
          break
        }
        case 'RESUMED':
          c.status('on')
          break
        case 'GUILD_CREATE':
        case 'GUILD_DELETE': {
          const g = d as Guild
          if (t === 'GUILD_CREATE' && !g.unavailable) {
            guilds.set(g.id, g.name)
            g.channels = g.channels.filter(ch => !((ch.flags ?? 0) & HIDDEN))
            for (const r of g.roles) roles.set(r.id, r.name)
            await missed(c, g, after)
            for (const {last_message_id: id} of [...g.channels, ...g.threads]) if (id && newer(id, last)) last = id
          }
          const waited = session?.open.delete(g.id)
          save()
          if (waited && session?.open.size === 0) c.status('on')
          break
        }
        case 'CHANNEL_CREATE':
        case 'CHANNEL_UPDATE':
        case 'THREAD_CREATE':
        case 'THREAD_UPDATE':
          channels.set((d as Channel).id, d as Channel)
          break
        case 'MESSAGE_CREATE': {
          const m = d as DiscordMessage
          if (!m.guild_id && !at.dms.includes(m.channel_id)) {
            at.dms.push(m.channel_id)
            channels.set(m.channel_id, {id: m.channel_id, type: DM})
          }
          const given = await usable(() => message(c, m))
          if (given) await c.message(given)
          if (newer(m.id, last)) last = m.id
          save()
        }
      }
      if (session && seq) session.seq = seq // only now, so that Discord sends it again after a break if it was not stored
      stuck = false
    }, {idle: 120_000})
  } catch (e) {
    const code = /（(4\d{3})/.exec(reason(e))?.[1] ?? ''
    if (CLOSED[code]) throw new Denied(CLOSED[code])
    if (/^400[3579]$/.test(code)) session = undefined
    throw e
  } finally {
    clearTimeout(first)
    clearInterval(beat)
  }
})
