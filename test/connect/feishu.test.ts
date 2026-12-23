import {expect, test} from 'bun:test'
import {brief, fake, run} from './bench.ts'

const start = Math.floor(Date.now() / 1000) * 1000 - 600_000
const at = (n: number) => new Date(start + n * 1000).toISOString()

interface Extra { sender?: object; mentions?: object[]; [key: string]: unknown }
const msg = (n: number, kind: string, content: object, extra: Extra = {}) => ({
  message_id: `om_${n}`, msg_type: kind, create_time: String(start + n * 1000), update_time: String(start + n * 1000), deleted: false, updated: false,
  sender: {id: 'ou_chen', id_type: 'open_id', sender_type: 'user', tenant_key: 't'}, body: {content: JSON.stringify(content)}, ...extra,
})
type Message = ReturnType<typeof msg>
const user = (id: string) => ({id, id_type: 'open_id', sender_type: 'user'})
const settings = {app_id: 'cli_1', me: '王'}
const secrets = {app_secret: 's3cret'}

function feishu(history: Record<string, Message[]>, fail: Record<string, {status: number; code: number; msg: string}> = {}) {
  const asked: {path: string; authorization: string; query: Record<string, string>}[] = []
  const sent: {path: string; body: unknown}[] = []
  const names: Record<string, string> = {ou_chen: '陈', ou_me: '王'}
  const url = fake(async (path, req) => {
    path = path.replace('/open-apis', '')
    const query = Object.fromEntries(new URL(req.url).searchParams)
    asked.push({path, authorization: req.headers.get('authorization') ?? '', query})
    const no = fail[path] ?? fail[query.container_id ?? '']
    if (no) return Response.json({code: no.code, msg: no.msg}, {status: no.status})
    const ok = (data: object) => ({code: 0, msg: 'success', data})
    if (path === '/auth/v3/tenant_access_token/internal') return {code: 0, msg: 'ok', tenant_access_token: 't-1', expire: 7200}
    if (path.endsWith('/reply')) {
      sent.push({path, body: await req.json()})
      return ok({message_id: 'om_50'})
    }
    if (path.includes('/resources/')) return new Response(`${path.split('/').at(-1)} ${query.type}`)
    if (path === '/bot/v3/info') return {code: 0, msg: 'ok', bot: {open_id: 'ou_bot', app_name: '助手'}}
    if (path === '/im/v1/chats') {
      const items = Object.keys(history).map(id => ({chat_id: id, name: `群${id.slice(3)}`}))
      return ok(query.page_token ? {items: items.slice(1), has_more: false, page_token: ''} : {items: items.slice(0, 1),
        has_more: items.length > 1, page_token: 'p2'})
    }
    if (path === '/im/v1/messages') {
      const all = history[query.container_id!]!.filter(m => Number(m.create_time) >= Number(query.start_time) * 1000)
      const from = Number(query.page_token || 0)
      return ok({items: all.slice(from, from + 5), has_more: all.length > from + 5, page_token: String(from + 5)})
    }
    const name = names[path.replace('/contact/v3/users/', '')]
    return name ? ok({user: {name}}) : Response.json({code: 41050, msg: 'no user authority error'}, {status: 400})
  })
  return {url, asked, sent}
}

test('Feishu is asked for what is new in every group of the bot', async () => {
  const history = {
    oc_1: [
      msg(1, 'text', {text: '@_user_1 @_user_10 看下'}, {
        root_id: 'om_0', mentions: [{key: '@_user_1', id: 'ou_me', name: '王'}, {key: '@_user_10', id: 'ou_li', name: '李'}],
      }),
      msg(2, 'text', {text: '好的'}, {sender: user('ou_me')}),
      msg(3, 'system', {template: '{from_user} 邀请 {to_chatters} 加入', from_user: ['陈'], to_chatters: ['李']}),
      msg(4, 'image', {image_key: 'img_1'}),
      msg(5, 'file', {file_key: 'file_1', file_name: '方案.pdf'}, {sender: user('ou_nobody123456')}),
      msg(6, 'text', {text: '撤回的'}, {deleted: true}),
      msg(7, 'text', {text: '我是机器人'}, {sender: {id: 'cli_1', id_type: 'app_id', sender_type: 'app'}}),
      msg(8, 'post', {title: '周报', content: [
        [{tag: 'at', user_id: '@_user_1', user_name: ''}, {tag: 'text', text: ' 见 '}, {tag: 'a', href: 'https://a.example/x', text: '这里'}],
        [{tag: 'img', image_key: 'img_2'}],
      ]}, {mentions: [{key: '@_user_1', id: 'ou_li', name: '李'}]}),
    ],
    oc_2: [
      msg(9, 'text', {text: '@_all 开会'}),
      msg(10, 'text', {text: '@_user_1 在吗'}, {mentions: [{key: '@_user_1', id: 'ou_bot', name: '助手'}]}),
      msg(11, 'interactive', {title: '构建失败', elements: [[{tag: 'text', text: 'main 分支'}]]},
        {sender: {id: 'cli_2', id_type: 'app_id', sender_type: 'app'}}),
      msg(12, 'location', {name: '人民广场', longitude: '1', latitude: '2'}), msg(13, 'audio', {file_key: 'f', duration: 2000}),
    ],
  }
  const {url, asked} = feishu(history)
  const r = run('feishu', {settings: {...settings, host: url}, secrets, speed: 2000})
  await r.on()
  expect(r.messages.map(brief)).toEqual([
    {chat: 'oc_1 群1', from: 'ou_chen 陈', id: 'om_1', text: '@王 @李 看下', at: at(1), me: true, thread: 'om_0'},
    {chat: 'oc_1 群1', from: 'ou_me 王', id: 'om_2', text: '好的', at: at(2), self: true},
    {chat: 'oc_1 群1', from: 'ou_chen 陈', id: 'om_4', text: '[图片]', at: at(4), file: 'photo  0'},
    {chat: 'oc_1 群1', from: 'ou_nobody123456 飞书用户 123456', id: 'om_5', text: '[文件] 方案.pdf', at: at(5), file: 'document 方案.pdf 0'},
    {chat: 'oc_1 群1', from: 'ou_chen 陈', id: 'om_8', text: '周报\n@李 见 这里 https://a.example/x', at: at(8), file: 'photo  0'},
    {chat: 'oc_2 群2', from: 'ou_chen 陈', id: 'om_9', text: '@所有人 开会', at: at(9), me: true},
    {chat: 'oc_2 群2', from: 'ou_chen 陈', id: 'om_10', text: '@助手 在吗', at: at(10), me: true},
    {chat: 'oc_2 群2', from: 'cli_2 机器人', id: 'om_11', text: '[卡片] 构建失败\nmain 分支', at: at(11)},
    {chat: 'oc_2 群2', from: 'ou_chen 陈', id: 'om_12', text: '[位置] 人民广场', at: at(12)},
    {chat: 'oc_2 群2', from: 'ou_chen 陈', id: 'om_13', text: '[语音]', at: at(13), file: 'audio  0'},
  ])
  history.oc_1.push(msg(20, 'text', {text: '后来的'}))
  expect((await r.got(11))[10]!.text).toBe('后来的')
  const chats = () => (r.position as {chats: Record<string, number>}).chats
  await r.until('it keeps where it is', () => chats().oc_1 === start + 20_000)
  expect(chats()).toEqual({oc_1: start + 20_000, oc_2: start + 13_000})
  expect(asked.filter(a => !a.path.startsWith('/auth')).every(a => a.authorization === 'Bearer t-1')).toBe(true)
  expect(asked.filter(a => a.path.startsWith('/auth'))).toHaveLength(1)
  expect(await r.stop()).toBe(0)
})

test('Feishu goes on where it was, and only after a message is stored', async () => {
  const {url} = feishu({oc_1: [msg(1, 'text', {text: '旧的'}), msg(2, 'text', {text: '新的'})], oc_2: [msg(3, 'text', {text: '存不下'})]})
  const position = {since: start - 1000, chats: {oc_1: start + 1000}}
  const r = run('feishu', {settings: {...settings, host: url}, secrets, speed: 2000, position})
  let full = true
  r.refuse = m => (full && m.chat_id === 'oc_2' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toEqual({since: start - 1000, chats: {oc_1: start + 2000}})
  full = false
  expect((await r.got(2)).map(m => m.text)).toEqual(['新的', '存不下'])
})

test('Feishu reads the other groups when one cannot be read', async () => {
  const {url} = feishu({oc_1: [], oc_2: [msg(3, 'text', {text: '在吗'})]}, {oc_1: {status: 400, code: 231203, msg: 'The chat type is not supported.'}})
  const r = run('feishu', {settings: {...settings, host: url}, secrets, speed: 2000})
  expect((await r.got(1))[0]!.text).toBe('在吗')
  await r.until('it says which', () => r.states.includes('on 群1: 飞书 /im/v1/messages 出错 231203: The chat type is not supported.'))
})

test('Feishu with a wrong secret or without a permission does not try again', async () => {
  const wrong = feishu({}, {'/auth/v3/tenant_access_token/internal': {status: 200, code: 10014, msg: 'app secret invalid'}})
  const r = run('feishu', {settings: {...settings, host: wrong.url}, secrets})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toEqual(['connecting', 'failed 飞书 /auth/v3/tenant_access_token/internal 出错 10014: app secret invalid'])
  expect(r.stderr).not.toContain('s3cret')
  const missing = feishu({oc_1: []}, {oc_1: {status: 400, code: 230027, msg: 'Lack of necessary permissions.'}})
  const q = run('feishu', {settings: {...settings, host: missing.url}, secrets})
  await q.until('it gives up', () => q.states.some(s => s.startsWith('failed')))
})

test('Feishu sends what the user writes as it is, and goes on when it may not', async () => {
  const {url, asked, sent} = feishu({oc_1: []}, {'/im/v1/messages/om_2/reply': {status: 400, code: 230018, msg: 'NOT allowed at current group settings.'}})
  const r = run('feishu', {settings: {...settings, host: url}, secrets})
  await r.on()
  expect(await r.send({chat: 'oc_1', thread: 'om_0', reply: 'om_1', text: '**a** <at user_id="all"></at>\nb'})).toBe('om_50')
  await expect(r.send({chat: 'oc_1', reply: 'om_2', text: 'x'})).rejects.toThrow('230018: NOT allowed at current group settings.')
  expect(await r.send({chat: 'oc_1', reply: 'om_1', text: 'y'})).toBe('om_50')
  const post = (...lines: string[]) => ({
    path: '/im/v1/messages/om_1/reply',
    body: {msg_type: 'post', content: JSON.stringify({zh_cn: {content: lines.map(text => [{tag: 'text', text}])}})},
  })
  expect(sent).toEqual([post('**a** <at user_id="all"></at>', 'b'), post('y')])
  expect(asked.filter(a => a.path.endsWith('/reply')).map(a => a.authorization)).toEqual(Array(3).fill('Bearer t-1'))
  expect(r.states.some(s => /^(?:retrying|failed)/.test(s))).toBe(false)
})

test('Feishu downloads files if the user wants that', async () => {
  const {url, asked} = feishu({oc_1: [
    msg(1, 'image', {image_key: 'img_1'}), msg(2, 'file', {file_key: 'file_1', file_name: 'a.pdf'}), msg(3, 'audio', {file_key: 'file_2'}),
    msg(4, 'post', {title: '', content: [[{tag: 'img', image_key: 'img_2'}]]}), msg(5, 'folder', {file_key: 'file_3', file_name: 'b'}),
  ]})
  const r = run('feishu', {settings: {...settings, host: url}, secrets, files: 100})
  await r.got(5)
  expect([...r.files]).toEqual([['om_1', 'img_1 image'], ['om_2', 'file_1 file'], ['om_3', 'file_2 file'], ['om_4', 'img_2 image']])
  const files = () => asked.filter(a => a.path.includes('/resources/'))
  expect(files().map(a => a.path)[1]).toBe('/im/v1/messages/om_2/resources/file_1')
  expect(files().every(a => a.authorization === 'Bearer t-1')).toBe(true)
  const off = run('feishu', {settings: {...settings, host: url}, secrets})
  await off.got(5)
  expect(files()).toHaveLength(4)
})
