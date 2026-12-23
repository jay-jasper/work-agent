import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'

const start = Date.now() - 600_000
const at = (n: number) => new Date(start + n * 1000).toISOString()
const post = (n: number, user_id: string, message: string, extra: object = {}) =>
  ({id: `p${n}`, create_at: start + n * 1000, update_at: start + n * 1000, delete_at: 0, user_id, root_id: '', message, type: '', props: {},
    metadata: {}, ...extra})
type Post = ReturnType<typeof post>
const secrets = {token: 'pat-1'}
const me = {id: 'u1', username: 'wang.w', first_name: '', last_name: '', nickname: '王'}
const users: Record<string, object> = {
  me, u1: me, u2: {id: 'u2', username: 'chen', first_name: '小', last_name: '陈', nickname: ''},
}

function mattermost(history: Record<string, Post[]>, fail: Record<string, number> = {}) {
  const asked: string[] = []
  const sent: unknown[] = []
  const url = fake(async (path, req) => {
    path = path.replace('/api/v4', '')
    const {searchParams: query, search} = new URL(req.url)
    asked.push(path + search)
    if (req.headers.get('authorization') !== 'Bearer pat-1') return Response.json({id: 'api.context.session_expired.app_error'}, {status: 401})
    if (fail[path]) return Response.json({id: 'x', message: 'no'}, {status: fail[path]})
    if (path === '/posts') {
      const body = await req.json() as {channel_id: string}
      sent.push(body)
      return body.channel_id === 'c1' ? Response.json({id: 'p50'}, {status: 201}) : Response.json({id: 'x', message: '太长'}, {status: 400})
    }
    if (path.startsWith('/files/')) return new Response(path.slice(7))
    if (path === '/users/me/channels') {
      const last = (id: string) => history[id]?.at(-1)?.create_at ?? 0
      return [
        {id: 'c1', type: 'O', name: 'backend', display_name: '后端', last_post_at: last('c1')},
        {id: 'd1', type: 'D', name: 'u1__u2', display_name: '', last_post_at: last('d1')},
      ]
    }
    if (path.startsWith('/users/')) return users[path.slice(7)] ?? Response.json({id: 'x'}, {status: 404})
    const all = history[path.split('/')[2]!]!.toReversed()
    const size = Number(query.get('per_page'))
    const some = all.slice(Number(query.get('page')) * size).slice(0, size)
    return {order: some.map(p => p.id), posts: Object.fromEntries(some.map(p => [p.id, p])), next_post_id: '', prev_post_id: ''}
  })
  return {url, asked, sent}
}

test('Mattermost is asked for what is new in every channel', async () => {
  const history = {
    c1: [
      post(1, 'u2', '@wang.w. 看下', {root_id: 'p0'}), post(2, 'u1', '好的'), post(3, 'u2', 'chen joined the channel.', {type: 'system_join_channel'}),
      post(4, 'u2', '', {metadata: {files: [{id: 'f1', name: 'a.png', size: 9, mime_type: 'image/png'}]}}), post(5, 'u2', '@wang.wu 不是我'),
      post(6, 'u1', '', {props: {from_webhook: 'true', override_username: 'CI', attachments: [{title: '构建失败', text: 'main 分支'}]}}),
    ],
    d1: [post(7, 'u2', '在吗')],
  }
  const {url, asked} = mattermost(history)
  const r = run('mattermost', {settings: {server: url}, secrets, speed: 2000})
  await r.on()
  expect(r.messages.map(brief)).toEqual([
    {chat: 'c1 后端', from: 'u2 小 陈', id: 'p1', text: '@wang.w. 看下', at: at(1), me: true, thread: 'p0'},
    {chat: 'c1 后端', from: 'u1 王', id: 'p2', text: '好的', at: at(2), self: true},
    {chat: 'c1 后端', from: 'u2 小 陈', id: 'p4', text: '[图片] a.png', at: at(4), file: 'photo a.png 9'},
    {chat: 'c1 后端', from: 'u2 小 陈', id: 'p5', text: '@wang.wu 不是我', at: at(5)},
    {chat: 'c1 后端', from: 'u1 CI', id: 'p6', text: '构建失败\nmain 分支', at: at(6)},
    {chat: 'd1 小 陈', from: 'u2 小 陈', id: 'p7', text: '在吗', at: at(7), me: true},
  ])
  const before = asked.filter(p => p.startsWith('/channels/c1')).length
  history.d1.push(post(8, 'u2', '还在吗'))
  expect((await r.got(7))[6]!.text).toBe('还在吗')
  expect(asked.filter(p => p.startsWith('/channels/c1'))).toHaveLength(before) // nothing new there
  const channels = () => (r.position as {channels: Record<string, number>}).channels
  await r.until('it keeps where it is', () => channels().d1 === start + 8000)
  expect(channels()).toEqual({c1: start + 6000, d1: start + 8000})
  expect(await r.stop()).toBe(0)
})

test('Mattermost goes on where it was, over several pages, and only after a message is stored', async () => {
  const {url} = mattermost({c1: Array.from({length: 450}, (_, i) => post(i / 10, 'u2', `第 ${i}`)), d1: [post(60, 'u2', '存不下')]})
  const r = run('mattermost', {settings: {server: url}, secrets, speed: 2000, position: {since: start - 1000, channels: {c1: start + 2000}}})
  let full = true
  r.refuse = m => (full && m.chat_id === 'd1' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toEqual({since: start - 1000, channels: {c1: start + 44_900}})
  full = false
  expect((await r.got(430)).map(m => m.text)).toEqual([...Array.from({length: 429}, (_, i) => `第 ${i + 21}`), '存不下'])
})

test('Mattermost reads the other channels when one cannot be read', async () => {
  const {url} = mattermost({c1: [post(1, 'u2', '看不到')], d1: [post(2, 'u2', '在吗')]}, {'/channels/c1/posts': 403})
  const r = run('mattermost', {settings: {server: url}, secrets, speed: 2000})
  await r.on()
  expect(r.messages.map(m => m.text)).toEqual(['在吗'])
})

test('Mattermost with a wrong token does not try again', async () => {
  const {url} = mattermost({})
  const r = run('mattermost', {settings: {server: url}, secrets: {token: 'pat-secret'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states[1]).toContain('不认这个登录（401）')
  expect(r.stderr).not.toContain('pat-secret')
})

test('Mattermost sends what the user writes as it is, and goes on when it may not', async () => {
  const {url, sent} = mattermost({}, {})
  const r = run('mattermost', {settings: {server: url}, secrets})
  await r.on()
  const text = '# *a* a_b __c__ @all @chen `x` \\* C:\\d\n> [x](https://a.example/_y_)'
  expect(await r.send({chat: 'c1', thread: 'p1', reply: 'p2', text})).toBe('p50')
  expect(sent).toEqual([{
    channel_id: 'c1', root_id: 'p1', message: '\\# \\*a\\* a_b \\_\\_c\\_\\_ @\u200ball @chen \\`x\\` \\\\\\* C:\\d\n\\> \\[x](https://a.example/_y_)',
  }])
  await expect(r.send({chat: 'c2', text: 'x'})).rejects.toThrow('返回 400 太长')
  expect(await r.send({chat: 'c1', text: 'y'})).toBe('p50')
  expect(sent.at(-1)).toEqual({channel_id: 'c1', message: 'y'})
  expect(sent).toHaveLength(3)
  expect(r.states).toEqual(['connecting', 'on'])
})

test('Mattermost downloads files if the user wants that', async () => {
  const files = [{id: 'f1', name: 'a.png', size: 2, mime_type: 'image/png'}]
  const {url, asked} = mattermost({c1: [post(1, 'u2', '看图', {metadata: {files}})]})
  const r = run('mattermost', {settings: {server: url}, secrets, files: 100})
  await r.on()
  expect([...r.files]).toEqual([['p1', 'f1']])
  asked.length = 0
  const off = run('mattermost', {settings: {server: url}, secrets})
  await off.on()
  expect(off.messages).toHaveLength(1)
  expect(asked.filter(a => a.startsWith('/files/'))).toEqual([])
})
