import {expect, test} from 'bun:test'
import {tempDir} from '../flow/git.ts'
import {brief, fake, run} from './bench.ts'

const G = 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5'
const author = (id: string, username: string, more = {}) => ({id, member_openid: id, member_role: 'member', username, bot: false, ...more})
const at = '2026-07-21T10:00:00+08:00'
const iso = new Date(at).toISOString()
const face = `<faceType=1,faceId="13",ext="${btoa(String.fromCharCode(...new TextEncoder().encode('{"text":"呲牙"}')))}">`
const events: [string, object][] = [
  ['READY', {version: 1, session_id: 's1', user: {id: '61', username: '测试机器人', bot: true}, shard: [0, 1]}],
  ['GROUP_AT_MESSAGE_CREATE', {id: 'm1', author: author('A1', '小明'), content: ' /今日天气 ', group_openid: G, message_type: 0, timestamp: at}],
  ['GROUP_MESSAGE_CREATE', {id: 'm2', author: author('A2', '小红', {member_nickname: '红'}), content: `<@A1> 早${face}`, group_openid: G, timestamp: at,
    mentions: [author('A1', '小明')]}],
  ['GROUP_MESSAGE_CREATE', {id: 'm3', author: author('A9', '测试机器人', {bot: true}), content: '机器人自己说的', group_openid: G, timestamp: at}],
  ['GROUP_ADD_ROBOT', {group_openid: G, op_member_openid: 'A1', timestamp: 1}],
  ['C2C_MESSAGE_CREATE', {id: 'm4', author: {id: 'C1C1C1C1', user_openid: 'C1C1C1C1', username: '', bot: false}, content: '', timestamp: at,
    attachments: [{content_type: 'image/jpeg', filename: 'photo.jpg', url: 'https://multimedia.nt.qq.com.cn/download?rkey=r', width: 1, height: 1, size: 256}]}],
  ['AT_MESSAGE_CREATE', {id: 'm5', author: {id: '1234', username: 'abc', bot: false}, channel_id: '100010', guild_id: '187', content: '<@!61> 在吗',
    timestamp: at, mentions: [{id: '61', username: '测试机器人'}]}],
  ['DIRECT_MESSAGE_CREATE', {id: 'm6', author: {id: '1234', username: 'abc', bot: false},
    channel_id: '100011', guild_id: '188', content: '私信', timestamp: at}],
]

function qq(o: {login?: object; close?: number; sent?: (path: string, body: Record<string, unknown>) => unknown} = {}) {
  const said: {op: number; d: Record<string, unknown>}[] = []
  const asked: string[] = []
  const url = fake((path, req, server) => {
    if (o.sent && path.endsWith('/messages')) {
      expect([req.method, req.headers.get('authorization')]).toEqual(['POST', 'QQBot ACCESS'])
      return req.json().then(body => o.sent!(path, body as Record<string, unknown>))
    }
    if (path === '/websocket/') return server.upgrade(req, {data: {}}) ? undefined : new Response('', {status: 400})
    asked.push(`${path} ${req.headers.get('authorization') ?? ''}`.trim())
    if (path === '/app/getAppAccessToken') return o.login ?? {access_token: 'ACCESS', expires_in: '7200'}
    if (path === '/gateway') return {url: 'wss://api.bot.qq.com/websocket/'}
    if (path === `/v2/groups/${G}/info`) return {group_openid: G, group_name: '读书分享会'}
    return new Response('{"code":11253}', {status: 400})
  }, {
    open: ws => { ws.send(JSON.stringify({op: 10, d: {heartbeat_interval: 3000}})) },
    message: (ws, raw) => {
      const f = JSON.parse(String(raw)) as {op: number; d: Record<string, unknown>}
      said.push(f)
      if (f.op === 1) ws.send('{"op":11}')
      if (f.op === 2 && o.close) return ws.close(o.close, 'closed')
      if (f.op === 6 && f.d.session_id === 'gone') return void ws.send('{"op":9,"d":false}')
      if (f.op !== 2 && f.op !== 6) return
      const from = f.op === 6 ? Number(f.d.seq) : 0
      events.forEach(([t, d], i) => { if (i >= from) ws.send(JSON.stringify({op: 0, s: i + 1, t, d})) })
      if (f.op === 6) ws.send(JSON.stringify({op: 0, s: events.length + 1, t: 'RESUMED', d: ''}))
    },
  })
  return {hosts: {'api.bot.qq.com': url}, said, asked}
}
const given = {settings: {app_id: '1'}, secrets: {secret: 'top-secret'}}

test('QQ sends what is said to the bot and in its groups', async () => {
  const {hosts, said, asked} = qq()
  const r = run('qq', {hosts, ...given})
  expect((await r.got(5)).map(brief)).toEqual([
    {chat: `${G} 读书分享会`, from: 'A1 小明', id: 'm1', text: '/今日天气', at: iso, me: true},
    {chat: `${G} 读书分享会`, from: 'A2 红', id: 'm2', text: '@小明 早[呲牙]', at: iso},
    {chat: 'C1C1C1C1 QQ 用户 C1C1C1', from: 'C1C1C1C1 QQ 用户 C1C1C1', id: 'm4', text: '[图片] photo.jpg', at: iso, me: true, file: 'photo photo.jpg 256'},
    {chat: '100010 QQ 频道 100010', from: '1234 abc', id: 'm5', text: '@测试机器人 在吗', at: iso, me: true},
    {chat: '188 abc', from: '1234 abc', id: 'm6', text: '私信', at: iso, me: true},
  ])
  expect(said[0]).toMatchObject({op: 2, d: {token: 'QQBot ACCESS', intents: (1 << 30) | (1 << 12) | (1 << 25), shard: [0, 1]}})
  await r.until('the heart beats', () => said.some(s => s.op === 1))
  expect(r.position).toEqual({session: 's1', seq: 8, me: '测试机器人'})
  expect(asked.filter(a => a.startsWith('/v2/groups')).length).toBe(1)
  expect(await r.stop()).toBe(0)
})

test('QQ goes on behind the last message that is stored', async () => {
  const {hosts, said} = qq()
  const r = run('qq', {hosts, ...given})
  let full = true
  r.refuse = m => (full && m.message_id === 'm4' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toEqual({session: 's1', seq: 5, me: '测试机器人'})
  full = false
  expect((await r.got(5)).map(m => m.message_id)).toEqual(['m1', 'm2', 'm4', 'm5', 'm6'])
  expect(said.find(s => s.op === 6)!.d).toEqual({token: 'QQBot ACCESS', session_id: 's1', seq: 5})
})

test('QQ begins anew when the session is gone', async () => {
  const {hosts, said} = qq()
  const r = run('qq', {hosts, ...given, position: {session: 'gone', seq: 3, me: 'x'}})
  await r.got(5)
  expect(said.filter(s => s.op !== 1).map(s => s.op)).toEqual([6, 2])
})

test('QQ with a wrong secret or a banned bot does not try again', async () => {
  const r = run('qq', {hosts: qq({login: {code: 100016, message: 'invalid appid or secret'}}).hosts, ...given})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toEqual(['connecting', 'failed QQ 不认这个机器人，检查 AppID 和 AppSecret'])
  const r2 = run('qq', {hosts: qq({close: 4915}).hosts, ...given})
  await r2.until('it gives up', () => r2.states.some(s => s.startsWith('failed')))
  expect(r2.states.at(-1)).toContain('封禁')
  expect(r.stderr + r2.stderr).not.toContain('top-secret')
})

test('QQ answers where a message came from, also after a new start', async () => {
  const sent: {path: string; body: Record<string, unknown>}[] = []
  const {hosts} = qq({sent: (path, body) => { sent.push({path, body}); return {id: `r${sent.length}`, timestamp: at} }})
  const data = tempDir()
  const first = run('qq', {hosts, data, ...given})
  await first.got(5)
  await first.stop()
  const r = run('qq', {hosts, data, ...given, position: first.position})
  await r.on()
  const text = '1 < 2 & <@A1> <qqbot-at-everyone /> @everyone'
  const [group, channel] = ['1 < 2 & <\u200b@A1> <\u200bqqbot-at-everyone /> @\u200beveryone', '1 &lt; 2 &amp; &lt;@A1&gt; &lt;qqbot-at-everyone /&gt; @\u200beveryone']
  for (const [i, [chat, reply]] of [[G, 'm1'], ['C1C1C1C1', 'm4'], ['100010', 'm5'], ['188', 'm6']].entries()) {
    expect(await r.send({chat: chat!, reply: reply!, text})).toBe(`r${i + 1}`)
  }
  const seq = expect.any(Number) as number
  expect(sent).toEqual([
    {path: `/v2/groups/${G}/messages`, body: {content: group, msg_type: 0, msg_id: 'm1', msg_seq: seq}},
    {path: '/v2/users/C1C1C1C1/messages', body: {content: group, msg_type: 0, msg_id: 'm4', msg_seq: seq}},
    {path: '/channels/100010/messages', body: {content: channel, msg_id: 'm5'}}, {path: '/dms/188/messages', body: {content: channel, msg_id: 'm6'}},
  ])
  await expect(r.send({chat: 'new', text: 'x'})).rejects.toThrow('要对方再给机器人发一条')
})

test('QQ sends without the answered message when that is too old, and goes on when it may not', async () => {
  const sent: Record<string, unknown>[] = []
  let answers: unknown[] = []
  const {hosts} = qq({sent: (_, body) => { sent.push(body); return answers.shift() }})
  const r = run('qq', {hosts, ...given})
  await r.got(5)
  const no = (err_code: number, message: string) => Response.json({code: 1, err_code, message}, {status: 400})
  answers = [no(40034005, '回复消息msg_id已过期'), {id: 'r1'}]
  expect(await r.send({chat: G, reply: 'm1', text: 'x'})).toBe('r1')
  expect(sent.map(b => b.msg_id)).toEqual(['m1', undefined])
  answers = [no(40034128, '次数超限'), no(40034105, '主动消息发送失败，无权限')]
  await expect(r.send({chat: G, reply: 'm1', text: 'x'})).rejects.toThrow('这条消息太久了，或者回过太多次，QQ 不让机器人再回: 主动消息发送失败，无权限（40034105）')
  answers = [no(40054007, '消息长度超限')]
  await expect(r.send({chat: G, reply: 'm1', text: 'x'})).rejects.toThrow('QQ 没有发: 消息长度超限（40054007）')
  answers = [new Response('<html>', {status: 502})]
  await expect(r.send({chat: G, reply: 'm1', text: 'x'})).rejects.toThrow('api.bot.qq.com 返回 502')
  answers = [Response.json({code: 304023, message: 'push message is waiting for audit now'}, {status: 202})]
  expect(await r.send({chat: '100010', reply: 'm5', text: 'x'})).toBe('')
  expect(sent.length).toBe(7)
  expect(r.states).toEqual(['connecting', 'on'])
})

test('QQ downloads files if the user wants that', async () => {
  let loaded = 0
  const cdn = fake((path, req) => {
    loaded++
    expect(req.headers.get('authorization')).toBeNull()
    return new Response(`JPG ${path}${new URL(req.url).search}`)
  })
  const hosts = {...qq().hosts, 'multimedia.nt.qq.com.cn': cdn}
  const r = run('qq', {hosts, ...given, files: 1000})
  await r.got(5)
  expect([...r.files]).toEqual([['m4', 'JPG /download?rkey=r']])
  const off = run('qq', {hosts, ...given})
  await off.got(5)
  expect([off.files.size, loaded]).toEqual([0, 1])
})
