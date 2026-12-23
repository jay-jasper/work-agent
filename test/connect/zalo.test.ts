import {expect, test} from 'bun:test'
import {createCipheriv, createDecipheriv, createHash} from 'node:crypto'
import {readFileSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {tempDir} from '../flow/git.ts'
import {brief, fake, run} from './bench.ts'

const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000
const time = (n: number) => start + n * 60_000
const at = (n: number) => new Date(time(n)).toISOString()

/** Every address of a service that the library wants to know. */
const services = Object.fromEntries([
  'alias', 'auto_reply', 'boards', 'catalog', 'chat', 'conversation', 'file', 'friend', 'friend_board', 'group', 'group_board',
    'group_cloud_message', 'group_poll', 'label', 'other_contact',
  'profile', 'quick_message', 'reaction', 'sticker', 'todoUrl', 'zcloud', 'zcloud_up_file', 'zfamily', 'voice_call', 'zimsg', 'media_store_send2me',
    'push_acc_status', 'aext',
].map(s => [s, ['https://service.example']]))

/** The key of a session, and how Zalo encrypts with a key. */
const SESSION = Buffer.alloc(16, 7)
const aes = (key: Buffer, o: object) => {
  const c = createCipheriv(`aes-${key.length * 8}-cbc` as 'aes-256-cbc', key, Buffer.alloc(16))
  return Buffer.concat([c.update(JSON.stringify(o)), c.final()]).toString('base64')
}
const unaes = (key: Buffer, s: string) => {
  const d = createDecipheriv(`aes-${key.length * 8}-cbc` as 'aes-256-cbc', key, Buffer.alloc(16))
  return JSON.parse(Buffer.concat([d.update(s, 'base64'), d.final()]).toString()) as Record<string, unknown>
}
/** The key for the answer to a login comes out of two parameters of the question. */
const loginKey = (zcid: string, ext: string) => {
  const half = (s: string, odd: number) => [...s].filter((_, i) => i % 2 === odd)
  const n = half(createHash('md5').update(ext).digest('hex').toUpperCase(), 0)
  return Buffer.from([...n.slice(0, 8), ...half(zcid, 0).slice(0, 12), ...half(zcid, 1).reverse().slice(0, 12)].join(''))
}
const frame = (cmd: number, subCmd: number, o: object) => {
  const head = Buffer.alloc(4)
  head.writeUInt8(1, 0)
  head.writeInt16LE(cmd, 1)
  head.writeUInt8(subCmd, 3)
  return Buffer.concat([head, Buffer.from(JSON.stringify(o))])
}
const event = (cmd: number, subCmd: number, data: object) => frame(cmd, subCmd, {encrypt: 0, data: JSON.stringify({data})})

const said = (n: number, from: string, name: string, to: string, content: unknown, more: object = {}) =>
  ({msgId: `m${n}`, cliMsgId: `c${n}`, msgType: 'webchat', uidFrom: from, idTo: to, dName: name, ts: String(time(n)), content, ...more})
const direct = [
  said(-60 * 48, '2', 'Chen', '0', '很久以前'),
  said(1, '2', 'Chen', '0', '在吗'),
  said(4, '0', 'Me', '3', '周五见'),
  said(6, '2', 'Chen', '0', {title: 'a.pdf', description: '', href: 'https://f.example/a', params: '{"fileSize":"99","fileExt":"pdf"}'},
    {msgType: 'share.file'}),
  said(7, '2', 'Chen', '0', {deleteMsg: 1, globalMsgId: 1}, {msgType: 'chat.undo'}),
]
const group = [
  said(2, '3', 'Li', 'g1', '@Me 看下', {mentions: [{uid: '1', pos: 0, len: 3, type: 0}]}),
  said(3, '3', 'Li', 'g1', {title: '好文章', description: 'x', href: 'https://a.example', params: ''}, {msgType: 'chat.recommended'}),
  said(5, '2', 'Chen', 'g1', {title: '', description: '', href: 'https://p.example', thumb: '', params: '{}'}, {msgType: 'chat.photo'}),
]

function zalo(o: {expired?: boolean} = {}) {
  const asked: string[] = []
  const sent: [string, Record<string, unknown>][] = []
  const sockets = new Set<Bun.ServerWebSocket<unknown>>()
  let scans = 0
  const url = fake(async (path, req, server) => {
    if (path === '/ws') return server.upgrade(req, {data: {}}) ? undefined : new Response('', {status: 400})
    asked.push(path)
    const q = new URL(req.url).searchParams
    switch (path) {
      case '/account': return new Response('<script src="https://stc-zlogin.zdn.vn/main-2.44.10.js"></script>',
        {headers: {'content-type': 'text/html'}})
      case '/account/authen/qr/generate': return {error_code: 0, data: {code: 'c', image: 'data:image/png;base64,QUJD'}}
      case '/account/authen/qr/waiting-scan': return {error_code: 0, data: {avatar: '', display_name: 'Me'}}
      case '/account/authen/qr/waiting-confirm': return {error_code: scans++ === 0 ? -13 : 0}
      case '/account/checksession': return new Response('', {headers: {'set-cookie': 'zpsid=hush; Domain=zalo.me; Path=/'}})
      case '/jr/userinfo': return {error_code: 0, data: {logged: true, session_chat_valid: true, info: {name: 'Me', avatar: ''}}}
      case '/': return new Response('<html></html>', {headers: {'content-type': 'text/html'}})
      case '/api/login/getLoginInfo': {
        if (o.expired && !req.headers.get('cookie')?.includes('zpsid=hush')) return {error_code: 102, error_message: 'x', data: null}
        return {error_code: 0, data: aes(loginKey(q.get('zcid')!, q.get('zcid_ext')!), {error_code: 0, data: {
          uid: '1', zpw_enk: SESSION.toString('base64'), zpw_ws: [`${url.replace('http', 'ws')}/ws`], zpw_service_map_v3: services,
        }})}
      }
      case '/api/login/getServerInfo': return {error_code: 0, data: {
        setttings: {features: {socket: {ping_interval: 180_000, retries: {}, close_and_retry_codes: [], rotate_error_codes: []}}},
          extra_ver: {phonebook: 0},
      }}
      case '/api/group/getmg-v2': return {error_code: 0, data: aes(SESSION, {error_code: 0, data: {gridInfoMap: {g1: {groupId: 'g1', name: '项目'}}}})}
      case '/api/group/getlg/v4': return {error_code: 0, data: aes(SESSION, {error_code: 0, data: {version: '1', gridVerMap: {g1: '1'}}})}
      case '/api/message/sms': case '/api/group/sendmsg': {
        const said = unaes(SESSION, new URLSearchParams(await req.text()).get('params')!)
        if (said.toid === '9') return {error_code: 0, data: aes(SESSION, {error_code: 114, error_message: 'blocked', data: null})}
        sent.push([path, said])
        return {error_code: 0, data: aes(SESSION, {error_code: 0, data: {msgId: 7000000000001}})}
      }
      case '/a.jpg': return new Response('JPG')
      case '/api/social/friend/getprofiles/v2': return {error_code: 0,
        data: aes(SESSION, {error_code: 0, data: {changed_profiles: {3: {displayName: 'Li', zaloName: 'L'}}}})}
      default: return {error_code: 0, data: null}
    }
  }, {
    open: ws => { sockets.add(ws); ws.send(frame(1, 1, {key: 'a2V5'})) },
    message: (ws, m) => {
      const cmd = Buffer.from(m).readInt16LE(1)
      if (cmd === 510) ws.send(event(510, 1, {msgs: direct}))
      if (cmd === 511) ws.send(event(511, 1, {groupMsgs: group}))
    },
    close: ws => { sockets.delete(ws) },
  })
  return {asked, sent, sockets, given: {hosts: {'*': url}, data: tempDir()}}
}
test('Zalo is logged in to with a QR code and then read', async () => {
  const {asked, sockets, given} = zalo()
  const r = run('zalo', given)
  const chen = {chat: '2 Chen', from: '2 Chen', me: true}
  expect((await r.got(6)).map(brief)).toEqual([
    {...chen, id: 'm1', text: '在吗', at: at(1)},
    {chat: 'g1 项目', from: '3 Li', id: 'm2', text: '@Me 看下', at: at(2), me: true},
    {chat: 'g1 项目', from: '3 Li', id: 'm3', text: '好文章 https://a.example', at: at(3)},
    {chat: '3 Li', from: '1 Me', id: 'm4', text: '周五见', at: at(4), self: true},
    {chat: 'g1 项目', from: '2 Chen', id: 'm5', text: '[图片]', at: at(5), file: 'photo  0'},
    {...chen, id: 'm6', text: '[文件] a.pdf', at: at(6), file: 'document a.pdf 99'},
  ])
  await r.on()
  expect(r.shown.filter(s => s.kind === 'image').map(s => s.value))
    .toEqual(['data:image/png;base64,QUJD', 'data:image/png;base64,QUJD']) // the first login was declined
  for (const ws of sockets) ws.send(event(501, 0, {msgs: [said(9, '2', 'Chen', '0', '还在吗')]}))
  for (const ws of sockets) ws.send(event(521, 0, {groupMsgs: [said(10, '2', 'Chen', 'g1', '好')]}))
  expect((await r.got(8)).slice(6).map(m => [m.text, m.is_mention_me, m.chat_name])).toEqual([['还在吗', true, 'Chen'], ['好', false, '项目']])
  await r.until('it is saved', () => r.position === time(10))
  const file = join(given.data, 'login.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readFileSync(file, 'utf8')).toContain('hush')
  expect(r.stderr + r.states.join('')).not.toContain('hush')
  expect(asked.filter(p => /send|seen|deliver|active/i.test(p))).toEqual([])
  expect(await r.stop()).toBe(0)
})

test('Zalo goes on with the kept login, and only after a message is stored', async () => {
  const {asked, sockets, given} = zalo()
  const first = run('zalo', given)
  await first.on()
  await first.stop()
  asked.length = 0
  const r = run('zalo', {...given, position: time(3) + 10 * 60_000})
  let full = true
  r.refuse = m => (full && m.message_id === 'm5' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  full = false
  await r.until('the last one is stored', () => r.messages.at(-1)?.message_id === 'm6')
  expect(r.messages[0]!.message_id).toBe('m3')
  expect(asked.some(p => p.includes('/qr/'))).toBe(false)
  await r.on()
  for (const ws of sockets) ws.terminate()
  await r.until('it connects again', () => r.states.filter(s => s === 'on').length > 1)
  for (const ws of sockets) ws.close(3000)
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed Zalo 在别的浏览器里打开了')))
})

test('Zalo shows a new QR code when it no longer knows the login', async () => {
  const {given} = zalo({expired: true})
  const old = {cookie: [{key: 'zpsid', value: 'old', domain: 'zalo.me', path: '/'}], imei: 'i', userAgent: 'u'}
  await Bun.write(join(given.data, 'login.json'), JSON.stringify(old))
  const r = run('zalo', given)
  await r.on()
  expect(r.shown.some(s => s.kind === 'image')).toBe(true)
})

test('Zalo sends to people and groups, and goes on when it may not', async () => {
  const {sent, given} = zalo()
  const r = run('zalo', given)
  await r.on()
  expect(await r.send({chat: '2', reply: 'm1', text: '好的'})).toBe('7000000000001')
  expect(await r.send({chat: 'g1', reply: 'm2', text: '行'})).toBe('7000000000001')
  await expect(r.send({chat: '9', text: 'x'})).rejects.toThrow('blocked')
  expect(await r.send({chat: '2', text: 'y'})).toBe('7000000000001')
  expect(sent.map(([path, {message, toid, grid}]) => [path, message, toid ?? grid]))
    .toEqual([['/api/message/sms', '好的', '2'], ['/api/group/sendmsg', '行', 'g1'], ['/api/message/sms', 'y', '2']])
  expect(r.states.some(s => /^(?:failed|retrying)/.test(s))).toBe(false)
})

test('Zalo files are downloaded from Zalo if the user wants that', async () => {
  const photo = (n: number, href: string) => said(n, '2', 'Chen', '0', {title: '', href, params: '{}'}, {msgType: 'chat.photo'})
  const {asked, sockets, given} = zalo()
  const r = run('zalo', {...given, files: 100})
  await r.on()
  const all = event(501, 0, {msgs: [photo(11, 'https://photo-1.zdn.vn/a.jpg'), photo(12, 'https://evil.example/zdn.vn/a.jpg')]})
  for (const ws of sockets) ws.send(all)
  await r.got(8)
  expect([...r.files]).toEqual([['m11', 'JPG']])
  await r.stop()
  asked.length = 0
  const off = run('zalo', {...given, data: tempDir()})
  await off.on()
  for (const ws of sockets) ws.send(all)
  await off.got(8)
  expect(asked).not.toContain('/a.jpg')
})
