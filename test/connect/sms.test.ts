import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'

const account = `AC${'a'.repeat(32)}`
const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000
const at = (min: number) => new Date(start + min * 60_000)
const sms = (n: number, more: object = {}) => ({
  account_sid: account, sid: `SM${n}`, from: '+15550000002', to: '+15550000001', body: `第 ${n} 条`, direction: 'inbound', status: 'received',
    num_media: '0',
  date_sent: at(n).toUTCString().replace('GMT', '+0000'), ...more,
})

function twilio(messages: object[], status = 200) {
  const asked: {url: URL; auth: string}[] = []
  const sent: Record<string, string>[] = []
  const url = fake(async (path, req) => {
    const u = new URL(req.url)
    asked.push({url: u, auth: req.headers.get('authorization') ?? ''})
    if (status !== 200) return Response.json({code: 20003, message: 'Authenticate', status}, {status})
    if (path.endsWith('/Media.json')) return {media_list: [{content_type: 'image/jpeg', sid: 'ME1'}]}
    if (path.endsWith('/Media/ME1')) return new Response('JPG')
    if (path.endsWith('/Messages/SM1.json')) return sms(1)
    if (req.method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(await req.text()))
      if (form.To === '+15550000009') return Response.json({code: 21610, message: 'Attempt to send to unsubscribed recipient', status: 400}, {status: 400})
      if (form.To === '+15550000008') return Response.json({code: 20003, message: 'Authenticate', status: 403}, {status: 403})
      sent.push(form)
      return Response.json(sms(50, {direction: 'outbound-api', status: 'queued'}), {status: 201})
    }
    const size = 2 // smaller than what is asked for, to have pages
    const page = Number(u.searchParams.get('Page') ?? 0)
    const all = messages.toReversed()
    return {messages: all.slice(page * size, page * size + size), next_page_uri: all.length > (page + 1) * size
      ? `${path}?PageSize=2&Page=${page + 1}&PageToken=x` : null}
  })
  return {asked, sent, given: {hosts: {'api.twilio.com': url}, settings: {account, key: 'SK1'}, secrets: {secret: 'hush'}}}
}

test('Twilio is asked for new inbound messages, page by page', async () => {
  const messages: object[] = [
    sms(-60 * 48), sms(1), sms(2, {direction: 'outbound-api', status: 'delivered'}), sms(3, {num_media: '1', body: ''}),
      sms(4, {status: 'receiving', date_sent: null}),
  ]
  const {asked, given} = twilio(messages)
  const r = run('sms', given)
  expect((await r.got(2)).map(brief)).toEqual([
    {chat: '+15550000002 +15550000002', from: '+15550000002 +15550000002', id: 'SM1', text: '第 1 条', at: at(1).toISOString(), me: true},
    {chat: '+15550000002 +15550000002', from: '+15550000002 +15550000002', id: 'SM3', text: '[图片]', at: at(3).toISOString(), me: true,
      file: 'photo  0'},
  ])
  await r.on()
  expect(asked[0]!.auth).toBe(`Basic ${btoa('SK1:hush')}`)
  expect(Math.abs(Date.parse(asked[0]!.url.searchParams.get('DateSent>')!) - (Date.now() - 86_400_000))).toBeLessThan(60_000)
  messages[4] = sms(4)
  expect((await r.got(3)).map(m => m.message_id)).toEqual(['SM1', 'SM3', 'SM4'])
  expect(await r.stop()).toBe(0)
})

test('Twilio messages that were not stored come again', async () => {
  const {given} = twilio([sms(1), sms(20), sms(40)])
  const r = run('sms', {...given, position: at(20).toISOString()})
  let full = true
  r.refuse = m => (full && m.message_id === 'SM40' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toBe(at(20).toISOString())
  full = false
  await r.until('the last one is stored', () => r.messages.at(-1)?.message_id === 'SM40')
  expect(r.messages.some(m => m.message_id === 'SM1')).toBe(false)
  await r.until('it is saved', () => r.position === at(40).toISOString())
})

test('Twilio with a wrong key does not try again', async () => {
  for (const status of [401, 404]) {
    const r = run('sms', twilio([], status).given)
    await r.until('it gives up', () => r.states.some(s => s.startsWith('failed Twilio 不认这个登录')))
    expect(r.stderr + r.states.join('')).not.toContain('hush')
  }
  const r = run('sms', {settings: {account: '../x', key: 'SK1'}, secrets: {secret: 'x'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed Account SID')))
})

test('Twilio sends from the number that was written to, and goes on when it may not', async () => {
  const {sent, given} = twilio([sms(1)])
  const r = run('sms', given)
  await r.on()
  expect(await r.send({chat: '+15550000002', reply: 'SM1', text: '好 & 行'})).toBe('SM50')
  expect(sent).toEqual([{To: '+15550000002', From: '+15550000001', Body: '好 & 行'}])
  await expect(r.send({chat: '+15550000009', reply: 'SM1', text: 'x'})).rejects.toThrow('返回 400: Attempt to send to unsubscribed recipient')
  await expect(r.send({chat: '+15550000008', reply: 'SM1', text: 'x'})).rejects.toThrow('不能发短信')
  expect(await r.send({chat: '+15550000002', reply: 'SM1', text: 'y'})).toBe('SM50')
  expect(r.states.some(s => /^(?:failed|retrying)/.test(s))).toBe(false)
})

test('Twilio files are downloaded if the user wants that', async () => {
  const {asked, given} = twilio([sms(3, {num_media: '1'})])
  const off = run('sms', given)
  await off.got(1)
  expect(asked.some(a => a.url.pathname.endsWith('/ME1'))).toBe(false)
  const r = run('sms', {...given, files: 100})
  await r.got(1)
  expect([...r.files]).toEqual([['SM3', 'JPG']])
  expect(asked.find(a => a.url.pathname.endsWith('/Messages/SM3/Media/ME1'))!.auth).toBe(`Basic ${btoa('SK1:hush')}`)
})
