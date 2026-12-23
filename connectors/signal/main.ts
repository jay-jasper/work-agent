import {appendFileSync, existsSync, readFileSync, truncateSync} from 'node:fs'
import {join} from 'node:path'
import {connector, Denied, usable, type ChatMessage, type Context} from 'work-agent/connector'

interface Account { number?: string | null; aci?: string | null }
interface Data {
  timestamp: number; message?: string | null; isExpirationUpdate?: boolean
  mentions?: {number?: string | null; uuid?: string | null; start: number; length: number}[]
  attachments?: {contentType?: string | null; filename?: string | null; size?: number | null; isVoiceNote?: boolean}[]
  sticker?: object; contacts?: {name?: {given?: string | null; family?: string | null; nickname?: string | null} | null}[]
  pollCreate?: {question?: string}
  groupInfo?: {groupId: string; groupName?: string | null}
}
interface Envelope {
  sourceNumber?: string | null; sourceUuid?: string | null; sourceName?: string | null; dataMessage?: Data
  syncMessage?: {sentMessage?: Partial<Data> & {destinationNumber?: string | null; destinationUuid?: string | null}}
}
interface Said { id?: string; method?: string; result?: unknown; error?: {message: string}; params?: {result?: {envelope?: Envelope}} }
interface Contact {
  name?: string | null; nickName?: string | null; username?: string | null; profile?: {givenName?: string | null; familyName?: string | null} | null
}

const LOOK = 60_000

/** signal-cli as a program that is asked, and that tells what arrives, in lines of JSON. */
class Signal {
  readonly #p: Bun.Subprocess<'pipe', 'pipe', 'inherit'>
  readonly #asked = new Map<string, {done: (v: unknown) => void; no: (e: Error) => void}>()
  /** Resolves when all that it said is read. */
  readonly over: Promise<void>

  constructor(c: Context, on: (line: string) => void) {
    const command = c.settings.path || 'signal-cli'
    try {
      this.#p = Bun.spawn([
        command, '--config', join(c.data, 'signal-cli'), 'jsonRpc', '--receive-mode', 'manual', '--ignore-attachments', '--ignore-stories',
          '--ignore-avatars', '--ignore-stickers',
      ], {stdin: 'pipe', stdout: 'pipe', stderr: 'inherit'})
    } catch {
      throw new Denied(`运行不了 ${command}。先装 signal-cli（Mac 上运行 brew install signal-cli），或者在设置里填它的位置。`)
    }
    this.over = this.#read(on)
  }

  async #read(on: (line: string) => void): Promise<void> {
    let rest = ''
    const decoder = new TextDecoder()
    for await (const part of this.#p.stdout) {
      const all = (rest + decoder.decode(part, {stream: true})).split('\n')
      rest = all.pop()!
      for (const line of all) {
        const m = parse(line)
        if (m?.method === 'receive') on(line)
        const asked = this.#asked.get(m?.id ?? '')
        this.#asked.delete(m?.id ?? '')
        if (m?.error) asked?.no(new Error(`signal-cli: ${m.error.message}`))
        else asked?.done(m?.result)
      }
    }
    const e = new Error(`signal-cli 退出了（${await this.#p.exited}）`)
    for (const a of this.#asked.values()) a.no(e)
  }

  ask<T>(method: string, params: object = {}): Promise<T> {
    const id = crypto.randomUUID()
    const answer = new Promise<T>((done, no) => { this.#asked.set(id, {done: done as (v: unknown) => void, no}) })
    void this.#p.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`)
    void this.#p.stdin.flush()
    return answer
  }

  /** What it has already taken from the server still has to be read. */
  async stop(): Promise<void> {
    const timer = setTimeout(() => this.#p.kill('SIGKILL'), 2000)
    void this.#p.stdin.end()
    await this.over
    clearTimeout(timer)
  }
}

function parse(line: string): Said | undefined {
  try {
    return JSON.parse(line) as Said
  } catch {
    return undefined // the end of the file may be missing after a crash
  }
}

/** Shows QR codes until the user has scanned one. */
async function link(c: Context, signal: Signal): Promise<Account> {
  for (;;) {
    const {deviceLinkUri} = await signal.ask<{deviceLinkUri: string}>('startLink')
    c.status('login', '用手机上的 Signal 扫码')
    c.show('qr', deviceLinkUri, '手机 Signal：设置 → 已关联的设备 → 关联新设备')
    try {
      return await signal.ask<Account>('finishLink', {deviceLinkUri, deviceName: 'work-agent'})
    } catch (e) {
      if (!/timed out/i.test((e as Error).message)) throw e
    } finally {
      c.show()
    }
  }
}

class Reader {
  me: Account = {}
  readonly #names = new Map<string, Promise<string>>()

  constructor(readonly signal: () => Signal) {}

  name(id: string): Promise<string> {
    let known = this.#names.get(id)
    if (!known) {
      const ask = async () => {
        const [o] = await this.signal().ask<Contact[]>('listContacts', {account: this.me.number ?? this.me.aci, recipient: [id]})
        return o?.nickName || o?.name || [o?.profile?.givenName, o?.profile?.familyName].filter(Boolean).join(' ') || o?.username || id
      }
      this.#names.set(id, known = ask().catch(() => id))
    }
    return known
  }

  #mine(a: {number?: string | null; uuid?: string | null}): boolean {
    return (!!a.uuid && a.uuid === this.me.aci) || (!!a.number && a.number === this.me.number)
  }

  async message(e: Envelope): Promise<ChatMessage | undefined> {
    const sent = e.syncMessage?.sentMessage
    const d = e.dataMessage ?? sent
    const from = e.sourceUuid || e.sourceNumber
    if (!d?.timestamp || !from || d.isExpirationUpdate) return undefined
    const {attachments: [a] = [], contacts: [card] = [], mentions = [], groupInfo: g} = d
    let text = d.message ?? ''
    // Every mention is one sign in the text. From the end, so that the places of the others stay right.
    for (const m of mentions.toSorted((x, y) => y.start - x.start)) {
      const name = this.#mine(m) ? '我' : await this.name(m.uuid || m.number || '')
      text = `${text.slice(0, m.start)}@${name}${text.slice(m.start + m.length)}`
    }
    if (!text && card) text = `[名片] ${card.name?.nickname || [card.name?.given, card.name?.family].filter(Boolean).join(' ')}`.trim()
    if (!text && d.pollCreate) text = `[投票] ${d.pollCreate.question ?? ''}`.trim()
    if (!text && !a && !d.sticker) return undefined // a reaction, a recall or a change of the group
    const other = sent ? sent.destinationUuid || sent.destinationNumber || from : from
    const type = a?.contentType?.split('/')[0]
    return {
      id: `${d.timestamp}-${from}`, text, time: new Date(d.timestamp), self: !!sent, mention: mentions.some(m => this.#mine(m)),
      chat: g ? {id: g.groupId, name: g.groupName || '没有名字的群'}
        : {id: other, name: sent ? await this.name(other) : e.sourceName || other, direct: true},
      sender: {id: from, name: sent ? '我' : e.sourceName || e.sourceNumber || from},
      ...(d.sticker ? {file: {kind: 'sticker'}} : a ? {file: {
        kind: a.isVoiceNote ? 'audio' : type === 'image' ? 'photo' : type === 'video' || type === 'audio' ? type : 'document',
        ...(a.filename ? {name: a.filename} : {}), ...(a.size ? {size: a.size} : {}),
      }} : {}),
    }
  }
}

process.umask(0o077) // signal-cli keeps the keys of the account in data

await connector(async c => {
  // Signal does not send a message again once signal-cli has it, so it is kept here until it is stored.
  const file = join(c.data, 'waiting.jsonl')
  const kept = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
  const over = Promise.withResolvers<never>()
  over.promise.catch(() => {})
  const reader = new Reader(() => signal)
  let queue = Promise.resolve()
  let waiting = 0
  const give = (line: string): void => {
    waiting++
    queue = queue.then(async () => {
      const envelope = parse(line)?.params?.result?.envelope
      const m = envelope && await usable(() => reader.message(envelope))
      if (m) await c.message(m)
      if (--waiting === 0 && existsSync(file)) truncateSync(file)
    })
    queue.catch(over.reject) // the rest stays in the file for the next time
  }
  const signal = new Signal(c, line => {
    appendFileSync(file, `${line}\n`)
    give(line)
  })
  const stopped = new Promise<void>(done => { c.signal.addEventListener('abort', () => done(), {once: true}) })
  const work = async (): Promise<void> => {
    reader.me = (await signal.ask<Account[]>('listAccounts'))[0] ?? await link(c, signal)
    for (const line of kept) give(line)
    await signal.ask('subscribeReceive', {account: reader.me.number ?? reader.me.aci})
    c.onSend(async m => {
      const dash = m.reply.indexOf('-')
      const {timestamp, results = []} = await signal.ask<{timestamp: number; results?: {type: string}[]}>('send', {
        account: reader.me.number ?? reader.me.aci, message: m.text,
        ...(m.chat.endsWith('=') ? {groupId: m.chat} : {recipient: [m.chat]}), // the id of a group is 32 bytes in base64
        quoteTimestamp: Number(m.reply.slice(0, dash)), quoteAuthor: m.reply.slice(dash + 1),
      })
      // For a group it is no error if nobody got it.
      if (results.length > 0 && !results.some(r => r.type === 'SUCCESS')) throw new Error(`Signal 没送到任何人: ${results[0]!.type}`)
      return `${timestamp}-${reader.me.aci || reader.me.number}`
    })
    c.status('on')
    while (await c.sleep(LOOK)) {
      if ((await signal.ask<Account[]>('listAccounts')).length === 0) {
        throw new Denied('手机上取消了这台设备的关联。重新打开连接器，会出现新的二维码。')
      }
    }
  }
  try {
    await Promise.race([work(), over.promise, stopped, signal.over.then(() => { throw new Error('signal-cli 自己退出了，原因看日志') })])
  } finally {
    await signal.stop()
  }
})
