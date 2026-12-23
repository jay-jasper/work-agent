import {expect, test} from 'bun:test'
import {tempDir} from '../flow/git.ts'
import {brief, fake, run} from './bench.ts'

const AT = Date.UTC(2026, 11, 1, 8)
const robot = (id: string, data: object) => ({
  specVersion: '1.0', type: 'CALLBACK',
  headers: {topic: '/v1.0/im/bot/messages/get', messageId: `h-${id}`, contentType: 'application/json', time: String(AT)}, data: JSON.stringify({
    msgId: id, senderId: '$:LWCP_v1:$x', senderCorpId: 'ding1', robotCode: 'rc', createAt: AT, senderNick: '小钉', senderStaffId: 'staff1', ...data,
  }),
})
const group = {conversationId: 'cidG', conversationType: '2', conversationTitle: '机器人测试', isInAtList: true}
const direct = {conversationId: 'cidD', conversationType: '1'}
const system = (topic: string, data: object) =>
  ({type: 'SYSTEM', headers: {topic, messageId: 's1', contentType: 'application/json'}, data: JSON.stringify(data)})

/** The gateway, which sends all over the first connection. */
function dingtalk(all: object[], status = 200, api?: (path: string, body: Record<string, unknown>, req: Request) => unknown) {
  const opened: Record<string, unknown>[] = []
  const said: {code: number; headers: {messageId: string}; data: string}[] = []
  const tickets: string[] = []
  const url = fake(async (path, req, server) => {
    if (path === '/connect') {
      tickets.push(new URL(req.url).searchParams.get('ticket')!)
      return server.upgrade(req, {data: {}}) ? undefined : new Response('', {status: 400})
    }
    if (api && !path.endsWith('/connections/open')) return api(path, await req.json() as Record<string, unknown>, req)
    opened.push(await req.json() as Record<string, unknown>)
    return status === 200 ? {endpoint: 'wss://wss-open-connection.dingtalk.com:443/connect', ticket: 'a+b/=='}
      : Response.json({code: 'authFailed', message: '鉴权失败'}, {status})
  }, {open: ws => { for (const a of all.splice(0)) ws.send(JSON.stringify(a)) }, message: (_, m) => { said.push(JSON.parse(String(m)) as never) }})
  return {hosts: {'api.dingtalk.com': url, 'wss-open-connection.dingtalk.com': url}, opened, said, tickets}
}
const given = {settings: {client_id: 'ding-id'}, secrets: {client_secret: 'top-secret'}}

test('DingTalk sends what is said to the robot, and is told that it is stored', async () => {
  const {hosts, opened, said, tickets} = dingtalk([
    system('ping', {opaque: '123-dsfs'}),
    robot('m1', {...group, msgtype: 'text', text: {content: ' 你好'}}),
    robot('m2', {...group, msgtype: 'richText', content: {richText: [{text: '看图'}, {type: 'picture', downloadCode: 'd'}]}}),
    robot('m3', {...direct, msgtype: 'audio', content: {duration: 4000, recognition: '语音转的字', downloadCode: 'd'}}),
    robot('m4', {...direct, msgtype: 'file', content: {fileName: 'a.pdf', downloadCode: 'd'}}),
    robot('m5', {...direct, senderStaffId: '', msgtype: 'text', errorMessage: '接口调用次数用完了'}),
  ])
  const r = run('dingtalk', {hosts, ...given})
  const at = new Date(AT).toISOString()
  const here = {chat: 'cidG 机器人测试', from: 'staff1 小钉', at, me: true}
  const alone = {chat: 'cidD 小钉', from: 'staff1 小钉', at, me: true}
  expect((await r.got(5)).map(brief)).toEqual([
    {...here, id: 'm1', text: '你好'}, {...here, id: 'm2', text: '看图', file: 'photo  0'},
    {...alone, id: 'm3', text: '语音转的字', file: 'audio  0'},
    {...alone, id: 'm4', text: '[文件] a.pdf', file: 'document a.pdf 0'},
    {...alone, from: '$:LWCP_v1:$x 小钉', id: 'm5', text: '[钉钉没有给出内容] 接口调用次数用完了'},
  ])
  await r.until('all is acknowledged', () => said.length === 6)
  expect(said[0]).toMatchObject({code: 200, headers: {contentType: 'application/json', messageId: 's1'}, data: '{"opaque":"123-dsfs"}'})
  expect(said.slice(1).map(s => [s.code, s.headers.messageId])).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'].map(id => [200, `h-${id}`]))
  expect(tickets).toEqual(['a+b/=='])
  expect(opened[0]).toMatchObject({
    clientId: 'ding-id', clientSecret: 'top-secret', subscriptions: [{type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get'}],
  })
  expect(await r.stop()).toBe(0)
})

test('DingTalk is not told that a message is stored when it is not, and that message is kept', async () => {
  const {hosts, said} = dingtalk([robot('m1', {...direct, msgtype: 'text', text: {content: '一'}})])
  const r = run('dingtalk', {hosts, ...given})
  let full = true
  r.refuse = () => (full ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(said).toEqual([])
  full = false
  expect((await r.got(1))[0]!.text).toBe('一')
})

test('DingTalk is connected again when it moves the connection', async () => {
  const all = [system('disconnect', {reason: 'connection is expired'})]
  const {hosts, tickets} = dingtalk(all)
  const r = run('dingtalk', {hosts, ...given})
  await r.until('it is connected again', () => tickets.length === 2)
})

test('DingTalk with a wrong secret does not try again', async () => {
  for (const status of [400, 401]) {
    const r = run('dingtalk', {hosts: dingtalk([], status).hosts, ...given})
    await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
    expect(r.states).toEqual(['connecting', 'failed 钉钉不认这个应用。检查 Client ID 和 Client Secret，并确认应用已经发布'])
    expect(r.stderr).not.toContain('top-secret')
  }
})

test('DingTalk sends as the robot, also after a new start, and goes on when it may not', async () => {
  const asked: {path: string; body: Record<string, unknown>; token: string | null}[] = []
  let refuse: Response | object | undefined
  const api = (path: string, body: Record<string, unknown>, req: Request) => {
    asked.push({path, body, token: req.headers.get('x-acs-dingtalk-access-token')})
    if (path === '/v1.0/oauth2/accessToken') return {accessToken: 'AT', expireIn: 7200}
    return refuse ?? {processQueryKey: 'k'}
  }
  const {hosts} = dingtalk([
    robot('m1', {...group, msgtype: 'text', text: {content: '一'}}), robot('m2', {...direct, msgtype: 'text', text: {content: '二'}}),
    robot('m3', {...direct, conversationId: 'cidX', senderStaffId: '', msgtype: 'text', text: {content: '三'}}),
  ], 200, api)
  const data = tempDir()
  const first = run('dingtalk', {hosts, data, ...given})
  await first.got(3)
  await first.stop()
  const r = run('dingtalk', {hosts, data, ...given})
  await r.on()
  expect(await r.send({chat: 'cidG', reply: 'm1', text: '@所有人 "好" <b>'})).toBe('')
  expect(await r.send({chat: 'cidD', reply: 'm2', text: '好'})).toBe('')
  const what = {robotCode: 'rc', msgKey: 'sampleText'}
  expect(asked).toEqual([
    {path: '/v1.0/oauth2/accessToken', body: {appKey: 'ding-id', appSecret: 'top-secret'}, token: null},
    {path: '/v1.0/robot/groupMessages/send', body: {...what, openConversationId: 'cidG', msgParam: '{"content":"@所有人 \\"好\\" <b>"}'}, token: 'AT'},
    {path: '/v1.0/robot/oToMessages/batchSend', body: {...what, userIds: ['staff1'], msgParam: '{"content":"好"}'}, token: 'AT'},
  ])
  await expect(r.send({chat: 'cidX', text: 'x'})).rejects.toThrow('不在你的钉钉组织里')
  await expect(r.send({chat: 'cidNew', text: 'x'})).rejects.toThrow('要对方再给机器人发一条')
  refuse = Response.json({code: 'Forbidden'}, {status: 403})
  await expect(r.send({chat: 'cidG', text: 'x'})).rejects.toThrow('企业内机器人发送消息权限')
  refuse = Response.json({code: 'x', message: '机器人不存在'}, {status: 400})
  await expect(r.send({chat: 'cidG', text: 'x'})).rejects.toThrow('钉钉出错: 机器人不存在')
  refuse = {invalidStaffIdList: ['staff1']}
  await expect(r.send({chat: 'cidD', text: 'x'})).rejects.toThrow('找不到这个人')
  expect(asked.length).toBe(6)
  refuse = undefined
  expect(await r.send({chat: 'cidG', text: 'y'})).toBe('')
  expect(r.states).toEqual(['connecting', 'on'])
})

test('DingTalk downloads files if the user wants that', async () => {
  const codes: unknown[] = []
  const all = () => dingtalk([
    robot('m1', {...group, msgtype: 'richText', content: {richText: [{text: '看图'}, {type: 'picture', downloadCode: 'd1'}]}}),
    robot('m2', {...direct, msgtype: 'file', content: {fileName: 'a.pdf', downloadCode: 'd2'}}),
  ], 200, (path, body) => {
    if (path === '/v1.0/oauth2/accessToken') return {accessToken: 'AT', expireIn: 7200}
    codes.push([path, body])
    return {downloadUrl: `http://oss.example/${String(body.downloadCode)}?Signature=s%3D`}
  }).hosts
  const oss = fake((path, req) => {
    expect([req.headers.get('x-acs-dingtalk-access-token'), new URL(req.url).search]).toEqual([null, '?Signature=s%3D'])
    return new Response(`FILE ${path}`)
  })
  const r = run('dingtalk', {hosts: {...all(), 'oss.example': oss}, ...given, files: 100})
  await r.got(2)
  expect([...r.files]).toEqual([['m1', 'FILE /d1'], ['m2', 'FILE /d2']])
  expect(codes[0]).toEqual(['/v1.0/robot/messageFiles/download', {robotCode: 'rc', downloadCode: 'd1'}])
  const off = run('dingtalk', {hosts: {...all(), 'oss.example': oss}, ...given})
  await off.got(2)
  expect([off.files.size, codes.length]).toEqual([0, 2])
})
