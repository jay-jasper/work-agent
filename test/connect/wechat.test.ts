import {expect, test} from 'bun:test'
import {createCipheriv} from 'node:crypto'
import {statSync} from 'node:fs'
import {join} from 'node:path'
import {sleep} from '../../src/sync.ts'
import {tempDir} from '../flow/git.ts'
import {brief, fake, run} from './bench.ts'

const AT = Date.UTC(2026, 11, 1, 8)
const text = (id: string, words: string, more = '') =>
  `{"seq":1,"message_id":${id},"from_user_id":"u1@im.wechat","to_user_id":"b1@im.bot","create_time_ms":${AT},"message_type":1,"message_state":2,`
  + `"item_list":[{"type":1,"text_item":{"text":"${words}"}}${more}]}`

/** Answers scans one after the other, and updates by the cursor that is asked for. */
function weixin(scans: object[], updates: Record<string, string>) {
  const asked: {path: string; query: Record<string, string>; body: Record<string, unknown>; headers: Headers}[] = []
  const url = fake(async (path, req) => {
    const body = req.method === 'POST' ? await req.json() as Record<string, unknown> : {}
    asked.push({path, query: Object.fromEntries(new URL(req.url).searchParams), body, headers: req.headers})
    if (path.endsWith('get_bot_qrcode')) return {qrcode: 'q1', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/abc'}
    if (path.endsWith('get_qrcode_status')) return scans.shift() ?? {status: 'wait'}
    const answer = updates[String(body.get_updates_buf)]
    if (answer) return new Response(answer, {headers: {'content-type': 'application/json'}})
    await sleep(100)
    return {ret: 0, msgs: [], get_updates_buf: ''}
  })
  return {hosts: {'ilinkai.weixin.qq.com': url, 'ilink2.weixin.qq.com': url}, asked}
}
const confirmed = {
  status: 'confirmed', bot_token: 'tok-secret', ilink_bot_id: 'b1@im.bot', baseurl: 'https://ilink2.weixin.qq.com', ilink_user_id: 'u1@im.wechat',
}

test('WeChat logs in with a QR code and a number, and then waits for messages', async () => {
  const data = tempDir()
  const scans = [{status: 'wait'}, {status: 'need_verifycode'}, {status: 'need_verifycode'}, {status: 'scaned'}, confirmed]
  const {hosts, asked} = weixin(scans, {
    '': `{"ret":0,"msgs":[${text('7412345678901234567', '你好')},${text('7412345678901239999', '看这个', ',{"type":2,"image_item":{}}')},`
      + `{"message_id":3,"from_user_id":"b1@im.bot","message_type":2,"create_time_ms":${AT},`
      + '"item_list":[{"type":1,"text_item":{"text":"机器人说的"}}]},'
      + `{"message_id":4,"from_user_id":"u1@im.wechat","message_type":1,"create_time_ms":${AT},`
      + '"item_list":[{"type":3,"voice_item":{"text":"语音说的话"}}]},'
      + `{"message_id":5,"from_user_id":"u1@im.wechat","message_type":1,"create_time_ms":${AT},`
      + '"item_list":[{"type":4,"file_item":{"file_name":"a.pdf","len":"12"}}]}'
      + '],"get_updates_buf":"c1","longpolling_timeout_ms":35000}',
  })
  const r = run('wechat', {hosts, data})
  await r.until('it asks for the number', () => r.asked.length === 1)
  r.answer('11')
  await r.until('it asks again', () => r.asked.length === 2)
  r.answer('22')
  const got = (await r.got(4)).map(brief)
  const same = {chat: 'u1@im.wechat 微信 ClawBot', from: 'u1@im.wechat 我', at: new Date(AT).toISOString(), me: true}
  expect(got.map(({id, ...m}) => m)).toEqual([
    {...same, text: '你好'}, {...same, text: '看这个', file: 'photo  0'}, {...same, text: '语音说的话', file: 'audio  0'},
    {...same, text: '[文件] a.pdf', file: 'document a.pdf 12'},
  ])
  expect(new Set(got.map(m => m.id)).size).toBe(4)
  await r.until('the position is kept', () => r.position !== null)
  expect(r.position).toEqual({bot: 'b1@im.bot', buf: 'c1'})
  expect(r.shown.map(s => s.kind)).toEqual(['qr', ''])
  expect(asked.filter(a => a.query.verify_code).map(a => a.query.verify_code)).toEqual(['11', '22'])
  expect(statSync(join(data, 'login.json')).mode & 0o777).toBe(0o600)
  const update = asked.find(a => a.path.endsWith('getupdates'))!
  expect(update.headers.get('authorization')).toBe('Bearer tok-secret')
  expect(update.headers.get('x-fake-host')).toBe('ilink2.weixin.qq.com')
  expect(update.headers.get('ilink-app-id')).toBe('bot')
  expect(asked.some(a => /send|typing|notify/.test(a.path))).toBe(false)
  expect(r.stderr + r.states.join()).not.toContain('tok-secret')
  expect(await r.stop()).toBe(0)

  // The next start needs no code, and goes on behind what is stored.
  const again = weixin([], {c1: `{"ret":0,"msgs":[${text('8', '还在吗')}],"get_updates_buf":"c2"}`})
  const r2 = run('wechat', {hosts: again.hosts, data, position: r.position})
  let full = true
  r2.refuse = () => (full ? '磁盘满了' : '')
  await r2.until('it tries again', () => r2.states.some(s => s.startsWith('retrying')))
  expect(r2.position).toEqual({bot: 'b1@im.bot', buf: 'c1'})
  full = false
  expect((await r2.got(1))[0]!.text).toBe('还在吗')
  await r2.until('the position moves', () => (r2.position as {buf: string}).buf === 'c2')
  expect(r2.shown.some(s => s.kind === 'qr')).toBe(false)
})

test('WeChat wants a new login when the old one ran out, and gives up when nobody scans', async () => {
  const data = tempDir()
  await Bun.write(join(data, 'login.json'), JSON.stringify({token: 't', base: 'https://ilink2.weixin.qq.com', bot: 'b1@im.bot', user: 'u1'}))
  const {hosts} = weixin([{status: 'expired'}, {status: 'expired'}, {status: 'verify_code_blocked'}], {
    '': '{"ret":-14,"errcode":-14,"errmsg":"session timeout"}',
  })
  const r = run('wechat', {hosts, data})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toContain('retrying 微信的登录过期了，要重新扫码')
  expect(r.shown.filter(s => s.kind === 'qr').length).toBe(3)
})

const LOGIN = {token: 'tok-secret', base: 'https://ilink2.weixin.qq.com', bot: 'b1@im.bot', user: 'u1@im.wechat'}
const said = (id: number, more: string) => `{"message_id":${id},"from_user_id":"u1@im.wechat","message_type":1,"create_time_ms":${AT},${more}}`

test('WeChat sends as the bot, with what came with the last message', async () => {
  const data = tempDir()
  await Bun.write(join(data, 'login.json'), JSON.stringify(LOGIN))
  const sent: {body: {msg: Record<string, unknown>}; headers: Headers}[] = []
  let answer: object = {ret: 0, message_id: 9}
  const url = fake(async (path, req) => {
    const body = await req.json() as {get_updates_buf: string; msg: Record<string, unknown>}
    if (path === '/ilink/bot/sendmessage') {
      sent.push({body, headers: req.headers})
      return answer
    }
    if (body.get_updates_buf !== '') return sleep(100).then(() => ({ret: 0, msgs: []}))
    const item = '"item_list":[{"type":1,"text_item":{"text":"在吗"}}]'
    return new Response(`{"ret":0,"msgs":[${said(1, `"context_token":"old",${item}`)},${said(2, `"context_token":"ctx",${item}`)}],"get_updates_buf":"c1"}`)
  })
  const hosts = {'ilink2.weixin.qq.com': url}
  const r = run('wechat', {hosts, data})
  await r.until('the position is kept', () => r.position !== null)
  expect(await r.send({chat: 'u1@im.wechat', reply: 'x', text: 'a < b & *c*'})).toBe('')
  expect(sent[0]!.body.msg).toEqual({
    from_user_id: '', to_user_id: 'u1@im.wechat', client_id: expect.stringMatching(/^work-agent-/), message_type: 2, message_state: 2,
    context_token: 'ctx', item_list: [{type: 1, text_item: {text: 'a < b & *c*'}}],
  })
  expect([sent[0]!.headers.get('authorization'), sent[0]!.headers.get('x-fake-host')]).toEqual(['Bearer tok-secret', 'ilink2.weixin.qq.com'])
  await expect(r.send({chat: 'u2@im.wechat', text: 'x'})).rejects.toThrow('先在微信里给「微信 ClawBot」发一句话')
  answer = {ret: -2, errmsg: 'too late'}
  await expect(r.send({chat: 'u1@im.wechat', text: 'x'})).rejects.toThrow('微信没有发: -2 too late')
  expect(sent.length).toBe(2)
  answer = {ret: 0}
  const again = run('wechat', {hosts, data, position: r.position})
  await again.on()
  expect(await again.send({chat: 'u1@im.wechat', text: 'y'})).toBe('')
  expect(sent[2]!.body.msg.context_token).toBe('ctx')
  expect(r.states.concat(again.states).some(s => s.startsWith('failed') || s.startsWith('retrying'))).toBe(false)
})

test('WeChat downloads and decrypts files if the user wants that', async () => {
  const data = tempDir()
  await Bun.write(join(data, 'login.json'), JSON.stringify(LOGIN))
  const hex = '00112233445566778899aabbccddeeff'
  const locked = (text: string) => {
    const c = createCipheriv('aes-128-ecb', Buffer.from(hex, 'hex'), null)
    return new Response(Buffer.concat([c.update(text), c.final()]))
  }
  const loaded: string[] = []
  const cdn = fake((path, req) => {
    loaded.push(path + new URL(req.url).search)
    expect(req.headers.get('authorization')).toBeNull()
    return path === '/plain' ? new Response('PLAIN') : locked(path === '/photo' ? 'PNG' : 'PDF')
  })
  const file = (id: number, item: object) => said(id, `"item_list":[${JSON.stringify(item)}]`)
  const {hosts} = weixin([], {'': `{"ret":0,"msgs":[${[
    file(1, {type: 2, image_item: {aeskey: hex, media: {full_url: 'https://novac2c.cdn.weixin.qq.com/photo'}}}),
    file(2, {type: 2, image_item: {media: {full_url: 'https://novac2c.cdn.weixin.qq.com/plain'}}}),
    file(3, {type: 4, file_item: {file_name: 'a.pdf', len: '3', media: {encrypt_query_param: 'a+b', aes_key: btoa(hex)}}}),
    file(4, {type: 3, voice_item: {text: '话', media: {full_url: 'https://novac2c.cdn.weixin.qq.com/voice', aes_key: btoa(hex)}}}),
  ].join()}],"get_updates_buf":"c1"}`})
  const all = {...hosts, 'novac2c.cdn.weixin.qq.com': cdn}
  const r = run('wechat', {hosts: all, data, files: 100})
  await r.got(4)
  expect([...r.files]).toEqual([[`${AT}.1`, 'PNG'], [`${AT}.2`, 'PLAIN'], [`${AT}.3`, 'PDF']])
  expect(loaded).toEqual(['/photo', '/plain', '/c2c/download?encrypted_query_param=a%2Bb'])
  const off = run('wechat', {hosts: all, data})
  await off.got(4)
  expect([off.files.size, loaded.length]).toEqual([0, 3])
})
