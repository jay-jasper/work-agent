import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, fake, freePort, run, type Answer} from './bench.ts'

const at = 1791763200000

async function messenger(token = 't', o: {answer?: Answer; files?: number} = {}) {
  const api = fake((path, req, server) => (path.startsWith('/cdn/') ? o.answer!(path, req, server) : req.headers.get('authorization') !== 'Bearer t' && new URL(req.url).searchParams.get('access_token') !== 't'
    ? Response.json({error: {message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190}}, {status: 400})
    : path.endsWith('/me') ? {id: 'PAGE', name: '小店'}
    : path.endsWith('/U1') ? {id: 'U1', first_name: '小', last_name: '陈'} : o.answer?.(path, req, server) ?? new Response('{}', {status: 404})))
  const port = await freePort()
  const r = run('messenger', {
    hosts: {'graph.facebook.com': api, 'x.fbcdn.net': api}, files: o.files ?? 0, settings: {port: String(port)}, secrets: {secret: 's3cret', token, verify: 'v'},
  })
  const url = `http://127.0.0.1:${port}/`
  const send = (messaging: object[], secret = 's3cret') => {
    const body = JSON.stringify({object: 'page', entry: [{id: 'PAGE', time: at, messaging}]})
    return fetch(url, {method: 'POST', body, headers: {'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`}})
  }
  return {r, send, url}
}

const event = (mid: string, message: object, sender = 'U1') =>
  ({sender: {id: sender}, recipient: {id: 'PAGE'}, timestamp: at, message: {mid, ...message}})

test('Messenger sends the messages to a page', async () => {
  const {r, send} = await messenger()
  await r.on()
  const url = 'https://cdn.example/x'
  for (const e of [
    event('m1', {text: '在吗'}),
    event('m2', {text: '要红的', quick_reply: {payload: 'RED'}}),
    event('m3', {attachments: [{type: 'image', payload: {url}}]}),
    event('m4', {attachments: [{type: 'image', payload: {url, sticker_id: 369239263222822}}]}),
    event('m5', {attachments: [{type: 'fallback'}]}),
    event('m6', {text: '谁'}, 'U2'),
    {...event('m7', {text: '回答', is_echo: true, app_id: 1}, 'PAGE'), recipient: {id: 'U1'}},
    {sender: {id: 'U1'}, recipient: {id: 'PAGE'}, timestamp: at, read: {watermark: at}},
    {sender: {id: 'U1'}, recipient: {id: 'PAGE'}, timestamp: at, reaction: {reaction: 'love', emoji: '❤', action: 'react', mid: 'm1'}},
  ]) expect((await send([e])).status).toBe(200)
  const all = {chat: 'messenger:U1 小 陈', from: 'U1 小 陈', at: new Date(at).toISOString(), me: true}
  expect((await r.got(6)).map(brief).map(({thread: _, ...m}) => m)).toEqual([
    {...all, id: 'm1', text: '在吗'}, {...all, id: 'm2', text: '要红的'}, {...all, id: 'm3', text: '[图片]', file: 'photo  0'},
    {...all, id: 'm4', text: '[表情]', file: 'sticker  0'}, {...all, id: 'm5', text: '[分享的内容，请到 Messenger 里看]'},
    {...all, chat: 'messenger:U2 U2', from: 'U2 U2', id: 'm6', text: '谁'},
  ])
  expect(await r.stop()).toBe(0)
})

test('Messenger can check the address, is told of failures, and a wrong signature is refused', async () => {
  const {r, send, url} = await messenger()
  await r.on()
  const ask = (verify: string) => fetch(`${url}?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${verify}`)
  expect(await (await ask('v')).text()).toBe('1158201444')
  expect((await ask('other')).status).toBe(403)
  const one = [event('m1', {text: '要紧'})]
  expect((await send(one, 'other')).status).toBe(403)
  r.refuse = () => '磁盘满了'
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})

test('Messenger does not go on with a wrong token', async () => {
  const {r} = await messenger('wrong')
  await r.until('it failed', () => r.states.some(s => s.startsWith('failed Facebook 不认这个主页访问口令')))
})

test('Messenger sends what the user writes, and goes on when it may not', async () => {
  const out: object[] = []
  const {r, send} = await messenger('t', {answer: async (path, req) => {
    if (req.method !== 'POST') return undefined
    const body = await req.json() as {recipient: {id: string}}
    out.push({path: `${req.headers.get('x-fake-host')}${path}`, token: new URL(req.url).searchParams.get('access_token'), body})
    return body.recipient.id === 'U2'
      ? Response.json({error: {message: '(#10) This message is sent outside of allowed window.', code: 10, error_subcode: 2018278}}, {status: 400})
      : {recipient_id: 'U1', message_id: 'm_1'}
  }})
  await r.on()
  await send([event('m1', {text: '在吗'})])
  const {chat_id: chat, thread_id: thread} = (await r.got(1))[0]!
  const text = '**在** _的_ <b>'
  expect(await r.send({chat, thread, reply: 'm1', text})).toBe('m_1')
  await expect(r.send({chat: 'messenger:U2', text})).rejects.toThrow('已经过了 24 小时')
  await expect(r.send({chat, text: 'x'.repeat(2000)})).rejects.toThrow('一条最多 1999 字')
  expect(await r.send({chat, text})).toBe('m_1')
  expect(out.length).toBe(3)
  expect(out[0]).toEqual({path: 'graph.facebook.com/v21.0/me/messages', token: 't', body: {recipient: {id: 'U1'}, message: {text}, messaging_type: 'RESPONSE'}})
  expect(r.states.at(-1)).toBe('on')
})

test('Messenger downloads files if the user wants that', async () => {
  const asked: string[] = []
  const answer: Answer = (path, req) => {
    if (!path.startsWith('/cdn/')) return undefined
    asked.push(`${path} ${req.headers.get('authorization')}`)
    return new Response('PNG')
  }
  const image = (mid: string, url: string) => event(mid, {attachments: [{type: 'image', payload: {url}}]})
  const events = [image('m1', 'https://x.fbcdn.net/cdn/a.png'), image('m2', 'https://evil.example/cdn/a.png')]
  const {r, send} = await messenger('t', {answer, files: 100})
  await r.on()
  expect((await send(events)).status).toBe(200)
  await r.got(2)
  expect([...r.files]).toEqual([['m1', 'PNG']])
  expect(asked).toEqual(['/cdn/a.png null'])
  const off = await messenger('t', {answer})
  await off.r.on()
  await off.send(events)
  await off.r.got(2)
  expect(off.r.files.size).toBe(0)
  expect(asked.length).toBe(1)
})
