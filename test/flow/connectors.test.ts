import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {meaningOf, sortMessages} from '../../src/flow/connectors.ts'
import {newMessage} from '../../src/flow/deskstore.ts'
import {keychain} from '../../src/flow/secret.ts'
import {put} from './git.ts'
import {deskDaemon, newOffice, type Office} from './office.ts'
import {eventually, secrets} from './rig.ts'

setDefaultTimeout(60_000)

const PROGRAM = `
import {connector} from 'work-agent/connector'
await connector(async c => {
  if (c.settings.login === '1' && c.position === null) c.save(await c.ask('验证码', 'code'))
  c.show('qr', 'https://example.com/x', '扫一下')
  await c.message({id: String(c.position), chat: {id: 'g', name: '项目群'}, sender: {id: 'u', name: '陈'}, text: '[web-shop] 看下 ' + c.secrets.token, time: new Date(), mention: true})
  c.status('on')
  await c.sleep(1e9)
})`

async function office(o: object = {}): Promise<Office> {
  const all = await newOffice()
  put(join(all.r.home, 'connectors/demo'), 'main.ts', PROGRAM, 'connector.json', JSON.stringify({
    name: 'demo', title: '演示', group: 'own', about: '说明', fields: [
      {key: 'server', label: '服务器', server: true}, {key: 'token', label: '口令', kind: 'secret'}, {key: 'login', label: '要登录', kind: 'switch'},
      {key: 'port', label: '端口', kind: 'number', default: '8080'},
    ], ...o,
  }))
  return all
}

interface Shown {
  On: boolean; State: string; Detail: string; Secrets: Record<string, boolean>; Settings: Record<string, string>; Ask: {ID: string; Label: string} | null
  Show: {Kind: string; Value: string; SVG: string} | null
}
const PATH = '/ui/connectors/demo'
const given = (o: object = {}) => ({On: true, Agreed: false, Files: false, Settings: {server: 'chat.example', login: '1'}, Secrets: {token: 'geheim'}, ...o})

test('a chat service is switched on, logged in, stopped and forgotten on the page', async () => {
  const o = await office()
  const see = () => o.call<Shown>('GET', PATH)
  const list = await o.call<{Collect: boolean; Groups: Record<string, string>; List: {name: string; On: boolean}[]}>('GET', '/ui/connectors')
  expect(list.List.find(c => c.name === 'demo')).toMatchObject({title: '演示', On: false, State: 'off'})
  expect(list.List.map(c => c.name)).toContain('slack')
  expect(await see()).toMatchObject({On: false, Settings: {server: '', port: '8080'}, Secrets: {token: false}, Ask: null, Show: null})

  await o.call('POST', PATH, given())
  expect(secrets.get('connector/demo/token@chat.example')).toBe('geheim')
  expect(readFileSync(join(o.r.home, 'connectors.json'), 'utf8')).not.toContain('geheim')
  await eventually('it asks for the code', async () => (await see()).Ask !== null)
  expect(await o.call('GET', '/ui/desk')).toMatchObject({Collect: {On: true, Sources: [{Name: 'demo', Title: '演示', State: 'login'}]}, Platforms: {demo: '演示', slack: 'Slack'}})
  const {Ask} = await see()
  await o.call('POST', `${PATH}/answer`, {ID: 'other', Value: '1'}, 400)
  await o.call('POST', `${PATH}/answer`, {ID: Ask!.ID, Value: ' 123 '})
  await eventually('it is on', async () => (await see()).State === 'on')
  expect(o.own.findMessages({platform: 'demo'})).toMatchObject([{message_id: '123', text: '[web-shop] 看下 geheim', chat_name: '项目群', is_mention_me: true}])
  expect(await o.call('GET', '/ui/inbox')).toMatchObject({Items: [{Title: '项目群', Keys: ['msg|demo|g|123']}]})
  const running = await see()
  expect(running).toMatchObject({Secrets: {token: true}, Settings: {server: 'chat.example', login: '1', port: '8080'}})
  expect(JSON.stringify(running)).not.toContain('geheim')
  expect((await o.call<{Name: string; OK: boolean; Detail: string}[]>('GET', '/ui/ready')).find(x => x.Name === '聊天软件')).toMatchObject({OK: true, Detail: '在收 演示'})

  await o.call('POST', '/ui/collect', {On: false})
  expect(await see()).toMatchObject({On: true, State: 'off'})
  await o.call('POST', '/ui/collect', {On: true}) // it goes on without asking
  await eventually('it is on again', async () => (await see()).State === 'on')

  await o.call('POST', PATH, given({Settings: {server: 'other.example'}, Secrets: {}})) // the secret was for the first server
  expect(await see()).toMatchObject({State: 'failed', Detail: '还没填 口令', Secrets: {token: false}})
  await o.call('POST', PATH, given({On: false, Secrets: {}}))
  expect(await see()).toMatchObject({On: false, State: 'off', Secrets: {token: true}})
  await o.call('POST', `${PATH}/forget`)
  expect(secrets.has('connector/demo/token@chat.example')).toBe(false)
  expect([await see(), existsSync(join(o.r.home, 'connector-data/demo')), o.r.store.pref('connector/demo')]).toMatchObject([{Settings: {server: ''}}, false, null])
  expect(o.own.findMessages({platform: 'demo'})).toHaveLength(1)
})

test('a QR code is drawn while it waits for the phone', async () => {
  const o = await office()
  put(join(o.r.home, 'connectors/demo'), 'main.ts', PROGRAM.replace("await c.message(", "await c.sleep(1e9)\n  await c.message("))
  await o.call('POST', PATH, given({Settings: {server: 'chat.example'}}))
  await eventually('it shows', async () => (await o.call<Shown>('GET', PATH)).Show !== null)
  const {Show} = await o.call<Shown>('GET', PATH)
  expect(Show).toMatchObject({Kind: 'qr', Value: '', Label: '扫一下'})
  expect(Show!.SVG).toStartWith('<svg')
})

test('wrong settings are refused, and a risk has to be accepted', async () => {
  const o = await office({risk: '可能被封号'})
  for (const [q, why] of [[{Agreed: false}, '风险'], [{Settings: {server: 'http://chat.example'}}, 'https'], [{Settings: {server: 'a b'}}, '主机名'],
    [{Settings: {server: 'https://chat.example', port: 'x'}}, '数字'], [{Settings: {server: ''}}, '服务器']] as const) {
    expect(JSON.stringify(await o.call('POST', PATH, given({Agreed: true, ...q}), 400))).toContain(why)
  }
  await o.call('POST', '/ui/connectors/none', given(), 400)
  await o.call('GET', '/ui/connectors/..%2Fx', {}, 400)
  await o.call('POST', PATH, given({Agreed: true, Files: false, Settings: {server: 'http://127.0.0.1:99/', more: 'x'}}))
  expect(JSON.parse(readFileSync(join(o.r.home, 'connectors.json'), 'utf8'))).toMatchObject({demo: {On: true, Agreed: true, Files: false, Settings: {server: 'http://127.0.0.1:99'}}})
  expect(secrets.get('connector/demo/token@127.0.0.1:99')).toBe('geheim')
})

test('what the first version had is taken over', async () => {
  const {d} = deskDaemon()
  Object.assign(d.runner.cfg.ingest, {slack: {...d.runner.cfg.ingest.slack, user_token: 'xoxp-old'}, telegram: {...d.runner.cfg.ingest.telegram, api_id: 42, api_hash: 'old', phone: '+1'}})
  const k = d.connectors!
  const slack = k.get('slack')
  expect(await k.secrets(slack, k.choice(slack).Settings)).toEqual({token: 'xoxp-old'})
  expect(k.on).toBe(false)
  secrets.set('slack', 'xoxp-old')
  await k.forget('slack')
  await k.forget('telegram')
  expect([await k.secrets(slack, k.choice(slack).Settings), secrets.has('slack')]).toEqual([{}, false])
  await k.change('telegram', {On: false, Agreed: false, Files: false, Settings: {}, Secrets: {}})
  const telegram = k.get('telegram')
  expect([await k.secrets(telegram, k.choice(telegram).Settings), k.choice(telegram).Settings.api_id]).toEqual([{}, ''])
})

test('messages are sorted by rules', () => {
  const m = (text: string, o: object = {}) => meaningOf(newMessage({text, ...o}))
  expect(m('看下 [web-shop] 的单', {is_mention_me: true})).toMatchObject({category: 'my_task', project_topic: 'web-shop', importance: 4, is_resolved: false})
  expect(m('我来修复', {is_self: true})).toMatchObject({category: 'my_task'})
  expect(m('好的', {is_self: true})).toMatchObject({category: 'collaboration', project_topic: '日常工作', importance: 2, is_resolved: true})
  expect(m('放假通知')).toMatchObject({category: 'notification'})
  const began = performance.now()
  expect(m('left '.repeat(20_000))).toMatchObject({category: 'collaboration'})
  expect(performance.now() - began).toBeLessThan(100)
  for (const x of ['👍👍', ' ', 'ping', 'Li joined the channel']) expect(m(x), x).toMatchObject({category: 'noise'})

  const {k} = deskDaemon()
  for (let i = 0; i < 450; i++) k.store.saveMessage(newMessage({platform: 'p', chat_id: 'c', message_id: String(i), text: i % 2 ? '👍' : `件 ${i}`}))
  sortMessages(k.store)
  expect(k.store.unsorted(10)).toEqual([])
  expect(k.store.events('2000-01-01', '2999-01-01').filter(e => e.category !== 'noise')).toHaveLength(225)
})

test('Feishu needs no server, and its secret is kept', async () => {
  const {d} = deskDaemon()
  const k = d.connectors!
  await k.change('feishu', {On: false, Agreed: false, Files: false, Settings: {host: '', app_id: 'cli_1'}, Secrets: {app_secret: 's'}})
  const feishu = k.get('feishu')
  expect(k.choice(feishu).Settings.host).toBe('https://open.feishu.cn')
  expect(await k.secrets(feishu, k.choice(feishu).Settings)).toEqual({app_secret: 's'})
  expect(secrets.get('connector/feishu/app_secret@open.feishu.cn')).toBe('s')
})

test('another server is read from the beginning', async () => {
  const o = await office()
  const on = (server: string) => o.call('POST', PATH, given({Settings: {server, login: '1'}}))
  await on('a.example')
  await eventually('it asks', async () => (await o.call<Shown>('GET', PATH)).Ask !== null)
  await o.call('POST', `${PATH}/answer`, {ID: (await o.call<Shown>('GET', PATH)).Ask!.ID, Value: '900000'})
  await eventually('it has a position', () => o.r.store.pref('connector/demo') === '900000')
  put(join(o.r.home, 'connector-data/demo'), 'login', 'x')
  await on('a.example')
  expect([o.r.store.pref<unknown>('connector/demo'), existsSync(join(o.r.home, 'connector-data/demo/login'))]).toEqual(['900000', true])
  await on('b.example')
  expect([o.r.store.pref<unknown>('connector/demo'), existsSync(join(o.r.home, 'connector-data/demo/login'))]).toEqual([null, false])
})

test('what the user stops while the workstation starts stays stopped', async () => {
  const {d} = deskDaemon()
  const k = d.connectors!
  put(join(d.home, 'connectors/demo'), 'main.ts', PROGRAM, 'connector.json', JSON.stringify({name: 'demo', title: '演示', fields: [{key: 'token', label: '口令', kind: 'secret'}]}))
  const on = {On: true, Agreed: false, Files: false, Settings: {}, Secrets: {token: 'geheim'}}
  await k.change('demo', on)
  const c = k.get('demo')
  await c.stop()
  const real = keychain.run
  keychain.run = async (...all) => { await Bun.sleep(50); return real(...all) }
  onTestFinished(async () => { keychain.run = real; await k.manager.stop() })
  for (const stop of [() => k.collect(false), () => k.change('demo', {...on, On: false, Secrets: {}}), () => k.forget('demo')]) {
    const starting = k.resume()
    await Bun.sleep(10)
    await stop()
    await starting
    expect([c.running, c.state]).toEqual([false, 'off'])
    if (k.on) continue
    await k.change('demo', on)
    await c.stop()
  }
})

test('saving one goes on with the others', async () => {
  const o = await office()
  put(join(o.r.home, 'connectors/zwei'), 'main.ts', PROGRAM, 'connector.json', JSON.stringify({name: 'zwei', title: '二', fields: [{key: 'token', label: '口令', kind: 'secret'}]}))
  const zwei = () => o.call<Shown>('GET', '/ui/connectors/zwei')
  await o.call('POST', '/ui/connectors/zwei', given({Settings: {}}))
  await o.call('POST', '/ui/collect', {On: false})
  expect(await zwei()).toMatchObject({On: true, State: 'off'})
  await o.call('POST', PATH, given())
  await eventually('both run', async () => (await zwei()).State === 'on')
})

test('a new version with a risk needs a new agreement', async () => {
  const o = await office()
  await o.call('POST', PATH, given({Settings: {server: 'chat.example'}}))
  await eventually('it is on', async () => (await o.call<Shown>('GET', PATH)).State === 'on')
  const file = join(o.r.home, 'connectors/demo/connector.json')
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, 'utf8')) as object, risk: '新的风险'}))
  await o.call('POST', PATH, given({Agreed: true, Files: false, Settings: {server: 'chat.example'}})) // the page did not show it yet
  expect(await o.call<Shown>('GET', PATH)).toMatchObject({State: 'failed', Detail: '要先看过风险并勾选同意', risk: '新的风险'})
})

test('a QR code that is too long does not break the page', async () => {
  const o = await office()
  put(join(o.r.home, 'connectors/demo'), 'main.ts', PROGRAM.replace("'https://example.com/x'", "'x'.repeat(5000)").replace('await c.message(', 'await c.sleep(1e9)\n  await c.message('))
  await o.call('POST', PATH, given({Settings: {server: 'chat.example'}}))
  await eventually('it shows', async () => (await o.call<Shown>('GET', PATH)).Show !== null)
  expect((await o.call<Shown>('GET', PATH)).Show).toMatchObject({Kind: 'text', Value: '二维码的内容太长，画不出来'})
})
