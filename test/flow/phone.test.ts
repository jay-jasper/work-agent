import {expect, test} from 'bun:test'
import {readFile} from './git.ts'
import {newOffice} from './office.ts'
import {send, split, wantCode} from './rig.ts'

const HOST = 'mac.tail1234.ts.net'
const ADDRESS = `https://${HOST}`
/** What Tailscale and a browser on the phone send. */
const VIA = {Host: HOST, 'Tailscale-User-Login': 'me@example.com', 'X-Forwarded-For': '100.64.0.2'}
const PAGE = {...VIA, Origin: ADDRESS, 'Sec-Fetch-Site': 'same-origin'}

async function phone() {
  const o = await newOffice()
  const {base} = split(o.link)
  const ask = (method: string, path: string, headers: Record<string, string>, body: unknown = {}) =>
    send(method, base + path, method === 'GET' ? '' : JSON.stringify(body), headers)
  /** A key as in a QR code. */
  const pair = (): string => {
    const key = crypto.randomUUID()
    o.r.store.addKey('pair', key, new Date(Date.now() + 60_000))
    return key
  }
  const login = async () => {
    const got = JSON.parse(wantCode('login', await ask('POST', '/ui/login', {...PAGE, 'User-Agent': 'x iPhone y'}, {Key: pair()}), 200).body) as {Session: string; Phone: boolean}
    expect(got.Phone).toBe(true)
    return {...PAGE, 'X-Session': got.Session}
  }
  return {o, ask, pair, login}
}

test('nothing comes in before the user has set an address', async () => {
  const {o, ask} = await phone()
  expect((await ask('GET', '/', VIA)).code).toBe(403)
  await o.call('POST', '/ui/phone/pair', {}, 400)
  for (const Address of ['http://mac.example', 'https://localhost', 'https://127.0.0.1:1', 'https://a.example/x', 'https://u@a.example', 'x']) {
    await o.call('POST', '/ui/phone', {Address}, 400)
  }
})

test('a phone logs in once with a code and may do some things', async () => {
  const {o, ask, pair, login} = await phone()
  await o.call('POST', '/ui/phone', {Address: `${ADDRESS}/`})
  expect((await ask('GET', '/', VIA)).code).toBe(200)
  expect((await o.call<{SVG: string}>('POST', '/ui/phone/pair')).SVG).toStartWith('<svg')
  const headers = await login()
  expect((await ask('GET', '/ui/state', headers)).code).toBe(200)
  expect((await ask('POST', '/ui/todos', headers, {Title: '路上想到的'})).code).toBe(200)
  expect((await ask('GET', '/ui/pages', headers)).code).toBe(200)
  for (const [method, path] of [['GET', '/ui/settings'], ['POST', '/ui/pages'], ['POST', '/ui/pages/delete'], ['POST', '/ui/studies'], ['POST', '/ui/secret'], ['POST', '/ui/backup'], ['POST', '/ui/phone/pair'], ['GET', '/ui/phone'],
    ['POST', '/ui/settings/repo'], ['GET', '/ui/connectors']] as const) expect([path, (await ask(method, path, headers)).code]).toEqual([path, 403])
  const {token} = JSON.parse(readFile(o.r.home, 'daemon.json')) as {token: string}
  expect((await ask('GET', '/api/tasks', {Authorization: `Bearer ${token}`})).code).toBe(200)
  expect((await ask('GET', '/api/tasks', {...headers, Authorization: `Bearer ${token}`})).code).toBe(404)

  const key = pair()
  expect((await ask('POST', '/ui/login', PAGE, {Key: key})).code).toBe(200)
  expect((await ask('POST', '/ui/login', PAGE, {Key: key})).code).toBe(403)

  const {Phones} = await o.call<{Phones: {ID: string; Name: string}[]}>('GET', '/ui/phone')
  expect(Phones.map(p => p.Name)).toEqual(['iPhone', '手机'])
  await o.call('POST', '/ui/phone/drop', {ID: Phones[0]!.ID})
  expect((await ask('GET', '/ui/state', headers)).code).toBe(401)
})

test('the sessions of the computer and of a phone are not worth anything in the place of the other', async () => {
  const {o, ask, login} = await phone()
  await o.call('POST', '/ui/phone', {Address: ADDRESS})
  const {'X-Session': key} = await login()
  expect((await ask('GET', '/ui/state', {'X-Session': key})).code).toBe(401)
  expect((await ask('GET', '/ui/state', {...PAGE, 'X-Session': await o.r.session(o.link)})).code).toBe(401)
})

test('other sites, the internet and proxies in disguise stay out', async () => {
  const {o, ask, login} = await phone()
  await o.call('POST', '/ui/phone', {Address: ADDRESS})
  const headers = await login()
  const {'Tailscale-User-Login': _, ...funnel} = headers
  const own = {'X-Session': await o.r.session(o.link)}
  for (const [what, method, h] of [
    ['Funnel', 'GET', funnel], ['another page', 'POST', {...headers, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site'}],
    ['a form', 'POST', {...headers, Origin: 'null', 'Sec-Fetch-Site': 'cross-site'}], ['another host', 'GET', {...headers, Host: 'evil.example'}],
    ['a proxy that says localhost', 'GET', {...own, 'X-Forwarded-For': '1.2.3.4'}],
  ] as const) expect([what, (await ask(method, '/ui/inbox', h)).code]).toEqual([what, 403])
  await o.call('POST', '/ui/phone', {Address: ''})
  expect((await ask('GET', '/ui/state', headers)).code).toBe(403)
})
