import {expect, test} from 'bun:test'
import {createHmac} from 'node:crypto'
import {brief, fake, freePort, run, type Answer} from './bench.ts'

const [at, PHONE, U1] = [1791763200, '106540352242922', '16505551234']

async function whatsapp(token = 't', o: {answer?: Answer; files?: number} = {}) {
  const api = fake((path, req, server) => (req.headers.get('authorization') !== 'Bearer t'
    ? Response.json({error: {message: 'Error validating access token', type: 'OAuthException', code: 190}}, {status: 401})
    : path.endsWith(`/${PHONE}`) ? {id: PHONE, display_phone_number: '15550783881'}
    : path.endsWith('/G1') ? {id: 'G1', subject: '项目群'} : o.answer?.(path, req, server) ?? new Response('{}', {status: 404})))
  const port = await freePort()
  const r = run('whatsapp-business', {
    hosts: {'graph.facebook.com': api, 'lookaside.fbsbx.com': api}, files: o.files ?? 0, settings: {phone_number_id: PHONE, port: String(port)}, secrets: {secret: 's3cret', token, verify: 'v'},
  })
  const url = `http://127.0.0.1:${port}/`
  const send = (value: object, secret = 's3cret') => {
    const metadata = {display_phone_number: '15550783881', phone_number_id: PHONE}
    const changes = [{field: 'messages', value: {messaging_product: 'whatsapp', metadata, ...value}}]
    const body = JSON.stringify({object: 'whatsapp_business_account', entry: [{id: 'W', changes}]})
    return fetch(url, {method: 'POST', body, headers: {'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`}})
  }
  return {r, send, url}
}

const message = (id: string, type: string, more: object) => ({
  contacts: [{profile: {name: '陈'}, wa_id: U1, user_id: 'US.1'}],
  messages: [{from: U1, from_user_id: 'US.1', id, timestamp: String(at), type, ...more}],
})

test('WhatsApp Business sends the messages to a number', async () => {
  const {r, send} = await whatsapp()
  await r.on()
  const media = {id: '1', mime_type: 'x/y', sha256: 's'}
  for (const v of [
    message('w1', 'text', {text: {body: '在吗'}}),
    message('w2', 'image', {image: {...media, caption: '看图'}}),
    message('w3', 'image', {image: media}),
    message('w4', 'document', {document: {...media, filename: 'a.pdf'}}),
    message('w5', 'audio', {audio: {...media, voice: true}}),
    message('w6', 'sticker', {sticker: {...media, animated: false}}),
    message('w7', 'location', {location: {latitude: 1.5, longitude: 2, name: '公司'}}),
    message('w8', 'contacts', {contacts: [{name: {formatted_name: '李'}, phones: [{phone: '+1 555'}]}]}),
    message('w9', 'interactive', {interactive: {type: 'button_reply', button_reply: {id: 'yes', title: '好的'}}}),
    message('w10', 'button', {button: {payload: 'p', text: '不要'}}),
    message('w11', 'order', {order: {catalog_id: 'c', text: '快点', product_items: [{product_retailer_id: 'p1', quantity: 2, item_price: 1}]}}),
    message('w12', 'unsupported', {errors: [{code: 131051, title: 'Message type unknown'}], unsupported: {type: 'poll'}}),
    message('w13', 'text', {text: {body: '大家好'}, group_id: 'G1'}),
    message('x1', 'reaction', {reaction: {message_id: 'w1', emoji: '👍'}}),
    message('x2', 'edit', {edit: {original_message_id: 'w1', message: {type: 'text', text: {body: '改'}}}}),
    message('x3', 'system', {system: {body: 'changed', type: 'user_changed_number', wa_id: '1', user_id: 'US.1'}}),
    {statuses: [{id: 'o', status: 'read', timestamp: String(at), recipient_id: U1}]},
  ]) expect((await send(v)).status).toBe(200)
  const all = {chat: `whatsapp:${PHONE}:${U1} 陈`, from: `${U1} 陈`, at: new Date(at * 1000).toISOString(), me: true}
  const {me: _, ...group} = {...all, chat: `whatsapp:${PHONE}:G1 项目群`}
  expect((await r.got(13)).map(brief).map(({thread: _, ...m}) => m)).toEqual([
    {...all, id: 'w1', text: '在吗'}, {...all, id: 'w2', text: '看图', file: 'photo  0'}, {...all, id: 'w3', text: '[图片]', file: 'photo  0'},
    {...all, id: 'w4', text: '[文件] a.pdf', file: 'document a.pdf 0'}, {...all, id: 'w5', text: '[语音]', file: 'audio  0'},
    {...all, id: 'w6', text: '[表情]', file: 'sticker  0'}, {...all, id: 'w7', text: '[位置] 公司 1.5,2'}, {...all, id: 'w8', text: '[名片] 李 +1 555'},
    {...all, id: 'w9', text: '好的'}, {...all, id: 'w10', text: '不要'}, {...all, id: 'w11', text: '[订单] 快点 p1 ×2'},
    {...all, id: 'w12', text: '[这种消息 WhatsApp 不给内容，请到手机上看]'}, {...group, id: 'w13', text: '大家好'},
  ])
  expect(await r.stop()).toBe(0)
})

test('WhatsApp Business can check the address, is told of failures, and a wrong signature is refused', async () => {
  const {r, send, url} = await whatsapp()
  await r.on()
  const ask = (verify: string) => fetch(`${url}?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${verify}`)
  expect(await (await ask('v')).text()).toBe('1158201444')
  expect((await ask('other')).status).toBe(403)
  const one = message('w1', 'text', {text: {body: '要紧'}})
  expect((await send(one, 'other')).status).toBe(401)
  r.refuse = () => '磁盘满了'
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})

test('WhatsApp Business does not go on with a wrong token', async () => {
  const {r} = await whatsapp('wrong')
  await r.until('it failed', () => r.states.some(s => s.startsWith('failed WhatsApp 不认这个访问口令')))
})

test('WhatsApp Business sends what the user writes, and goes on when it may not', async () => {
  const out: object[] = []
  const status = (id: string, more: object) => ({statuses: [{id, timestamp: String(at), recipient_id: U1, ...more}]})
  const {r, send} = await whatsapp('t', {answer: async (path, req) => {
    const body = await req.json() as {to: string}
    out.push({path, auth: req.headers.get('authorization'), body})
    if (body.to === '1') return Response.json({error: {message: '(#131030) not in list', code: 131030}}, {status: 400})
    // Meta may be faster with what became of a message than with the answer.
    if (body.to === '2') await send(status('late', {status: 'failed', errors: [{code: 131047, title: 'Re-engagement message'}]}))
    else if (body.to === '3') setTimeout(() => void send(status('later', {status: 'failed', errors: [{code: 1, title: 'Odd'}]})), 50)
    else if (body.to === U1) await send(status('wamid.1', {status: 'sent'}))
    return {messages: [{id: body.to === '2' ? 'late' : body.to === '3' ? 'later' : 'wamid.1'}]}
  }})
  await r.on()
  await send(message('w1', 'text', {text: {body: '在吗'}}))
  await send(message('w2', 'text', {text: {body: '大家好'}, group_id: 'G1'}))
  const [one, group] = await r.got(2)
  const text = '**在** _的_ <b>'
  expect(await r.send({chat: one!.chat_id, thread: one!.thread_id, reply: 'w1', text})).toBe('wamid.1')
  expect(await r.send({chat: group!.chat_id, thread: group!.thread_id, text})).toBe('wamid.1') // nobody says what became of it
  const to = (who: string) => r.send({chat: `whatsapp:${PHONE}:${who}`, text})
  await expect(to('1')).rejects.toThrow('测试号码只能发给')
  await expect(to('2')).rejects.toThrow('已经过了 24 小时')
  await expect(to('3')).rejects.toThrow('Odd')
  await expect(r.send({chat: one!.chat_id, text: 'x'.repeat(4097)})).rejects.toThrow('一条最多 4096 字')
  const body = {messaging_product: 'whatsapp', type: 'text', text: {preview_url: false, body: text}}
  expect(out.length).toBe(5)
  expect(out.slice(0, 2)).toEqual([
    {path: `/v25.0/${PHONE}/messages`, auth: 'Bearer t', body: {...body, recipient_type: 'individual', to: U1, recipient: 'US.1', context: {message_id: 'w1'}}},
    {path: `/v25.0/${PHONE}/messages`, auth: 'Bearer t', body: {...body, recipient_type: 'group', to: 'G1'}},
  ])
  expect(r.states.at(-1)).toBe('on')
})

test('WhatsApp Business downloads files if the user wants that', async () => {
  const asked: string[] = []
  const answer: Answer = (path, req) => {
    asked.push(`${path} ${req.headers.get('authorization')}`)
    return path === '/file' ? new Response('PNG') : {url: path.endsWith('/11') ? 'https://lookaside.fbsbx.com/file' : 'https://evil.example/file'}
  }
  const image = (id: string, media: string) => message(id, 'image', {image: {id: media, mime_type: 'image/png', sha256: 's'}})
  const {r, send} = await whatsapp('t', {answer, files: 100})
  await r.on()
  for (const m of [image('w1', '11'), image('w2', '12')]) expect((await send(m)).status).toBe(200)
  await r.got(2)
  expect([...r.files]).toEqual([['w1', 'PNG']])
  expect(asked).toEqual(['/v25.0/11 Bearer t', '/file Bearer t', '/v25.0/12 Bearer t'])
  const off = await whatsapp('t', {answer})
  await off.r.on()
  await off.send(image('w1', '11'))
  await off.r.got(1)
  expect(off.r.files.size).toBe(0)
  expect(asked.length).toBe(3)
})
