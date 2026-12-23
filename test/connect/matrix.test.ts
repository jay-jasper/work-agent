import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'
import {sleep} from '../../src/sync.ts'

const start = Date.now() - 600_000
const at = (n: number) => new Date(start + n * 1000).toISOString()
const event = (n: number, who: string, content: object, type = 'm.room.message') =>
  ({type, event_id: `$${n}`, sender: `@${who}:example.org`, origin_server_ts: start + n * 1000, content, unsigned: {age: 1}})
type Event = ReturnType<typeof event>
const text = (n: number, who: string, body: string, extra: object = {}) => event(n, who, {msgtype: 'm.text', body, ...extra})
const secrets = {token: 'syt_1'}
const names: Record<string, string> = {'@wang:example.org': '王', '@chen:example.org': '陈'}

/** A sync token s<n> stands for all but the first n events of every room. */
function matrix(rooms: Record<string, Event[]>, forbidden = '') {
  const asked: {path: string; query: Record<string, string>}[] = []
  const sent: {path: string; body: unknown}[] = []
  let known: Record<string, number> = {}
  const tokens = new Map<string, Record<string, number>>()
  const token = () => {
    const id = `s${Object.values(rooms).reduce((n, all) => n + all.length, 0)}`
    tokens.set(id, Object.fromEntries(Object.entries(rooms).map(([room, all]) => [room, all.length])))
    return id
  }
  const url = fake(async (path, req) => {
    path = decodeURIComponent(path.replace('/_matrix/client/v3', ''))
    const query = Object.fromEntries(new URL(req.url).searchParams)
    asked.push({path, query})
    const no = (status: number, errcode: string) => Response.json({errcode, error: 'no'}, {status})
    if (req.headers.get('authorization') !== 'Bearer syt_1') return no(401, 'M_UNKNOWN_TOKEN')
    if (path === '/account/whoami') return {user_id: '@wang:example.org', device_id: 'D', is_guest: false}
    if (path.endsWith('/account_data/m.direct')) return {'@chen:example.org': ['!d:example.org']}
    if (path.startsWith('/profile/')) {
      const displayname = names[path.split('/')[2]!]
      return displayname ? {displayname} : no(404, 'M_NOT_FOUND')
    }
    if (path === '/sync') {
      known = tokens.get(query.since ?? '') ?? {}
      for (let i = 0; i < 300 && query.since && token() === query.since && !req.signal.aborted; i++) await sleep(10)
      const {timeline} = (JSON.parse(query.filter!) as {room: {timeline: {limit: number}}}).room
      const join = Object.fromEntries(Object.entries(rooms).filter(([id, all]) => all.length > (known[id] ?? 0)).map(([id, all]) => {
        const from = Math.max(known[id] ?? 0, all.length - timeline.limit)
        return [id, {timeline: {events: all.slice(from), limited: from > (known[id] ?? 0), prev_batch: `t${from}`}, state: {events: []}}]
      }))
      return {next_batch: token(), account_data: {events: []}, rooms: {join, invite: {}, leave: {}}}
    }
    if (path.startsWith('/_matrix/client/v1/media/download/')) return new Response(path.slice(34))
    const [, , room = '', what, kind] = path.split('/')
    if (what === 'send' && req.method === 'PUT') {
      sent.push({path, body: await req.json()})
      return room === '!c:example.org' ? {event_id: '$50'} : no(403, 'M_FORBIDDEN')
    }
    if (kind === 'm.room.encryption' && room === '!d:example.org') return {algorithm: 'm.megolm.v1.aes-sha2'}
    if (room === forbidden && what === 'messages') return no(403, 'M_FORBIDDEN')
    if (what === 'messages') {
      const end = Number(query.from!.slice(1))
      const first = query.to ? tokens.get(query.to)?.[room] ?? 0 : 0
      const from = Math.max(first, end - Number(query.limit))
      return {chunk: rooms[room]!.slice(from, end).reverse(), start: query.from, ...(from > first ? {end: `t${from}`} : {})}
    }
    if (what === 'joined_members') return {joined: {'@wang:example.org': {display_name: '王'}, '@li:example.org': {display_name: '李'},
      '@zhao:example.org': {}}}
    return room === '!c:example.org' && kind === 'm.room.name' ? {name: '后端'} : no(404, 'M_NOT_FOUND')
  })
  return {url, asked, sent, token}
}

test('Matrix hands over what was missed and what is written', async () => {
  const rooms: Record<string, Event[]> = {
    '!c:example.org': [
      text(-90_000, 'chen', '太旧'), text(1, 'chen', '王: 看下', {'m.mentions': {user_ids: ['@wang:example.org']},
        'm.relates_to': {rel_type: 'm.thread', event_id: '$0'}}),
      text(2, 'wang', '好的'), event(3, 'chen', {membership: 'join'}, 'm.room.member'),
      event(4, 'chen', {msgtype: 'm.image', body: 'a.png', url: 'mxc://example.org/a', info: {size: 9, mimetype: 'image/png'}}),
      event(5, 'chen', {msgtype: 'm.file', body: '看这个', filename: '方案.pdf', url: 'mxc://example.org/b', info: {size: 7}}),
      text(6, 'chen', '* 改过的', {'m.new_content': {msgtype: 'm.text', body: '改过的'}, 'm.relates_to': {rel_type: 'm.replace', event_id: '$1'}}),
      event(7, 'chen', {}), text(8, 'nobody', '> <@wang:example.org> 好的\n\n同意', {'m.relates_to': {'m.in_reply_to': {event_id: '$2'}}}),
      event(9, 'chen', {msgtype: 'm.emote', body: '挥手'}), event(10, 'chen', {body: '笑', url: 'mxc://example.org/s', info: {}}, 'm.sticker'),
    ],
    '!d:example.org': [event(11, 'chen', {algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'x'}, 'm.room.encrypted')],
    '!g:example.org': [text(12, 'li', '一起吃饭？')],
  }
  const {url, asked} = matrix(rooms)
  const r = run('matrix', {settings: {server: url}, secrets})
  await r.on()
  expect(r.messages.map(brief)).toEqual([
    {chat: '!c:example.org 后端', from: '@chen:example.org 陈', id: '$1', text: '王: 看下', at: at(1), me: true, thread: '$0'},
    {chat: '!c:example.org 后端', from: '@wang:example.org 王', id: '$2', text: '好的', at: at(2), self: true},
    {chat: '!c:example.org 后端', from: '@chen:example.org 陈', id: '$4', text: '[图片] a.png', at: at(4), file: 'photo a.png 9'},
    {chat: '!c:example.org 后端', from: '@chen:example.org 陈', id: '$5', text: '看这个', at: at(5), file: 'document 方案.pdf 7'},
    {chat: '!c:example.org 后端', from: '@nobody:example.org @nobody:example.org', id: '$8', text: '同意', at: at(8)},
    {chat: '!c:example.org 后端', from: '@chen:example.org 陈', id: '$9', text: '* 陈 挥手', at: at(9)},
    {chat: '!c:example.org 后端', from: '@chen:example.org 陈', id: '$10', text: '[表情] 笑', at: at(10), file: 'sticker 笑 0'},
    {chat: '!d:example.org 陈', from: '@chen:example.org 陈', id: '$11', text: '[加密消息，看不到内容]', at: at(11), me: true},
    {chat: '!g:example.org 李、@zhao:example.org', from: '@li:example.org @li:example.org', id: '$12', text: '一起吃饭？', at: at(12)},
  ])
  rooms['!d:example.org']!.push(text(13, 'chen', '在吗'))
  expect((await r.got(10))[9]!.text).toBe('在吗')
  await r.until('it keeps where it is', () => r.position === 's14')
  expect(asked.filter(a => a.path === '/sync').every(a => a.query.set_presence === 'offline')).toBe(true)
  expect(await r.stop()).toBe(0)
})

test('Matrix fills the gap when more was missed than a sync brings, and only goes on after a message is stored', async () => {
  const all = (n: number, room: string) => Array.from({length: n}, (_, i) => text(i + 1, 'chen', `${room} ${i + 1}`))
  const rooms = {'!c:example.org': all(20, 'c'), '!g:example.org': all(1, 'g')}
  const m = matrix(rooms)
  const position = m.token()
  rooms['!c:example.org'] = all(320, 'c')
  rooms['!g:example.org'] = all(2, 'g')
  const r = run('matrix', {settings: {server: m.url}, secrets, position})
  let full = true
  r.refuse = e => (full && e.text === 'g 2' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toBe(position)
  expect(r.messages.map(e => e.text)).toEqual(Array.from({length: 300}, (_, i) => `c ${i + 21}`))
  full = false
  await r.on()
  expect(r.messages.at(-1)!.text).toBe('g 2')
})

test('Matrix pages back to the time to begin at when it is new', async () => {
  const m = matrix({'!c:example.org': Array.from({length: 400}, (_, i) => text(i, 'chen', `${i}`))})
  const r = run('matrix', {settings: {server: m.url}, secrets, since: new Date(start + 150_000)})
  await r.on()
  expect(r.messages.map(e => e.text)).toEqual(Array.from({length: 250}, (_, i) => `${i + 150}`))
})

test('Matrix goes on when the history of one room may not be read', async () => {
  const m = matrix({'!c:example.org': Array.from({length: 60}, (_, i) => text(i, 'chen', `${i}`)), '!g:example.org': [text(99, 'chen', '在吗')]},
    '!c:example.org')
  const r = run('matrix', {settings: {server: m.url}, secrets})
  await r.on()
  expect(r.messages).toHaveLength(51)
})

test('Matrix with a wrong token does not try again', async () => {
  const {url} = matrix({})
  const r = run('matrix', {settings: {server: url}, secrets: {token: 'syt_secret'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states[1]).toContain('不认这个登录（401）')
  expect(r.stderr).not.toContain('syt_secret')
})

test('Matrix: messages made to do harm do not hold up the others', async () => {
  const late = {...text(3, 'chen', '时间不对'), origin_server_ts: 9007199254740991}
  const m = matrix({'!r:example.org': [event(1, 'chen', {msgtype: 'm.text', body: 5}), text(2, 'chen', 'x', {'m.mentions': {user_ids: {}}}), late, text(4, 'chen', '后面的')]})
  const r = run('matrix', {settings: {server: m.url}, secrets})
  await r.until('the last is there', () => r.messages.some(x => x.text === '后面的'))
  expect(r.messages.map(x => x.text)).toEqual(['时间不对', '后面的'])
})

test('Matrix sends what the user writes, but not where all is encrypted, and goes on when it may not', async () => {
  const {url, sent} = matrix({})
  const r = run('matrix', {settings: {server: url}, secrets})
  await r.on()
  expect(await r.send({chat: '!c:example.org', thread: '$1', reply: '$2', text: '*a* @room'})).toBe('$50')
  expect(await r.send({chat: '!c:example.org', reply: '$2', text: 'b'})).toBe('$50')
  await expect(r.send({chat: '!d:example.org', text: 'x'})).rejects.toThrow('加密')
  await expect(r.send({chat: '!g:example.org', text: 'y'})).rejects.toThrow('没有权限在这里发')
  const plain = {msgtype: 'm.text', 'm.mentions': {}}
  expect(sent.map(s => s.body)).toEqual([
    {...plain, body: '*a* @room', 'm.relates_to': {rel_type: 'm.thread', event_id: '$1', 'm.in_reply_to': {event_id: '$2'}}},
    {...plain, body: 'b', 'm.relates_to': {'m.in_reply_to': {event_id: '$2'}}},
    {...plain, body: 'y', 'm.relates_to': {}},
  ])
  expect(sent[0]!.path).toMatch(/^\/rooms\/!c:example\.org\/send\/m\.room\.message\/[\w-]{36}$/)
  expect(new Set(sent.map(s => s.path)).size).toBe(3)
  expect(r.states.some(s => /^(?:retrying|failed)/.test(s))).toBe(false)
})

test('Matrix downloads files if the user wants that', async () => {
  const image = (n: number, url: string) => event(n, 'chen', {msgtype: 'm.image', body: 'a.png', url})
  const images = [image(1, 'mxc://example.org/abc'), image(2, 'https://evil.example/a'), image(3, 'mxc://example.org/..')]
  const {url, asked} = matrix({'!c:example.org': images})
  const r = run('matrix', {settings: {server: url}, secrets, files: 100})
  await r.on()
  expect(r.messages).toHaveLength(3)
  expect([...r.files]).toEqual([['$1', 'example.org/abc']])
  const media = () => asked.filter(a => a.path.includes('/media/'))
  expect(media()).toHaveLength(1)
  const off = run('matrix', {settings: {server: url}, secrets})
  await off.on()
  expect(off.messages).toHaveLength(3)
  expect(media()).toHaveLength(1)
})
