// The connection is not tested: Bun has its own ws package, which the bench cannot lead to a server of the test, so
// run('whatsapp') would reach the real WhatsApp. Here main.ts runs with a makeWASocket that only tells what the test says.
import {expect, setDefaultTimeout, test} from 'bun:test'
import {createCipheriv, createHmac} from 'node:crypto'
import {existsSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {getMediaKeys, proto, type WAMessage} from 'baileys'
import {ended, messageOf, Names} from '../../connectors/whatsapp/messages.ts'
import {Denied} from '../../src/connect/kit.ts'
import {received} from '../../src/connect/manager.ts'
import {readManifest} from '../../src/connect/manifest.ts'
import {tempDir} from '../flow/git.ts'
import {brief, CONNECTORS} from './bench.ts'

setDefaultTimeout(60_000)

const start = Math.floor(Date.now() / 1000) - 3600
const at = (n: number) => new Date((start + n) * 1000).toISOString()
const ME = ['15550000001:7@s.whatsapp.net', '900000000000001:7@lid']
const [CHEN, LI, GROUP] = ['15550000002@s.whatsapp.net', '900000000000003@lid', '120363000000000001@g.us']

const names = () => {
  const n = new Names()
  n.learn([{id: LI, phoneNumber: '15550000003@s.whatsapp.net', notify: 'li'}, {id: CHEN, name: 'Chen'}])
  return n
}

/** What the workstation gets of a message that has gone through the bytes of WhatsApp and the file of main.ts. */
async function read(n: number, key: WAMessage['key'], message: proto.IMessage | undefined, more: Partial<WAMessage> = {}) {
  const content = message && proto.Message.decode(proto.Message.encode(message).finish())
  const m = JSON.parse(JSON.stringify({key: {id: `M${n}`, fromMe: false, ...key}, message: content, messageTimestamp: start + n,
    ...more})) as WAMessage
  const given = await messageOf(m, ME, names(), () => Promise.resolve('项目'), () => Promise.reject(new Error('no file')))
  return given && brief(received('whatsapp', JSON.parse(JSON.stringify({type: 'message', n, ...given}))))
}
const inGroup = {remoteJid: GROUP, participant: LI}
const chen = {chat: `${CHEN} Chen`, from: `${CHEN} Chen`, me: true}
const li = {chat: `${GROUP} 项目`, from: `${LI} 李`}

test('WhatsApp has a connector.json that can be read', () => {
  expect(readManifest('whatsapp', readFileSync(join(CONNECTORS, 'whatsapp', 'connector.json'), 'utf8')).risk).toContain('封掉')
})

test('WhatsApp messages of people and groups', async () => {
  expect(await read(1, {remoteJid: CHEN}, {conversation: '在吗'}, {pushName: '小陈'})).toEqual({...chen, id: 'M1', text: '在吗', at: at(1)})
  // The other address of the same person belongs to the same chat.
  expect(await read(2, {remoteJid: '900000000000002@lid', remoteJidAlt: CHEN}, {conversation: '还在吗'}))
    .toEqual({...chen, id: 'M2', text: '还在吗', at: at(2)})
  expect(await read(3, inGroup, {ephemeralMessage: {message: {extendedTextMessage: {
    text: '@900000000000001 和 @15550000002 看下', contextInfo: {mentionedJid: ['900000000000001@lid', CHEN]},
  }}}}, {pushName: '李'})).toEqual({...li, id: 'M3', text: '@我 和 @Chen 看下', at: at(3), me: true})
  expect(await read(4, inGroup, {conversation: '好'}, {pushName: '李'})).toEqual({...li, id: 'M4', text: '好', at: at(4)})
  expect(await read(5, {remoteJid: CHEN, fromMe: true}, {conversation: '周五见'}, {pushName: 'Me'}))
    .toEqual({chat: `${CHEN} Chen`, from: '15550000001@s.whatsapp.net 我', id: 'M5', text: '周五见', at: at(5), self: true})
  expect(await read(6, {remoteJid: '1700000000@broadcast', participant: CHEN}, {conversation: '群发'}))
    .toEqual({...chen, id: 'M6', text: '群发', at: at(6)})
  expect((await read(7, {remoteJid: '15550000009@s.whatsapp.net'}, {conversation: '你好'}))!.from).toBe('15550000009@s.whatsapp.net +15550000009')
})

test('WhatsApp files and other content', async () => {
  const texts: [proto.IMessage, string, string?][] = [
    [{imageMessage: {mimetype: 'image/jpeg', caption: '看图', fileLength: 9, jpegThumbnail: new Uint8Array([1, 2])}}, '看图', 'photo  9'],
    [{viewOnceMessageV2: {message: {imageMessage: {mimetype: 'image/jpeg'}}}}, '[图片]', 'photo  0'],
    [{audioMessage: {ptt: true, fileLength: 5}}, '[语音]', 'audio  5'],
    [{documentWithCaptionMessage: {message: {documentMessage: {fileName: 'a.pdf', fileLength: 99}}}}, '[文件] a.pdf', 'document a.pdf 99'],
    [{stickerMessage: {}}, '[表情]', 'sticker  0'],
    [{locationMessage: {name: '车站', degreesLatitude: 1}}, '[位置] 车站'],
    [{contactMessage: {displayName: '王'}}, '[名片] 王'],
    [{pollCreationMessageV3: {name: '周五吃什么'}}, '[投票] 周五吃什么'],
    [{templateMessage: {hydratedTemplate: {hydratedContentText: '你的订单到了'}}}, '你的订单到了'],
  ]
  for (const [content, text, file] of texts) {
    expect(await read(1, {remoteJid: CHEN}, content)).toEqual({...chen, id: 'M1', text, at: at(1), ...(file ? {file} : {})})
  }
  expect((await read(1, {remoteJid: CHEN, isViewOnce: true}, undefined))!.text).toBe('（只能看一次的消息，要在手机上看）')
})

test('WhatsApp tells of nothing that nobody wrote', async () => {
  for (const content of [
    undefined, {reactionMessage: {text: '👍', key: {id: 'x'}}}, {protocolMessage: {type: proto.Message.ProtocolMessage.Type.REVOKE, key: {id: 'x'}}},
    {editedMessage: {message: {protocolMessage: {type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, editedMessage: {conversation: '改了'}}}}},
    {pollUpdateMessage: {}}, {senderKeyDistributionMessage: {groupId: GROUP}}, {albumMessage: {expectedImageCount: 2}},
  ]) expect(await read(1, inGroup, content)).toBeUndefined()
  expect(await read(1, {remoteJid: 'status@broadcast', participant: CHEN}, {conversation: '动态'})).toBeUndefined()
  expect(await read(1, {remoteJid: '1@newsletter'}, {conversation: '频道'})).toBeUndefined()
})

test('WhatsApp names are kept', () => {
  const n = names()
  expect(n.learn([{id: LI, notify: 'li'}])).toBe(false)
  expect(n.learn([{id: LI, name: '李'}])).toBe(true)
  expect(new Names(JSON.parse(JSON.stringify(n.known)) as never).of(['15550000003@s.whatsapp.net', LI])).toBe('李')
})

test('WhatsApp connections end for different reasons', () => {
  expect(ended(515, 'x').again).toBe(true)
  for (const [code, forget] of [[401, true], [411, true], [403, false], [440, false]] as const) {
    expect(ended(code, 'x').error).toBeInstanceOf(Denied)
    expect(!!ended(code, 'x').forget).toBe(forget)
  }
  for (const code of [408, 428, 500, 503, 405, undefined]) {
    expect(ended(code, 'x').error).not.toBeInstanceOf(Denied)
    expect(ended(code, 'x').forget).toBeUndefined()
  }
})

/** Takes the place of makeWASocket. SCRIPT has the events of every connection. The program ends at once if the place is not taken. */
const PRELOAD = `
import {plugin} from 'bun'
import {readFileSync, writeFileSync} from 'node:fs'
import * as real from '${import.meta.resolve('baileys')}'
const script = JSON.parse(readFileSync(process.env.SCRIPT, 'utf8'))
const made = []
globalThis.fetch = async url => {
  if (String(url) !== 'https://mmg.whatsapp.net/v/file.enc') throw new Error('the test knows no ' + url)
  writeFileSync(process.env.SCRIPT + '.fetched', '')
  return new Response(readFileSync(process.env.SCRIPT + '.enc'))
}
const makeWASocket = ({markOnlineOnConnect, syncFullHistory}) => {
  made.push({markOnlineOnConnect, syncFullHistory})
  writeFileSync(process.env.SCRIPT + '.made', JSON.stringify(made))
  const on = {}
  const events = script.shift() ?? []
  setTimeout(() => { for (const [name, value] of events) on[name](value) }, 20)
  return {ev: {on: (name, fn) => { on[name] = fn }}, user: {id: '15550000001:7@s.whatsapp.net'}, groupMetadata: async () => ({subject: '项目'}),
    sendMessage: async (jid, content) => {
      if (jid === 'gone@g.us') throw new Error('Connection Closed')
      if (jid === '${LI}') setTimeout(() => on['messages.update']([{key: {id: 'S1'}, update: {status: 0, messageStubParameters: ['463']}}]), 50)
      return {key: {id: jid === '${LI}' ? 'S1' : 'S2', remoteJid: jid, fromMe: true}, message: content}
    },
    end: async () => {}}
}
plugin({name: 'fake', setup: b => { b.module('baileys', () => ({loader: 'object', exports: {...real, makeWASocket, default: makeWASocket}})) }})
if ((await import('baileys')).makeWASocket !== makeWASocket) process.exit(9)
`

/** Runs main.ts until ok, and refuses the messages with the text no. */
async function play(
  data: string, connections: [string, object][][], ok: (said: Record<string, unknown>[]) => boolean, no = '',
  o: {files?: number; enc?: Uint8Array; sends?: {chat: string; text: string}[]} = {},
) {
  const dir = tempDir()
  writeFileSync(join(dir, 'preload.ts'), PRELOAD)
  writeFileSync(join(dir, 'script'), JSON.stringify(connections))
  if (o.enc) writeFileSync(join(dir, 'script.enc'), o.enc)
  const p = Bun.spawn([process.execPath, '--no-env-file', '--preload', join(dir, 'preload.ts'), 'main.ts'], {
    cwd: join(CONNECTORS, 'whatsapp'), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      env: {PATH: process.env.PATH ?? '', HOME: dir, SCRIPT: join(dir, 'script')},
  })
  const send = (o: object) => { void p.stdin.write(`${JSON.stringify(o)}\n`); void p.stdin.flush() }
  send({type: 'start', v: 1, settings: {}, secrets: {}, position: null, since: new Date(start * 1000).toISOString(), data, files: o.files ?? 0})
  const said: Record<string, unknown>[] = []
  let rest = ''
  let done = false
  const sends = [...o.sends ?? []]
  for await (const part of p.stdout) {
    const all = (rest + new TextDecoder().decode(part)).split('\n')
    rest = all.pop()!
    for (const o of all.map(l => JSON.parse(l) as Record<string, unknown>)) {
      said.push(o)
      if (o.type === 'status' && o.state === 'on') sends.splice(0).forEach((m, n) => send({type: 'send', n, thread: '', reply: 'M1', ...m}))
      if (o.type === 'message') send(o.text === no ? {type: 'refused', n: o.n, why: '磁盘满了'} : {type: 'saved', n: o.n})
    }
    if (!done && ok(said)) {
      done = true
      setTimeout(() => { void p.stdin.end() }, 100) // so that the last answer has arrived
    }
  }
  expect(await p.exited).toBe(0)
  return {
    states: said.filter(o => o.type === 'status').map(o => `${String(o.state)} ${String(o.detail)}`.trim()),
      texts: said.filter(o => o.type === 'message').map(o => o.text),
    codes: said.filter(o => o.type === 'show' && o.kind === 'qr').map(o => o.value),
      said, fetched: existsSync(join(dir, 'script.fetched')),
      made: JSON.parse(readFileSync(join(dir, 'script.made'), 'utf8')) as object[],
  }
}
const raw = (n: number, text: string) =>
  ({key: {id: `M${n}`, remoteJid: CHEN, fromMe: false}, message: {conversation: text}, messageTimestamp: start + n})
const upsert = (type: string, ...messages: object[]): [string, object] => ['messages.upsert', {type, messages}]
const closed = (statusCode: number): [string, object] => 
  ['connection.update', {connection: 'close', lastDisconnect: {error: {message: 'x', output: {statusCode}}}}]
const open: [string, object] = ['connection.update', {connection: 'open'}]

test('WhatsApp is linked, keeps what was not stored, and forgets a login that was ended', async () => {
  const data = tempDir()
  const waiting = join(data, 'waiting.jsonl')
  const first = await play(data, [
    [['connection.update', {qr: 'code1'}], ['connection.update', {qr: 'code2'}], closed(515)],
    [open, ['contacts.upsert', [{id: CHEN, name: 'Chen'}]],
      ['messaging-history.set', {chats: [], contacts: [], messages: [raw(3, '新的'), raw(2, '旧一点'), raw(-9, '太旧')]}],
      upsert('append', raw(4, '离线时的')), upsert('notify', raw(5, '存不下'), raw(6, '后面的'))],
  ], said => said.some(o => o.state === 'retrying'), '存不下')
  expect(first.codes).toEqual(['code1', 'code2'])
  expect(first.states.slice(0, 4)).toEqual(['connecting', 'login 用手机上的 WhatsApp 扫码', 'login 用手机上的 WhatsApp 扫码', 'on'])
  expect(first.texts).toEqual(['旧一点', '新的', '离线时的', '存不下'])
  expect(first.made[0]).toEqual({markOnlineOnConnect: false, syncFullHistory: false})
  expect(readFileSync(waiting, 'utf8')).toContain('后面的')
  for (const f of ['waiting.jsonl', 'login.db', 'contacts.json']) expect(statSync(join(data, f)).mode & 0o777).toBe(0o600)

  const second = await play(data, [[open]], said => said.filter(o => o.type === 'message').length === 5)
  expect(second.texts.slice(-2)).toEqual(['存不下', '后面的'])
  expect(readFileSync(waiting, 'utf8')).toBe('')

  const third = await play(data, [[open, closed(401)]], said => said.some(o => o.state === 'failed'))
  expect(third.states.at(-1)).toStartWith('failed 手机上退出了')
  expect(existsSync(join(data, 'login.db'))).toBe(false)
})

test('WhatsApp sends, and tells when it is refused', async () => {
  const sends = [{chat: CHEN, text: '好'}, {chat: LI, text: 'x'}, {chat: 'gone@g.us', text: 'x'}]
  const {said, states} = await play(tempDir(), [[open]], all => all.filter(o => o.type === 'sent').length === 3, '', {sends})
  expect(said.filter(o => o.type === 'sent').sort((a, b) => Number(a.n) - Number(b.n))).toEqual([
    {type: 'sent', n: 0, id: 'S2'}, {type: 'sent', n: 1, why: 'WhatsApp 不让发（463），账号可能被限制了，看看手机上怎么说'},
    {type: 'sent', n: 2, why: 'Connection Closed'},
  ])
  expect(states).toEqual(['connecting', 'on'])
})

test('WhatsApp files are downloaded and decrypted if the user wants that', async () => {
  const mediaKey = new Uint8Array(32).fill(7)
  const {iv, cipherKey, macKey} = await getMediaKeys(mediaKey, 'image')
  const c = createCipheriv('aes-256-cbc', cipherKey, iv)
  const body = Buffer.concat([c.update('JPG'), c.final()])
  const enc = Buffer.concat([body, createHmac('sha256', macKey!).update(iv).update(body).digest().subarray(0, 10)])
  // As it arrives: from bytes, and then through the file of main.ts.
  const message = proto.Message.decode(proto.Message.encode({imageMessage: {
    mimetype: 'image/jpeg', directPath: '/v/file.enc', url: 'https://mmg.whatsapp.net/v/file.enc', mediaKey, fileLength: 3,
  }}).finish())
  const connection = [[open, upsert('notify', {...raw(1, ''), message})]] as [string, object][][]
  const arrived = (all: Record<string, unknown>[]) => all.some(o => o.type === 'message')
  const data = tempDir()
  const on = await play(data, connection, arrived, '', {files: 100, enc})
  const {path} = on.said.find(o => o.type === 'message')!.file as {path: string}
  expect(readFileSync(join(data, 'files', path), 'utf8')).toBe('JPG')
  const off = await play(tempDir(), connection, arrived, '', {enc})
  expect(off.fetched).toBe(false)
})
