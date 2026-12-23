import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'

const EPOCH = 1_420_070_400_000
const NOW = Date.now()
/** An id of n seconds ago. */
const id = (ago: number, n = 0) => String((BigInt(NOW - ago * 1000 - EPOCH) << 22n) + BigInt(n))
const iso = (ago: number) => new Date(NOW - ago * 1000).toISOString()
const user = (n: string, username: string, global_name: string | null = null) => ({id: n, username, global_name})
const BOT = {...user('900', 'bot'), bot: true}
const said = (ago: number, channel_id: string, content: string, more = {}) =>
  ({
    id: id(ago), channel_id, author: user('1', 'chen', '陈'), content, timestamp: iso(ago), type: 0,
    mentions: [], attachments: [], embeds: [], ...more,
  })
type Said = ReturnType<typeof said>

function discord(history: Record<string, Said[]>, o: {
  live?: Said[]; close?: number; status?: number; old?: object[]; resumed?: (seq: number) => Said[] | undefined
} = {}) {
  const frames: {op: number; d: Record<string, unknown>}[] = []
  const asked: string[] = []
  const sent: {path: string; body: unknown}[] = []
  const last = (c: string) => history[c]?.map(m => m.id).sort().at(-1) ?? null
  const guild = () => ({
    id: 'G1', name: '服务器', roles: [{id: '77', name: '管理员'}], unavailable: false,
    channels: [
      {id: '10', type: 0, name: 'general', last_message_id: last('10')}, {id: '11', type: 0, name: 'secret', last_message_id: id(60)},
      {id: '12', type: 0, name: 'quiet', last_message_id: id(900_000)},
      {id: '13', type: 0, name: '???', last_message_id: 'hidden', flags: 1 << 17},
    ],
    threads: [{id: '20', type: 11, name: '讨论', parent_id: '10', last_message_id: last('20')}],
  })
  const url = fake(async (path, req, server) => {
    if (path.startsWith('/attachments/')) return new Response(req.headers.has('authorization') ? 'leak' : path)
    if (path === '/') return server.upgrade(req, {data: {}}) ? undefined : new Response('', {status: 400})
    const {searchParams: q} = new URL(req.url)
    asked.push(path.replace('/api/v10', ''))
    expect(req.headers.get('authorization')).toBe('Bot top-secret')
    if (o.status) return Response.json({message: '401: Unauthorized', code: 0}, {status: o.status})
    if (req.method === 'POST') {
      sent.push({path: path.replace('/api/v10', ''), body: await req.json()})
      if (path.includes('/11/')) return Response.json({message: 'Missing Permissions', code: 50013}, {status: 403})
      return path.includes('/12/') ? Response.json({message: 'Cannot send', code: 50008}, {status: 400}) : {id: '50'}
    }
    if (path.endsWith('/gateway/bot')) return {url: 'wss://gateway.discord.gg', shards: 1}
    if (path.endsWith('/threads/archived/public')) return {threads: path.includes('/10/') ? o.old ?? [] : [], members: [], has_more: false}
    const channel = /channels\/(\d+)\/messages$/.exec(path)?.[1]
    if (channel === '11') return Response.json({message: 'Missing Access', code: 50001}, {status: 403})
    if (channel) {
      const found = (history[channel] ?? []).filter(m => BigInt(m.id) > BigInt(q.get('after')!))
        .sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? 1 : -1))
      return found.slice(0, Number(q.get('limit'))).reverse()
    }
    return {id: path.split('/').at(-1), type: 1}
  }, {
    open: ws => { ws.send(JSON.stringify({op: 10, d: {heartbeat_interval: 3000}})) },
    message: (ws, raw) => {
      const f = JSON.parse(String(raw)) as {op: number; d: Record<string, unknown>}
      frames.push(f)
      const send = (s: number, t: string, d: unknown) => ws.send(JSON.stringify({op: 0, s, t, d}))
      if (f.op === 1) ws.send('{"op":11}')
      if (f.op === 6) {
        const missed = o.resumed?.(f.d.seq as number)
        if (!missed) return void ws.send('{"op":9,"d":false}')
        if (Number(f.d.seq) < 2) send(2, 'GUILD_CREATE', guild())
        missed.forEach((m, i) => send(100 + i, 'MESSAGE_CREATE', m))
        send(200, 'RESUMED', {})
      }
      if (f.op !== 2) return
      if (o.close) return ws.close(o.close, 'closed')
      send(1, 'READY', {
        v: 10, user: BOT, session_id: 's1', resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg', guilds: [{id: 'G1', unavailable: true}],
      })
      send(2, 'GUILD_CREATE', guild())
      o.live?.forEach((m, i) => send(3 + i, 'MESSAGE_CREATE', m))
    },
  })
  return {hosts: {'discord.com': url, 'gateway.discord.gg': url, 'gateway-us-east1-b.discord.gg': url, 'cdn.discordapp.com': url}, frames, asked, sent}
}
const secrets = {token: 'top-secret'}

test('Discord sends what is written in servers, threads and direct chats', async () => {
  const {hosts, frames} = discord({}, {live: [
    said(50, '10', '<@900> 看 <#12> <@&77> <:wave:123> <@2>', {guild_id: 'G1', member: {nick: '老陈'}, mentions: [BOT, user('2', 'li', '李')]}),
    said(49, '10', '', {guild_id: 'G1', type: 7}),
    said(48, '10', '机器人说的', {guild_id: 'G1', author: BOT}),
    said(47, '20', '在串里', {guild_id: 'G1', type: 19}),
    said(46, '10', '', {guild_id: 'G1', attachments: [{id: '5', filename: 'a.png', size: 9, content_type: 'image/png'}]}),
    said(45, '10', '', {guild_id: 'G1', sticker_items: [{id: '6', name: '挥手', format_type: 1}]}),
    said(44, '30', '私聊', {channel_type: 1}),
    said(43, '10', '', {guild_id: 'G1', message_snapshots: [{message: {content: '原来的话'}}]}),
  ]})
  const r = run('discord', {hosts, secrets})
  const here = {chat: '10 服务器 #general', from: '1 陈'}
  expect((await r.got(6)).map(brief)).toEqual([
    {...here, from: '1 老陈', id: id(50), text: '@bot 看 #quiet @管理员 :wave: @李', at: iso(50), me: true},
    {...here, id: id(47), text: '在串里', at: iso(47), thread: '20'},
    {...here, id: id(46), text: '[图片] a.png', at: iso(46), file: 'photo a.png 9'},
    {...here, id: id(45), text: '[表情] 挥手', at: iso(45), file: 'sticker 挥手 0'},
    {chat: '30 陈', from: '1 陈', id: id(44), text: '私聊', at: iso(44), me: true},
    {...here, id: id(43), text: '[转发] 原来的话', at: iso(43)},
  ])
  expect(frames[0]).toMatchObject({op: 2, d: {token: 'top-secret', intents: 1 | 512 | 4096 | 32768}})
  await r.until('the heart beats', () => frames.filter(f => f.op === 1).length > 1)
  expect(r.states).toEqual(['connecting', 'on'])
  expect((r.position as {last: string; dms: string[]}).dms).toEqual(['30'])
  expect(await r.stop()).toBe(0)
})

test('Discord is asked for what was missed since the last message', async () => {
  const many = Array.from({length: 130}, (_, i) => said(7000 - i, '10', `第 ${i} 条`))
  const {hosts, asked} = discord({
    '10': [said(9000, '10', '早就有了'), ...many], '20': [said(5000, '20', '串里漏的')], '21': [said(6000, '21', '收起来的串')],
    '30': [said(4000, '30', '私聊漏的')],
  }, {
    old: [{id: '21', type: 11, name: '旧', parent_id: '10', last_message_id: id(6000)}],
  })
  const r = run('discord', {hosts, secrets, position: {last: id(8000), dms: ['30']}})
  const got = await r.got(133)
  await r.on()
  expect(r.messages.length).toBe(133)
  expect(got[0]!.text).toBe('私聊漏的')
  expect(got.slice(1, 131).map(m => m.text)).toEqual(many.map(m => m.content))
  expect(new Set(got.slice(131).map(m => `${m.text} ${m.chat_id} ${m.thread_id}`))).toEqual(new Set(['串里漏的 10 20', '收起来的串 10 21']))
  expect(asked.filter(a => a === '/channels/10/messages').length).toBe(2)
  expect(asked).not.toContain('/channels/12/messages') // nothing new there
  expect(BigInt((r.position as {last: string}).last) >= BigInt(id(5000))).toBe(true)
})

test('Discord goes on after a break, or is read again when it does not remember', async () => {
  for (const remembers of [true, false]) {
    const live = ['一', '二', '三'].map((t, i) => said(50 - i, '10', t, {guild_id: 'G1'}))
    const history: Record<string, Said[]> = {}
    const {hosts, frames} = discord(history, {live, resumed: seq => (remembers ? live.slice(seq - 2) : undefined)})
    const r = run('discord', {hosts, secrets, position: {last: id(51), dms: []}})
    let full = true
    r.refuse = m => (full && m.text === '二' ? '磁盘满了' : '')
    await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
    expect(r.messages.map(m => m.text)).toEqual(['一']) // the third does not go past the second
    expect((r.position as {last: string}).last).toBe(id(50))
    history['10'] = live
    full = false
    await r.until('it has all', () => new Set(r.messages.map(m => m.text)).size === 3)
    expect(frames.find(f => f.op === 6)!.d).toEqual({token: 'top-secret', session_id: 's1', seq: 3})
    expect(frames.filter(f => f.op === 2).length).toBe(remembers ? 1 : 2)
  }
})

test('Discord says what is wrong with the bot', async () => {
  for (const [o, why] of [
    [{status: 401}, 'token 不对'], [{close: 4004}, 'token 不对'], [{close: 4014}, 'Message Content Intent'], [{close: 4013}, '事件类型'],
  ] as const) {
    const r = run('discord', {hosts: discord({}, o).hosts, secrets})
    await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
    expect(r.states.at(-1)).toContain(why)
    expect(r.stderr + r.states.join()).not.toContain('top-secret')
  }
})

test('Discord sends what the user writes as it is, and goes on when it may not', async () => {
  const {hosts, sent} = discord({})
  const r = run('discord', {hosts, secrets})
  await r.on()
  expect(await r.send({chat: '10', thread: '20', reply: '7', text: '# *a* a_b @everyone <@1>\n> [x](https://a.example/_y_)'})).toBe('50')
  expect(await r.send({chat: '10', text: 'b'})).toBe('50')
  await expect(r.send({chat: '11', text: 'x'})).rejects.toThrow('Send Messages')
  await expect(r.send({chat: '12', text: 'x'})).rejects.toThrow('返回 400 Cannot send')
  await expect(r.send({chat: '10', text: 'x'.repeat(2001)})).rejects.toThrow('2000')
  const allowed_mentions = {parse: [], replied_user: true}
  expect(sent).toEqual([
    {path: '/channels/20/messages', body: {
      content: '\\# \\*a\\* a\\_b @everyone \\<@1>\n\\> \\[x](https://a.example/_y_)', allowed_mentions,
      message_reference: {message_id: '7', fail_if_not_exists: false},
    }},
    {path: '/channels/10/messages', body: {content: 'b', allowed_mentions}},
    ...['11', '12'].map(ch => ({path: `/channels/${ch}/messages`, body: {content: 'x', allowed_mentions}})),
  ])
  expect(r.states).toEqual(['connecting', 'on'])
})

test('Discord downloads files if the user wants that, without the token', async () => {
  const file = {id: '5', filename: 'a.png', size: 9, content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/a.png?ex=1'}
  const live = [said(46, '10', '看图', {guild_id: 'G1', attachments: [file]})]
  const {hosts} = discord({}, {live})
  const r = run('discord', {hosts, secrets, files: 100})
  await r.got(1)
  expect([...r.files]).toEqual([[id(46), '/attachments/1/a.png']])
  const off = run('discord', {hosts, secrets})
  await off.got(1)
  expect(off.files.size).toBe(0)
})
