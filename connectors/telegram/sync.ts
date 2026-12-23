import {tl, type Dialog, type Message, type SentCode, type TelegramClient, type User} from '@mtcute/bun'
import {getMarkedPeerId} from '@mtcute/bun/utils.js'
import {Denied, Unsure, usable, type Context, type Outgoing} from 'work-agent/connector'
import {idOf, message} from './messages.ts'

/** The id of the newest message by chat. A chat that is not there is read from since, in ms. */
interface Position { since: number; chats: Record<string, number> }

/** Telegram does not tell of everything in very large channels. */
const EVERY = 900_000
/** A chat that was not there before is read from this much before the last look, in case the clocks differ. */
const MARGIN = 300_000
/** For each of the two questions of sending, together less than the workstation waits. */
const PATIENCE = 25_000
/** For a file, as in the kit, which gives it up but cannot end it. */
const DOWNLOAD = 60_000

const DENIED: Record<string, string> = {
  API_ID_INVALID: 'api_id 或 api_hash 不对，请照 my.telegram.org 上写的再填一次',
  API_ID_PUBLISHED_FLOOD: 'Telegram 限制了这个 api_id，请在 my.telegram.org 申请自己的',
  PHONE_NUMBER_INVALID: '手机号不对，要带国家区号，例如 +86',
  PHONE_NUMBER_UNOCCUPIED: '这个手机号没有注册 Telegram',
  PHONE_NUMBER_BANNED: '这个手机号被 Telegram 封了',
  PHONE_NUMBER_FLOOD: '登录试的次数太多，过一天再试',
  PHONE_PASSWORD_FLOOD: '登录试的次数太多，过一天再试',
  USER_DEACTIVATED: '这个 Telegram 账号被停用了',
  USER_DEACTIVATED_BAN: '这个 Telegram 账号被停用了',
  AUTH_KEY_DUPLICATED: 'Telegram 作废了这次登录，请删掉这个连接再加一次',
}
const SENT: Partial<Record<SentCode['type'], string>> = {
  app: '验证码发到了你已经登录的 Telegram 里，不是短信。', email: '验证码发到了你的登录邮箱。', call: 'Telegram 会打电话把验证码念给你听。',
  flash_call: 'Telegram 会打来一个电话，验证码是来电号码的最后 5 位。', missed_call: 'Telegram 会打来一个电话，验证码是来电号码的最后几位。',
  fragment: '验证码在 fragment.com 上看。',
}

export class Sync {
  readonly #position: Position
  readonly #failed = Promise.withResolvers<never>()
  #queue: Promise<void> = Promise.resolve()
  #waiting = false
  /** The chats as the library wants them, by the ids that are handed over. */
  readonly #peers = new Map<string, number>()
  #tg!: TelegramClient
  #me!: User

  constructor(readonly c: Context) {
    this.#position = structuredClone(c.position as Position | null) ?? {since: c.since.getTime(), chats: {}}
    c.save(this.#position) // c.since moves on with the messages that are stored
  }

  /** Does one thing after the other. After a failure nothing more is done, so that no message is passed over. */
  #next(fn: () => Promise<void>): void {
    this.#queue = this.#queue.then(fn)
    this.#queue.catch(this.#failed.reject)
  }

  /** Looks for what was missed. */
  again(): void {
    if (this.#waiting) return
    this.#waiting = true
    this.#next(async () => {
      this.#waiting = false
      await this.#sweep()
      this.c.status('on')
    })
  }

  /** Logs in and hands over messages until signal ends or something fails. */
  async follow(tg: TelegramClient): Promise<void> {
    const {c} = this
    this.#tg = tg
    this.#next(async () => {
      this.#me = await this.#login()
      c.onSend(m => this.#send(m))
    })
    this.again()
    tg.onNewMessage.add(m => this.#next(() => this.#deliver([m])))
    tg.onConnectionState.add(s => {
      if (s === 'offline') c.status('connecting')
      if (s === 'connected') this.again()
    })
    const timer = setInterval(() => this.again(), EVERY)
    const stopped = new Promise<void>(done => c.signal.addEventListener('abort', () => done(), {once: true}))
    try {
      await Promise.race([this.#failed.promise, stopped])
    } catch (e) {
      const why = tl.RpcError.is(e) && DENIED[e.text]
      throw why ? new Denied(why) : e
    } finally {
      clearInterval(timer)
    }
  }

  #login(): Promise<User> {
    const {c} = this
    let help = ''
    let wrong = 0
    return this.#tg.start({
      phone: c.settings.phone!, abortSignal: c.signal,
      code: () => c.ask('Telegram 验证码', 'code', help),
      password: () => c.ask('Telegram 两步验证的密码', 'password', help),
      codeSentCallback: sent => {
        if (sent.type === 'email_required') throw new Denied('Telegram 要这个账号先设置登录邮箱，请在手机的 Telegram 里登录一次并设置好')
        help = SENT[sent.type] ?? '验证码用短信发到了你的手机。'
      },
      invalidCodeCallback: kind => {
        if (kind === 'code' && ++wrong === 3) throw new Error('验证码错了 3 次，重新发一个') // it may have expired
        help = kind === 'code' ? '刚才的验证码不对，再输入一次。' : '刚才的密码不对，再输入一次。'
      },
    })
  }

  async #send({chat, reply, text}: Outgoing): Promise<string> {
    const peer = this.#peers.get(chat)
    if (peer === undefined) throw new Error('在 Telegram 里找不到这个聊天')
    // Without waiting for a limit to end: nobody expects the message to go out minutes later.
    const tg = this.#tg.withParams({floodSleepThreshold: 0, maxRetryCount: 0, timeout: PATIENCE})
    try {
      const [to] = await tg.getMessages(peer, Number(reply)) // knows the topic, which has to be named
      if (!to) throw new Error('要回的那条消息已经删掉了')
      return String((await tg.replyText(to, text)).id)
    } catch (e) {
      if (!tl.RpcError.is(e)) throw e
      throw e.text === 'TIMEOUT' ? new Unsure('Telegram 没有回音') : new Error(`Telegram 不让发: ${e.message}`)
    }
  }

  async #deliver(messages: Message[]): Promise<void> {
    const {chats} = this.#position
    for (const m of messages) {
      const given = await usable(() => message(m, this.#me, file =>
        this.#tg.downloadAsBuffer(file, {abortSignal: AbortSignal.any([this.c.signal, AbortSignal.timeout(DOWNLOAD)])})))
      if (given) await this.c.message(given)
      const id = idOf(m.raw.peerId)
      this.#peers.set(id, getMarkedPeerId(m.raw.peerId))
      chats[id] = Math.max(chats[id] ?? 0, m.id)
    }
    if (messages.length > 0) this.c.save(this.#position)
  }

  /** What is new in a chat, the oldest first. */
  async #missed(d: Dialog): Promise<Message[]> {
    const {since, chats} = this.#position
    const last = chats[idOf(d.raw.peer)]
    if (last === undefined ? (d.lastMessage?.date.getTime() ?? 0) < since : d.raw.topMessage <= last) return []
    const found: Message[] = []
    for await (const m of this.#tg.iterHistory(d.peer.inputPeer, {minId: last ?? 0})) {
      if (last === undefined && m.date.getTime() < since) break
      found.push(m)
    }
    return found.reverse()
  }

  // Not with what the library has for this: it takes a message as received before it is stored here, and skips messages after a long time.
  async #sweep(): Promise<void> {
    const began = Date.now()
    for await (const d of this.#tg.iterDialogs({archived: 'keep'})) {
      this.#peers.set(idOf(d.raw.peer), getMarkedPeerId(d.raw.peer))
      try {
        await this.#deliver(await this.#missed(d))
      } catch (e) {
        if (!tl.RpcError.is(e) || (e.code !== 400 && e.code !== 403)) throw e
        console.error(`${d.peer.displayName}: ${e.message}`) // the others can still be read
      }
    }
    this.#position.since = began - MARGIN
    this.c.save(this.#position)
  }
}
