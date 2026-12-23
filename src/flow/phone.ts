import {renderSVG} from 'uqr'
import {Fault} from '../errors.ts'
import {Refusal, type Routes} from './api.ts'
import {rand256, type Daemon} from './daemon.ts'
import {hashOf} from './store.ts'

// The workstation on the user's phone. The daemon still listens on this computer only. A private network of the user's,
// such as Tailscale, brings the phone here over https; nothing is reachable from the internet.

const PHONES = 'phones'
const ADDRESS = 'phoneaddress'
const pairLifetime = 10 * 60_000
const phoneLifetime = 30 * 86_400_000

/** ID is the hash of its session. */
interface Phone { ID: string; Name: string; At: Date; Seen: Date }

const phones = (d: Daemon): Phone[] => (d.store.pref<Phone[]>(PHONES) ?? []).filter(p => Date.now() - new Date(p.At).getTime() < phoneLifetime)
const addressOf = (d: Daemon): string => d.store.pref<string>(ADDRESS) ?? ''

/** Something passed the request on, so it need not come from this computer whatever its Host says. */
export const forwarded = (req: Request): boolean =>
  ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'tailscale-user-login'].some(name => req.headers.has(name))

/** Whether req comes over the address that the user has set, from a page of ours. */
export function fromPhone(d: Daemon, req: Request): boolean {
  const address = addressOf(d)
  if (address === '') return false
  const {host} = new URL(address)
  const asked = req.headers.get('host') ?? ''
  if (asked !== host && req.headers.get('x-forwarded-host') !== host) return false
  // Tailscale names the user of a request from the private network, but not of one that Funnel lets in from the internet.
  if (host.endsWith('.ts.net') && !req.headers.has('tailscale-user-login')) return false
  const origin = req.headers.get('origin') || 'null'
  if (origin !== 'null' && origin !== address) return false
  if (['GET', 'HEAD'].includes(req.method)) return true
  const site = req.headers.get('sec-fetch-site')
  return site ? site === 'same-origin' : origin === address
}

/** What a phone may do. Settings, secrets, backups and everything new stay on the computer. */
const ALLOWED = new Set([
  'GET /ui/state', 'GET /ui/history', 'GET /ui/tasks/{id}', 'GET /ui/tasks/{id}/files/{name}', 'POST /ui/tasks', 'POST /ui/tasks/{id}/decide',
  'POST /ui/tasks/{id}/pause', 'POST /ui/tasks/{id}/fix', 'GET /ui/desk', 'GET /ui/inbox', 'POST /ui/inbox', 'GET /ui/search',
  'POST /ui/todos', 'POST /ui/todos/delete', 'GET /ui/notes', 'POST /ui/notes', 'POST /ui/notes/delete', 'GET /ui/chats', 'GET /ui/messages',
  'GET /ui/media', 'POST /ui/replies', 'POST /ui/replies/draft', 'GET /ui/report', 'GET /ui/templates', 'GET /ui/pages',
])

const notHere = () => { throw new Refusal(403, '手机上不能做这个，到电脑上操作') }
/** The routes of the page, without what a phone may not do. */
export const forPhone = (all: Routes): Routes => Object.fromEntries(Object.entries(all).map(([k, h]) => [k, ALLOWED.has(k) ? h : notHere]))

/** Lets a phone in only with its own session. */
export function checkPhone(d: Daemon, req: Request): void {
  const key = req.headers.get('x-session') ?? ''
  const all = phones(d)
  const p = all.find(x => x.ID === hashOf(key))
  if (!p || !d.store.hasKey('phone', key)) throw new Refusal(401, '这台手机没有登录，到电脑上的 设置 / 手机 里扫码')
  if (Date.now() - new Date(p.Seen).getTime() < 3_600_000) return
  p.Seen = new Date()
  d.store.setPref(PHONES, all)
}

/** Exchanges the key of a QR code for a session of its own. */
export function pairPhone(d: Daemon, key: string, agent: string): {Session: string; Phone: true} {
  if (!d.store.useKey('pair', key)) throw new Refusal(403, '二维码过期或已经用过，在电脑上重新生成一个')
  const Session = rand256()
  d.store.addKey('phone', Session, new Date(Date.now() + phoneLifetime))
  const Name = /iPhone|iPad|Android/.exec(agent)?.[0] ?? '手机'
  d.store.setPref(PHONES, [...phones(d), {ID: hashOf(Session), Name, At: new Date(), Seen: new Date()} satisfies Phone])
  void d.tell(0, `${Name} 登录了工作站。不是你的话，在 设置 / 手机 里移除它`)
  return {Session, Phone: true}
}

function setAddress(d: Daemon, given: string): void {
  let address = ''
  if (given.trim() !== '') {
    let url: URL
    try {
      url = new URL(given.trim())
    } catch {
      throw new Fault('地址不对，要像 https://名字.tail1234.ts.net', 'input')
    }
    if (url.protocol !== 'https:') throw new Fault('地址要以 https:// 开头，不然别人能看到传的内容', 'input')
    if (url.username !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') throw new Fault('只要地址，后面不要有别的', 'input')
    if (/^(?:localhost|127\.|\[)/.test(url.host)) throw new Fault('这是电脑自己的地址，手机连不上', 'input')
    address = url.origin
  }
  d.store.setPref(ADDRESS, address)
}

const text = (name: string) => ({type: 'object', properties: {[name]: {type: 'string'}}}) as const

export const phoneRoutes = (d: Daemon): Routes => ({
  'GET /ui/phone': () => ({Address: addressOf(d), Port: Number(new URL(d.url).port), Phones: phones(d)}),
  'POST /ui/phone': q => setAddress(d, q.read<{Address: string}>(text('Address')).Address),
  'POST /ui/phone/pair': () => {
    if (addressOf(d) === '') throw new Fault('先填手机用的地址', 'input')
    const key = rand256()
    d.store.addKey('pair', key, new Date(Date.now() + pairLifetime))
    return {SVG: renderSVG(`${addressOf(d)}/#k=${key}`), Minutes: pairLifetime / 60_000}
  },
  'POST /ui/phone/drop': q => {
    const {ID} = q.read<{ID: string}>(text('ID'))
    d.store.dropKey('phone', ID)
    d.store.setPref(PHONES, phones(d).filter(p => p.ID !== ID))
  },
})
