import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {connector, Denied, reason, usable, type Context} from 'work-agent/connector'
import {LoginQRCallbackEventType, ThreadType, Zalo, ZaloApiError, type API, type Credentials, type Message} from 'zca-js'
import {messageOf} from './messages.ts'

/** Zalo closes the connection with these when the account is used in another browser. */
const ELSEWHERE = new Set<number>([3000, 3003])
/** For what was written while nobody was connected. */
const PATIENCE = 10_000
/** Messages of different chats do not come in the order of their times. */
const LATE = 10 * 60_000

const zalo = new Zalo({selfListen: true, checkUpdate: false, logging: false})

function keep(file: string, login: Credentials): void {
  writeFileSync(file, JSON.stringify(login), {mode: 0o600})
  chmodSync(file, 0o600)
}

/** Shows QR codes until the user has scanned one. */
function scan(c: Context, file: string): Promise<API> {
  let abort = () => {}
  c.signal.addEventListener('abort', () => { abort() }, {once: true})
  return zalo.loginQR({}, e => {
    if (e.actions) abort = e.actions.abort
    switch (e.type) {
      case LoginQRCallbackEventType.QRCodeGenerated:
        c.status('login', '用手机上的 Zalo 扫码')
        c.show('image', `data:image/png;base64,${e.data.image}`, '用手机上的 Zalo 扫码')
        return
      case LoginQRCallbackEventType.QRCodeScanned:
        c.status('login', '已扫码，请在手机上确认')
        return
      case LoginQRCallbackEventType.QRCodeExpired:
      case LoginQRCallbackEventType.QRCodeDeclined:
        e.actions.retry()
        return
      case LoginQRCallbackEventType.GotLoginInfo:
        c.show()
        keep(file, e.data)
    }
  }) as Promise<API>
}

async function login(c: Context): Promise<API> {
  const file = join(c.data, 'login.json')
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Credentials
      const api = await zalo.login(saved)
      keep(file, {...saved, cookie: api.getCookie().toJSON()!.cookies as never}) // Zalo renews them now and then
      return api
    } catch (e) {
      // Zalo no longer knows the login, or the file is broken. Anything else is a problem of the network.
      if (!(e instanceof SyntaxError || (e instanceof ZaloApiError && !e.message.startsWith('Failed to fetch')))) throw e
    }
  }
  return scan(c, file)
}

await connector(async c => {
  const stopped = new Promise<undefined>(done => { c.signal.addEventListener('abort', () => done(undefined), {once: true}) })
  const api = await Promise.race([login(c), stopped])
  if (!api) return
  const me = api.getOwnId()
  const names = new Map<string, Promise<string>>()
  const name = (type: ThreadType, id: string): Promise<string> => {
    let known = names.get(id)
    if (!known) {
      const ask = async () => {
        if (type === ThreadType.Group) return (await api.getGroupInfo(id)).gridInfoMap[id]?.name || id
        const all = (await api.getUserInfo(id)).changed_profiles
        const who = all[id] ?? all[`${id}_0`]
        return who?.displayName || who?.zaloName || id
      }
      names.set(id, known = ask().catch(() => id))
    }
    return known
  }

  c.onSend(async m => {
    const {gridVerMap: groups} = await api.getAllGroups() // the id does not tell what it is
    const {message} = await api.sendMessage(m.text, m.chat, Object.hasOwn(groups, m.chat) ? ThreadType.Group : ThreadType.User)
    return String(message?.msgId ?? '')
  })

  const {listener} = api
  const over = Promise.withResolvers<never>()
  over.promise.catch(() => {})
  let last = (c.position as number | null) ?? 0
  const from = last ? last - LATE : c.since.getTime()
  const give = async (m: Message): Promise<void> => {
    const given = await usable(() => messageOf(m, me, name))
    if (given) await c.message(given)
    const time = Number(m.data.ts)
    if (time > last) c.save(last = time)
  }

  // What is old goes first, because the position says that everything before it is stored.
  const old: Message[] = []
  const kinds = new Set<ThreadType>()
  const caughtUp = Promise.withResolvers<void>()
  listener.on('old_messages', (messages, type) => {
    old.push(...messages)
    if (kinds.add(type).size === 2) caughtUp.resolve()
  })
  let queue = Promise.race([caughtUp.promise, new Promise<void>(done => { listener.once('cipher_key', () => { setTimeout(done, PATIENCE) }) })])
    .then(async () => {
    const missed = old.filter(m => Number(m.data.ts) >= from).sort((a, b) => Number(a.data.ts) - Number(b.data.ts))
    for (const m of missed) await give(m)
    c.status('on')
  })
  queue.catch(over.reject)
  listener.on('message', m => {
    queue = queue.then(() => give(m))
    queue.catch(over.reject)
  })
  listener.on('cipher_key', () => {
    // shortcut: only the newest page that Zalo has, ask for more with the id of the oldest message if people miss some
    listener.requestOldMessages(ThreadType.User)
    listener.requestOldMessages(ThreadType.Group)
  })
  listener.on('error', e => { console.error(reason((e as {message?: string}).message ?? e)) }) // one that ends the connection is followed by closed
  listener.on('closed', code => {
    over.reject(ELSEWHERE.has(code) ? new Denied('Zalo 在别的浏览器里打开了，一个账号只能开一个。关掉那边，再重新打开这个连接器。') : new Error(`Zalo 断开了（${code}）`))
  })
  listener.start()
  try {
    await Promise.race([over.promise, stopped])
  } finally {
    listener.stop()
  }
})
