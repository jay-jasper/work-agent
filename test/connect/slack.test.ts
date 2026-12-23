import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'

const now = Math.floor(Date.now() / 1000) - 600
const ts = (n: number) => `${now + n}.000100`
const at = (n: number) => new Date((now + n) * 1000).toISOString()
const users: Record<string, string> = {U1: '我', U2: '陈', U3: '李'}

function slack(history: Record<string, object[]>, o: {fail?: string; socket?: Bun.WebSocketHandler<unknown>; more?: (method: string) => unknown} = {}) {
  const asked: Record<string, string>[] = []
  const url = fake(async (path, req, server) => {
    if (path === '/socket') return server.upgrade(req, {data: {}}) ? undefined : new Response('', {status: 400})
    const method = path.replace('/api/', '')
    const args = Object.fromEntries(new URLSearchParams(await req.text()))
    asked.push({method, token: req.headers.get('authorization') ?? '', ...args})
    if (o.fail) return {ok: false, error: o.fail}
    if (path.startsWith('/files/')) return new Response(req.headers.get('authorization') === 'Bearer xoxp-1' ? 'PNG' : '<!DOCTYPE html>')
    if (method === 'chat.postMessage') return args.channel === 'C1' ? {ok: true, ts: ts(50)} : {ok: false, error: 'missing_scope'}
    if (method === 'auth.test') return {ok: true, user_id: 'U1'}
    if (method === 'users.info') return {ok: true, user: {real_name: users[args.user!]}}
    if (method === 'apps.connections.open') return {ok: true, url: `${url.replace('http', 'ws')}/socket`}
    if (method === 'users.conversations') {
      return args.cursor ? {ok: true, channels: [{id: 'D1', is_im: true, user: 'U2'}]} : {ok: true, channels: [{id: 'C1', name: 'backend'}], response_metadata: {next_cursor: 'x'}}
    }
    return {ok: true, messages: (history[args.channel!] ?? []).filter(m => (m as {ts: string}).ts > args.oldest!)}
  }, o.socket)
  return {url, asked}
}

const history = {
  C1: [
    {ts: ts(5), user: 'U3', text: '', files: [{name: 'a.png', mimetype: 'image/png', size: 9}]},
    {ts: ts(4), user: 'U2', subtype: 'channel_join', text: 'joined'},
    {ts: ts(3), user: 'U1', text: '好的'},
    {ts: ts(2), user: 'U2', text: '<@U1> 看下 <https://a.example/x|这个> &lt;b&gt;', thread_ts: ts(1)},
  ],
  D1: [{ts: ts(6), user: 'U2', text: '在吗'}],
}

test('Slack is asked for what is new in every channel', async () => {
  const {url, asked} = slack(history)
  const r = run('slack', {hosts: {'slack.com': url}, speed: 2000, secrets: {token: 'xoxp-1'}})
  expect((await r.got(4)).map(brief)).toEqual([
    {chat: 'C1 backend', from: 'U2 陈', id: ts(2), text: '@我 看下 这个 https://a.example/x <b>', at: at(2), me: true, thread: ts(1)},
    {chat: 'C1 backend', from: 'U1 我', id: ts(3), text: '好的', at: at(3), self: true},
    {chat: 'C1 backend', from: 'U3 李', id: ts(5), text: '[图片] a.png', at: at(5), file: 'photo a.png 9'},
    {chat: 'D1 陈', from: 'U2 陈', id: ts(6), text: '在吗', at: at(6), me: true},
  ])
  await r.on()
  expect(r.position).toEqual({since: expect.any(String), seen: {C1: ts(5), D1: ts(6)}})
  history.D1.unshift({ts: ts(9), user: 'U2', text: '还在吗'})
  expect((await r.got(5))[4]!.text).toBe('还在吗')
  expect(asked.every(a => a.token === 'Bearer xoxp-1')).toBe(true)
  expect(await r.stop()).toBe(0)
  history.D1.shift()
})

test('Slack goes on where it was, and only after a message is stored', async () => {
  const {url} = slack(history)
  const r = run('slack', {hosts: {'slack.com': url}, speed: 2000, secrets: {token: 'x'}, position: {since: ts(0), seen: {C1: ts(3)}}})
  let full = true
  r.refuse = m => (full && m.chat_id === 'D1' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toEqual({since: ts(0), seen: {C1: ts(5)}}) // that of D1 is still to come
  full = false
  expect((await r.got(2)).map(m => m.message_id)).toEqual([ts(5), ts(6)])
})

test('Slack with a wrong token does not try again', async () => {
  const {url} = slack({}, {fail: 'invalid_auth'})
  const r = run('slack', {hosts: {'slack.com': url}, secrets: {token: 'xoxp-secret'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toEqual(['connecting', 'failed Slack auth.test 出错: invalid_auth'])
  expect(r.stderr).not.toContain('xoxp-secret')
})

test('Slack sends messages itself with an app token', async () => {
  const acks: string[] = []
  const {url, asked} = slack({D1: history.D1}, {socket: {
    open: ws => {
      ws.send(JSON.stringify({type: 'hello'}))
      ws.send(JSON.stringify({type: 'events_api', envelope_id: 'e1', payload: {event: {type: 'message', channel: 'C1', ts: ts(8), thread_ts: ts(1), user: 'U2', text: '<@U1> 在串里'}}}))
      ws.send(JSON.stringify({type: 'events_api', envelope_id: 'e2', payload: {event: {type: 'message', channel: 'C1', ts: ts(9), user: 'U3', text: '好'}}}))
    },
    message: (ws, m) => {
      acks.push((JSON.parse(String(m)) as {envelope_id: string}).envelope_id)
      if (acks.length === 2) ws.close()
    },
  }})
  const r = run('slack', {hosts: {'slack.com': url}, secrets: {token: 'xoxp-1', app_token: 'xapp-1'}})
  expect((await r.got(3)).map(m => [m.text, m.is_mention_me, m.chat_name])).toEqual([['在吗', true, '陈'], ['@我 在串里', true, 'backend'], ['好', false, 'backend']])
  await r.until('it connects again', () => r.states.filter(s => s === 'on').length > 1)
  expect(acks.slice(0, 2)).toEqual(['e1', 'e2'])
  expect(r.position).toMatchObject({seen: {D1: ts(6), C1: ts(9)}})
  expect(asked.find(a => a.method === 'apps.connections.open')!.token).toBe('Bearer xapp-1')
})

test('Slack is not told that it has what came behind a message that was not stored', async () => {
  const say = (id: string, n: number, text: string) => JSON.stringify({type: 'events_api', envelope_id: id, payload: {event: {type: 'message', channel: 'C1', ts: ts(n), user: 'U2', text}}})
  const acks: string[] = []
  let opened = 0
  const {url} = slack({}, {socket: {
    open: ws => {
      ws.send(JSON.stringify({type: 'hello'}))
      if (opened++ === 0) for (const m of [say('e1', 8, '第一条'), say('e2', 9, '第二条')]) ws.send(m)
    },
    message: (_, m) => { acks.push((JSON.parse(String(m)) as {envelope_id: string}).envelope_id) },
  }})
  const r = run('slack', {hosts: {'slack.com': url}, secrets: {token: 'xoxp-1', app_token: 'xapp-1'}})
  r.refuse = m => (m.text === '第一条' ? '磁盘满了' : '')
  await r.until('it connects again', () => r.states.filter(s => s === 'on').length > 1)
  expect(acks).toEqual([])
  expect((r.position as {seen: object}).seen).not.toHaveProperty('C1', ts(9))
})

test('Slack sends what the user writes, and goes on when it may not', async () => {
  const {url, asked} = slack({})
  const r = run('slack', {hosts: {'slack.com': url}, secrets: {token: 'xoxp-1'}})
  await r.on()
  expect(await r.send({chat: 'C1', thread: ts(1), reply: ts(2), text: 'a < b & <!channel>'})).toBe(ts(50))
  expect(asked.find(a => a.method === 'chat.postMessage')).toMatchObject({channel: 'C1', thread_ts: ts(1), text: 'a &lt; b &amp; &lt;!channel&gt;'})
  await expect(r.send({chat: 'C2', text: 'x'})).rejects.toThrow('missing_scope')
  expect(await r.send({chat: 'C1', text: 'y'})).toBe(ts(50))
  expect(r.states.some(s => s.startsWith('failed'))).toBe(false)
})

test('Slack downloads files if the user wants that', async () => {
  const file = {name: 'a.png', mimetype: 'image/png', size: 3, url_private_download: 'https://files.slack.com/files/a.png'}
  const {url} = slack({C1: [
    {ts: ts(3), user: 'U2', text: '别处的', files: [{...file, url_private_download: 'https://evil.example/a.png'}]},
    {ts: ts(2), user: 'U2', text: '太大', files: [{...file, size: 1000}]}, {ts: ts(1), user: 'U2', text: '看图', files: [file]},
  ]})
  const hosts = {'slack.com': url, 'files.slack.com': url, 'evil.example': url}
  const r = run('slack', {hosts, secrets: {token: 'xoxp-1'}, files: 100})
  await r.got(3)
  expect([...r.files]).toEqual([[ts(1), 'PNG']])
  const off = run('slack', {hosts, secrets: {token: 'xoxp-1'}})
  await off.got(3)
  expect(off.files.size).toBe(0)
})
