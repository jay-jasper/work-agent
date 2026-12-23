import {WhatsAppAdapter, WhatsAppApiError, type WhatsAppRawMessage, type WhatsAppStatus} from '@chat-adapter/whatsapp'
import {ConsoleLogger} from 'chat'
import {bridge} from 'work-agent/chatsdk'
import {connector, Denied, HTTPError, json, type Context} from 'work-agent/connector'

type Inbound = Parameters<WhatsAppAdapter['handleInboundMessage']>
type Single = Parameters<WhatsAppAdapter['sendSingleTextMessage']>
type Recipient = Parameters<WhatsAppAdapter['recipient']>
/** What the adapter's type leaves out. */
type Message = Omit<Inbound[0], 'type'> & {
  type: string
  contacts?: {name?: {formatted_name?: string}; phones?: {phone?: string}[]}[]
  order?: {text?: string; product_items?: {product_retailer_id: string; quantity: number}[]}
  unsupported?: {type?: string}
}

const API = 'https://graph.facebook.com/v25.0'
const [NO_MESSAGE, MEDIA] = [['reaction', 'edit', 'revoke', 'system'], ['image', 'document', 'audio', 'video', 'voice', 'sticker']]
/** Why a message was not sent, by the number that Meta gives. */
const REFUSED: Record<number, string> = {
  10: '访问口令没有 whatsapp_business_messaging 权限',
  131026: '送不到。对方可能没有 WhatsApp，没接受新条款，或者版本太旧',
  131030: '测试号码只能发给在 API Setup 页加过的号码',
  131031: '这个 WhatsApp 商业账号被限制或停用了',
  131042: '付款方式有问题，请到 Meta 商务后台看看',
  131047: '对方最后一条消息已经过了 24 小时，WhatsApp 不再让发普通消息。要等对方再发来一条',
}

const words = (m: Message): string => {
  const given = m.text?.body ?? m.image?.caption ?? m.video?.caption ?? m.document?.caption ?? m.button?.text ?? m.interactive?.button_reply?.title
    ?? m.interactive?.list_reply?.title
  if (given !== undefined || MEDIA.includes(m.type)) return given ?? ''
  if (m.location) return ['[位置]', m.location.name, m.location.address, `${m.location.latitude},${m.location.longitude}`].filter(Boolean).join(' ')
  if (m.contacts) {
    return m.contacts.map(p => ['[名片]', p.name?.formatted_name, ...(p.phones ?? []).map(n => n.phone)].filter(Boolean).join(' ')).join('\n')
  }
  if (m.order) {
    return ['[订单]', m.order.text, ...(m.order.product_items ?? []).map(i => `${i.product_retailer_id} ×${i.quantity}`)].filter(Boolean).join(' ')
  }
  return '[这种消息 WhatsApp 不给内容，请到手机上看]'
}

class Adapter extends WhatsAppAdapter {
  /** What Meta says about messages while one is being sent. */
  readonly #news = new Set<WhatsAppStatus[]>()

  constructor(readonly c: Context, ...all: ConstructorParameters<typeof WhatsAppAdapter>) { super(...all) }

  protected override async handleStatus(s: WhatsAppStatus): Promise<void> {
    for (const n of this.#news) n.push(s)
  }

  /** Meta takes a message first, and may say only then, to the address on the internet, that it does not send it. */
  protected override async sendSingleTextMessage(...all: Single): ReturnType<WhatsAppAdapter['sendSingleTextMessage']> {
    const news: WhatsAppStatus[] = []
    this.#news.add(news)
    try {
      const sent = await super.sendSingleTextMessage(...all)
      const mine = () => news.find(s => s.id === sent.id)
      for (let n = 0; !mine() && n < 50 && await this.c.sleep(200); n++);
      const s = mine()
      if (s?.status === 'failed' && !s.recipient_participant_id) { // not only for one person in a group
        const {code, title, message = title} = s.errors?.[0] ?? {}
        throw new WhatsAppApiError('WhatsApp', 400, JSON.stringify({error: {code, message}}))
      }
      return sent
    } finally {
      this.#news.delete(news)
    }
  }

  /** The adapter knows only people. What is neither a phone number nor the id of a person is a group. */
  protected override async recipient(...[thread, to]: Recipient): ReturnType<WhatsAppAdapter['recipient']> {
    const id = this.outboundThread(thread, to).userWaId
    if (/^(?:\d+$|[A-Z]{2}\.)/.test(id)) return super.recipient(thread, to)
    return {recipient_type: 'group', to: id} as {to: string}
  }

  /** The adapter leaves out contacts and orders, makes clicks out of answers, and writes [Image] for a picture. */
  protected override handleInboundMessage(...[given, ...rest]: Inbound): void {
    const {location: _, ...m} = given as Message
    if (NO_MESSAGE.includes(m.type) || NO_MESSAGE.includes(m.unsupported?.type ?? '')) return
    super.handleInboundMessage({...m, type: 'text', text: {body: words(given)}}, ...rest)
  }
}

await connector(async c => {
  const {secret, token, verify} = c.secrets
  const phone = c.settings.phone_number_id!
  const get = <T>(path: string): Promise<T> =>
    json<T>(`${API}/${path}`, {headers: {authorization: `Bearer ${token}`}, signal: c.signal, timeout: 5000})
  await get(`${encodeURIComponent(phone)}?fields=display_phone_number`).catch((e: unknown) => {
    if (e instanceof Denied || (e instanceof HTTPError && /"code":\s*(?:190|100|10|2\d\d)\b/.test(e.body))) {
      throw new Denied('WhatsApp 不认这个访问口令或电话号码 ID。临时口令 24 小时就过期，要用系统用户的口令；电话号码 ID 不是电话号码')
    }
    throw e
  })
  const groups = new Map<string, string>()
  const adapter = new Adapter(c, {
    accessToken: token!, appSecret: secret!, phoneNumberId: phone, verifyToken: verify!, userName: 'work-agent', logger: new ConsoleLogger('warn'),
  })
  await bridge(c, adapter, {
    longest: {size: 4096, unit: '字'},
    why: e => (e instanceof WhatsAppApiError ? REFUSED[e.errorCode ?? 0] : undefined),
    each: async (m, from) => {
      const {message} = from.raw as WhatsAppRawMessage as {message: Message & {group_id?: string}}
      const all = message.sticker ? {...m, file: {kind: 'sticker' as const}} : message.voice && m.file?.get ? {...m, file: {kind: 'audio' as const, get: m.file.get}} : m
      const group = message.group_id
      if (!group) return all
      if (!groups.has(group)) {
        const found = await get<{subject?: string}>(`${encodeURIComponent(group)}?fields=subject`).catch(() => undefined)
        if (found?.subject) groups.set(group, found.subject)
      }
      return {...all, chat: {id: `whatsapp:${phone}:${group}`, name: groups.get(group) ?? group}, mention: false}
    },
  })
})
