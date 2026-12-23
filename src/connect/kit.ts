// What a connector is written with. A connector is a program of its own that brings messages of one chat service to the
// workstation, in lines of JSON on stdout. This file is copied next to installed connectors, so it imports nothing of
// the workstation.

import {AsyncLocalStorage} from 'node:async_hooks'
import {readFileSync, writeFileSync} from 'node:fs'

/** The version of what is said between the workstation and a connector. */
export const PROTOCOL = 1

export type State = 'connecting' | 'on' | 'retrying' | 'login' | 'failed'

/** A message as every chat service has it. */
export interface ChatMessage {
  /** Unique in its chat. The same message has to get the same id when it is seen again. */
  id: string
  /** direct: only the user and one other person. */
  chat: {id: string; name?: string; direct?: boolean}
  sender: {id: string; name?: string}
  text: string
  time: Date
  /** The user wrote it. */
  self?: boolean
  /** It is meant for the user. Messages of others in a direct chat always are. */
  mention?: boolean
  /** The message that the thread began with. */
  thread?: string
  /** The first of its files. get downloads it; it is called only if the user wants that, and may fail without harm. */
  file?: {kind: 'photo' | 'video' | 'audio' | 'document' | 'sticker'; name?: string; size?: number; get?: () => Promise<Uint8Array>}
}

/** What the user wants to say. chat, thread and reply are ids that came with a message. */
export interface Outgoing {
  chat: string
  /** '' outside a thread. */
  thread: string
  /** The message that the user answers. */
  reply: string
  text: string
}

/** The login or the settings are wrong, so that trying again is of no use before the user changes them. */
export class Denied extends Error {}

export interface Context {
  /** What the user filled in, by the key of the field in connector.json. '' for what is empty. */
  readonly settings: Readonly<Record<string, string>>
  readonly secrets: Readonly<Record<string, string>>
  /** What save got last, null at first. */
  readonly position: unknown
  /** Where to begin when there is no position. */
  readonly since: Date
  /** A directory of its own, for a login or a cache. */
  readonly data: string
  /** Ends when the connector has to stop. */
  readonly signal: AbortSignal

  /** Says how it is going. The user sees detail. Say on as soon as messages can arrive. */
  status(state: State, detail?: string): void
  /** Hands a message over. Resolves when it is stored, or left out because it has no content. Rejects if it could not be stored now. Known messages may come again. */
  message(m: ChatMessage): Promise<void>
  /** Keeps how far it has read, for the next start. Call it after the messages up to there are stored. */
  save(position: unknown): void
  /**
   * Sets what sends a message of the user, until this run ends. It returns the id that the message then has, or '' if
   * the service does not tell. It must not try again after a failure, because the message may have arrived.
   */
  onSend(send: (m: Outgoing) => Promise<string>): void
  /** Asks the user for something, such as the code of a login. */
  ask(label: string, kind?: 'text' | 'code' | 'password', help?: string): Promise<string>
  /** Shows the user something: the content of a QR code, a data URL of a PNG, or text. Without arguments it goes away. */
  show(kind?: 'qr' | 'image' | 'text', value?: string, label?: string): void
  /** Waits. Returns false if the connector has to stop. */
  sleep(ms: number): Promise<boolean>
}

export const reason = (e: unknown): string => {
  if (!(e instanceof Error)) return String(e)
  const cause = e.cause === undefined ? '' : reason(e.cause)
  return cause && !e.message.includes(cause) ? `${e.message}: ${cause}` : e.message
}

/** The first wait after a failure and the longest one. */
const [FIRST, LONGEST] = [1000, 300_000]
/** A download that takes longer is given up, because the messages behind it wait. In ms. */
const PATIENCE = 60_000
/** Whoever was connected for this long had no lasting problem. */
const STABLE = 60_000

async function* lines(from: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const part of from) {
    const all = (rest + decoder.decode(part, {stream: true})).split('\n')
    rest = all.pop()!
    yield* all
  }
}

/**
 * Runs a connector. run connects and hands over messages until signal ends or something goes wrong; it is called again
 * after it returned or threw, with growing pauses, but not after Denied.
 */
export async function connector(run: (c: Context) => Promise<void>): Promise<void> {
  // Libraries like to print. Only this file may write to stdout.
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write
  for (const k of ['log', 'info', 'debug'] as const) console[k] = (...all: unknown[]) => console.error(...all)
  const say = (o: object) => { write(`${JSON.stringify(o)}\n`) }

  const end = new AbortController()
  const waiting = new Map<number, {done: () => void; no: (e: Error) => void}>()
  const asked = new Map<string, (value: string) => void>()
  let n = 0
  let connected = 0
  let send: ((m: Outgoing) => Promise<string>) | undefined
  let c: (Context & {position: unknown}) | undefined

  const begin = (s: {settings: Record<string, string>; secrets: Record<string, string>; position: unknown; since: string; data: string; files?: number}) => {
    /** Puts a file where the workstation takes it from, and returns its name there. */
    const fetched = async ({kind, size = 0, get}: NonNullable<ChatMessage['file']>): Promise<string | undefined> => {
      const max = s.files ?? 0
      if (!get || size > max || max === 0 || kind === 'video' || kind === 'sticker') return undefined
      let timer: Timer | undefined
      try {
        const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('太慢了')), PATIENCE) })
        const bytes = await Promise.race([get(), late])
        if (bytes.length === 0 || bytes.length > max) return undefined
        const name = crypto.randomUUID()
        await Bun.write(`${s.data}/files/${name}`, bytes)
        return name
      } catch (e) {
        console.error(`一个文件没下载成: ${reason(e)}`) // the message is worth having without it
        return undefined
      } finally {
        clearTimeout(timer)
      }
    }
    const context: Context & {position: unknown} = {
      settings: blank(s.settings), secrets: blank(s.secrets), position: s.position ?? null, since: new Date(s.since), data: s.data, signal: end.signal,
      status: (state, detail = '') => {
        if (state === 'on') connected ||= Date.now()
        say({type: 'status', state, detail})
      },
      message: async m => {
        const path = m.file && await fetched(m.file)
        const file = m.file && {...m.file, ...(path && {path})} // JSON leaves get out
        return new Promise<void>((done, no) => {
          waiting.set(++n, {done, no})
          say({type: 'message', n, ...m, file, time: (Number.isNaN(m.time.getTime()) ? new Date() : m.time).toISOString()}) // the sender can make it up
        })
      },
      onSend: fn => { send = fn },
      save: position => {
        context.position = position
        say({type: 'position', value: position})
      },
      ask: (label, kind = 'text', help = '') => new Promise((done, no) => {
        const id = crypto.randomUUID()
        asked.set(id, done)
        end.signal.addEventListener('abort', () => no(new Error('停了')), {once: true})
        say({type: 'status', state: 'login', detail: label})
        say({type: 'ask', id, label, kind, help})
      }),
      show: (kind, value = '', label = '') => say({type: 'show', kind: kind ?? '', value, label}),
      sleep: ms => new Promise(done => {
        if (end.signal.aborted) return done(false)
        const over = () => { clearTimeout(timer); done(false) }
        const timer = setTimeout(() => { end.signal.removeEventListener('abort', over); done(true) }, ms)
        end.signal.addEventListener('abort', over, {once: true})
      }),
    }
    return context
  }

  const work = async (context: Context): Promise<void> => {
    for (let wait = FIRST; !end.signal.aborted; ) {
      connected = 0
      let why = '连接断开了'
      context.status('connecting')
      try {
        await run(context)
      } catch (e) {
        why = reason(e)
        if (e instanceof Denied) {
          context.status('failed', why)
          return
        }
      }
      send = undefined
      if (end.signal.aborted) return
      if (connected > 0 && Date.now() - connected > STABLE) wait = FIRST
      context.show()
      context.status('retrying', why)
      console.error(why)
      await context.sleep(wait)
      wait = Math.min(wait * 2, LONGEST)
    }
  }

  const stop = () => {
    end.abort()
    for (const w of waiting.values()) w.no(new Error('停了'))
    waiting.clear()
    setTimeout(() => process.exit(0), 3000).unref() // for what does not listen to signal
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)

  const speak = async (m: Outgoing & {n: number}): Promise<void> => {
    try {
      if (!send) throw new Error('还没连上')
      say({type: 'sent', n: m.n, id: await speaking.run(true, send, {chat: m.chat, thread: m.thread, reply: m.reply, text: m.text})})
    } catch (e) {
      say({type: 'sent', n: m.n, why: reason(e) || '没发出去', ...(e instanceof Unsure && {unsure: true})})
    }
  }

  let working: Promise<void> | undefined
  for await (const line of lines(Bun.stdin.stream())) {
    const m = JSON.parse(line) as {type: string; n: number; why: string; id: string; value: string}
    if (m.type === 'start' && !c) {
      c = begin(m as never)
      working = work(c).then(() => new Promise<void>(done => { process.stdout.end(() => done()) })).then(() => process.exit(0)) // when all is written
    } else if (m.type === 'saved' || m.type === 'refused') {
      const w = waiting.get(m.n)
      waiting.delete(m.n)
      if (m.type === 'saved') w?.done()
      else w?.no(new Error(m.why))
    } else if (m.type === 'send') {
      void speak(m as never)
    } else if (m.type === 'answer') {
      asked.get(m.id)?.(m.value)
      asked.delete(m.id)
    }
  }
  stop() // whoever reads this program is gone
  await working
}

/** Without undefined for what is not filled in. */
const blank = (o: Record<string, string>): Record<string, string> => new Proxy(o, {get: (from, k) => (typeof k === 'string' ? from[k] ?? '' : undefined)})

// Help with what many services need.

/**
 * Returns the message that make makes of what a service sent. What cannot be read, for example because somebody wrote it
 * to do harm, is left out: it would be no better the next time, and nothing behind it would ever arrive.
 */
export async function usable<T>(make: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await make()
  } catch (e) {
    const wrong = e instanceof TypeError || e instanceof RangeError || e instanceof URIError || e instanceof SyntaxError
    if (!wrong || 'code' in e) throw e // fetch throws a TypeError with a code when there is no connection
    console.error(`一条消息看不懂，跳过了: ${e.message}`)
    return undefined
  }
}

/** The connection broke, so nobody knows whether the server did what it was asked for. */
export class Unsure extends Error {}
/** With these it cannot have got that far. */
const NEVER_LEFT = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'FailedToOpenSocket', 'DNSException', 'EAI_AGAIN'])
/** Set while the user waits for something to be sent, who should not wait as long as a program can. */
const speaking = new AsyncLocalStorage<true>()

/** An answer of a server that is not what was asked for. */
export class HTTPError extends Error {
  constructor(readonly status: number, readonly body: string, message: string) {
    super(message)
  }
}

export interface Ask extends Omit<RequestInit, 'body'> {
  /** Sent as JSON if it is no text and no form. */
  body?: unknown
  /** In ms, 60 s if it is not given. */
  timeout?: number
  signal?: AbortSignal
}

/**
 * Asks a server and returns what its JSON says. A server that wants to be asked less often is asked again after the
 * time that it names. 401 and 403 become Denied. A redirect is an error, because it would carry the login elsewhere. The
 * errors name only the host, because an address may hold a secret.
 */
export async function json<T>(url: string | URL, ask: Ask = {}): Promise<T> {
  const {body, timeout = 60_000, signal, ...rest} = ask
  const {host} = new URL(url)
  const headers = new Headers(rest.headers)
  let sent = body as Bun.BodyInit | undefined
  if (body !== undefined && typeof body !== 'string' && !(body instanceof FormData) && !(body instanceof URLSearchParams)) {
    sent = JSON.stringify(body)
    if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8')
  }
  for (let again = 0; ; again++) {
    const limit = AbortSignal.timeout(timeout)
    let res: Response
    let text: string
    try {
      res = await fetch(url, {...rest, headers, ...(sent === undefined ? {} : {body: sent}), redirect: 'manual', signal: signal ? AbortSignal.any([signal, limit]) : limit})
      text = await res.text()
    } catch (e) {
      const why = limit.aborted ? '超时' : ((e as {code?: string}).code ?? (e as Error).name)
      throw new (NEVER_LEFT.has(why) ? Error : Unsure)(`连不上 ${host}: ${why}`)
    }
    if (res.status === 429 && again < 5) {
      const wait = Number(res.headers.get('retry-after')) || 2 ** again
      if (wait <= (speaking.getStore() ? 10 : 300)) {
        await new Promise(done => {
          setTimeout(done, wait * 1000)
          signal?.addEventListener('abort', done, {once: true})
        })
        if (!signal?.aborted) continue
      }
    }
    if (res.status === 401 || res.status === 403) throw new Denied(`${host} 不认这个登录（${res.status}）`)
    if (!res.ok) throw new HTTPError(res.status, text, `${host} 返回 ${res.status}`)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new Error(`${host} 返回的不是 JSON`)
    }
  }
}

/** The bytes at an address. Throws if there are more than max. A redirect to another server does not get the login. */
export async function download(url: string | URL, o: {headers?: Record<string, string>; signal?: AbortSignal; max?: number; hops?: number} = {}): Promise<Uint8Array> {
  const {max = 50 << 20, hops = 5} = o
  const {host, protocol, origin} = new URL(url)
  if (protocol !== 'https:' && !/^(?:127\.0\.0\.1|localhost)(?::|$)/.test(host)) throw new Error(`${host} 的文件地址不安全`)
  const limit = AbortSignal.timeout(PATIENCE)
  const signal = o.signal ? AbortSignal.any([o.signal, limit]) : limit
  const res = await fetch(url, {headers: o.headers ?? {}, signal, redirect: 'manual'})
  const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
  if (next !== null) { // fetch would take every header but authorization with it
    const to = new URL(next, url)
    if (hops === 0) throw new Error(`${host} 转来转去`)
    return download(to, {...o, headers: to.origin === origin ? o.headers ?? {} : {}, hops: hops - 1})
  }
  if (!res.ok) throw new HTTPError(res.status, '', `${host} 返回 ${res.status}`)
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of res.body ?? []) {
    size += part.length
    if (size > max) throw new Error('文件太大')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

export interface Socket {
  send(data: string | object | Uint8Array): void
  close(): void
}

/**
 * Keeps a WebSocket open until it closes or signal ends. on gets what arrives, one after the other. idle ends a
 * connection on which nothing arrives for so many ms, not even the answer to a ping. Throws when the connection ends without signal.
 */
export async function socket(
  url: string, signal: AbortSignal, on: (data: string | Uint8Array, s: Socket) => void | Promise<void>,
  o: {open?: (s: Socket) => void | Promise<void>; headers?: Record<string, string>; idle?: number} = {},
): Promise<void> {
  if (signal.aborted) return
  const {host} = new URL(url)
  const ws = new WebSocket(url, {headers: o.headers ?? {}} as never)
  ws.binaryType = 'arraybuffer'
  const s: Socket = {
    send: data => { ws.send(typeof data === 'string' || data instanceof Uint8Array ? data : JSON.stringify(data)) },
    close: () => ws.close(),
  }
  const over = Promise.withResolvers<void>()
  let timer: Timer | undefined
  const alive = () => {
    clearTimeout(timer)
    if (o.idle) timer = setTimeout(() => { over.reject(new Error(`${host} 没有动静了`)); ws.close() }, o.idle)
  }
  let queue = Promise.resolve()
  let broken = false // what came behind a message that failed must not count as received
  const next = (fn: () => void | Promise<void>) => {
    queue = queue.then(() => (broken ? undefined : fn())).catch((e: unknown) => {
      broken = true
      over.reject(e instanceof Error ? e : new Error(String(e)))
      ws.close()
    })
  }
  const pulse = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.ping() }, 30_000)
  for (const k of ['ping', 'pong']) ws.addEventListener(k as 'message', alive)
  const stop = () => { over.resolve(); ws.close() }
  signal.addEventListener('abort', stop, {once: true})
  ws.onopen = () => { alive(); if (o.open) next(() => o.open!(s)) }
  ws.onmessage = e => {
    alive()
    const data = typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer)
    next(() => on(data, s))
  }
  ws.onclose = e => { void queue.then(() => over.reject(new Error(`${host} 断开了（${e.code}${e.reason ? ` ${e.reason}` : ''}）`))) }
  ws.onerror = () => {} // onclose follows
  alive()
  try {
    await over.promise
  } finally {
    clearTimeout(timer)
    clearInterval(pulse)
    signal.removeEventListener('abort', stop)
  }
}

/**
 * Listens on this computer for a service that sends messages to an address on the internet. The user has to forward
 * that address to the port. answer must check the signature of the service first. Runs until signal ends.
 */
export async function listen(c: Context, answer: (req: Request) => Response | Promise<Response>): Promise<void> {
  const port = Number(c.settings.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Denied('端口要在 1024 到 65535 之间')
  let server: Bun.Server<undefined>
  try {
    server = Bun.serve({
      hostname: '127.0.0.1', port, development: false, maxRequestBodySize: 4 << 20, fetch: answer,
      error: e => {
        console.error(reason(e))
        return new Response('', {status: 500}) // the service then sends it again
      },
    })
  } catch {
    throw new Error(`端口 ${port} 已经被别的程序占用`)
  }
  try {
    c.show('text', `http://127.0.0.1:${port}`, '把你的 https 公网地址转到这里')
    c.status('on')
    await new Promise<void>(done => c.signal.addEventListener('abort', () => done(), {once: true}))
  } finally {
    await server.stop(true)
  }
}

/** Compares two texts in a time that does not tell where they differ. */
export function same(a: string, b: string): boolean {
  const [x, y] = [new TextEncoder().encode(a), new TextEncoder().encode(b)]
  let d = x.length ^ y.length
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ (y[i] ?? 0)
  return d === 0
}

/** Keeps something about each of the last 1000 chats in which somebody wrote, for those that can only be answered with more than their id. */
export function keep<T>(file: string) {
  let all = new Map<string, T>()
  try {
    all = new Map(JSON.parse(readFileSync(file, 'utf8')) as [string, T][])
  } catch {
    // There is none yet.
  }
  return {
    get: (id: string): T | undefined => all.get(id),
    set: (id: string, value: T): void => {
      const known = Bun.deepEquals(all.get(id), value)
      all.delete(id)
      all.set(id, value)
      if (known) return
      if (all.size > 1000) all.delete(all.keys().next().value!)
      writeFileSync(file, JSON.stringify([...all]), {mode: 0o600})
    },
  }
}
