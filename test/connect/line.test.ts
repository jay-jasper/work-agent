import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, fake, freePort, run} from './bench.ts'

const at = Date.now() - 60_000
const [U1, U2] = [`U${'1'.repeat(32)}`, `U${'2'.repeat(32)}`]

const event = (id: string, source: object, message: object) =>
  ({type: 'message', webhookEventId: `e${id}`, deliveryContext: {isRedelivery: false}, timestamp: at, mode: 'active', replyToken: 'r', source, message: {id, ...message}})

const service = () => fake(path => (path === `/v2/bot/profile/${U2}` ? new Response('{}', {status: 404})
  : path === `/v2/bot/group/G1/member/${U2}` ? {displayName: '李'} : path.includes('/group/') && path.endsWith('/summary') ? {groupId: 'G1', groupName: '项目群', pictureUrl: ''}
  : path === '/v2/bot/info' ? {userId: 'Ubot', basicId: '@b', displayName: '助手'} : {userId: path.split('/').at(-1), displayName: '陈'}))

async function line(api = service(), files = 0) {
  const port = await freePort()
  const r = run('line', {hosts: {'*': api}, settings: {port: String(port)}, secrets: {secret: 's3cret', token: 't'}, files})
  await r.on()
  const send = (events: object[], secret = 's3cret') => {
    const body = JSON.stringify({destination: 'Ubot', events})
    return fetch(`http://127.0.0.1:${port}/`, {method: 'POST', body, headers: {'x-line-signature': createHmac('sha256', secret).update(body).digest('base64')}})
  }
  return {r, send}
}

test('LINE sends messages of people and groups', async () => {
  const {r, send} = await line()
  const text = {type: 'text', quoteToken: 'q'}
  const res = await send([
    event('1', {type: 'user', userId: U1}, {...text, text: '在吗'}),
    event('2', {type: 'group', groupId: 'G1', userId: U2}, {...text, text: '大家好'}),
    event('3', {type: 'group', groupId: 'G1', userId: U1}, {...text, text: '@助手 看下', mention: {mentionees: [{index: 0, length: 3, type: 'user', userId: 'Ubot', isSelf: true}]}}),
    event('4', {type: 'user', userId: U1}, {type: 'file', fileName: 'a.pdf', fileSize: 7}),
  ])
  expect(res.status).toBe(200)
  const got = (await r.got(4)).map(brief).sort((a, b) => a.id.localeCompare(b.id))
  expect(got.map(({thread: _, ...m}) => m)).toEqual([
    {chat: `line:Ubot:user:${U1} 陈`, from: `${U1} 陈`, id: 'e1', text: '在吗', at: new Date(at).toISOString(), me: true},
    {chat: 'line:Ubot:group:G1 项目群', from: `${U2} 李`, id: 'e2', text: '大家好', at: new Date(at).toISOString()},
    {chat: 'line:Ubot:group:G1 项目群', from: `${U1} 陈`, id: 'e3', text: '@助手 看下', at: new Date(at).toISOString(), me: true},
    {chat: `line:Ubot:user:${U1} 陈`, from: `${U1} 陈`, id: 'e4', text: '[文件] a.pdf', at: new Date(at).toISOString(), me: true, file: 'document a.pdf 7'},
  ])
})

test('LINE is told that it failed when a message was not stored, and a wrong signature is refused', async () => {
  const {r, send} = await line()
  expect((await send([event('1', {type: 'user', userId: U1}, {type: 'text', text: 'x'})], 'other')).status).toBe(401)
  r.refuse = () => '磁盘满了'
  const one = [event('5', {type: 'user', userId: U1}, {type: 'text', text: '要紧'})]
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})

test('LINE with a wrong token gives up', async () => {
  const api = fake(() => new Response('{}', {status: 401}))
  const r = run('line', {hosts: {'*': api}, settings: {port: String(await freePort())}, secrets: {secret: 's', token: 'wrong'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
})

test('LINE sends what the user writes, first as an answer and then as a push, and goes on when it may not', async () => {
  const out: {path: string; auth: string | null; body: {to?: string}}[] = []
  const api = fake(async (path, req) => {
    if (req.method !== 'POST') return path === '/v2/bot/info' ? {userId: 'Ubot'} : {userId: U1, displayName: '陈'}
    const body = await req.json() as {to?: string}
    out.push({path: `${req.headers.get('x-fake-host')}${path}`, auth: req.headers.get('authorization'), body})
    return body.to === 'Gfull' ? Response.json({message: 'You have reached your monthly limit.'}, {status: 429}) : {sentMessages: [{id: '461230966842064897', quoteToken: 'q2'}]}
  })
  const {r, send} = await line(api)
  await send([event('1', {type: 'user', userId: U1}, {type: 'text', text: '在吗', quoteToken: 'q1'})])
  const {chat_id: chat, thread_id: thread, message_id: reply} = (await r.got(1))[0]!
  const text = '**在** _的_ {x} <b> & `a`'
  expect(await r.send({chat, thread, reply, text})).toBe('461230966842064897')
  expect(await r.send({chat: 'line:Ubot:group:G1', reply: 'gone', text})).toBe('461230966842064897')
  await expect(r.send({chat: 'line:Ubot:group:Gfull', text})).rejects.toThrow('这个月能发的消息用完了')
  await expect(r.send({chat, text: 'x'.repeat(5001)})).rejects.toThrow('太长了，一条最多 5000 字')
  expect(await r.send({chat, text})).toBe('461230966842064897')
  expect(out).toEqual([
    {path: 'api.line.me/v2/bot/message/reply', auth: 'Bearer t', body: {replyToken: 'r', messages: [{type: 'text', text, quoteToken: 'q1'}]}},
    {path: 'api.line.me/v2/bot/message/push', auth: 'Bearer t', body: {to: 'G1', messages: [{type: 'text', text}]}},
    {path: 'api.line.me/v2/bot/message/push', auth: 'Bearer t', body: {to: 'Gfull', messages: [{type: 'text', text}]}},
    {path: 'api.line.me/v2/bot/message/push', auth: 'Bearer t', body: {to: U1, messages: [{type: 'text', text}]}},
  ] as never)
  expect(r.states.at(-1)).toBe('on')
})

test('LINE downloads files if the user wants that', async () => {
  const asked: string[] = []
  const api = fake((path, req) => {
    if (!path.endsWith('/content')) return path === '/v2/bot/info' ? {userId: 'Ubot'} : {userId: U1, displayName: '陈'}
    asked.push(`${req.headers.get('x-fake-host')}${path} ${req.headers.get('authorization')}`)
    return path.includes('/2/') ? new Response('{}', {status: 202}) : new Response('PNG')
  })
  const image = (id: string, contentProvider: object) => event(id, {type: 'user', userId: U1}, {type: 'image', contentProvider})
  const events = [image('1', {type: 'line'}), image('2', {type: 'line'}), image('3', {type: 'external', originalContentUrl: 'https://evil.example/a.png'})]
  const {r, send} = await line(api, 100)
  expect((await send(events)).status).toBe(200)
  await r.got(3)
  expect([...r.files]).toEqual([['e1', 'PNG']])
  expect(asked.sort()).toEqual(['1', '2'].map(id => `api-data.line.me/v2/bot/message/${id}/content Bearer t`))
  const off = await line(api)
  await off.send(events)
  await off.r.got(3)
  expect(off.r.files.size).toBe(0)
  expect(asked.length).toBe(2)
})
