import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, fake, freePort, run, type Given} from './bench.ts'

const time = (minutes: number) => new Date(Date.UTC(2026, 9, 12, 8, minutes)).toISOString()
const message = (id: string, minutes: number, more = {}) => ({
  id, roomId: 'R1', roomType: 'group', text: `助手 ${id}`, personId: 'P1', personEmail: 'chen@example.com', mentionedPeople: ['BOT'],
  created: time(minutes), ...more,
})
const FILE = {'content-disposition': 'attachment; filename="a.png"', 'content-type': 'image/png', 'content-length': '7'}

async function webex(all: ReturnType<typeof message>[], given: Given = {}) {
  const asked: string[] = []
  const sent: unknown[] = []
  const downloads: string[] = []
  const api = fake(async (path, req) => {
    const q = new URL(req.url).searchParams
    if (req.headers.get('authorization') !== 'Bearer t') return new Response('{}', {status: 401})
    if (path === '/v1/people/me') return {id: 'BOT', displayName: '助手'}
    if (path === '/v1/people/P1') return {id: 'P1', displayName: '陈'}
    if (path === '/v1/rooms') {
      return {items: [{id: 'R1', title: '项目群', type: 'group'}, {id: 'R2', title: '陈', type: 'direct'}].map(room => ({
        ...room, lastActivity: all.filter(m => m.roomId === room.id).map(m => m.created).sort().at(-1) ?? time(0),
      }))}
    }
    if (path.startsWith('/v1/rooms/')) return {id: path.slice(10), title: path.endsWith('R1') ? '项目群' : '陈'}
    if (path === '/v1/contents/F1' && req.method === 'HEAD') return new Response(null, {headers: FILE})
    if (path === '/v1/contents/F1') {
      downloads.push(path)
      return new Response('PNGDATA')
    }
    if (path === '/v1/messages' && req.method === 'POST') {
      const body = await req.json() as {roomId: string}
      sent.push(body)
      return body.roomId === 'R1' ? {id: 'M50'} : Response.json({message: '找不到这个空间', errors: []}, {status: 404})
    }
    if (path === '/v1/messages') {
      asked.push(q.toString())
      if (q.get('roomId') === 'R1' && q.get('mentionedPeople') !== 'me') return new Response('{}', {status: 403})
      const items = all.filter(m => m.roomId === q.get('roomId')).sort((a, b) => b.created.localeCompare(a.created))
      const before = items.findIndex(m => m.id === q.get('beforeMessage'))
      return {items: items.slice(before + 1, before + 1 + 2)}
    }
    if (path === '/v1/messages/broken') return new Response('{}', {status: 502})
    return all.find(m => path === `/v1/messages/${m.id}`) ?? new Response('{}', {status: 404})
  })
  const port = await freePort()
  const r = run('webex', {
    hosts: {'webexapis.com': api}, settings: {port: String(port)}, secrets: {token: 't', secret: 'example-secret'},
    since: new Date(time(5)), ...given,
  })
  const send = (id: string, header?: Record<string, string>, more = {}) => {
    const data = {id, roomId: 'R1', personId: 'P1', created: time(30)}
    const body = JSON.stringify({id: 'W', name: 'w', resource: 'messages', event: 'created', data, ...more})
    const sign = (how: string) => createHmac(how, 'example-secret').update(body).digest('hex')
    return fetch(`http://127.0.0.1:${port}/`, {method: 'POST', body, headers: header ?? {
      'x-spark-signature': sign('sha1'), 'x-webex-signature': `SHA-256=${sign('sha256')}, SHA-512=${sign('sha512')}`,
    }})
  }
  return {r, send, asked, sent, downloads, all}
}

test('Webex reads what came while it was off, from the oldest on, and then what is new', async () => {
  const {r, send, all, asked} = await webex([
    message('old', 1), message('m1', 10), message('m2', 11), message('m3', 12, {parentId: 'm1'}),
    message('d1', 13, {roomId: 'R2', roomType: 'direct', text: undefined, files: ['https://webexapis.com/v1/contents/F1']}),
    message('own', 14, {personId: 'BOT'}),
  ])
  const group = {chat: 'R1 项目群', from: 'P1 陈', me: true}
  expect((await r.got(4)).map(brief)).toEqual([
    {...group, id: 'm1', text: '助手 m1', at: time(10)}, {...group, id: 'm2', text: '助手 m2', at: time(11)},
    {...group, id: 'm3', text: '助手 m3', at: time(12), thread: 'm1'},
    {chat: 'R2 陈', from: 'P1 陈', id: 'd1', text: '[图片] a.png', at: time(13), me: true, file: 'photo a.png 7'},
  ])
  expect(asked.some(q => q.includes('beforeMessage='))).toBe(true)
  await r.until('it keeps the position', () => r.position === time(14))
  all.push(message('n1', 30))
  expect((await send('n1')).status).toBe(200)
  expect((await send('own')).status).toBe(200)
  expect((await send('n1', undefined, {event: 'deleted'})).status).toBe(200)
  expect((await send('gone')).status).toBe(200)
  expect(r.messages.slice(4).map(m => m.message_id)).toEqual(['n1'])
  expect(await r.stop()).toBe(0)
})

test('Webex goes on from where it was, and finds what no webhook told of', async () => {
  const {r, all} = await webex([message('m1', 10), message('m2', 20)], {position: time(10), speed: 1000})
  expect((await r.got(1)).map(m => m.message_id)).toEqual(['m2'])
  all.push(message('m3', 25))
  expect((await r.got(2)).map(m => m.message_id)).toEqual(['m2', 'm3'])
})

test('Webex is told that it failed when a message was not read or stored, and a wrong signature is refused', async () => {
  const {r, send, all} = await webex([])
  await r.on()
  expect((await send('n1', {})).status).toBe(401)
  expect((await send('n1', {'x-spark-signature': '0'.repeat(40)})).status).toBe(401)
  expect((await send('n1', {'x-webex-signature': `SHA-256=${'0'.repeat(64)}`})).status).toBe(401)
  expect((await send('broken')).status).toBe(500)
  r.refuse = () => '磁盘满了'
  all.push(message('n1', 30))
  expect((await send('n1')).status).toBe(500)
  r.refuse = () => ''
  expect((await send('n1')).status).toBe(200)
  expect((await r.got(1)).map(m => m.message_id)).toEqual(['n1'])
})

test('Webex does not go on with a wrong token', async () => {
  const {r} = await webex([], {secrets: {token: 'wrong', secret: 's'}})
  await r.until('it failed', () => r.states.some(s => s.startsWith('failed Webex 不认这个 access token')))
})

test('Webex sends what the user writes, and goes on when it may not', async () => {
  const {r, sent} = await webex([])
  await r.on()
  expect(await r.send({chat: 'R1', thread: 'm1', reply: 'm2', text: '**a** <@all>'})).toBe('M50')
  await expect(r.send({chat: 'R9', text: 'x'})).rejects.toThrow('返回 404 找不到这个空间')
  expect(await r.send({chat: 'R1', text: 'y'})).toBe('M50')
  expect(sent).toEqual([{roomId: 'R1', parentId: 'm1', text: '**a** <@all>'}, {roomId: 'R9', text: 'x'}, {roomId: 'R1', text: 'y'}])
  expect(r.states.some(s => /^(?:retrying|failed)/.test(s))).toBe(false)
})

test('Webex downloads files if the user wants that, and only from Webex', async () => {
  const all = [
    message('d1', 13, {files: ['https://webexapis.com/v1/contents/F1']}), message('d2', 14, {files: ['https://evil.example/v1/contents/F1']}),
  ]
  const {r, downloads} = await webex(all, {files: 100})
  await r.got(2)
  expect([...r.files]).toEqual([['d1', 'PNGDATA']])
  expect(downloads).toHaveLength(1)
  const off = await webex(all)
  await off.r.got(2)
  expect(off.downloads).toHaveLength(0)
})
