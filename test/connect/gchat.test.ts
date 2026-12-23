import {expect, test} from 'bun:test'
import {generateKeyPairSync, sign, verify, type KeyObject} from 'node:crypto'
import {brief, fake, freePort, run, type Answer} from './bench.ts'

const [NUMBER, ENDPOINT, CHAT, at] = ['123456789012', 'https://chat.example.com/', 'chat@system.gserviceaccount.com', '2026-10-12T08:00:00.000Z']
const [google, other] = [generateKeyPairSync('rsa', {modulusLength: 2048}), generateKeyPairSync('rsa', {modulusLength: 2048})]
const pem = google.publicKey.export({type: 'spki', format: 'pem'}) as string
const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const token = (claims = {}, key: KeyObject = google.privateKey, head = {}) => {
  const now = Math.floor(Date.now() / 1000)
  const all = {
    iss: 'https://accounts.google.com', aud: ENDPOINT, sub: '1', email: CHAT, email_verified: true, iat: now - 10, exp: now + 3000, ...claims,
  }
  const text = `${encode({alg: 'RS256', kid: 'k1', typ: 'JWT', ...head})}.${encode(all)}`
  return `${text}.${sign('sha256', Buffer.from(text), key).toString('base64url')}`
}

async function gchat(o: {key?: string; files?: number; chat?: Answer} = {}) {
  let down = false
  const api = fake(path => {
    if (down) return new Response('', {status: 503})
    return path === '/oauth2/v1/certs' ? {k1: pem}
      : path === `/service_accounts/v1/metadata/x509/${CHAT}` ? {k2: pem} : new Response('{}', {status: 404})
  })
  const port = await freePort()
  const r = run('gchat', {
    hosts: {'www.googleapis.com': api, ...(o.chat ? {'chat.googleapis.com': fake(o.chat), 'oauth2.googleapis.com': fake(o.chat)} : {})},
    secrets: {key: o.key ?? ''}, files: o.files ?? 0, settings: {project_number: NUMBER, endpoint: ENDPOINT, port: String(port)},
  })
  await r.on()
  const send = (o: object, by = token()) =>
    fetch(`http://127.0.0.1:${port}/`, {method: 'POST', body: JSON.stringify(o), headers: {authorization: `Bearer ${by}`}})
  return {r, send, down: (is: boolean) => { down = is }}
}

const DM = {name: 'spaces/D', type: 'DM', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true}
const ROOM = {name: 'spaces/R', type: 'ROOM', spaceType: 'SPACE', displayName: '项目群'}
const payload = (id: string, space: {name: string}, text: string, more = {}) => ({space, message: {
  name: `${space.name}/messages/${id}`, sender: {name: 'users/1', displayName: '陈', type: 'HUMAN'}, createTime: at, text,
  thread: {name: `${space.name}/threads/T`}, space, ...more,
}})
const addOn = (p: object) => ({commonEventObject: {hostApp: 'CHAT'}, chat: {eventTime: at, messagePayload: p}})
const classic = (p: object) => ({type: 'MESSAGE', eventTime: at, ...p})

test('Google Chat sends messages of people and spaces, in both forms of its events', async () => {
  const {r, send} = await gchat()
  const annotations = [{type: 'USER_MENTION', startIndex: 0, length: 3, userMention: {user: {name: 'users/9', type: 'BOT'}, type: 'MENTION'}}]
  for (const e of [
    addOn(payload('1', DM, '在吗')),
    addOn(payload('2', ROOM, '@助手 看下', {annotations})),
    classic(payload('3', ROOM, '@助手 再看', {threadReply: true})),
    addOn(payload('4', DM, '', {attachment: [{name: 'a', contentName: 'a.pdf', contentType: 'application/pdf'}]})),
    addOn(payload('5', DM, '', {attachedGifs: [{uri: 'https://x.example/a.gif'}]})),
    {type: 'ADDED_TO_SPACE', eventTime: at, space: ROOM},
    {chat: {eventTime: at, addedToSpacePayload: {space: ROOM}}},
  ]) expect((await send(e)).status).toBe(200)
  const all = {from: 'users/1 陈', at, me: true}
  expect((await r.got(5)).map(brief)).toEqual([
    {...all, chat: 'spaces/D 陈', id: 'spaces/D/messages/1', text: '在吗'},
    {...all, chat: 'spaces/R 项目群', id: 'spaces/R/messages/2', text: '@助手 看下'},
    {...all, chat: 'spaces/R 项目群', id: 'spaces/R/messages/3', text: '@助手 再看', thread: 'spaces/R/threads/T'},
    {...all, chat: 'spaces/D 陈', id: 'spaces/D/messages/4', text: '[文件] a.pdf', file: 'document a.pdf 0'},
    {...all, chat: 'spaces/D 陈', id: 'spaces/D/messages/5', text: '[图片]', file: 'photo  0'},
  ])
  expect(await r.stop()).toBe(0)
})

test('Google Chat has to prove who it is', async () => {
  const {r, send} = await gchat()
  const one = addOn(payload('1', DM, 'x'))
  const addon = (n: string) => ({email: `service-${n}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`})
  const now = Math.floor(Date.now() / 1000)
  for (const by of [
    'x', token({}, other.privateKey), token({}, undefined, {alg: 'none'}), token({}, undefined, {kid: 'k9'}),
    token({aud: 'https://other.example/'}), token({iss: 'https://evil.example'}),
    token({email: 'me@example.com'}), token({email_verified: false}), token(addon('999')), token({exp: now - 600}),
    token({iss: CHAT, aud: '999'}, undefined, {kid: 'k2'}),
  ]) expect((await send(one, by)).status).toBe(401)
  expect(r.messages).toEqual([])
  expect((await send(one, token(addon(NUMBER)))).status).toBe(200)
  expect((await send(one, token({iss: CHAT, aud: NUMBER, email: undefined}, undefined, {kid: 'k2'}))).status).toBe(200)
})

test('Google Chat is told that it failed when a message was not checked or stored', async () => {
  const {r, send, down} = await gchat()
  const one = addOn(payload('1', DM, '要紧'))
  down(true)
  expect((await send(one)).status).toBe(500)
  down(false)
  r.refuse = () => '磁盘满了'
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})

const account = generateKeyPairSync('rsa', {modulusLength: 2048})
// As the page hands it over, without the line breaks between the fields.
const KEY = JSON.stringify({client_email: 'bot@p.iam.gserviceaccount.com', private_key: account.privateKey.export({type: 'pkcs8', format: 'pem'})})

/** Gives a token for a rightly signed request, and answers what is asked with it. */
const signedIn = (then: Answer): Answer => async (path, req, server) => {
  if (path !== '/token') {
    expect(req.headers.get('authorization')).toBe('Bearer AT')
    return then(path, req, server)
  }
  const [head, body, signature] = new URLSearchParams(await req.text()).get('assertion')!.split('.') as [string, string, string]
  expect(verify('sha256', Buffer.from(`${head}.${body}`), account.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
  expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toMatchObject({
    iss: 'bot@p.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/chat.bot', aud: 'https://oauth2.googleapis.com/token',
  })
  return {access_token: 'AT', expires_in: 3600}
}

test('Google Chat sends as the app, and goes on when it may not', async () => {
  const sent: unknown[] = []
  const {r} = await gchat({key: KEY, chat: signedIn(async (path, req) => {
    if (path === '/v1/spaces/X/messages') return new Response('{}', {status: 403})
    sent.push([path + new URL(req.url).search, await req.json()])
    return {name: 'spaces/R/messages/9.9'}
  })})
  expect(await r.send({chat: 'spaces/R', thread: 'spaces/R/threads/T', reply: 'spaces/R/messages/2', text: '<users/all> *a* b_c _d_ ~5 &lt; & x'})).toBe('spaces/R/messages/9.9')
  expect(await r.send({chat: 'spaces/D', text: '# a\n  - b\n1. https://x.example/?a_b=1&c=2'})).toBe('spaces/R/messages/9.9')
  const markupSyntax = 'MARKUP_SYNTAX_MARKDOWN'
  expect(sent).toEqual([
    ['/v1/spaces/R/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
      {text: '\\<users/all> \\*a\\* b_c \\_d\\_ \\~5 \\&lt; & x', markupSyntax, thread: {name: 'spaces/R/threads/T'}}],
    ['/v1/spaces/D/messages', {text: '\\# a  \n\u00a0\u00a0\\- b  \n1\\. https://x.example/?a_b=1&c=2', markupSyntax}],
  ])
  await expect(r.send({chat: 'spaces/X', text: 'x'})).rejects.toThrow('Google 不让应用在这里说话')
  expect(await r.send({chat: 'spaces/D', text: 'y'})).toBe('spaces/R/messages/9.9')
  expect(r.states.some(s => /^(?:failed|retrying)/.test(s))).toBe(false)
})

test('Google Chat says what is wrong with the key, and receives without one', async () => {
  const {r, send} = await gchat()
  await expect(r.send({chat: 'spaces/D', text: 'x'})).rejects.toThrow('要先在设置里填服务账号密钥')
  expect((await send(classic(payload('1', DM, '在吗')))).status).toBe(200)
  const bad = await gchat({key: '{"private_key":"top-secret"}'})
  await expect(bad.r.send({chat: 'spaces/D', text: 'x'})).rejects.toThrow('服务账号密钥不对，要填 JSON 文件的全部内容')
  expect(bad.r.stderr).not.toContain('top-secret')
})

test('Google Chat downloads files if the user wants that', async () => {
  const loaded: string[] = []
  const chat = signedIn((path, req) => { loaded.push(path + new URL(req.url).search); return new Response('PDF') })
  const file = {contentName: 'a.pdf', contentType: 'application/pdf'}
  for (const files of [100, 0]) {
    const {r, send} = await gchat({key: KEY, files, chat})
    await send(classic(payload('1', DM, '', {attachment: [{...file, attachmentDataRef: {resourceName: 'AbC/d+e='}}]})))
    await send(classic(payload('2', DM, '', {attachment: [{...file, source: 'DRIVE_FILE', driveDataRef: {driveFileId: 'x'}}]})))
    await r.got(2)
    expect([...r.files]).toEqual(files ? [['spaces/D/messages/1', 'PDF']] : [])
  }
  expect(loaded).toEqual(['/v1/media/AbC/d+e=?alt=media'])
})
