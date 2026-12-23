import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, freePort, run} from './bench.ts'

const at = 1791763200000
const hmac = (text: string, secret = 's3cret') => createHmac('sha256', secret).update(text).digest('hex')

async function zoom() {
  const port = await freePort()
  const r = run('zoom', {settings: {port: String(port)}, secrets: {secret: 's3cret'}})
  await r.on()
  const send = (o: object, {secret = 's3cret', age = 0} = {}) => {
    const [body, time] = [JSON.stringify(o), String(Math.floor(Date.now() / 1000) - age)]
    return fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST', body, headers: {'x-zm-request-timestamp': time, 'x-zm-signature': `v0=${hmac(`v0:${time}:${body}`, secret)}`},
    })
  }
  return {r, send}
}

const command = (toJid: string, cmd: string, more = {}) => ({event: 'bot_notification', payload: {
  accountId: 'A', cmd, robotJid: 'bot@xmpp.zoom.us', timestamp: at, toJid, userId: 'u1', userJid: 'u1@xmpp.zoom.us', userName: '陈',
  name: '助手', ...more,
}})
const mention = (object: object, more = {}) => ({event: 'team_chat.app_mention', event_ts: at, payload: {
  account_id: 'A', operator: 'li@example.com', operator_id: 'u2', operator_member_id: 'm2', by_external_user: false, ...more,
  object: {type: 'to_channel', channel_id: 'c1', channel_name: '项目群', date_time: '2026-10-12T00:00:00Z', timestamp: at, ...object},
}})

test('Zoom sends what is said to the bot alone and in channels', async () => {
  const {r, send} = await zoom()
  const file = {file_id: 'f', file_name: 'a.png', file_size: 7, file_message_type: 'image'}
  for (const e of [
    command('bot@xmpp.zoom.us', '在吗'),
    command('c1@conference.xmpp.zoom.us', '查一下', {channelName: '项目群'}),
    mention({message_id: 'M1', message: '@助手 看下', reply_main_message_id: 'M0'}),
    mention({message_id: 'M2', message: '', files: [file]}, {operator: '', operator_id: '', by_external_user: true}),
    {event: 'bot_installed', payload: {accountId: 'A', robotJid: 'bot@xmpp.zoom.us', timestamp: at, userId: 'u1'}},
  ]) expect((await send(e)).status).toBe(200)
  const [time, channel] = [new Date(at).toISOString(), 'c1 项目群']
  expect((await r.got(4)).map(brief)).toEqual([
    {chat: 'u1@xmpp.zoom.us 陈', from: 'u1 陈', id: `${at}-u1`, text: '在吗', at: time, me: true},
    {chat: channel, from: 'u1 陈', id: `${at}-u1`, text: '查一下', at: time, me: true},
    {chat: channel, from: 'u2 li@example.com', id: 'M1', text: '@助手 看下', at: time, me: true, thread: 'M0'},
    {chat: channel, from: 'm2 外部成员', id: 'M2', text: '[图片] a.png', at: time, me: true, file: 'photo a.png 7'},
  ])
  expect(await r.stop()).toBe(0)
})

test('Zoom can check the address, but nobody else gets anything signed', async () => {
  const {send} = await zoom()
  const ask = {event: 'endpoint.url_validation', event_ts: at, payload: {plainToken: 'qgg8vlvZRS6UYooatFL8Aw'}}
  expect(await (await send(ask)).json()).toEqual({plainToken: 'qgg8vlvZRS6UYooatFL8Aw', encryptedToken: hmac('qgg8vlvZRS6UYooatFL8Aw')})
  expect((await send(ask, {secret: 'other'})).status).toBe(401)
})

test('Zoom is told that it failed when a message was not stored, and forged or old requests are refused', async () => {
  const {r, send} = await zoom()
  const one = command('bot@xmpp.zoom.us', '要紧')
  expect((await send(one, {secret: 'other'})).status).toBe(401)
  expect((await send(one, {age: 600})).status).toBe(401)
  r.refuse = () => '磁盘满了'
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})
