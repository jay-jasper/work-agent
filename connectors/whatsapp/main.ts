import {
  downloadMediaMessage, makeCacheableSignalKeyStore, makeWASocket, useSqliteAuthState, WAMessageStatus, type Contact, type WAMessage,
} from 'baileys'
import {appendFileSync, existsSync, readFileSync, rmSync, truncateSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {connector, usable, type Context} from 'work-agent/connector'
import {ended, ignored, messageOf, Names} from './messages.ts'

process.umask(0o077) // data holds the keys of the account
const LARGEST = 50 << 20
/** How long WhatsApp may take to refuse a message, in ms. It does not tell that it takes one. */
const REFUSAL = 2000
type Logger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>
const quiet: Logger = {level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {}}

function parse<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined // the end of the file may be missing after a crash
  }
}

/** Does not rely on the size in the message, which the sender can make up. */
async function fileOf(m: WAMessage): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of await downloadMediaMessage(m, 'stream', {}) as AsyncIterable<Uint8Array>) {
    size += part.length
    if (size > LARGEST) throw new Error('文件太大')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

/** One connection. Resolves if there has to be another one at once. */
async function connect(c: Context): Promise<void> {
  const [login, contacts, file] = ['login.db', 'contacts.json', 'waiting.jsonl'].map(f => join(c.data, f)) as [string, string, string]
  const names = new Names(existsSync(contacts) ? parse(readFileSync(contacts, 'utf8')) : undefined)
  // Baileys tells WhatsApp that a message has arrived before it hands it over, so it is kept here until it is stored.
  const kept = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
  const {state, saveCreds, close} = await useSqliteAuthState({dbPath: login})
  const sock = makeWASocket({
    auth: {creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet)}, logger: quiet, browser: ['work-agent', 'Chrome', '1.0'],
    markOnlineOnConnect: false, syncFullHistory: false, shouldIgnoreJid: ignored,
    emitOwnEvents: false, // the workstation knows what it has sent, and only if it was not refused
  })
  const over = Promise.withResolvers<void>()
  over.promise.catch(() => {})
  let forget = false
  let scanning = false

  const groups = new Map<string, Promise<string>>()
  const group = (jid: string): Promise<string> => {
    let known = groups.get(jid)
    if (!known) groups.set(jid, known = sock.groupMetadata(jid).then(g => g.subject || jid, () => jid))
    return known
  }
  let queue = Promise.resolve()
  let waiting = 0
  const give = (line: string): void => {
    waiting++
    queue = queue.then(async () => {
      const m = parse<WAMessage>(line)
      const {user} = sock
      const given = m && await usable(() => messageOf(m, [user?.id, user?.lid].filter(j => j !== undefined), names, group, () => fileOf(m)))
      if (given) await c.message(given)
      if (--waiting === 0 && kept.length === 0 && existsSync(file)) truncateSync(file)
    })
    queue.catch(over.reject) // the rest stays in the file for the next time
  }
  const take = (m: WAMessage): void => {
    if (!m.message && !m.key.isViewOnce) return // not decrypted yet, or somebody joined or left
    const line = JSON.stringify({key: {...m.key, participant: m.key.participant || m.participant}, message: m.message,
      messageTimestamp: Number(m.messageTimestamp), pushName: m.pushName})
    appendFileSync(file, `${line}\n`)
    give(line)
  }
  const learn = (all: Partial<Contact>[]): void => {
    if (names.learn(all)) writeFileSync(contacts, JSON.stringify(names.known))
  }

  sock.ev.on('creds.update', () => { saveCreds().catch(over.reject) })
  sock.ev.on('contacts.upsert', learn)
  sock.ev.on('contacts.update', learn)
  sock.ev.on('messaging-history.set', h => {
    learn(h.contacts)
    const since = c.since.getTime() / 1000
    for (const m of h.messages.filter(x => Number(x.messageTimestamp) >= since)
      .sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp))) take(m)
  })
  sock.ev.on('messages.upsert', ({messages}) => { for (const m of messages) take(m) })
  const refused = new Map<string, string>()
  sock.ev.on('messages.update', all => {
    for (const {key, update} of all) {
      if (key.id && update.status === WAMessageStatus.ERROR) refused.set(key.id, update.messageStubParameters?.join(' ') ?? '')
    }
  })
  sock.ev.on('connection.update', u => {
    if (u.qr) {
      scanning = true
      c.status('login', '用手机上的 WhatsApp 扫码')
      c.show('qr', u.qr, '手机 WhatsApp：设置 → 已关联的设备 → 关联设备')
    }
    if (u.connection === 'open') {
      c.onSend(async m => {
        const sent = await sock.sendMessage(m.chat, {text: m.text, linkPreview: null}) // a preview would open the page from here
        const id = sent?.key.id ?? ''
        await c.sleep(REFUSAL)
        if (refused.has(id)) throw new Error(`WhatsApp 不让发（${refused.get(id)}），账号可能被限制了，看看手机上怎么说`)
        return id
      })
      c.show()
      c.status('on')
      for (const line of kept.splice(0)) give(line)
    }
    if (u.connection === 'close') {
      const e = u.lastDisconnect?.error as (Error & {output?: {statusCode?: number}}) | undefined
      const code = e?.output?.statusCode
      const end = ended(code, e?.message ?? '')
      forget = !!end.forget
      if (end.again || (scanning && code === 408)) over.resolve() // 408: nobody scanned the code
      else over.reject(end.error)
    }
  })
  const stop = () => { over.resolve() }
  c.signal.addEventListener('abort', stop, {once: true})
  if (c.signal.aborted) stop()
  try {
    await over.promise
  } finally {
    c.signal.removeEventListener('abort', stop)
    await sock.end(undefined)
    close()
    if (forget) for (const end of ['', '-wal', '-shm', '-journal']) rmSync(login + end, {force: true})
  }
}

await connector(async c => {
  while (!c.signal.aborted) await connect(c)
})
