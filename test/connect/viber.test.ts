import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, fake, freePort, run, type Answer} from './bench.ts'

const TOKEN = '4453b6ac12345678-e02c5f12174805f9-daec9cbb5448c51f'
const signed = (body: string) => createHmac('sha256', TOKEN).update(body).digest('hex')
const AT = 1_790_000_000_000

async function viber(status = 0, answer?: Answer) {
  const port = await freePort()
  const asked: {token: string | null; body: unknown; called: number}[] = []
  const send = async (body: string, signature = signed(body)) =>
    (await fetch(`http://127.0.0.1:${port}/`, {method: 'POST', body, headers: {'x-viber-content-signature': signature}})).status
  const url = fake(async (path, req, server) => {
    if (answer && path !== '/pa/set_webhook') return answer(path, req, server)
    expect(path).toBe('/pa/set_webhook')
    // Viber calls the address before it answers.
    const called = await send(`{"event":"webhook","timestamp":${AT},"message_token":241256543215}`)
    asked.push({token: req.headers.get('x-viber-auth-token'), body: await req.json(), called})
    return {status, status_message: status ? 'invalidAuthToken' : 'ok', event_types: []}
  })
  return {asked, send, given: {
    hosts: {'chatapi.viber.com': url, 'dl-media.viber.com': url}, secrets: {token: TOKEN}, settings: {url: 'https://viber.example.com', port: String(port)},
  }}
}
const said = (token: string, message: object) => `{"event":"message","timestamp":${AT},"message_token":${token},`
  + '"sender":{"id":"01234567890A=","name":"John","avatar":"https://a.example.com","country":"UK","language":"en","api_version":1},'
  + `"message":${JSON.stringify(message)}}`

test('Viber gets the address and then sends messages to it', async () => {
  const {asked, send, given} = await viber()
  const r = run('viber', given)
  await r.on()
  expect(asked).toEqual([{token: TOKEN, body: {url: 'https://viber.example.com', event_types: [], send_name: true, send_photo: false}, called: 200}])
  expect(await send(said('4912661846655238145', {type: 'text', text: 'a message to the service'}))).toBe(200)
  expect(await send(said('4912661846655238146', {type: 'picture', media: 'https://example.com/a.jpg'}))).toBe(200)
  expect(await send(said('4912661846655238147', {type: 'file', media: 'https://example.com', file_name: 'a.pdf', file_size: 12}))).toBe(200)
  expect(await send(said('4912661846655238148', {type: 'location', location: {lat: 50.76891, lon: 6.11499}}))).toBe(200)
  expect(await send(said('4912661846655238149', {type: 'contact', contact: {name: 'Itamar', phone_number: '+972511123123'}}))).toBe(200)
  expect(await send(`{"event":"unsubscribed","timestamp":${AT},"user_id":"01234567890A=","message_token":4912661846655238150}`)).toBe(200)
  const same = {chat: '01234567890A= John', from: '01234567890A= John', at: new Date(AT).toISOString(), me: true}
  expect(r.messages.map(brief)).toEqual([
    {...same, id: '4912661846655238145', text: 'a message to the service'},
    {...same, id: '4912661846655238146', text: '[图片]', file: 'photo  0'},
    {...same, id: '4912661846655238147', text: '[文件] a.pdf', file: 'document a.pdf 12'},
    {...same, id: '4912661846655238148', text: '[位置] 50.76891, 6.11499'},
    {...same, id: '4912661846655238149', text: '[名片] Itamar +972511123123'},
  ])
  const again = said('5', {type: 'text', text: '再来'})
  expect(await send(again, signed(`${again} `))).toBe(401)
  expect(await send(again, '')).toBe(401)
  r.refuse = () => '磁盘满了'
  expect(await send(again)).toBe(500) // Viber then tries again
  r.refuse = () => ''
  expect(await send(again)).toBe(200)
  expect(r.messages.length).toBe(6)
  expect(await r.stop()).toBe(0)
})

test('Viber with a wrong token or address', async () => {
  const {given} = await viber(2)
  const r = run('viber', given)
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toEqual(['connecting', 'failed Viber 不认这个机器人: invalidAuthToken。检查 token'])
  expect(r.stderr).not.toContain(TOKEN)
  const r2 = run('viber', (await viber(1)).given)
  await r2.until('it tries again', () => r2.states.filter(s => s.startsWith('retrying')).length > 1) // the port is free again
  expect(r2.states.some(s => s.includes('端口') && s.includes('占用'))).toBe(false)
})

test('Viber sends what the user writes, and goes on when it may not', async () => {
  const out: object[] = []
  const {given} = await viber(0, async (path, req) => {
    const body = await req.json() as {receiver?: string}
    out.push({path, token: req.headers.get('x-viber-auth-token'), body})
    return path === '/pa/get_account_info' ? {status: 0, status_message: 'ok', name: 'A name that is much longer than 28'}
      : body.receiver === 'gone' ? {status: 6, status_message: 'receiverNotSubscribed'} : {status: 0, status_message: 'ok', message_token: 1}
  })
  const r = run('viber', given)
  await r.on()
  const text = '**在** <b>'
  expect(await r.send({chat: '01234567890A=', reply: '4912661846655238145', text})).toBe('')
  await expect(r.send({chat: 'gone', text})).rejects.toThrow('对方没有订阅这个机器人')
  await expect(r.send({chat: 'gone', text: 'x'.repeat(7001)})).rejects.toThrow('一条最多 7000 字')
  expect(await r.send({chat: '01234567890A=', text})).toBe('')
  const message = {path: '/pa/send_message', token: TOKEN, body: {receiver: '01234567890A=', type: 'text', sender: {name: 'A name that is much longer t'}, text}}
  expect(out).toEqual([{path: '/pa/get_account_info', token: TOKEN, body: {}}, message, {...message, body: {...message.body, receiver: 'gone'}}, message])
  expect(r.states.at(-1)).toBe('on')
})

test('Viber downloads files if the user wants that', async () => {
  const asked: (string | null)[] = []
  const answer: Answer = (path, req) => {
    asked.push(path, req.headers.get('x-viber-auth-token'))
    return path === '/a.jpg' ? new Response('JPG') : new Response('', {status: 404})
  }
  const [a, b] = [said('1', {type: 'picture', media: 'https://dl-media.viber.com/a.jpg'}), said('2', {type: 'picture', media: 'https://dl-media.viber.com/old.jpg'})]
  const {send, given} = await viber(0, answer)
  const r = run('viber', {...given, files: 100})
  await r.on()
  for (const m of [a, b]) expect(await send(m)).toBe(200)
  await r.got(2)
  expect([...r.files]).toEqual([['1', 'JPG']])
  expect(asked).toEqual(['/a.jpg', null, '/old.jpg', null])
  const second = await viber(0, answer)
  const off = run('viber', second.given)
  await off.on()
  expect(await second.send(a)).toBe(200)
  expect([off.messages.length, off.files.size, asked.length]).toEqual([1, 0, 4])
})
