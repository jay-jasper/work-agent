import {expect, test} from 'bun:test'
import {generateKeyPairSync, sign, type KeyObject} from 'node:crypto'
import {tempDir} from '../flow/git.ts'
import {brief, fake, freePort, run, type Given} from './bench.ts'

const [APP, SERVICE, at] = ['11111111-2222-3333-4444-555555555555', 'https://smba.trafficmanager.net/emea/', '2026-10-12T08:00:00.000Z']
const [real, other] = [generateKeyPairSync('rsa', {modulusLength: 2048}), generateKeyPairSync('rsa', {modulusLength: 2048})]
const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const token = (claims = {}, {kid = 'k1', key = real.privateKey}: {kid?: string; key?: KeyObject} = {}) => {
  const now = Math.floor(Date.now() / 1000)
  const all = {iss: 'https://api.botframework.com', aud: APP, nbf: now - 10, exp: now + 3600, serviceurl: SERVICE, ...claims}
  const text = `${encode({typ: 'JWT', alg: 'RS256', kid})}.${encode(all)}`
  return `${text}.${sign('sha256', Buffer.from(text), key).toString('base64url')}`
}

async function teams(password = 'pw', more: Partial<Given> & {sent?: (path: string, body: unknown) => unknown} = {}) {
  const jwk = (key: KeyObject, kid: string, endorsements: string[]) => ({...key.export({format: 'jwk'}), use: 'sig', kid, endorsements})
  const api = fake(async (path, req) => {
    const host = req.headers.get('x-fake-host')
    if (host === 'login.microsoftonline.com') {
      const form = new URLSearchParams(await req.text())
      expect([path, form.get('scope'), form.get('client_id')]).toEqual(['/T1/oauth2/v2.0/token', 'https://api.botframework.com/.default', APP])
      if (form.get('client_secret') !== 'pw') return Response.json({error: 'invalid_client'}, {status: 401})
      return {token_type: 'Bearer', expires_in: 3600, access_token: 'AT'}
    }
    if (host === 'login.botframework.com') return {keys: [jwk(real.publicKey, 'k1', ['msteams']), jwk(real.publicKey, 'k2', ['webchat'])]}
    expect([host, req.headers.get('authorization')]).toEqual(['smba.trafficmanager.net', 'Bearer AT'])
    if (path.endsWith('/activities')) return more.sent?.(path, await req.json())
    if (path.startsWith('/emea/v3/attachments/')) return new Response(`PNG ${path}`)
    if (path === '/emea/v3/teams/19%3At1%40thread.tacv2') return {id: '19:t1@thread.tacv2', name: '平台组'}
    if (path === '/emea/v3/teams/19%3At1%40thread.tacv2/conversations') {
      return {conversations: [{id: '19:t1@thread.tacv2'}, {id: '19:c2@thread.tacv2', name: '发布'}]}
    }
    if (path === '/emea/v3/conversations/19%3Ag1%40thread.v2/pagedMembers') return {members: [{id: '29:a', name: '陈'}, {id: '29:b', name: '李'}]}
    return new Response('{}', {status: 404})
  })
  const port = await freePort()
  const r = run('teams', {hosts: {'*': api}, settings: {app_id: APP, tenant: 'T1', port: String(port)}, secrets: {password}, ...(more.data ? {data: more.data} : {}), files: more.files ?? 0})
  const send = (a: object, by: string | undefined = token()) =>
    fetch(`http://127.0.0.1:${port}/api/messages`, {method: 'POST', body: JSON.stringify(a), headers: {authorization: `Bearer ${by}`}})
  return {r, send}
}

const activity = (id: string, conversation: object, text: string, more = {}) => ({
  type: 'message', id, timestamp: at, serviceUrl: SERVICE, channelId: 'msteams',
  from: {id: '29:a', name: '陈', aadObjectId: 'x'}, recipient: {id: `28:${APP}`, name: '助手'},
  conversation, text, textFormat: 'plain', ...more,
})
const personal = {id: 'a:1', conversationType: 'personal', tenantId: 'T1'}
const called = {entities: [{type: 'mention', mentioned: {id: `28:${APP}`, name: '助手'}, text: '<at>助手</at>'}]}

test('Teams sends messages of people, group chats and channels', async () => {
  const {r, send} = await teams()
  await r.on()
  const team = {channelData: {team: {id: '19:t1@thread.tacv2'}, channel: {id: '19:c2@thread.tacv2'}}}
  const channel = (id: string, root: string) => ({id: `${id};messageid=${root}`, conversationType: 'channel', isGroup: true})
  const info = 'application/vnd.microsoft.teams.file.download.info'
  for (const a of [
    activity('1', personal, 'a &lt; b &amp;&amp; c'),
    activity('2', {id: '19:g1@thread.v2', conversationType: 'groupChat', isGroup: true}, '<at>助手</at> 看下', called),
    activity('3', channel('19:c2@thread.tacv2', '3'), '<at>助手</at> 发吧', {...team, ...called}),
    activity('4', channel('19:c2@thread.tacv2', '3'), '好', team),
    activity('5', channel('19:t1@thread.tacv2', '5'), '大家好', {channelData: {team: {id: '19:t1@thread.tacv2'}, channel: {id: '19:t1@thread.tacv2'}}}),
    activity('6', personal, '', {attachments: [
      {contentType: 'text/html', content: '<img alt="🙂" itemtype="http://schema.skype.com/Emoji" src="x">'},
      {contentType: info, contentUrl: 'https://x.sharepoint.com/a.pdf', name: 'a.pdf', content: {}},
    ]}),
    activity('7', personal, '', {attachments: [{contentType: 'image/*', contentUrl: `${SERVICE}v3/attachments/1/views/original`}]}),
    activity('8', personal, '', {value: {actionId: 'x'}}),
    {...activity('9', personal, '改过'), type: 'messageUpdate'},
    {...activity('10', personal, ''), type: 'conversationUpdate', membersAdded: [{id: '29:b'}]},
  ]) expect((await send(a)).status).toBe(200)
  const [from, me] = ['29:a 陈', true]
  const release = '19:c2@thread.tacv2 平台组 / 发布'
  expect((await r.got(7)).map(brief)).toEqual([
    {chat: 'a:1 陈', from, id: '1', text: 'a < b && c', at, me},
    {chat: '19:g1@thread.v2 陈、李', from, id: '2', text: '@助手 看下', at, me},
    {chat: release, from, id: '3', text: '@助手 发吧', at, me},
    {chat: release, from, id: '4', text: '好', at, thread: '3'},
    {chat: '19:t1@thread.tacv2 平台组 / 常规', from, id: '5', text: '大家好', at},
    {chat: 'a:1 陈', from, id: '6', text: '[文件] a.pdf', at, me, file: 'document a.pdf 0'},
    {chat: 'a:1 陈', from, id: '7', text: '[图片]', at, me, file: 'photo  0'},
  ])
  expect(await r.stop()).toBe(0)
})

test('Teams refuses what Microsoft did not send to this bot', async () => {
  const {r, send} = await teams()
  await r.on()
  const one = activity('1', personal, 'x')
  const now = Math.floor(Date.now() / 1000)
  const none = `${encode({alg: 'none', kid: 'k1'})}.${token().split('.')[1]}.`
  for (const by of [
    'x', 'a.b.c', none, token({}, {key: other.privateKey}), token({}, {kid: 'k9'}), token({}, {kid: 'k2'}),
    token({aud: 'other'}), token({iss: 'https://sts.windows.net/x/'}),
    token({exp: now - 600}), token({nbf: now + 600}), token({serviceurl: 'https://evil.example'}), token({serviceurl: undefined}),
  ]) expect((await send(one, by)).status).toBe(403)
  expect((await send({...one, serviceUrl: 'https://evil.example'})).status).toBe(403)
  expect(r.messages).toEqual([])
})

test('Teams is told that it failed when a message was not stored', async () => {
  const {r, send} = await teams()
  await r.on()
  const one = activity('1', personal, '要紧')
  r.refuse = () => '磁盘满了'
  expect((await send(one)).status).toBe(500)
  r.refuse = () => ''
  expect((await send(one)).status).toBe(200)
  expect((await r.got(1)).map(m => m.text)).toEqual(['要紧'])
})

test('Teams does not go on with a wrong password', async () => {
  const {r} = await teams('wrong')
  await r.until('it failed', () => r.states.some(s => s.startsWith('failed Microsoft 不认这个应用 ID')))
})

test('Teams sends as the bot, also after a new start, and goes on when it may not', async () => {
  const sent: [string, unknown][] = []
  const data = tempDir()
  let refuse = 0
  const o = {data, sent: (path: string, body: unknown) => {
    sent.push([path, body])
    return refuse ? new Response('{"error":{}}', {status: refuse}) : Response.json({id: `r${sent.length}`}, {status: 201})
  }}
  const first = await teams('pw', o)
  await first.r.on()
  const team = {channelData: {team: {id: '19:t1@thread.tacv2'}, channel: {id: '19:c2@thread.tacv2'}}}
  for (const a of [
    activity('1', personal, '在吗'), activity('2', {id: '19:g1@thread.v2', conversationType: 'groupChat'}, '看下'),
    activity('3', {id: '19:c2@thread.tacv2;messageid=3', conversationType: 'channel'}, '发吧', team),
  ]) expect((await first.send(a)).status).toBe(200)
  await first.r.stop()
  const {r} = await teams('pw', o)
  await r.on()
  const text = '<at>所有人</at> a & *b*'
  expect(await r.send({chat: 'a:1', reply: '1', text})).toBe('r1')
  expect(await r.send({chat: '19:g1@thread.v2', reply: '2', text})).toBe('r2')
  expect(await r.send({chat: '19:c2@thread.tacv2', reply: '3', text})).toBe('r3')
  expect(await r.send({chat: '19:c2@thread.tacv2', thread: '3', reply: '4', text})).toBe('r4')
  const body = {type: 'message', text, textFormat: 'plain'}
  const to = (id: string) => `/emea/v3/conversations/${encodeURIComponent(id)}/activities`
  const thread = [to('19:c2@thread.tacv2;messageid=3'), body]
  expect(sent as unknown[]).toEqual([[to('a:1'), body], [to('19:g1@thread.v2'), body], thread, thread])
  await expect(r.send({chat: 'a:9', text})).rejects.toThrow('要对方再给机器人发一条')
  refuse = 403
  await expect(r.send({chat: 'a:1', text})).rejects.toThrow('Teams 不让机器人在这里说话')
  refuse = 500
  await expect(r.send({chat: 'a:1', text})).rejects.toThrow('返回 500')
  expect(sent.length).toBe(6)
  refuse = 0
  expect(await r.send({chat: 'a:1', text})).toBe('r7')
  expect(r.states).toEqual(['connecting', 'on'])
})

test('Teams downloads pictures if the user wants that, and gives its login to nobody else', async () => {
  const image = (contentUrl: string) => ({contentType: 'image/*', contentUrl})
  const html = {contentType: 'text/html', content: '<p><img src="x" itemtype="http://schema.skype.com/AMSImage"></p>'}
  for (const files of [100, 0]) {
    const {r, send} = await teams('pw', {files})
    await r.on()
    await send(activity('1', personal, '看图', {attachments: [html, image(`${SERVICE}v3/attachments/1/views/original`)]}))
    await send(activity('2', personal, '别处的', {attachments: [image('https://evil.example/a.png')]}))
    expect((await r.got(2)).map(m => m.media_type)).toEqual(['photo', 'photo'])
    expect([...r.files]).toEqual(files ? [['1', 'PNG /emea/v3/attachments/1/views/original']] : [])
    expect(r.stderr).toBe('')
  }
})
