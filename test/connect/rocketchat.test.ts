import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'

const start = Date.now() - 600_000
const at = (n: number) => new Date(start + n * 1000).toISOString()
const users = {me: {_id: 'u1', username: 'wang', name: '王'}, chen: {_id: 'u2', username: 'chen', name: '陈'}}
const msg = (n: number, u: object, text: string, extra: object = {}) =>
  ({_id: `m${n}`, rid: 'r', msg: text, ts: at(n), u, _updatedAt: at(n), mentions: [], ...extra})
type Message = ReturnType<typeof msg>
const secrets = {token: 'pat-1'}
const rooms: Record<string, {t: string; path: string; [key: string]: unknown}> = {
  c1: {t: 'c', name: 'backend', fname: '后端', path: 'channels'}, p1: {t: 'p', name: 'secret', path: 'groups'},
  d1: {t: 'd', usernames: ['wang', 'chen'], uids: ['u1', 'u2'], path: 'im'}, l1: {t: 'l', fname: '客户', path: 'none'},
}

function rocket(history: Record<string, Message[]>, fail: (path: string, n: number) => number = () => 200) {
  const asked: {path: string; query: Record<string, string>}[] = []
  const sent: unknown[] = []
  /** Where the server keeps files. It must not get the login. */
  const store = fake((_, req) => new Response(JSON.stringify([...req.headers]).includes('pat-1') ? 'leak' : 'PNG'))
  const url = fake(async (path, req) => {
    if (path.startsWith('/file-upload/')) {
      asked.push({path, query: {}})
      return req.headers.get('cookie') === 'rc_uid=u1; rc_token=pat-1' ? Response.redirect(store) : new Response('', {status: 403})
    }
    path = path.replace('/api/v1/', '')
    const query = Object.fromEntries(new URL(req.url).searchParams)
    asked.push({path, query})
    if (req.headers.get('x-auth-token') !== 'pat-1' || req.headers.get('x-user-id') !== 'u1') {
      return Response.json({status: 'error', message: 'You must be logged in to do this.'}, {status: 401})
    }
    const status = fail(path, asked.filter(a => a.path === path).length)
    if (status !== 200) return Response.json({success: false, error: 'no'}, {status})
    if (path === 'chat.sendMessage') {
      const body = await req.json() as {message: {rid: string}}
      sent.push(body)
      return body.message.rid === 'c1' ? {message: {_id: 'm50'}, success: true} : Response.json({success: false, error: '房间是只读的'}, {status: 400})
    }
    if (path === 'me') return {...users.me, success: true}
    if (path === 'rooms.get') {
      const update = Object.keys(history).map(id => ({_id: id, ...rooms[id], _updatedAt: history[id]!.at(-1)?._updatedAt ?? at(0)}))
      return {update: update.filter(r => r._updatedAt > query.updatedSince!), remove: [], success: true}
    }
    const id = query.roomId!
    if (path !== `${rooms[id]!.path}.history`) return Response.json({success: false}, {status: 400})
    const all = history[id]!.filter(m => m.ts > query.oldest!).reverse()
    return {messages: all.slice(Number(query.offset)).slice(0, Number(query.count)), success: true}
  })
  return {url, asked, sent}
}

test('Rocket.Chat is asked for what is new in every room', async () => {
  const history = {
    c1: [
      msg(1, users.chen, '@wang 看下', {tmid: 'm0', mentions: [{_id: 'u1', username: 'wang'}]}), msg(2, users.me, '好的'),
      msg(3, users.chen, 'chen', {t: 'uj'}), msg(4, users.chen, '',
        {file: {_id: 'f', name: 'a.png', type: 'image/png'}, files: [{_id: 'f', name: 'a.png', type: 'image/png', size: 9}],
        attachments: [{title: 'a.png', image_url: '/file-upload/f/a.png'}]}),
      msg(5, users.chen, '[ ](https://chat.example.com/channel/backend?msg=m2) 同意',
        {attachments: [{text: '好的', message_link: 'https://chat.example.com/channel/backend?msg=m2'}]}),
      msg(6, users.chen, '', {alias: 'CI', bot: {i: 'x'}, attachments: [{title: '构建失败', text: 'main 分支'}]}),
    ],
    p1: [msg(7, users.chen, 'xxxx', {t: 'e2e'})], d1: [msg(8, users.chen, '在吗')], l1: [msg(9, users.chen, '客户的')],
  }
  const {url, asked} = rocket(history)
  const r = run('rocketchat', {settings: {server: url, user_id: 'u1'}, secrets, speed: 2000})
  await r.on()
  expect(r.messages.map(brief)).toEqual([
    {chat: 'c1 后端', from: 'u2 陈', id: 'm1', text: '@wang 看下', at: at(1), me: true, thread: 'm0'},
    {chat: 'c1 后端', from: 'u1 王', id: 'm2', text: '好的', at: at(2), self: true},
    {chat: 'c1 后端', from: 'u2 陈', id: 'm4', text: '[图片] a.png', at: at(4), file: 'photo a.png 9'},
    {chat: 'c1 后端', from: 'u2 陈', id: 'm5', text: '同意', at: at(5)},
    {chat: 'c1 后端', from: 'u2 CI', id: 'm6', text: '构建失败\nmain 分支', at: at(6)},
    {chat: 'p1 secret', from: 'u2 陈', id: 'm7', text: '[加密消息，看不到内容]', at: at(7)},
    {chat: 'd1 chen', from: 'u2 陈', id: 'm8', text: '在吗', at: at(8), me: true},
  ])
  history.d1.push(msg(10, users.chen, '还在吗'))
  expect((await r.got(8))[7]!.text).toBe('还在吗')
  await r.until('it keeps where it is', () => r.position === at(10))
  expect(asked.filter(a => a.path === 'channels.history')).toHaveLength(1) // nothing new there
  expect(await r.stop()).toBe(0)
})

test('Rocket.Chat goes on where it was, over several pages, and only after a message is stored', async () => {
  const {url} = rocket({c1: Array.from({length: 120}, (_, i) => msg(100 + i, users.chen, `第 ${i}`)), d1: [msg(300, users.chen, '存不下')]})
  const r = run('rocketchat', {settings: {server: url, user_id: 'u1'}, secrets, speed: 2000, position: at(100)})
  let full = true
  r.refuse = m => (full && m.chat_id === 'd1' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toBe(at(100))
  full = false
  await r.on()
  expect(r.messages.slice(0, 120).map(m => m.text)).toEqual(Array.from({length: 120}, (_, i) => `第 ${i}`))
  expect(r.messages.at(-1)!.text).toBe('存不下')
  expect(r.position).toBe(at(300))
})

test('Rocket.Chat waits when it asked too often, and reads the other rooms when one cannot be read', async () => {
  const {url, asked} = rocket({c1: [msg(1, users.chen, '看不到')], d1: [msg(2, users.chen, '在吗')]},
    (path, n) => (path === 'channels.history' ? 400 : path === 'im.history' && n < 9 ? 429 : 200))
  const r = run('rocketchat', {settings: {server: url, user_id: 'u1'}, secrets, speed: 2000})
  await r.on()
  expect(r.messages.map(m => m.text)).toEqual(['在吗'])
  expect(asked.filter(a => a.path === 'im.history')).toHaveLength(9)
})

test('Rocket.Chat with a wrong token does not try again', async () => {
  const {url} = rocket({})
  const r = run('rocketchat', {settings: {server: url, user_id: 'u1'}, secrets: {token: 'pat-secret'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states[1]).toContain('不认这个登录（401）')
  expect(r.stderr).not.toContain('pat-secret')
})

test('Rocket.Chat sends what the user writes as it is, and goes on when it may not', async () => {
  const {url, sent} = rocket({})
  const r = run('rocketchat', {settings: {server: url, user_id: 'u1'}, secrets})
  await r.on()
  const text = '# *a* a_b __c__ @all @chen 1\\. a || b\n> [x](https://a.example/_y_)'
  expect(await r.send({chat: 'c1', thread: 'm1', reply: 'm2', text})).toBe('m50')
  expect(sent).toEqual([{message: {
    rid: 'c1', tmid: 'm1', msg: '\\# \\*a\\* a_b \\_\\_c\\_\\_ @\u200ball @chen 1\\\\. a |\u200b| b\n\u200b> [x]\u200b(https://a.example/_y_)',
  }}])
  await expect(r.send({chat: 'p1', text: 'x'})).rejects.toThrow('返回 400 房间是只读的')
  expect(await r.send({chat: 'c1', text: 'y'})).toBe('m50')
  expect(sent.at(-1)).toEqual({message: {rid: 'c1', msg: 'y'}})
  expect(sent).toHaveLength(3)
  expect(r.states).toEqual(['connecting', 'on'])
})

test('Rocket.Chat downloads files if the user wants that, and does not show the login to where they are', async () => {
  const {url, asked} = rocket({c1: [msg(1, users.chen, '看图', {files: [{_id: 'f1', name: 'a b.png', type: 'image/png', size: 3}]})]})
  const given = {settings: {server: url, user_id: 'u1'}, secrets}
  const r = run('rocketchat', {...given, files: 100})
  await r.on()
  expect([...r.files]).toEqual([['m1', 'PNG']])
  const files = () => asked.filter(a => a.path.startsWith('/file-upload/')).map(a => a.path)
  expect(files()).toEqual(['/file-upload/f1/a%20b.png'])
  const off = run('rocketchat', given)
  await off.on()
  expect(off.messages).toHaveLength(1)
  expect(files()).toHaveLength(1)
})
