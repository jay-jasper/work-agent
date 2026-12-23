import {ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject} from 'imapflow'
import {connector, Denied, reason, type ChatMessage} from 'work-agent/connector'

/** UIDs count only as long as the mailbox has the same UIDVALIDITY. */
interface Position { validity: string; uid: number }

/** Not every server says at once that there is a new mail. */
const EVERY = 5 * 60_000
const LONGEST = 2000
/** Of the text of a mail, before it is shortened. HTML is mostly not text. */
const [PLAIN, HTML] = [64 << 10, 512 << 10]
const WANTED = ['list-id', 'list-unsubscribe', 'precedence', 'auto-submitted', 'references']
const BULK = /^(?:list-(?:id|unsubscribe):|precedence:\s*(?:bulk|list|junk)|auto-submitted:\s*(?!no\b))/im

/** The parts of a mail that hold no others. Pictures that belong to the HTML are left out. */
function parts(s: MessageStructureObject | undefined): MessageStructureObject[] {
  if (!s) return []
  if (!s.childNodes) return [s]
  return (s.type === 'multipart/related' ? s.childNodes.slice(0, 1) : s.childNodes).flatMap(parts)
}
const nameOf = (p: MessageStructureObject): string => p.dispositionParameters?.filename ?? p.parameters?.name ?? ''
const isFile = (p: MessageStructureObject): boolean => p.disposition === 'attachment' || nameOf(p) !== ''

function plain(html: string): string {
  const text = new HTMLRewriter()
    .on('head, style, script', {element: e => { e.remove() }})
    .on('blockquote', {element: e => { e.replace('\n>\n') }})
    .on('br, p, div, tr, li, h1, h2, h3, h4', {element: e => { e.before('\n') }})
    .on('td', {element: e => { e.before(' ') }})
    .onDocument({comments: o => { o.remove() }})
    .transform(html.replace(/[\r\n\t ]+/g, ' '))
  const signs: Record<string, string> = {nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', zwnj: '', copy: '©', middot: '·', hellip: '…',
    mdash: '—', ndash: '–'}
  return text.replace(/<[^<>]*>/g, '').replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (all, n?: string, x?: string, name?: string) => {
    if (name) return signs[name.toLowerCase()] ?? all
    const code = n ? Number(n) : parseInt(x!, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : all
  })
}

/** Without what the mail answers to. */
const own = (text: string): string => text.replaceAll('\r', '')
  .split(/^[ >]*-{3,}\s*(?:Original Message|原始邮件|回复的原邮件)\s*-{3,}/im, 1)[0]!
  .replace(/(?:^(?:(?:On|在) .{0,200}\n)?.{0,200}(?:wrote|写道) ?[:：]\s*\n)?(?:^>.*(?:\n|$))+/gm, '')
  .replace(/[\u00ad\u034f\u200b\u200c\u200e\u200f\ufeff]/g, '').replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*\n/g, '\n\n').trim()

await connector(async c => {
  const {settings} = c
  const host = settings.server!
  const port = Number(settings.port || 993)
  const user = settings.user!.toLowerCase()
  // A bridge on this computer has a certificate of its own, and what it gets does not leave the computer.
  const local = host === '127.0.0.1' || host === 'localhost'
  const client = new ImapFlow({
    host, port, secure: port === 993, auth: {user: settings.user!, pass: c.secrets.password!}, logger: false, clientInfo: {name: 'work-agent'},
    ...(local ? {tls: {rejectUnauthorized: false}} : port === 993 ? {} : {doSTARTTLS: true}),
  })
  const over = Promise.withResolvers<never>()
  over.promise.catch(() => {})
  let wake = () => {}
  client.on('error', e => { over.reject(e) })
  client.on('close', () => { over.reject(new Error(`${host} 断开了`)) })
  client.on('exists', () => { wake() })
  c.signal.addEventListener('abort', () => { client.close() }, {once: true})

  /** An address of the user, also with a tag as in me+shop@example.com. */
  const mine = (a?: MessageAddressObject): boolean => {
    const address = (a?.address ?? '').toLowerCase().replace(/\+[^@]*(?=@)/, '')
    return address !== '' && (address === user || (!user.includes('@') && address.startsWith(`${user}@`)))
  }

  const bodyOf = async (uid: number, all: MessageStructureObject[]): Promise<string> => {
    const text = all.find(p => p.type === 'text/plain' && !isFile(p)) ?? all.find(p => p.type === 'text/html' && !isFile(p))
    if (!text) return ''
    const html = text.type === 'text/html'
    const {content} = await client.download(String(uid), text.part ?? '1', {uid: true, maxBytes: html ? HTML : PLAIN})
    const got = content ? await new Response(content as never).text() : ''
    return own(html ? plain(got) : got)
  }

  const fileOf = async (uid: number, file: MessageStructureObject): Promise<Uint8Array> => {
    const {content} = await client.download(String(uid), file.part ?? '1', {uid: true})
    return content ? new Response(content as never).bytes() : new Uint8Array()
  }

  const message = async (m: FetchMessageObject, validity: string): Promise<ChatMessage> => {
    const {from: [from] = [], to = [], cc = [], subject = '', messageId = '', date} = m.envelope ?? {}
    const self = mine(from)
    const all = parts(m.bodyStructure)
    const file = all.find(isFile)
    const head = m.headers?.toString('latin1').replace(/\r?\n[ \t]+/g, ' ') ?? ''
    const thread = /^references:\s*(<[^>]{1,900}>)/im.exec(head)?.[1]
    const other = (self ? [...to, ...cc].find(a => !mine(a)) : undefined) ?? from // a mail that the user wrote belongs to whom it is for
    const kind = file?.type.split('/')[0]
    const text = `${subject || '（没有主题）'}\n${await bodyOf(m.uid, all)}`.trim()
    return {
      id: messageId !== '' && messageId.length < 900 ? messageId : `${validity}-${m.uid}`,
      chat: {id: (other?.address || '未知').toLowerCase(), name: other?.name || other?.address || '未知'},
      sender: {id: (from?.address ?? '').toLowerCase(), name: from?.name || from?.address || '未知'},
      text: text.length > LONGEST ? `${text.slice(0, LONGEST)}……` : text, time: new Date(m.internalDate ?? date ?? Date.now()), self,
      mention: to.some(mine) && !BULK.test(head), ...(thread ? {thread} : {}),
      ...(file ? {file: {kind: kind === 'image' ? 'photo' : kind === 'video' || kind === 'audio' ? kind : 'document', name: nameOf(file),
        ...(file.size ? {size: file.size} : {}), get: () => fileOf(m.uid, file)}} : {}),
    }
  }

  const work = async (): Promise<void> => {
    await client.connect()
    const box = await client.mailboxOpen(settings.folder || 'INBOX', {readOnly: true})
    const validity = String(box.uidValidity)
    const known = c.position as Position | null
    let last = known?.validity === validity ? known.uid : 0
    const give = async (range: number[] | string, since?: Date): Promise<void> => {
      const heads = await client.fetchAll(range, {uid: true, internalDate: true}, {uid: true})
      // n:* names the last mail even if it is older than n
      for (const {uid, internalDate} of heads.filter(h => h.uid > last).sort((a, b) => a.uid - b.uid)) {
        if (since && internalDate && new Date(internalDate) < since) continue
        const m = await client.fetchOne(String(uid), {uid: true, envelope: true, bodyStructure: true, internalDate: true, headers: WANTED},
          {uid: true})
        if (m) await c.message(await message(m, validity))
        c.save({validity, uid: last = uid} satisfies Position)
      }
    }
    if (last === 0) {
      const found = await client.search({since: c.since}, {uid: true}) // knows only days
      if (found && found.length > 0) await give(found, c.since)
      c.save({validity, uid: last = Math.max(last, box.uidNext - 1)} satisfies Position)
    }
    for (;;) {
      const woken = new Promise<void>(done => { wake = done })
      await give(`${last + 1}:*`)
      c.status('on')
      await Promise.race([woken, c.sleep(EVERY)])
      if (c.signal.aborted) return
    }
  }

  try {
    await Promise.race([work(), over.promise])
  } catch (e) {
    if (c.signal.aborted) return
    const {authenticationFailed, mailboxMissing, responseText} = e as {
      authenticationFailed?: boolean; mailboxMissing?: boolean; responseText?: string
    }
    if (authenticationFailed) throw new Denied(`${host} 不认这个地址和密码。Gmail 要填应用专用密码，QQ 和 163 要填授权码，并且要先在网页版打开 IMAP。`)
    if (mailboxMissing) throw new Denied(`邮箱里没有文件夹 ${settings.folder}`)
    throw new Error(`${host}: ${responseText || reason(e)}`)
  } finally {
    client.close()
  }
})
