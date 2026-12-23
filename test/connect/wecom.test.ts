import {expect, test} from 'bun:test'
import {createCipheriv} from 'node:crypto'
import {Unsure} from '../../src/connect/kit.ts'
import {brief, fake, run} from './bench.ts'

type Said = {cmd: string; headers: {req_id: string}; body?: Record<string, unknown>}
/** The service, which sends all when a bot has logged in. */
function wecom(all: object[], errcode = 0, sent?: (body: Record<string, unknown>, ws: Bun.ServerWebSocket<unknown>) => object | undefined) {
  const said: Said[] = []
  const url = fake((_, req, server) => (server.upgrade(req, {data: {}}) ? undefined : new Response('', {status: 400})), {message: (ws, m) => {
    const f = JSON.parse(String(m)) as Said
    said.push(f)
    if (f.cmd === 'aibot_send_msg') {
      const answer = sent?.(f.body!, ws)
      if (answer) ws.send(JSON.stringify({headers: f.headers, ...answer}))
      return
    }
    ws.send(JSON.stringify({headers: f.headers, errcode, errmsg: errcode ? 'invalid secret' : 'ok'}))
    if (f.cmd === 'aibot_subscribe') for (const a of all.splice(0)) ws.send(JSON.stringify(a))
  }})
  return {hosts: {'openws.work.weixin.qq.com': url}, said}
}
const call = (body: object) => ({cmd: 'aibot_msg_callback', headers: {req_id: 'r'}, body: {aibotid: 'B1', ...body}})
const group = {chatid: 'wrCHAT123456', chattype: 'group', from: {userid: 'zhang'}}
const single = {chattype: 'single', from: {userid: 'li'}}
const given = {settings: {bot_id: 'B1'}, secrets: {secret: 'top-secret'}}

test('WeCom sends what is said to the bot', async () => {
  const {hosts, said} = wecom([
    call({msgid: 'm1', ...group, create_time: 1_790_000_000, msgtype: 'text', text: {content: '@RobotA hello robot'}}),
    {cmd: 'aibot_event_callback', headers: {req_id: 'r'}, body: {msgid: 'e1', ...single, msgtype: 'event', event: {eventtype: 'enter_chat'}}},
    call({msgid: 'm2', ...group, msgtype: 'mixed', mixed: {msg_item: [
      {msgtype: 'text', text: {content: '@RobotA 看图'}}, {msgtype: 'image', image: {url: 'https://x', aeskey: 'k'}},
    ]}}),
    call({msgid: 'm3', ...single, msgtype: 'voice', voice: {content: '语音转的字'}}),
    call({msgid: 'm4', ...single, msgtype: 'file', file: {url: 'https://x', aeskey: 'k'}}),
  ])
  const r = run('wecom', {hosts, ...given})
  const got = (await r.got(4)).map(brief)
  const here = {chat: 'wrCHAT123456 企业微信群 123456', from: 'zhang zhang', me: true}
  const alone = {chat: 'li li', from: 'li li', me: true}
  expect(got[0]).toEqual({...here, id: 'm1', text: '@RobotA hello robot', at: new Date(1_790_000_000_000).toISOString()})
  expect(got.slice(1).map(({at, ...m}) => m)).toEqual([
    {...here, id: 'm2', text: '@RobotA 看图', file: 'photo  0'}, {...alone, id: 'm3', text: '语音转的字', file: 'audio  0'},
    {...alone, id: 'm4', text: '[文件]', file: 'document  0'},
  ])
  await r.until('it says that it is there', () => said.some(s => s.cmd === 'ping'))
  expect(said[0]).toMatchObject({cmd: 'aibot_subscribe', body: {bot_id: 'B1', secret: 'top-secret'}})
  expect(new Set(said.map(s => s.cmd))).toEqual(new Set(['aibot_subscribe', 'ping']))
  expect(await r.stop()).toBe(0)
})

test('WeCom sends nothing twice, so what could not be stored is kept', async () => {
  const {hosts} = wecom([call({msgid: 'm1', ...single, msgtype: 'text', text: {content: '一'}})])
  const r = run('wecom', {hosts, ...given})
  let full = true
  r.refuse = () => (full ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  full = false
  expect((await r.got(1))[0]!.text).toBe('一')
  await r.on()
  expect(r.messages.length).toBe(1)
})

test('WeCom with a wrong secret, or with the bot connected elsewhere, does not try again', async () => {
  const r = run('wecom', {hosts: wecom([], 40001).hosts, ...given})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states.at(-1)).toContain('检查 Bot ID 和 Secret')
  expect(r.stderr + r.states.join()).not.toContain('top-secret')
  const {hosts} = wecom([{cmd: 'aibot_event_callback', headers: {req_id: 'r'}, body: {
    msgid: 'e', msgtype: 'event', event: {eventtype: 'disconnected_event'},
  }}])
  const r2 = run('wecom', {hosts, ...given})
  await r2.until('it gives up', () => r2.states.some(s => s.startsWith('failed')))
  expect(r2.states.at(-1)).toContain('在别处连上了')
})

test('WeCom sends as the bot, literally, and goes on when it may not', async () => {
  const {hosts, said} = wecom([], 0, ({chatid}, ws) => {
    if (chatid === 'gone') return void ws.close()
    return chatid === 'busy' ? {errcode: 45009, errmsg: 'api freq out of limit'} : {errcode: 0, errmsg: 'ok'}
  })
  const r = run('wecom', {hosts, ...given})
  await r.on()
  for (const text of ['好的\n见 https://a.example/x_y', '# 不是 *标题*', '```\nx', 'a_b', '_a_', '  缩进']) expect(await r.send({chat: 'li', reply: 'm1', text})).toBe('')
  await expect(r.send({chat: 'busy', text: 'x'})).rejects.toThrow('企业微信没有发: 45009 api freq out of limit')
  const sent = said.filter(s => s.cmd === 'aibot_send_msg').map(s => s.body)
  expect(sent[0]).toEqual({chatid: 'li', msgtype: 'markdown', markdown: {content: '好的  \n见 https://a.example/x_y'}})
  expect(sent.slice(1, 6).map(b => (b!.markdown as {content: string}).content))
    .toEqual(['```\n# 不是 *标题*\n```', '````\n```\nx\n````', 'a_b', '```\n_a_\n```', '```\n  缩进\n```'])
  expect(r.states).toEqual(['connecting', 'on'])
  await expect(r.send({chat: 'gone', text: 'x'})).rejects.toThrow(Unsure)
  await r.until('it is connected again', () => r.states.filter(s => s === 'on').length === 2)
  expect(await r.send({chat: 'li', text: 'y'})).toBe('')
  expect(said.filter(s => s.body?.chatid === 'gone').length).toBe(1)
})

test('WeCom downloads and decrypts files if the user wants that', async () => {
  const key = Buffer.from('0123456789abcdef0123456789abcdef')
  const locked = (text: string) => {
    const fill = 32 - text.length % 32
    const c = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
    return Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.alloc(fill, fill)])), c.final()])
  }
  let loaded = 0
  const cos = fake(path => { loaded++; return new Response(locked(path.slice(1))) })
  const media = (name: string) => ({url: `https://cos.example/${name}`, aeskey: key.toString('base64').replace('=', '')})
  const all = () => wecom([
    call({msgid: 'm1', ...single, msgtype: 'file', file: media('PDF')}), call({msgid: 'm2', ...single, msgtype: 'voice', voice: {content: '话'}}),
    call({msgid: 'm3', ...group, msgtype: 'mixed', mixed: {msg_item: [{msgtype: 'text', text: {content: '看图'}}, {msgtype: 'image', image: media('PNG')}]}}),
  ]).hosts
  const r = run('wecom', {hosts: {...all(), 'cos.example': cos}, ...given, files: 100})
  await r.got(3)
  expect([...r.files]).toEqual([['m1', 'PDF'], ['m3', 'PNG']])
  const off = run('wecom', {hosts: {...all(), 'cos.example': cos}, ...given})
  await off.got(3)
  expect([off.files.size, loaded]).toEqual([0, 2])
})
