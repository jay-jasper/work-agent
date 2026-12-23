import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'
import {sleep} from '../../src/sync.ts'

const start = Math.floor(Date.now() / 1000) - 600
const at = (n: number) => new Date((start + n) * 1000).toISOString()
const people = {me: {id: 1, email: 'wang@example.com', full_name: '王'}, chen: {id: 2, email: 'chen@example.com', full_name: '陈'},
  li: {id: 3, email: 'li@example.com', full_name: '李'}}
type Person = typeof people.me
const msg = (id: number, from: Person, content: string, to: string | Person[] = '后端', flags: string[] = []) => ({
  id, sender_id: from.id, sender_email: from.email, sender_full_name: from.full_name, timestamp: start + id, content,
    content_type: 'text/x-markdown', client: 'website',
  recipient_id: 9, display_recipient: to, ...(typeof to === 'string' ? {type: 'stream', stream_id: 7, subject: '发布'} : {type: 'private',
    subject: ''}), flags,
})
type Message = ReturnType<typeof msg>
const secrets = {key: 'k-1'}

function zulip(history: Message[]) {
  const asked: {path: string; query: Record<string, string>}[] = []
  let queue = 0
  let events: object[] = []
  let forgotten = false
  const url = fake(async (path, req) => {
    if (path === '/user_uploads/temporary/1') return new Response(req.headers.has('authorization') ? 'leak' : 'PNG')
    path = path.replace('/api/v1/', '')
    const query = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(await req.text()) : new URL(req.url).searchParams)
    asked.push({path, query})
    const ok = (o: object) => ({result: 'success', msg: '', ...o})
    if (req.headers.get('authorization') !== `Basic ${btoa('wang@example.com:k-1')}`) {
      return Response.json({result: 'error', msg: 'Invalid API key', code: 'INVALID_API_KEY'}, {status: 401})
    }
    if (path === 'users/me') return ok({user_id: 1, email: 'wang@example.com', full_name: '王'})
    if (path === 'register') {
      events = []
      forgotten = false
      return ok({queue_id: `q${++queue}`, last_event_id: -1})
    }
    if (path === 'messages' && req.method === 'POST') {
      return query.to === '8' ? Response.json({result: 'error', msg: '你不能在这里发', code: 'BAD_REQUEST'}, {status: 400}) : ok({id: 50})
    }
    if (path.startsWith('user_uploads/')) return ok({url: '/user_uploads/temporary/1'})
    if (path === 'messages') {
      const newest = query.anchor === 'newest'
      const anchor = newest ? Infinity : Number(query.anchor)
      const [before, after] = [history.filter(m => m.id < anchor).slice(-Number(query.num_before) || history.length),
        history.filter(m => m.id >= anchor)]
      if (query.num_before !== '0') return ok({messages: before, anchor, found_newest: newest, found_oldest: before[0] === history[0],
        history_limited: false})
      const some = after.slice(0, Number(query.num_after))
      return ok({messages: some, anchor, found_newest: some.length === after.length, found_oldest: false, history_limited: false})
    }
    for (let i = 0; i < 300 && !req.signal.aborted; i++) {
      if (forgotten || query.queue_id !== `q${queue}`) {
        return Response.json({result: 'error', msg: 'Bad event queue ID', code: 'BAD_EVENT_QUEUE_ID', queue_id: query.queue_id}, {status: 400})
      }
      const some = events.filter(e => (e as {id: number}).id > Number(query.last_event_id))
      if (some.length > 0) return ok({events: some, queue_id: query.queue_id})
      await sleep(10)
    }
    return ok({events: [{type: 'heartbeat', id: events.length}]})
  })
  return {
    url, asked, forget: () => { forgotten = true },
    write: ({flags, ...message}: Message, seen = true) => {
      history.push({flags, ...message})
      if (seen) events.push({type: 'message', id: events.length, message, flags})
    },
  }
}

test('Zulip hands over what was missed and what is written', async () => {
  const z = zulip([
    msg(-90_000, people.chen, '太旧'), msg(1, people.chen, '@**王|1** 看下 #**后端>发布**', '后端', ['mentioned']), msg(2, people.me, '好的'),
    msg(3, people.chen, '[a.png](/user_uploads/2/ab/a.png)'), msg(4, people.chen, '见 [方案.pdf](/user_uploads/2/ab/x.pdf)', [people.me, people.chen]),
    msg(5, {id: 6, email: 'notification-bot@zulip.com', full_name: 'Notification Bot'}, '话题改名了'),
  ])
  const r = run('zulip', {settings: {server: z.url, email: 'wang@example.com'}, secrets})
  await r.on()
  z.write(msg(6, people.li, '一起吃饭？', [people.li, people.me, people.chen]))
  z.write(msg(7, people.chen, '@**王** 在吗', '后端', ['mentioned']))
  const group = {chat: 'dm:1,2,3 李、陈', from: '3 李', id: '6', text: '一起吃饭？', at: at(6)}
  expect((await r.got(6)).map(brief)).toEqual([
    {chat: '7 后端', from: '2 陈', id: '1', text: '@王 看下 #后端>发布', at: at(1), me: true, thread: '发布'},
    {chat: '7 后端', from: '1 王', id: '2', text: '好的', at: at(2), self: true, thread: '发布'},
    {chat: '7 后端', from: '2 陈', id: '3', text: '[图片] a.png', at: at(3), thread: '发布', file: 'photo a.png 0'},
    {chat: 'dm:1,2 陈', from: '2 陈', id: '4', text: '见 方案.pdf', at: at(4), me: true, file: 'document 方案.pdf 0'},
    group,
    {chat: '7 后端', from: '2 陈', id: '7', text: '@王 在吗', at: at(7), me: true, thread: '发布'},
  ])
  await r.until('it keeps where it is', () => r.position === 7)
  expect(await r.stop()).toBe(0)
})

test('Zulip gets what was written while the server had forgotten it', async () => {
  const z = zulip([msg(1, people.chen, '早')])
  const r = run('zulip', {settings: {server: z.url, email: 'wang@example.com'}, secrets})
  await r.on()
  z.write(msg(2, people.chen, '没赶上'), false)
  z.forget()
  expect((await r.got(2))[1]!.text).toBe('没赶上')
  await r.until('it listens again', () => z.asked.filter(a => a.path === 'register').length === 2)
  expect(r.states.some(s => s.startsWith('retrying'))).toBe(false)
})

test('Zulip goes on where it was, over several pages, and only after a message is stored', async () => {
  const z = zulip(Array.from({length: 1500}, (_, i) => msg(i + 1, people.chen, `第 ${i + 1}`)))
  const r = run('zulip', {settings: {server: z.url, email: 'wang@example.com'}, secrets, position: 100})
  let full = true
  r.refuse = m => (full && m.text === '第 1200' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toBe(1199)
  full = false
  expect((await r.got(1400)).map(m => m.text)).toEqual(Array.from({length: 1400}, (_, i) => `第 ${i + 101}`))
})

test('Zulip with a wrong key does not try again', async () => {
  const z = zulip([])
  const r = run('zulip', {settings: {server: z.url, email: 'wang@example.com'}, secrets: {key: 'k-secret'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states[1]).toContain('不认这个登录（401）')
  expect(r.stderr).not.toContain('k-secret')
})

test('Zulip: a message made to do harm does not hold up the others', async () => {
  const z = zulip([msg(1, people.chen, '[](/user_uploads/1/%ZZ)'), msg(2, people.chen, '后面的')])
  const r = run('zulip', {settings: {server: z.url, email: 'wang@example.com'}, secrets})
  await r.until('the second is there', () => r.messages.length === 2)
  expect(r.messages.map(m => m.text)).toEqual(['[文件] %ZZ', '后面的'])
})

test('Zulip sends what the user writes as it is, and goes on when it may not', async () => {
  const z = zulip([])
  const r = run('zulip', {settings: {server: z.url, email: 'wang@example.com'}, secrets})
  await r.on()
  const text = '*a* a_b @**all** $1 &lt; a && b\n> [x](https://a.example/*y)'
  const content = '&#42;a&#42; a_b @&#42;&#42;all&#42;&#42; $1 &#38;lt; a && b\n&#62; &#91;x](https://a.example/*y)'
  expect(await r.send({chat: '7', thread: '发布', reply: '1', text})).toBe('50')
  expect(await r.send({chat: 'dm:1,2', text: '好'})).toBe('50')
  await expect(r.send({chat: '8', thread: '发布', text: 'x'})).rejects.toThrow('返回 400 你不能在这里发')
  z.write(msg(50, people.me, content))
  expect((await r.got(1)).map(m => [m.message_id, m.text])).toEqual([['50', text]])
  expect(z.asked.filter(a => a.path === 'messages' && a.query.content).map(a => a.query)).toEqual([
    {type: 'stream', to: '7', topic: '发布', content}, {type: 'direct', to: '[1,2]', content: '好'}, {type: 'stream', to: '8', topic: '发布', content: 'x'},
  ])
  expect(r.states).toEqual(['connecting', 'on'])
})

test('Zulip downloads files if the user wants that', async () => {
  const z = zulip([msg(1, people.chen, '[a.png](/user_uploads/2/ab/a.png)'), msg(2, people.chen, '[b.png](/user_uploads/../users/me)')])
  const given = {settings: {server: z.url, email: 'wang@example.com'}, secrets}
  const r = run('zulip', {...given, files: 100})
  await r.on()
  expect(r.messages).toHaveLength(2)
  expect([...r.files]).toEqual([['1', 'PNG']])
  const uploads = () => z.asked.filter(a => a.path.startsWith('user_uploads/')).map(a => a.path)
  expect(uploads()).toEqual(['user_uploads/2/ab/a.png'])
  const off = run('zulip', given)
  await off.on()
  expect(off.messages).toHaveLength(2)
  expect(uploads()).toHaveLength(1)
})
