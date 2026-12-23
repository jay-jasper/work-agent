import {createDecipheriv} from 'node:crypto'
import {readFile, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {connector, Denied, download, json, usable, type ChatMessage, type Context, type Outgoing} from 'work-agent/connector'

/** What the login gave. base is where this account is served. */
interface Login { token: string; base: string; bot: string; user: string }
interface Media { full_url?: string; encrypt_query_param?: string; aes_key?: string }
interface Item {
  type?: number; text_item?: {text?: string}; voice_item?: {text?: string}; image_item?: {aeskey?: string; media?: Media}
  file_item?: {file_name?: string; len?: string; media?: Media}
}
interface WeixinMessage {
  message_id?: number; from_user_id?: string; create_time_ms?: number; message_type?: number; item_list?: Item[]; context_token?: string
}
/** What an answer needs. There is only one, because only the user can talk to this bot. */
interface Talk { chat: string; token: string }
interface Updates {
  ret?: number; errcode?: number; errmsg?: string; msgs?: WeixinMessage[]; get_updates_buf?: string; longpolling_timeout_ms?: number
}
interface Scan { status: string; bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string; redirect_host?: string }

const HOST = 'https://ilinkai.weixin.qq.com'
/** For files that come without their whole address. */
const CDN = 'https://novac2c.cdn.weixin.qq.com/c2c'
/** The protocol that this follows. The official description wants programs other than OpenClaw to put their name behind it. */
const VERSION = '2.4.10'
const APP = {'ilink-app-id': 'bot', 'ilink-app-clientversion': String((2 << 16) | (4 << 8) | 10)}
const BASE = {channel_version: `${VERSION}/work-agent`, bot_agent: 'work-agent/1.0.0'}
const STALE = -14
const KINDS: Record<number, 'photo' | 'audio' | 'document' | 'video'> = {2: 'photo', 3: 'audio', 4: 'document', 5: 'video'}

const post = <T>(c: Context, url: string, body: object, token = '', timeout?: number): Promise<T> => json<T>(url, {
  method: 'POST', body, signal: c.signal, ...(timeout ? {timeout} : {}), headers: {
    ...APP, 'content-type': 'application/json', authorizationtype: 'ilink_bot_token',
    'x-wechat-uin': btoa(String(crypto.getRandomValues(new Uint32Array(1))[0])), ...(token ? {authorization: `Bearer ${token}`} : {}),
  },
})

async function login(c: Context): Promise<Login> {
  for (let n = 0; n < 3; n++) {
    const {qrcode, qrcode_img_content: content} = await post<{qrcode: string; qrcode_img_content: string}>(
      c, `${HOST}/ilink/bot/get_bot_qrcode?bot_type=3`, {local_token_list: []})
    c.status('login', '用手机微信扫二维码')
    c.show('qr', content, '用手机微信扫一扫')
    let [host, code, over] = [HOST, '', false]
    while (!over) {
      const asked = new URLSearchParams({qrcode, ...(code ? {verify_code: code} : {})})
      // The server answers when something happens. Not having heard from it is no reason for a new code.
      const s = await json<Scan>(`${host}/ilink/bot/get_qrcode_status?${asked}`, {
        headers: APP, timeout: 40_000, signal: c.signal,
      }).catch((e: unknown): Scan => {
        if (e instanceof Denied) throw e
        return {status: 'wait'}
      })
      switch (s.status) {
        case 'need_verifycode':
          code = await c.ask(code ? '数字不对，再填一次手机微信上显示的数字' : '填手机微信上显示的数字', 'code')
          continue
        case 'scaned':
          code = ''
          break
        case 'scaned_but_redirect':
          if (s.redirect_host) host = `https://${s.redirect_host}`
          break
        case 'binded_redirect':
          throw new Error('这个微信已经连着别的程序，先在手机微信的「微信 ClawBot」里断开')
        case 'expired':
        case 'verify_code_blocked':
          over = true
          break
        case 'confirmed':
          if (!s.bot_token || !s.ilink_bot_id) throw new Error('微信没有给出登录')
          c.show()
          return {token: s.bot_token, base: s.baseurl || HOST, bot: s.ilink_bot_id, user: s.ilink_user_id ?? ''}
      }
      if (!over && !await c.sleep(1000)) throw new Error('停了')
    }
  }
  throw new Denied('二维码三次都没有扫，要连接就停用再启用一次')
}

/** Files are encrypted. The key is hex, or base64 of its bytes or of its hex. */
async function fileOf(c: Context, {encrypt_query_param: param = '', full_url: url, aes_key: key = ''}: Media, hex = ''): Promise<Uint8Array> {
  const data = await download(url || `${CDN}/download?encrypted_query_param=${encodeURIComponent(param)}`, {signal: c.signal})
  const given = hex ? Buffer.from(hex, 'hex') : Buffer.from(key, 'base64')
  if (given.length === 0) return data
  const d = createDecipheriv('aes-128-ecb', given.length === 32 ? Buffer.from(given.toString(), 'hex') : given, null)
  return Buffer.concat([d.update(data), d.final()])
}

async function send(c: Context, me: Login, talk: Talk | undefined, {chat, text}: Outgoing): Promise<string> {
  if (talk?.chat !== chat) throw new Error('先在微信里给「微信 ClawBot」发一句话，之后才能从这里回')
  const r = await post<{ret?: number; errcode?: number; errmsg?: string}>(c, `${me.base}/ilink/bot/sendmessage`, {
    msg: {
      from_user_id: '', to_user_id: chat, client_id: `work-agent-${crypto.randomUUID()}`, message_type: 2, message_state: 2,
      context_token: talk.token, item_list: [{type: 1, text_item: {text}}],
    }, base_info: BASE,
  }, me.token)
  const wrong = r.ret || r.errcode
  if (wrong) throw new Error(`微信没有发: ${wrong} ${r.errmsg ?? ''}。可能太久没说话了，先在微信里给「微信 ClawBot」发一句再试`)
  return '' // the answer lacks the time, which is a part of the id here
}

function message(c: Context, m: WeixinMessage, me: Login): ChatMessage | undefined {
  if (m.message_type === 2 || !m.message_id) return undefined
  const items = m.item_list ?? []
  const file = items.find(i => KINDS[i.type ?? 0])
  const {file_name: name, len} = file?.file_item ?? {}
  const image = file?.image_item // there is nothing to get of voice, which is SILK that no program here can play
  const media = image?.media ?? (file?.file_item?.media?.aes_key ? file.file_item.media : undefined)
  const from = m.from_user_id ?? ''
  return {
    // message_id has 64 bits, of which a number keeps 53. With the time it is unique all the same.
    id: `${m.create_time_ms}.${m.message_id}`, chat: {id: from || me.user, name: '微信 ClawBot', direct: true},
    sender: {id: from, name: from === me.user ? '我' : from},
    text: items.map(i => i.text_item?.text ?? i.voice_item?.text ?? '').filter(Boolean).join('\n'), time: new Date(m.create_time_ms ?? Date.now()),
    ...(file ? {file: {
      kind: KINDS[file.type!]!, ...(name ? {name} : {}), ...(len ? {size: Number(len)} : {}), ...(media ? {get: () => fileOf(c, media, image?.aeskey)} : {}),
    }} : {}),
  }
}

await connector(async c => {
  const file = join(c.data, 'login.json')
  let me = await readFile(file, 'utf8').then(t => JSON.parse(t) as Login).catch(() => undefined)
  if (!me) {
    me = await login(c)
    await writeFile(file, JSON.stringify(me), {mode: 0o600})
    c.status('on')
  }
  const from = c.position as {bot: string; buf: string; talk?: Talk} | null
  let {buf, talk} = from?.bot === me.bot ? from : {buf: '', talk: undefined}
  c.onSend(m => send(c, me, talk, m))
  for (let wait = 35_000; !c.signal.aborted; ) {
    const r = await post<Updates>(c, `${me.base}/ilink/bot/getupdates`,
      {get_updates_buf: buf, base_info: BASE}, me.token, wait + 10_000)
    const wrong = r.errcode || r.ret
    if (wrong === STALE) {
      await rm(file)
      throw new Error('微信的登录过期了，要重新扫码')
    }
    if (wrong) throw new Error(`微信返回错误 ${wrong} ${r.errmsg ?? ''}`.trim())
    c.status('on')
    for (const m of r.msgs ?? []) {
      const given = await usable(() => message(c, m, me))
      if (given) await c.message(given)
      if (given && m.context_token) talk = {chat: given.chat.id, token: m.context_token}
    }
    if (r.get_updates_buf && r.get_updates_buf !== buf) c.save({bot: me.bot, buf: buf = r.get_updates_buf, talk})
    wait = r.longpolling_timeout_ms || wait
  }
})
