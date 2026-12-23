import {Database} from 'bun:sqlite'
import {expect, test} from 'bun:test'
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tempDir} from '../flow/git.ts'
import {brief, run, type Given} from './bench.ts'

const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000
const at = (min: number) => new Date(start + min * 60_000).toISOString()
const mac = process.platform === 'darwin'

// Written by NSArchiver on macOS 27 with the attributes that Messages uses.
const BODY = 'BAtzdHJlYW10eXBlZIHoA4QBQISEhBJOU0F0dHJpYnV0ZWRTdHJpbmcAhIQITlNPYmplY3QAhZKEhIQITlNTdHJpbmcBlIQBKxXku4rlpKnkuIvljYjlvIDkvJrlkJeGhA'
  + 'JpSQEHkoSEhAxOU0RpY3Rpb25hcnkAlIQBaQGShJaWHV9fa0lNTWVzc2FnZVBhcnRBdHRyaWJ1dGVOYW1lhpKEhIQITlNOdW1iZXIAhIQHTlNWYWx1ZQCUhAEqhJmZAIaG'
  + 'hg=='
const MENTION = 'BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibG'
  + 'VTdHJpbmcBhIQITlNTdHJpbmcBlYQBKw9NZSDnnIvkuIvov5nkuKqGhAJpSQECkoSEhAxOU0RpY3Rpb25hcnkAlYQBaQKShJiYHF9fa0lNTWVudGlvbkNvbmZpcm1lZE1l'
  + 'bnRpb26GkoSYmAwrMTU1NTAwMDAwMDGGkoSYmB1fX2tJTU1lc3NhZ2VQYXJ0QXR0cmlidXRlTmFtZYaShISECE5TTnVtYmVyAISEB05TVmFsdWUAlYQBKoSbmwCGhpkCBZ'
  + 'KEmpsBkp2SnoaG'
const blob = (s: string) => Buffer.from(s, 'base64')
/** The length of a text of more than 127 bytes takes two bytes after 0x81. */
const long = (s: string) => {
  const [head, tail] = blob(BODY).toString('latin1').split('+\x15')
  const size = Buffer.alloc(2)
  size.writeUInt16LE(Buffer.byteLength(s))
  return Buffer.concat([Buffer.from(`${head}+\x81`, 'latin1'), size, Buffer.from(s), Buffer.from(tail!.slice(21), 'latin1')])
}

/** A database with those columns of the documented schema that are read. */
function database(dir: string): Database {
  mkdirSync(join(dir, 'Library', 'Messages'), {recursive: true})
  const db = new Database(join(dir, 'Library', 'Messages', 'chat.db'), {create: true})
  db.run('PRAGMA journal_mode = WAL')
  for (const sql of [
    `CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, handle_id INTEGER DEFAULT 0, subject TEXT,
      attributedBody BLOB, account TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0,
      item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, balloon_bundle_id TEXT,
      destination_caller_id TEXT, thread_originator_guid TEXT)`,
    'CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, chat_identifier TEXT, display_name TEXT)',
    'CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE, id TEXT NOT NULL, service TEXT NOT NULL)',
    `CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, mime_type TEXT, transfer_name TEXT, filename TEXT,
      total_bytes INTEGER DEFAULT 0, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0)`,
    'CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER)',
    'CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER)',
    'CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER)',
    "INSERT INTO handle (id, service) VALUES ('+15550000002', 'iMessage'), ('li@example.com', 'iMessage')",
    `INSERT INTO chat (guid, style, chat_identifier, display_name)
      VALUES ('a', 45, '+15550000002', ''), ('b', 43, 'chat100', '项目'), ('c', 43, 'chat200', '')`,
    'INSERT INTO chat_handle_join VALUES (1, 1), (2, 1), (2, 2), (3, 1), (3, 2)',
  ]) db.run(sql)
  return db
}

/** Writes a message and says to which chat it belongs. */
function add(db: Database, min: number, chat: number, row: Record<string, string | number | Uint8Array | null>, joined = true): number {
  const all = {guid: `g${min}`, date: BigInt(start + min * 60_000 - 978_307_200_000) * 1_000_000n, handle_id: 1, account: 'p:+15550000001', ...row}
  const keys = Object.keys(all)
  const {lastInsertRowid: id} = db.query(`INSERT INTO message (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...Object.values(all))
  if (joined) db.query('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)').run(chat, id)
  return Number(id)
}

/** Runs the connector with dir as its home. */
const runIn = (dir: string, given: Given = {}) => run('imessage', {...given, home: dir})

test.skipIf(!mac)('iMessage is read from its database', async () => {
  const dir = tempDir()
  using db = database(dir)
  add(db, -60 * 48, 1, {text: '很久以前'})
  add(db, 1, 1, {attributedBody: blob(BODY)})
  add(db, 2, 1, {text: '开', is_from_me: 1})
  add(db, 3, 2, {attributedBody: blob(MENTION), handle_id: 2, thread_originator_guid: 'g0'})
  add(db, 4, 2, {text: null, item_type: 1})
  add(db, 5, 1, {text: '喜欢“开”', associated_message_type: 2001})
  const photo = add(db, 6, 3, {text: '\ufffc', cache_has_attachments: 1})
  db.run("INSERT INTO attachment (guid, mime_type, transfer_name, total_bytes) VALUES ('x', 'image/heic', 'IMG_1.HEIC', 99)")
  db.query('INSERT INTO message_attachment_join VALUES (?, 1)').run(photo)
  add(db, 7, 1, {attributedBody: long('长消息'.repeat(60))})
  add(db, 8, 1, {text: '\ufffc', balloon_bundle_id: 'com.apple.DigitalTouchBalloonProvider'})
  const r = runIn(dir, {speed: 100})
  const direct = {chat: '+15550000002 +15550000002', from: '+15550000002 +15550000002', me: true}
  expect((await r.got(6)).map(brief)).toEqual([
    {...direct, id: 'g1', text: '今天下午开会吗', at: at(1)},
    {chat: '+15550000002 +15550000002', from: 'me 我', id: 'g2', text: '开', at: at(2), self: true},
    {chat: 'chat100 项目', from: 'li@example.com li@example.com', id: 'g3', text: 'Me 看下这个', at: at(3), me: true, thread: 'g0'},
    {chat: 'chat200 +15550000002、li@example.com', from: '+15550000002 +15550000002', id: 'g6', text: '[图片] IMG_1.HEIC', at: at(6),
      file: 'photo IMG_1.HEIC 99'},
    {...direct, id: 'g7', text: '长消息'.repeat(60), at: at(7)},
    {...direct, id: 'g8', text: '（“信息”里小程序的内容，要在“信息”里看）', at: at(8)},
  ])
  await r.on()
  expect(r.position).toBe(9)
  // The chat of a message is written after the message.
  const now = (Date.now() - start) / 60_000
  const id = add(db, now, 2, {guid: 'new', text: '刚写的'}, false)
  await Bun.sleep(150)
  expect(r.messages.length).toBe(6)
  db.query('INSERT INTO chat_message_join (chat_id, message_id) VALUES (2, ?)').run(id)
  expect(brief((await r.got(7))[6]!)).toMatchObject({chat: 'chat100 项目', id: 'new', text: '刚写的'})
  expect(await r.stop()).toBe(0)
})

test.skipIf(!mac)('iMessage goes on where it was, and only after a message is stored', async () => {
  const dir = tempDir()
  using db = database(dir)
  for (const n of [1, 2, 3]) add(db, n, 1, {text: `第 ${n} 条`})
  const r = runIn(dir, {position: 1})
  let full = true
  r.refuse = m => (full && m.message_id === 'g3' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toBe(2)
  full = false
  expect((await r.got(2)).map(m => m.message_id)).toEqual(['g2', 'g3'])
})

test.skipIf(!mac)('iMessage tells what to do without a permission or a database', async () => {
  const dir = tempDir()
  database(dir).close()
  chmodSync(join(dir, 'Library', 'Messages', 'chat.db'), 0)
  const r = runIn(dir)
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed 没有权限') && s.includes('完全磁盘访问权限')))
  const none = runIn(tempDir())
  await none.until('it gives up', () => none.states.some(s => s.startsWith('failed 这台 Mac 上还没有')))
})

test.skipIf(mac)('iMessage is only for Macs', async () => {
  const r = run('imessage')
  await r.until('it gives up', () => r.states.some(s => s === 'failed iMessage 只能在 Mac 上用。'))
})

/** Runs the connector with a program in the place of osascript that keeps what it gets. script is what else it does. */
function withOsascript(dir: string, script: string) {
  const bin = tempDir()
  writeFileSync(join(bin, 'osascript'), `#!/bin/sh\nprintf '%s\\0' "$@" >> '${bin}/log'\n${script}\n`, {mode: 0o755})
  const {PATH} = process.env
  process.env.PATH = `${bin}:${PATH}`
  try {
    return {r: runIn(dir), log: () => readFileSync(join(bin, 'log'), 'utf8').split('\0').slice(0, -1)}
  } finally {
    process.env.PATH = PATH
  }
}

test.skipIf(!mac)('iMessage has Messages send, and finds out which message that was', async () => {
  const dir = tempDir()
  using db = database(dir)
  add(db, 1, 2, {text: '看下'})
  const {r, log} = withOsascript(dir, '')
  await r.on()
  const text = '-好" & (do shell script "x")'
  const id = r.send({chat: 'chat100', reply: 'g1', text})
  await r.until('it is asked to send', () => { try { return log().length === 4 } catch { return false } })
  add(db, 2, 1, {guid: 'other', text, is_from_me: 1})
  add(db, 3, 2, {guid: 'mine', text, is_from_me: 1})
  expect(await id).toBe('mine')
  const [flag, script, ...args] = log()
  expect(flag).toBe('-e')
  expect(script).not.toContain('好')
  expect(args).toEqual(['b', text]) // the guid of the chat
  expect((await r.got(3)).map(m => m.message_id)).toEqual(['g1', 'other', 'mine'])
  expect(await r.send({chat: 'chat100', reply: 'g1', text: '没记下来'})).toBe('')
})

test.skipIf(!mac)('iMessage goes on when Messages may not be controlled', async () => {
  const dir = tempDir()
  using db = database(dir)
  add(db, 1, 1, {text: '在吗'})
  const {r} = withOsascript(dir, "echo 'execution error: Not authorized to send Apple events to Messages. (-1743)' >&2; exit 1")
  await r.on()
  await expect(r.send({chat: '+15550000002', reply: 'g1', text: 'x'})).rejects.toThrow('自动化')
  await expect(r.send({chat: 'chat100', reply: 'g1', text: 'x'})).rejects.toThrow('找不到这个聊天')
  add(db, 2, 1, {text: '还在吗'})
  await r.got(2)
  expect(r.states.some(s => /^(?:failed|retrying)/.test(s))).toBe(false)
})

test.skipIf(!mac)('iMessage hands over files if the user wants that', async () => {
  const dir = tempDir()
  using db = database(dir)
  writeFileSync(join(dir, 'Library', 'Messages', 'a.heic'), 'HEIC')
  db.run(`INSERT INTO attachment (guid, mime_type, transfer_name, filename, total_bytes)
    VALUES ('x', 'image/heic', 'a.heic', '~/Library/Messages/a.heic', 4), ('y', 'image/heic', 'b.heic', '~/Library/Messages/gone.heic', 4)`)
  for (const n of [1, 2]) db.query('INSERT INTO message_attachment_join VALUES (?, ?)').run(add(db, n, 1, {text: '\ufffc', cache_has_attachments: 1}), n)
  const r = runIn(dir, {files: 100})
  await r.got(2)
  expect([...r.files]).toEqual([['g1', 'HEIC']])
  const off = runIn(dir)
  await off.got(2)
  expect(off.files.size).toBe(0)
})
