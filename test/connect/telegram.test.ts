import {expect, onTestFinished, test} from 'bun:test'
import {BaseTelegramClient, Long, MemoryStorage, TelegramClient, tl} from '@mtcute/bun'
import {Sync} from '../../connectors/telegram/sync.ts'
import {Denied, type ChatMessage, type Context, type Outgoing} from '../../src/connect/kit.ts'
import {received} from '../../src/connect/manager.ts'
import {sleep} from '../../src/sync.ts'
import {brief, run} from './bench.ts'

// Telegram is not spoken over HTTP, so main.ts cannot be sent to a server of the test. Here the calls of the library are
// answered instead of sent. What main.ts adds, the connection and the login that is kept, is not tested.

const start = Math.floor(Date.now() / 1000) - 600
const at = (n: number) => new Date((start + n) * 1000).toISOString()
const user = (id: number, firstName: string, more: object = {}) =>
  ({_: 'user', id, accessHash: Long.fromNumber(id), firstName, ...more}) as tl.RawUser
const users = [user(1, '王', {self: true}), user(2, '陈'), user(3, '助手', {bot: true})]
const channel = (id: number, title: string, more: object) =>
  ({_: 'channel', id, accessHash: Long.fromNumber(id), title, photo: {_: 'chatPhotoEmpty'}, date: 0, ...more}) as tl.RawChannel
const chats = [
  {_: 'chat', id: 10, title: '小组', photo: {_: 'chatPhotoEmpty'}, participantsCount: 3, date: 0, version: 1} as tl.RawChat,
  channel(20, '大群', {megagroup: true}), channel(30, '新闻', {broadcast: true}),
]
const peers = {
  chen: {_: 'peerUser', userId: 2}, bot: {_: 'peerUser', userId: 3}, me: {_: 'peerUser', userId: 1}, group: {_: 'peerChat', chatId: 10},
  big: {_: 'peerChannel', channelId: 20}, news: {_: 'peerChannel', channelId: 30},
} as const
const msg = (id: number, peerId: tl.TypePeer, text: string, more: object = {}) =>
  ({_: 'message', id, peerId, date: start + id, message: text, ...more}) as tl.RawMessage
const chen = {fromId: peers.chen}
const doc = (attributes: object[], mimeType: string) => ({media: {_: 'messageMediaDocument', document: {
  _: 'document', id: Long.ONE, accessHash: Long.ONE, fileReference: new Uint8Array(), date: 0, mimeType, size: 9, dcId: 1, attributes,
}}})

interface Fake {
  history: tl.TypeMessage[]; login?: (method: string, call: {phoneCode?: string}) => object | undefined; fail?: Record<string, tl.RpcError>
}
type History = (tl.RawMessage | tl.RawMessageService)[]

/** Follows a Telegram that has these messages. */
function telegram({history, login, fail = {}}: Fake, given: {position?: unknown; since?: Date; answers?: string[]} = {}) {
  const all = history as History
  const peerOf = (m: History[number]) => JSON.stringify(m.peerId)
  const asked: string[] = []
  let pts = 1
  const sent: tl.messages.RawSendMessageRequest[] = []
  class Base extends BaseTelegramClient {
    override connect() { return Promise.resolve() }
    override getPrimaryDcId() { return Promise.resolve(1) }
    override getPoolSize() { return Promise.resolve(1) }
    override async call(message: {_: string}): Promise<never> {
      const r = await this.#answer(message as never)
      await this.storage.peers.updatePeersFrom(r as never)
      return r as never
    }
    async #answer(q: tl.RpcMethod & {_: string}): Promise<unknown> {
      asked.push(q._)
      const said = login?.(q._, q as never)
      if (said instanceof Error) throw said
      if (said) return said
      switch (q._) {
        case 'users.getUsers': return [users[0]]
        case 'updates.getState': return {_: 'updates.state', pts: 1, qts: 0, date: start, seq: 0, unreadCount: 0}
        case 'updates.getDifference': return {_: 'updates.differenceEmpty', date: start, seq: 0}
        case 'messages.getDialogs': {
          const last = new Map(all.map(m => [peerOf(m), m]))
          const dialogs = q.offsetId ? [] : [...last.values()].map(m => ({
            _: 'dialog', peer: m.peerId, topMessage: m.id, readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0,
              unreadReactionsCount: 0,
            notifySettings: {_: 'peerNotifySettings'},
          }))
          return {_: 'messages.dialogs', dialogs, messages: [...last.values()], chats, users}
        }
        case 'messages.getHistory': {
          const p = q.peer as {_: string; userId?: number; chatId?: number; channelId?: number}
          const key = String(p.userId ?? p.chatId ?? p.channelId)
          if (fail[key]) throw fail[key]
          const some = all.filter(m => String(Object.values(m.peerId)[1]) === key && m.id > q.minId! && (!q.offsetId || m.id < q.offsetId))
          return {_: 'messages.messages', messages: some.reverse().slice(0, q.limit), topics: [], chats, users}
        }
        case 'messages.getMessages': case 'channels.getMessages': {
          const ids = q.id.map(i => (i as tl.RawInputMessageID).id)
          return {_: 'messages.messages', messages: ids.map(id => all.find(m => m.id === id) ?? {_: 'messageEmpty', id}), topics: [], chats, users}
        }
        case 'messages.sendMessage': {
          sent.push(q)
          const p = q.peer as {userId?: number; chatId?: number; channelId?: number}
          const no = fail[`send ${p.userId ?? p.chatId ?? p.channelId}`]
          if (no) throw no
          if (p.userId) return {_: 'updateShortSentMessage', out: true, id: 500, pts: ++pts, ptsCount: 1, date: start}
          const message = msg(501, p.chatId ? peers.group : peers.big, q.message, {out: true, fromId: peers.me})
          const written = p.chatId ? {_: 'updateNewMessage', message, pts: ++pts, ptsCount: 1} : {_: 'updateNewChannelMessage', message, pts: 2, ptsCount: 1}
          return {_: 'updates', users, chats, date: start, seq: 0, updates: [{_: 'updateMessageID', id: 501, randomId: q.randomId}, written]}
        }
        case 'upload.getFile': return {_: 'upload.file', type: {_: 'storage.filePdf'}, mtime: 0, bytes: new TextEncoder().encode('PDF bytes')}
        default: throw new Error(`the test has no answer to ${q._}`)
      }
    }
  }
  const base = new Base({apiId: 1, apiHash: 'x', storage: new MemoryStorage(), logLevel: 0})
  const tg = new TelegramClient({client: base})
  const end = new AbortController()
  const got: ReturnType<typeof received>[] = []
  const files = new Map<string, () => Promise<Uint8Array>>()
  let send: (m: Outgoing) => Promise<string> = () => Promise.reject(new Error('还没连上'))
  const state = {position: (given.position ?? null) as unknown, refuse: (_: ChatMessage) => false, questions: [] as string[],
    states: [] as string[], failed: ''}
  const c: Context = {
    settings: {api_id: '1', phone: '+8613800000000'}, secrets: {}, position: state.position,
    since: given.since ?? new Date((start - 3600) * 1000), data: '', signal: end.signal,
    status: s => { state.states.push(s) },
    message: async m => {
      if (state.refuse(m)) throw new Error('磁盘满了')
      if (m.file?.get) files.set(m.id, m.file.get)
      got.push(received('telegram', {...m, time: m.time.toISOString()}))
    },
    save: p => { state.position = structuredClone(p) },
    onSend: fn => { send = fn },
    ask: async (label, kind, help) => {
      state.questions.push(`${label} ${kind} ${help}`)
      return given.answers!.shift()!
    },
    show: () => {}, sleep: () => Promise.resolve(false),
  }
  const sync = new Sync(c)
  const done = sync.follow(tg).then(() => undefined, (e: unknown) => {
    state.failed = (e as Error).message
    return e as Error
  })
  onTestFinished(async () => { end.abort(); await done; await tg.destroy() })
  const until = async (ok: () => boolean) => {
    for (const last = Date.now() + 4000; !ok(); await sleep(5)) if (Date.now() > last) throw new Error(`in vain: ${state.failed} ${asked.join()}`)
  }
  return {
    got, state, asked, sent, files, done, send: (chat: string, reply: string, text: string) => send({chat, reply, text, thread: ''}), sync, until, stop: () => end.abort(),
    on: () => until(() => state.states.includes('on')),
    reconnected: () => base.onConnectionState.emit('connected'),
    write: (m: tl.RawMessage) => {
      history.push(m)
      base.onServerUpdate.emit({_: 'updates', updates: [{_: 'updateNewMessage', message: m, pts: ++pts, ptsCount: 1}], users, chats, date: start,
        seq: 0})
    },
  }
}

test('Telegram hands over what was missed and what is written', async () => {
  const t = telegram({history: [
    msg(1, peers.group, '@王 看下', {...chen, mentioned: true, replyTo: {_: 'messageReplyHeader', replyToMsgId: 7}}),
    msg(2, peers.group, '好的', {out: true, fromId: peers.me}),
    {_: 'messageService', id: 3, peerId: peers.group, date: start + 3, action: {_: 'messageActionChatDeleteUser', userId: 2}, ...chen},
    msg(4, peers.big, '', {...chen, ...doc([{_: 'documentAttributeFilename', fileName: '方案.pdf'}], 'application/pdf')}),
    msg(5, peers.big, '看图', {...chen, media: {_: 'messageMediaPhoto',
      photo: {_: 'photo', id: Long.ONE, accessHash: Long.ONE, fileReference: new Uint8Array(), date: 0, dcId: 1,
      sizes: [{_: 'photoSize', type: 'x', w: 1, h: 1, size: 9}]}}}),
    msg(6, peers.big, '', {...chen, media: {_: 'messageMediaGeo', geo: {_: 'geoPoint', long: 2, lat: 1, accessHash: Long.ONE}}}),
    msg(7, peers.news, '头条', {post: true, mentioned: true}), msg(8, peers.chen, '在吗'), msg(9, peers.chen, '在', {out: true}),
    msg(10, peers.bot, '早报'), msg(11, peers.me, '记一下'),
    // not as the library expects
    msg(13, peers.big, '', {fromId: {_: 'peerUser', userId: 99}, media: {_: 'messageMediaPhoto', photo: {_: 'photo', id: Long.ONE, sizes: []}}}),
  ]})
  await t.on()
  expect(t.got.map(brief)).toEqual([
    {chat: '10 小组', from: '2 陈', id: '1', text: '@王 看下', at: at(1), me: true, thread: '7'},
    {chat: '10 小组', from: '1 王', id: '2', text: '好的', at: at(2), self: true},
    {chat: '20 大群', from: '2 陈', id: '4', text: '[文件] 方案.pdf', at: at(4), file: 'document 方案.pdf 9'},
    {chat: '20 大群', from: '2 陈', id: '5', text: '看图', at: at(5), file: 'photo  0'},
    {chat: '20 大群', from: '2 陈', id: '6', text: '[位置] 1,2', at: at(6)},
    {chat: '20 大群', from: '99 99', id: '13', text: '[认不出的内容] 请在 Telegram 里看', at: at(13)},
    {chat: '30 新闻', from: '30 新闻', id: '7', text: '头条', at: at(7)},
    {chat: '2 陈', from: '2 陈', id: '8', text: '在吗', at: at(8), me: true},
    {chat: '2 陈', from: '1 王', id: '9', text: '在', at: at(9), self: true},
    {chat: '3 助手', from: '3 助手', id: '10', text: '早报', at: at(10)},
    {chat: '1 王', from: '1 王', id: '11', text: '记一下', at: at(11), self: true},
  ])
  t.write(msg(14, peers.chen, '还在吗'))
  await t.until(() => t.got.length === 12)
  expect(t.got[11]!.text).toBe('还在吗')
  const kept = () => (t.state.position as {chats: Record<string, number>}).chats
  await t.until(() => kept()[2] === 14)
  expect(kept()).toEqual({1: 11, 2: 14, 3: 10, 10: 3, 20: 13, 30: 7})
  t.stop()
  expect(await t.done).toBeUndefined()
  // Nothing that others could see.
  expect([...new Set(t.asked)].sort()).toEqual(['messages.getDialogs', 'messages.getHistory', 'updates.getDifference', 'updates.getState',
    'users.getUsers'])
})

test('Telegram goes on where it was, over several pages, and only after a message is stored', async () => {
  const history = Array.from({length: 250}, (_, i) => msg(i + 1, peers.group, `第 ${i + 1}`, chen))
  const position = {since: (start - 3600) * 1000, chats: {10: 20}}
  const t = telegram({history: [...history, msg(300, peers.chen, '存不下')]}, {position})
  t.state.refuse = m => m.text === '存不下'
  expect((await t.done)?.message).toBe('磁盘满了')
  expect(t.got.map(m => m.text)).toEqual(Array.from({length: 230}, (_, i) => `第 ${i + 21}`))
  expect(t.state.position).toEqual({...position, chats: {10: 250}})
  const again = telegram({history: [...history, msg(300, peers.chen, '存不下')]}, {position: t.state.position})
  await again.on()
  expect(again.got.map(m => m.text)).toEqual(['存不下'])
})

test('Telegram begins at the given time, and passes over a chat that cannot be read', async () => {
  const history = Array.from({length: 150}, (_, i) => msg(i + 1, peers.group, `${i + 1}`, chen))
  const t = telegram({history: [...history, msg(200, peers.news, '看不到', {post: true})], fail: {30: new tl.RpcError(400, 'CHANNEL_PRIVATE')}},
    {since: new Date((start + 148) * 1000)})
  await t.on()
  expect(t.got.map(m => m.text)).toEqual(['148', '149', '150'])
})

test('Telegram looks again after the connection was gone', async () => {
  const history: tl.TypeMessage[] = [msg(1, peers.chen, '早')]
  const t = telegram({history})
  await t.on()
  history.push(msg(2, peers.chen, '断线时写的'))
  t.reconnected()
  await t.until(() => t.got.length === 2)
  expect(t.got[1]!.text).toBe('断线时写的')
})

const sentCode = {_: 'auth.sentCode', type: {_: 'auth.sentCodeTypeApp', length: 5}, phoneCodeHash: 'h'}
/** Somebody who is not logged in, with the code 12345. */
const stranger = (signIn: (code: string) => object, sendCode: object = sentCode) => {
  let known = false
  return (method: string, q: {phoneCode?: string}) => {
    if (method === 'users.getUsers' && !known) return new tl.RpcError(401, 'AUTH_KEY_UNREGISTERED')
    if (method === 'auth.sendCode') return sendCode
    if (method !== 'auth.signIn') return undefined
    const r = signIn(q.phoneCode!)
    known = !(r instanceof Error)
    return r
  }
}

test('Telegram asks for the code until it is right', async () => {
  const login = stranger(code => (code === '12345' ? {_: 'auth.authorization', user: users[0]} : new tl.RpcError(400, 'PHONE_CODE_INVALID')))
  const t = telegram({history: [msg(1, peers.chen, '早')], login}, {answers: ['11111', '12345']})
  await t.on()
  expect(t.state.questions).toEqual(['Telegram 验证码 code 验证码发到了你已经登录的 Telegram 里，不是短信。', 'Telegram 验证码 code 刚才的验证码不对，再输入一次。'])
  expect(t.got).toHaveLength(1)
})

test('Telegram has a new code sent after three wrong ones, and asks for the password', async () => {
  const wrong = telegram({history: [], login: stranger(() => new tl.RpcError(400, 'PHONE_CODE_EXPIRED'))}, {answers: ['1', '2', '3']})
  const e = await wrong.done
  expect(e?.message).toContain('重新发一个')
  expect(e).not.toBeInstanceOf(Denied)
  const t = telegram({history: [], login: stranger(() => new tl.RpcError(401, 'SESSION_PASSWORD_NEEDED'))}, {answers: ['12345', 'pw']})
  await t.done // checking the password is not answered here
  expect(t.state.questions[1]).toStartWith('Telegram 两步验证的密码 password')
})

test('Telegram with a wrong api_id or number does not try again', async () => {
  for (const why of ['API_ID_INVALID', 'PHONE_NUMBER_INVALID', 'PHONE_NUMBER_BANNED']) {
    const t = telegram({history: [], login: stranger(() => ({}), new tl.RpcError(400, why))})
    expect(await t.done).toBeInstanceOf(Denied)
  }
  const r = run('telegram', {settings: {api_id: 'abc', phone: '+86'}, secrets: {api_hash: 'hash-secret'}}) // main.ts itself, without a connection
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toEqual(['connecting', 'failed api_id 是一串数字'])
  expect(r.stderr).not.toContain('hash-secret')
})

test('Telegram sends an answer, also in a topic, and goes on when it may not', async () => {
  const topic = {replyTo: {_: 'messageReplyHeader', replyToMsgId: 70, forumTopic: true}}
  const t = telegram({history: [
    msg(1, peers.chen, '在吗'), msg(2, peers.group, '看下', chen), msg(3, peers.big, '话题里', {...chen, ...topic}),
    msg(4, peers.news, '头条', {post: true}),
  ], fail: {'send 30': new tl.RpcError(403, 'CHAT_WRITE_FORBIDDEN')}})
  await t.on()
  expect(await t.send('2', '1', '**好** <b>')).toBe('500')
  expect(await t.send('10', '2', '行')).toBe('501')
  expect(await t.send('20', '3', '收到')).toBe('501')
  expect(t.sent.map(s => [s.message, s.entities, Object.values(s.peer)[1], s.replyTo])).toMatchObject([
    ['**好** <b>', undefined, 2, {replyToMsgId: 1}], ['行', undefined, 10, {replyToMsgId: 2}], ['收到', undefined, 20, {replyToMsgId: 3, topMsgId: 70}],
  ])
  await expect(t.send('30', '4', 'x')).rejects.toThrow('Telegram 不让发')
  await expect(t.send('2', '99', 'x')).rejects.toThrow('已经删掉了')
  await expect(t.send('77', '1', 'x')).rejects.toThrow('找不到这个聊天')
  expect(t.sent).toHaveLength(4)
  t.write(msg(5, peers.chen, '还在吗'))
  await t.until(() => t.got.length === 5)
  expect(await t.send('2', '5', '在')).toBe('500')
  expect(t.state.failed).toBe('')
})

test('Telegram downloads a file only when it is asked to', async () => {
  const file = doc([{_: 'documentAttributeFilename', fileName: 'a.pdf'}], 'application/pdf')
  const t = telegram({history: [msg(1, peers.chen, '', file), msg(2, peers.chen, '没有文件')]})
  await t.on()
  expect(t.asked).not.toContain('upload.getFile')
  expect([...t.files.keys()]).toEqual(['1'])
  expect(new TextDecoder().decode(await t.files.get('1')!())).toBe('PDF bytes')
})
