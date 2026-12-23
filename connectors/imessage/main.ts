import {Database} from 'bun:sqlite'
import {closeSync, openSync} from 'node:fs'
import {join} from 'node:path'
import {connector, Denied, Unsure, usable, type ChatMessage} from 'work-agent/connector'

interface Row {
  row: number; guid: string; text: string | null; body: Uint8Array | null; subject: string | null; ms: number; self: number; handle: string | null
  app: string | null; account: string | null
  called: string | null; thread: string | null; files: number; chat: string | null; name: string | null; style: number | null; people: string | null
}
interface FileRow { mime: string | null; name: string | null; path: string | null; size: number; sticker: number }

const EVERY = 3000
const MANY = 200
/** iCloud may bring in messages that are much older than what is there. */
const OLD = 30 * 86_400_000
/** Messages writes a message and the chat that it belongs to one after the other. */
const SETTLED = 60_000

// date is in ns since 2001. Numbers from 1000 on in associated_message_type are reactions to other messages, and
// item_type other than 0 says that somebody joined, left or renamed a group.
const NEW = `SELECT m.ROWID AS row, m.guid, m.text, m.attributedBody AS body, m.subject, m.date / 1000000 + 978307200000 AS ms,
    m.is_from_me AS self, h.id AS handle, m.balloon_bundle_id AS app,
    m.account, m.destination_caller_id AS called, m.thread_originator_guid AS thread, m.cache_has_attachments AS files,
    c.chat_identifier AS chat, c.display_name AS name, c.style,
    (SELECT group_concat(p.id, '、') FROM chat_handle_join j JOIN handle p ON p.ROWID = j.handle_id WHERE j.chat_id = c.ROWID) AS people
  FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
    LEFT JOIN chat c ON c.ROWID = (SELECT chat_id FROM chat_message_join WHERE message_id = m.ROWID LIMIT 1)
  WHERE m.ROWID > ? AND ms >= ? AND coalesce(m.item_type, 0) = 0 AND coalesce(m.associated_message_type, 0) < 1000
  ORDER BY m.ROWID LIMIT ${MANY}`
const FILE = `SELECT a.mime_type AS mime, a.transfer_name AS name, a.filename AS path, a.total_bytes AS size, a.is_sticker AS sticker
  FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id
  WHERE j.message_id = ? AND coalesce(a.hide_attachment, 0) = 0 AND coalesce(a.transfer_name, '') NOT LIKE '%.pluginPayloadAttachment'
  ORDER BY a.ROWID LIMIT 1`
/** What Messages calls the chat of a message. A person may have one for iMessage and one for SMS. */
const CHAT = `SELECT c.guid FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
  WHERE m.guid = ? AND c.chat_identifier = ?`
const SEND = `on run argv
  tell application "Messages" to send (item 2 of argv) to chat id (item 1 of argv)
end run`
/** Less than the workstation waits, in ms. macOS may be asking the user for a permission meanwhile. */
const PATIENCE = 45_000

/** Has Messages send text to the chat that it calls guid. */
async function send(guid: string, text: string): Promise<void> {
  const p = Bun.spawn(['osascript', '-e', SEND, guid, text], {stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: PATIENCE})
  const [why, code] = await Promise.all([p.stderr.text(), p.exited])
  if (p.signalCode) throw new Unsure('“信息”没有回音')
  if (why.includes('-1743')) throw new Error('没有权限控制“信息”。打开 系统设置 → 隐私与安全性 → 自动化，在启动工作台的终端下面打开“信息”。')
  if (code !== 0) throw new Error(`“信息”没有发: ${why.trim()}`)
}

/**
 * The text in an NSAttributedString as NSArchiver writes it, and what follows it, which are the attributes. The text is
 * the first string: its class, '+' for its type, its length in one byte or after 0x81 in two or after 0x82 in four.
 */
function unarchive(blob: Uint8Array): {text: string; rest: string} {
  const b = Buffer.from(blob)
  const plus = b.indexOf('\x84\x01+', b.indexOf('NSString'), 'latin1')
  if (plus < 0) return {text: '', rest: ''}
  let at = plus + 3
  let size = b[at++] ?? 0
  if (size === 0x81 && at + 2 <= b.length) { size = b.readUInt16LE(at); at += 2 }
  else if (size === 0x82 && at + 4 <= b.length) { size = b.readUInt32LE(at); at += 4 }
  return {text: b.toString('utf8', at, at + size), rest: b.toString('latin1', at + size)}
}

/** A mention has the address of who is meant as the value of an attribute, a string after its length. */
const mentions = (rest: string, mine: Iterable<string>): boolean =>
  rest.includes('__kIMMentionConfirmedMention') && [...mine].some(a => rest.includes(String.fromCharCode(a.length) + a))

function fileOf(f: FileRow): NonNullable<ChatMessage['file']> {
  const type = f.mime?.split('/')[0]
  const kind = f.sticker ? 'sticker' : type === 'image' ? 'photo' : type === 'video' || type === 'audio' ? type : 'document'
  return {kind, ...(f.name ? {name: f.name} : {}), ...(f.size > 0 ? {size: f.size} : {}),
    ...(f.path ? {get: () => Bun.file(f.path!.replace(/^~(?=\/)/, process.env.HOME!)).bytes()} : {})}
}

function open(): Database {
  if (process.platform !== 'darwin') throw new Denied('iMessage 只能在 Mac 上用。')
  const path = join(process.env.HOME!, 'Library', 'Messages', 'chat.db')
  try {
    closeSync(openSync(path, 'r')) // tells why, which SQLite does not
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') throw new Denied('这台 Mac 上还没有“信息”的数据库。先打开“信息”，登录你的 Apple 账户。')
    throw new Denied('没有权限读“信息”的数据库。打开 系统设置 → 隐私与安全性 → 完全磁盘访问权限，加上启动工作台的终端，然后退出终端重新打开，再启动工作台。')
  }
  const db = new Database(path, {readonly: true})
  db.run('PRAGMA busy_timeout = 5000')
  return db
}

await connector(async c => {
  using db = open()
  const fresh = db.query<Row, [number, number]>(NEW)
  const file = db.query<FileRow, [number]>(FILE)
  const chatOf = db.query<{guid: string}, [string, string]>(CHAT)
  const newest = db.query<{n: number | null}, []>('SELECT max(ROWID) AS n FROM message')
  const top = newest.get()?.n ?? 0
  const known = c.position as number | null
  let last = known !== null && known <= top ? known : 0 // a new database counts from the beginning
  const from = last > 0 ? Date.now() - OLD : c.since.getTime()
  /** The addresses at which the user is reached. */
  const mine = new Set<string>()

  const message = (r: Row): ChatMessage | undefined => {
    const chat = r.chat ?? r.handle
    if (!chat) return undefined
    for (const a of [r.called, r.account?.replace(/^[a-z]:/i, '')]) if (a) mine.add(a)
    const {text, rest} = r.body ? unarchive(r.body) : {text: '', rest: ''}
    const f = r.files ? file.get(r.row) : null
    const said = (r.text || text).replaceAll('\ufffc', '').trim() // stands where a file is
    const direct = r.style !== 43
    return {
      id: r.guid, chat: {id: chat, name: r.name || (direct ? chat : r.people || chat), direct},
      sender: r.self ? {id: 'me', name: '我'} : {id: r.handle ?? chat, name: r.handle ?? chat},
      text: [r.subject, said].filter(Boolean).join('\n') || (!f && r.app ? '（“信息”里小程序的内容，要在“信息”里看）' : ''), time: new Date(r.ms), self: r.self === 1,
      mention: mentions(rest, mine), ...(r.thread ? {thread: r.thread} : {}), ...(f ? {file: fileOf(f)} : {}),
    }
  }

  /** The id of what was sent after the message before. Messages does not tell it, but writes it down. */
  const sentAs = async (before: number, chat: string, text: string): Promise<string> => {
    for (let i = 0; i < 20; i++) {
      const found = fresh.all(before, 0).map(message).find(m => m?.self && m.chat.id === chat && m.text === text.trim())
      if (found) return found.id
      if (!await c.sleep(250)) break
    }
    return ''
  }
  c.onSend(async m => {
    const guid = chatOf.get(m.reply, m.chat)?.guid
    if (!guid) throw new Error('在“信息”里找不到这个聊天')
    const before = newest.get()?.n ?? 0
    await send(guid, m.text)
    return sentAs(before, m.chat, m.text).catch(() => '') // it is sent, whatever happens now
  })

  do {
    let unsettled = false
    for (let rows: Row[]; (rows = fresh.all(last, from)).length > 0; ) {
      const whole = rows.findIndex(r => r.chat === null && Date.now() - r.ms < SETTLED)
      for (const r of whole < 0 ? rows : rows.slice(0, whole)) {
        const m = await usable(() => message(r))
        if (m) await c.message(m)
        c.save(last = r.row)
      }
      unsettled = whole >= 0
      if (unsettled || rows.length < MANY) break
    }
    if (last === 0 && top > 0 && !unsettled) c.save(last = top)
    c.status('on')
  } while (await c.sleep(EVERY))
})
