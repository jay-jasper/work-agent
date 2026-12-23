import {connector, Denied, download, HTTPError, json, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

interface SMS {
  sid: string; from: string | null; body: string | null; direction: string; status: string; date_sent: string | null; num_media: string | null
}

const HOST = 'https://api.twilio.com'
const EVERY = 30_000
/** Twilio may list a message only some time after the time that it gives it. */
const LATE = 10 * 60_000

const login = (c: Context) => ({authorization: `Basic ${Buffer.from(`${c.settings.key}:${c.secrets.secret}`).toString('base64')}`})

async function ask<T>(c: Context, path: string, body?: URLSearchParams): Promise<T> {
  return json<T>(HOST + path, {headers: login(c), signal: c.signal, ...(body ? {method: 'POST', body} : {})})
}

/** What is new, the oldest first. */
async function list(c: Context, from: Date): Promise<SMS[]> {
  const all: SMS[] = []
  try {
    let next: string | null = `/2010-04-01/Accounts/${c.settings.account}/Messages.json?PageSize=1000&DateSent%3E=${from.toISOString()}`
    while (next) {
      const page: {messages: SMS[]; next_page_uri: string | null} = await ask(c, next)
      all.push(...page.messages)
      next = page.next_page_uri
    }
  } catch (e) {
    if (e instanceof Denied || (e instanceof HTTPError && e.status === 404)) {
      throw new Denied('Twilio 不认这个登录。检查 Account SID、API key SID 和 Secret 是不是同一个账号的，key 有没有读短信的权限。')
    }
    throw e
  }
  return all.filter(m => m.direction === 'inbound' && m.status !== 'receiving' && m.date_sent && new Date(m.date_sent) >= from).reverse()
}

/** Only the list of the files says what they are. */
async function fileOf(c: Context, sid: string): Promise<ChatMessage['file']> {
  const path = `/2010-04-01/Accounts/${c.settings.account}/Messages/${sid}/Media`
  const {media_list: [first]} = await ask<{media_list: {content_type?: string; sid?: string}[]}>(c, `${path}.json`)
    .catch(() => ({media_list: [] as {content_type?: string; sid?: string}[]})) // the text is worth more than the kind of the file
  const type = first?.content_type?.split('/')[0]
  return {
    kind: type === 'image' ? 'photo' : type === 'video' || type === 'audio' ? type : 'document',
    ...(first?.sid ? {get: () => download(`${HOST}${path}/${first.sid}`, {headers: login(c), signal: c.signal})} : {}),
  }
}

/** Answers from the number that the message was sent to. */
async function send(c: Context, m: Outgoing): Promise<string> {
  const path = `/2010-04-01/Accounts/${c.settings.account}/Messages`
  try {
    const {to} = await ask<{to: string}>(c, `${path}/${m.reply}.json`)
    return (await ask<{sid: string}>(c, `${path}.json`, new URLSearchParams({To: m.chat, From: to, Body: m.text}))).sid
  } catch (e) {
    if (e instanceof Denied) throw new Error('这个 API key 不能发短信，要有 messages 的 read 和 create 权限')
    if (e instanceof HTTPError) throw new Error(`${e.message}: ${/"message":\s*"([^"]*)"/.exec(e.body)?.[1] ?? ''}`)
    throw e
  }
}

await connector(async c => {
  if (!/^AC[0-9a-f]{32}$/i.test(c.settings.account!)) throw new Denied('Account SID 要以 AC 开头，后面是 32 位字母和数字。')
  c.onSend(m => send(c, m))
  const given = new Set<string>()
  let last = c.position ? new Date(c.position as string) : c.since
  do {
    for (const m of await list(c, new Date(last.getTime() - (c.position ? LATE : 0)))) {
      if (given.has(m.sid)) continue
      const from = m.from || '未知号码'
      await c.message({
        id: m.sid, chat: {id: from, name: from, direct: true}, sender: {id: from, name: from}, text: m.body ?? '', time: new Date(m.date_sent!),
        ...(Number(m.num_media) > 0 ? {file: await fileOf(c, m.sid)} : {}),
      })
      given.add(m.sid)
      last = new Date(Math.max(last.getTime(), Date.parse(m.date_sent!)))
      c.save(last.toISOString())
    }
    c.status('on')
  } while (await c.sleep(EVERY))
})
