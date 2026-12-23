import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, fake, freePort, run, type Answer} from './bench.ts'

const at = 1791763200000

async function instagram(token = 't', me: object = {data: [{user_id: 'IG', username: 'shop'}]}, o: {answer?: Answer; files?: number} = {}) {
  const api = fake((path, req, server) => (path.startsWith('/cdn/') ? o.answer!(path, req, server) : req.headers.get('authorization') !== 'Bearer t' && new URL(req.url).searchParams.get('access_token') !== 't'
    ? Response.json({error: {message: 'Invalid OAuth access token', type: 'OAuthException', code: 190}}, {status: 400})
    : path.endsWith('/me') ? me : path.endsWith('/IG') ? {id: 'IG', username: 'shop'}
    : path.endsWith('/U1') ? {id: 'U1', username: 'chen', name: '陈'} : o.answer?.(path, req, server) ?? new Response('{}', {status: 404})))
  const port = await freePort()
  const r = run('instagram', {
    hosts: {'graph.instagram.com': api, 'x.cdninstagram.com': api}, files: o.files ?? 0, settings: {port: String(port)}, secrets: {secret: 's3cret', token, verify: 'v'},
  })
  const url = `http://127.0.0.1:${port}/`
  const send = (messaging: object[], secret = 's3cret') => {
    const body = JSON.stringify({object: 'instagram', entry: [{id: 'IG', time: at, messaging}]})
    return fetch(url, {method: 'POST', body, headers: {'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`}})
  }
  return {r, send, url}
}

const event = (mid: string, message: object, sender = 'U1') =>
  ({sender: {id: sender}, recipient: {id: 'IG'}, timestamp: at, message: {mid, ...message}})

test('Instagram sends the messages to an account', async () => {
  const {r, send} = await instagram()
  await r.on()
  const url = 'https://cdn.example/x'
  for (const e of [
    event('m1', {text: '在吗'}),
    event('m2', {text: '要红的', quick_reply: {payload: 'RED'}}),
    event('m3', {attachments: [{type: 'image', payload: {url}}]}),
    event('m4', {attachments: [{type: 'story_mention', payload: {url}}]}),
    event('m5', {is_unsupported: true}),
    event('m6', {text: '好看', reply_to: {story: {id: '1', url}}}),
    event('m7', {attachments: [{type: 'ig_post', payload: {url}}]}),
    event('m1', {is_deleted: true}),
    {...event('m8', {text: '回答', is_echo: true}, 'IG'), recipient: {id: 'U1'}},
    {sender: {id: 'U1'}, recipient: {id: 'IG'}, timestamp: at, reaction: {mid: 'm1', action: 'react', reaction: 'love', emoji: '❤'}},
  ]) expect((await send([e])).status).toBe(200)
  const all = {chat: 'instagram:IG:U1 chen', from: 'U1 chen', at: new Date(at).toISOString(), me: true}
  const other = '[分享或其他内容，请到 Instagram 里看]'
  expect((await r.got(7)).map(brief).map(({thread: _, ...m}) => m)).toEqual([
    {...all, id: 'm1', text: '在吗'}, {...all, id: 'm2', text: '要红的'}, {...all, id: 'm3', text: '[图片]', file: 'photo  0'},
    {...all, id: 'm4', text: '[在快拍里提到了你]'}, {...all, id: 'm5', text: other}, {...all, id: 'm6', text: '好看'}, {...all, id: 'm7', text: other},
  ])
  expect(await r.stop()).toBe(0)
})

test('Instagram can check the address, is told of failures, and a wrong signature is refused', async () => {
  const {r, send, url} = await instagram('t', {user_id: 'IG', username: 'shop', id: '9'})
  await r.on()
  const ask = (verify: string) => fetch(`${url}?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${verify}`)
  expect(await (await ask('v')).text()).toBe('1158201444')
  expect((await ask('other')).status).toBe(403)
  const one = [event('m1', {text: '要紧', quick_reply: {payload: 'X'}})]
  expect((await send(one, 'other')).status).toBe(403)
  r.refuse = () => '磁盘满了'
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})

test('Instagram does not go on with a wrong token', async () => {
  const {r} = await instagram('wrong')
  await r.until('it failed', () => r.states.some(s => s.startsWith('failed Instagram 不认这个访问口令')))
})

test('Instagram sends what the user writes, and goes on when it may not', async () => {
  const out: object[] = []
  const {r, send} = await instagram('t', undefined, {answer: async (path, req) => {
    if (req.method !== 'POST') return undefined
    const body = await req.json() as {recipient: {id: string}}
    out.push({path: `${req.headers.get('x-fake-host')}${path}`, auth: req.headers.get('authorization'), body})
    return body.recipient.id === 'U2'
      ? Response.json({error: {message: '(#10) This message is sent outside of allowed window.', code: 10, error_subcode: 2534022}}, {status: 400})
      : {recipient_id: 'U1', message_id: 'mid.1'}
  }})
  await r.on()
  await send([event('m1', {text: '在吗'})])
  const {chat_id: chat, thread_id: thread} = (await r.got(1))[0]!
  const text = '**在** _的_ <b>'
  expect(await r.send({chat, thread, reply: 'm1', text})).toBe('mid.1')
  await expect(r.send({chat: 'instagram:IG:U2', text})).rejects.toThrow('已经过了 24 小时')
  await expect(r.send({chat, text: '字'.repeat(334)})).rejects.toThrow('一条最多 1000 字节')
  expect(await r.send({chat, text})).toBe('mid.1')
  expect(out.length).toBe(3)
  expect(out[0]).toEqual({
    path: 'graph.instagram.com/v26.0/IG/messages', auth: 'Bearer t', body: {recipient: {id: 'U1'}, message: {text}, messaging_type: 'RESPONSE'},
  })
  expect(r.states.at(-1)).toBe('on')
})

test('Instagram downloads files if the user wants that', async () => {
  const asked: string[] = []
  const answer: Answer = (path, req) => {
    if (!path.startsWith('/cdn/')) return undefined
    asked.push(`${path} ${req.headers.get('authorization')}`)
    return new Response('PNG')
  }
  const image = (mid: string, url: string) => event(mid, {attachments: [{type: 'image', payload: {url}}]})
  const events = [image('m1', 'https://x.cdninstagram.com/cdn/a.png'), image('m2', 'https://evil.example/cdn/a.png')]
  const {r, send} = await instagram('t', undefined, {answer, files: 100})
  await r.on()
  expect((await send(events)).status).toBe(200)
  await r.got(2)
  expect([...r.files]).toEqual([['m1', 'PNG']])
  expect(asked).toEqual(['/cdn/a.png null'])
  const off = await instagram('t', undefined, {answer})
  await off.r.on()
  await off.send(events)
  await off.r.got(2)
  expect(off.r.files.size).toBe(0)
  expect(asked.length).toBe(1)
})
