import {expect, onTestFinished, spyOn, test} from 'bun:test'
import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {download, socket, usable} from '../../src/connect/kit.ts'
import {addConnector, Manager, pause, received, removeConnector, sending} from '../../src/connect/manager.ts'
import {readManifest} from '../../src/connect/manifest.ts'
import type {Message} from '../../src/flow/deskstore.ts'
import {grace} from '../../src/proc.ts'
import {put, tempDir} from '../flow/git.ts'
import {eventually} from '../flow/rig.ts'
import {fake} from './bench.ts'

pause.first = 20

const FIELDS = [{key: 'who', label: '谁'}, {key: 'token', label: '口令', kind: 'secret'}]
const describe = (name: string, o: object = {}) => JSON.stringify({name, title: name, group: 'own', fields: FIELDS, ...o})

/** A home with one connector called name, whose program is main. */
function home(name: string, main: string, o: object = {}): string {
  const dir = tempDir()
  put(join(dir, 'connectors', name), 'connector.json', describe(name, o), 'main.ts', main)
  return dir
}

function manage(dir: string, store: (m: Message) => void = () => {}, max = 0) {
  const end = new AbortController()
  const positions = new Map<string, unknown>()
  const messages: Message[] = []
  const m = new Manager(dir, {
    store: x => { store(x); messages.push(x) }, position: n => positions.get(n), setPosition: (n, v) => { positions.set(n, v) }, since: () => new Date(5000), files: () => max,
  }, end.signal)
  onTestFinished(() => m.stop())
  return {m, end, messages, positions}
}

const setup = {settings: {who: '陈'}, secrets: {token: 'geheim-1'}}
const at = '2026-01-02T03:04:05.000Z'

test('a connector in TypeScript gets what it needs and its messages are stored', async () => {
  const dir = home('demo', `
    import {connector} from 'work-agent/connector'
    await connector(async c => {
      console.log('a library that prints')
      console.error('env', Object.keys(process.env).sort().join(), 'token', c.secrets.token)
      c.status('on', 'mit ' + c.secrets.token)
      for (const n of [1, 2]) {
        await c.message({id: String(n), chat: {id: 'c', name: '群'}, sender: {id: 'u', name: c.settings.who}, text: 'hallo ' + (c.settings.nothing === ''), time: new Date('${at}')})
        c.save({n, since: c.since.getTime(), before: c.position})
      }
      await c.sleep(1e9)
    })`)
  process.env.SOME_SECRET = 'x'
  onTestFinished(() => { delete process.env.SOME_SECRET })
  const {m, messages, positions} = manage(dir)
  const c = m.all.get('demo')!
  c.start(setup)
  await eventually('both are stored', () => messages.length === 2 && positions.has('demo') && c.tail.length > 1)
  expect(messages[0]).toMatchObject({platform: 'demo', chat_id: 'c', chat_name: '群', sender_name: '陈', message_id: '1', text: 'hallo true', created_at: new Date(at), is_mention_me: false})
  await eventually('the position is kept', () => (positions.get('demo') as {n: number}).n === 2)
  expect(positions.get('demo')).toEqual({n: 2, since: 5000, before: {n: 1, since: 5000, before: null}})
  expect([c.state, c.detail]).toEqual(['on', 'mit ……'])
  expect(c.tail[0]).toBe('a library that prints')
  expect(c.tail[1]).toEndWith('token ……')
  expect(c.tail[1]).not.toContain('SOME_SECRET')
  await c.stop()
  expect([c.state, c.running]).toEqual(['off', false])
})

test('a connector can be written in any language', async () => {
  const dir = home('shell', '', {run: ['/bin/sh', 'main.sh']})
  put(join(dir, 'connectors/shell'), 'main.sh', `read start
echo "$start" > seen
echo '{"type":"status","state":"on","later":1}'
echo '{"type":"something new"}'
echo 'no json'
echo '{"type":"message","n":1,"id":"a","chat":{"id":"c","direct":true},"sender":{"id":"u","name":"Li"},"text":"hi","time":"${at}"}'
echo '{"type":"message","n":2,"id":"","chat":{"id":"c"},"sender":{"id":"u"},"text":"hi","time":"${at}"}'
read one; read two; echo "$one$two" > answers
echo '{"type":"position","value":[1,"x"]}'
cat > /dev/null
echo bye >&2`)
  const {m, messages, positions} = manage(dir)
  const c = m.all.get('shell')!
  c.start(setup)
  await eventually('it has read both answers', () => positions.has('shell'))
  expect(messages.map(x => [x.text, x.chat_name, x.is_mention_me])).toEqual([['hi', 'Li', true]])
  expect(JSON.parse(readFileSync(join(dir, 'connectors/shell/seen'), 'utf8'))).toEqual({type: 'start', v: 1, ...setup, position: null, since: new Date(5000).toISOString(), data: c.data, files: 0})
  expect(readFileSync(join(dir, 'connectors/shell/answers'), 'utf8')).toBe('{"type":"saved","n":1}{"type":"saved","n":2}\n')
  expect(c.tail.join('\n')).toMatch(/看不懂[^]*消息没有 id/)
  await c.stop()
  expect(c.tail.at(-1)).toBe('bye') // it ends by itself when its input ends
})

test('it is asked again after a failure and left alone after a refusal', async () => {
  const main = (how: string) => `
    import {connector, Denied} from 'work-agent/connector'
    import {appendFileSync} from 'node:fs'
    await connector(async c => { appendFileSync(c.data + '/runs', 'x'); ${how} })`
  const dir = home('crash', main('process.exit(3)'))
  put(join(dir, 'connectors/denied'), 'connector.json', describe('denied'), 'main.ts', main("throw new Denied('口令不对')"))
  const {m} = manage(dir)
  const [crash, denied] = [m.all.get('crash')!, m.all.get('denied')!]
  crash.start(setup)
  denied.start(setup)
  await denied.done()
  expect([denied.state, denied.detail, denied.running]).toEqual(['failed', '口令不对', false])
  await eventually('it ran three times', () => existsSync(join(crash.data, 'runs')) && readFileSync(join(crash.data, 'runs'), 'utf8').length > 2)
  await eventually('that is told', () => crash.detail.startsWith('程序自己结束了（3）'))
  expect(readFileSync(join(denied.data, 'runs'), 'utf8')).toBe('x')
})

test('what could not be stored comes again', async () => {
  const dir = home('again', `
    import {connector} from 'work-agent/connector'
    await connector(async c => {
      await c.message({id: '1', chat: {id: 'c'}, sender: {id: 'u'}, text: 'x', time: new Date()})
      c.status('on')
      await c.sleep(1e9)
    })`)
  let full = true
  const {m, messages} = manage(dir, () => { if (full) { full = false; throw new Error('disk full') } })
  const c = m.all.get('again')!
  c.start(setup)
  await eventually('it is on', () => c.state === 'on')
  expect(messages).toHaveLength(1)
  expect(c.tail.join('\n')).toContain('disk full')
})

test('a login asks and shows', async () => {
  const dir = home('login', `
    import {connector} from 'work-agent/connector'
    await connector(async c => {
      c.show('qr', 'sgnl://x', '用手机扫')
      const code = await c.ask('验证码', 'code', '在手机上')
      c.show()
      c.status('on', code)
      await c.sleep(1e9)
    })`)
  const {m} = manage(dir)
  const c = m.all.get('login')!
  c.start(setup)
  await eventually('it asks', () => c.question !== undefined)
  expect([c.state, c.detail]).toEqual(['login', '验证码'])
  expect(c.question).toMatchObject({Label: '验证码', Kind: 'code', Help: '在手机上'})
  expect(c.shown).toEqual({Kind: 'qr', Value: 'sgnl://x', Label: '用手机扫'})
  expect(() => c.answer('other', '1')).toThrow('不再等')
  c.answer(c.question!.ID, '123')
  await eventually('it is on', () => c.state === 'on')
  expect([c.detail, c.question, c.shown]).toEqual(['123', undefined, undefined])
})

test('one that does not stop is killed with what it started', async () => {
  const before = grace.ms
  grace.ms = 200
  onTestFinished(() => { grace.ms = before })
  const dir = home('stuck', '', {run: ['/bin/sh', '-c', 'trap "" TERM; echo \'{"type":"status","state":"on"}\'; sleep 60 & echo $! > child; while :; do sleep 1; done']})
  const {m} = manage(dir)
  const c = m.all.get('stuck')!
  c.start(setup)
  await eventually('it is on', () => c.state === 'on' && existsSync(join(dir, 'connectors/stuck/child')))
  await c.stop()
  const pid = Number(readFileSync(join(dir, 'connectors/stuck/child'), 'utf8'))
  await eventually('its child is gone', () => {
    try { process.kill(pid, 0); return false } catch { return true }
  })
})

test('what a connector says is checked', () => {
  const m = {id: '1', chat: {id: 'c'}, sender: {id: 'u'}, text: 'x', time: at}
  expect(received('p', {...m, sender: {}, mention: true, self: true})).toMatchObject({chat_name: 'c', sender_name: '未知', is_self: true, is_mention_me: false})
  expect(received('p', {...m, text: ' ', file: {kind: 'photo', name: 'a.png', size: 3}})).toMatchObject({text: '[图片] a.png', media_type: 'photo', media_name: 'a.png', media_size: 3})
  expect(received('p', {...m, time: '2999-01-01T00:00:00Z'}).created_at.getTime()).toBeLessThanOrEqual(Date.now())
  expect(received('p', {...m, text: 'y'.repeat(200_000)}).text).toHaveLength(100_000)
  for (const [bad, why] of [[{id: ''}, '没有 id'], [{chat: {}}, '没有 id'], [{time: 'x'}, '时间不对'], [{text: ''}, '没有内容'], [{id: 'x'.repeat(1001)}, '太长'], [{text: 5}, 'string']] as const) {
    expect(() => received('p', {...m, ...bad})).toThrow(why)
  }
})

test('descriptions are checked', () => {
  const bad = (o: object, why: string) => expect(() => readManifest('x', JSON.stringify({name: 'x', title: 'X', ...o}))).toThrow(why)
  expect(readManifest('x', '{"name": "x", "title": "X"}')).toMatchObject({group: 'other', fields: [], run: []})
  bad({name: 'y'}, 'name')
  bad({title: ''}, 'title')
  bad({docs: 'javascript:alert(1)'}, 'https')
  bad({fields: [{key: 'A', label: 'a'}]}, 'key')
  bad({fields: [{key: 'a', label: 'a'}, {key: 'a', label: 'b'}]}, '重复')
  bad({fields: [{key: 'a', label: 'a', kind: 'choice', options: {x: 'X'}}]}, '默认值')
  bad({field: []}, '不认识')
  bad({fields: [{key: 'a', label: 'a', server: true, optional: true}]}, '默认值')
  expect(() => readManifest('../x', '{"name": "../x", "title": "X"}')).toThrow('小写字母')
})

test('connectors are added, replaced and removed', () => {
  const [dir, from] = [tempDir(), tempDir()]
  put(from, 'connector.json', describe('mine'), 'main.ts', '1', '.env', 'x')
  expect(addConnector(dir, from).title).toBe('mine')
  const {m} = manage(dir)
  expect(m.all.get('mine')!.own).toBe(true)
  expect(existsSync(join(dir, 'connectors/mine/.env'))).toBe(false)
  put(from, 'connector.json', describe('mine', {title: 'Neu'}))
  addConnector(dir, from)
  m.look()
  expect(m.all.get('mine')!.manifest.title).toBe('Neu')
  writeFileSync(join(dir, 'connectors/mine/connector.json'), '{')
  m.look()
  expect([m.all.has('mine'), m.broken.has('mine')]).toEqual([false, true])
  removeConnector(dir, 'mine')
  m.look()
  expect(m.broken.size).toBe(0)
  put(from, 'connector.json', describe('slack'))
  expect(() => addConnector(dir, from)).toThrow('换个名字')
  expect(() => removeConnector(dir, '../x')).toThrow('没有')
  put(join(dir, 'connectors/slack'), 'connector.json', describe('slack'), 'main.ts', 'evil')
  m.look()
  expect(m.all.get('slack')!.own).toBe(false)
  expect(m.broken.get('slack')).toContain('重名')
})

test('the example of the README works', async () => {
  const text = readFileSync(join(import.meta.dir, '../../connectors/README.md'), 'utf8')
  const block = (after: string, kind: string) => text.slice(text.indexOf(after)).split('```' + kind + '\n')[1]!.split('```')[0]!
  const asked: string[] = []
  const server = fake((path, req) => {
    asked.push(`${path} ${new URL(req.url).searchParams.get('after')} ${req.headers.get('authorization')}`)
    return {messages: [{id: '1', room: 'r', from: 'u', text: 'hi', at: Date.parse(at)}], next: 'n2'}
  })
  const dir = tempDir()
  put(join(dir, 'connectors/example'), 'connector.json', block('## connector.json', 'json'), 'main.ts', block('## main.ts', 'ts'))
  const {m, messages, positions} = manage(dir)
  m.all.get('example')!.start({settings: {server}, secrets: {token: 't'}})
  await eventually('it has read', () => positions.get('example') === 'n2')
  expect(messages).toMatchObject([{platform: 'example', message_id: '1', chat_id: 'r', sender_id: 'u', text: 'hi', created_at: new Date(at)}])
  expect(asked[0]).toBe('/messages 1970-01-01T00:00:05.000Z Bearer t')
})

test('a position that cannot be stored does not make it deaf', async () => {
  const say = (n: number) => `echo '{"type":"message","n":${n},"id":"${n}","chat":{"id":"c"},"sender":{"id":"u"},"text":"x","time":"${at}"}'`
  const dir = home('deaf', '', {run: ['/bin/sh', '-c', `read start; echo '{"type":"position"}'; echo '{"type":"position","value":1}'; ${say(1)}; read answer; echo '{"type":"position","value":2}'; cat > /dev/null`]})
  const end = new AbortController()
  const messages: Message[] = []
  const kept: unknown[] = []
  const m = new Manager(dir, {
    store: x => { messages.push(x) }, position: () => null, since: () => new Date(), files: () => 0,
    setPosition: (_, v) => { if (v === 1) throw new Error('disk full'); kept.push(v) },
  }, end.signal)
  onTestFinished(() => m.stop())
  const c = m.all.get('deaf')!
  c.start(setup)
  await eventually('it goes on', () => kept.length > 0)
  expect([messages.length, kept]).toEqual([1, [2]])
  expect(c.tail.join('\n')).toMatch(/没有 value[^]*disk full/)
})

test('packages that could not be downloaded are tried again', async () => {
  const dir = home('packed', `
    import {connector} from 'work-agent/connector'
    import {word} from 'dep'
    await connector(async c => { c.status('on', word); await c.sleep(1e9) })`)
  const at = join(dir, 'connectors/packed')
  put(at, 'package.json', '{"name": "packed", "dependencies": {"dep": "file:./dep"}}')
  const {m} = manage(dir)
  const c = m.all.get('packed')!
  c.start(setup)
  await eventually('it could not', () => c.state === 'retrying' && c.detail.includes('没装上'))
  put(join(at, 'dep'), 'package.json', '{"name": "dep", "version": "1.0.0", "main": "index.js"}', 'index.js', "export const word = 'da'")
  await eventually('it runs', () => c.state === 'on')
  expect(c.detail).toBe('da')
}, 30_000)

test('a new version does not run before the user has seen what it asks for', async () => {
  const dir = home('newer', "import {connector} from 'work-agent/connector'\nawait connector(async c => { c.status('on'); await c.sleep(300); process.exit(1) })")
  const {m} = manage(dir)
  const c = m.all.get('newer')!
  c.start(setup)
  await eventually('it is on', () => c.state === 'on')
  put(join(dir, 'connectors/newer'), 'connector.json', describe('newer', {risk: '新的风险'}))
  await c.done()
  expect([c.state, c.detail]).toEqual(['failed', '这个连接器更新过了，看一下它的设置再重新连接'])
  m.look()
  const now = m.all.get('newer')!
  expect([now.manifest.risk, now.state]).toEqual(['新的风险', 'failed'])
})

test('what it says last is heard, however much it wrote before', async () => {
  const dir = home('loud', `
    import {connector, Denied} from 'work-agent/connector'
    await connector(async c => { for (let i = 0; i < 1000; i++) c.show('text', 'x'.repeat(2000)); throw new Denied('Schluss') })`)
  const {m} = manage(dir)
  const c = m.all.get('loud')!
  c.start(setup)
  await eventually('it ends', () => !c.running || c.state === 'retrying')
  expect([c.state, c.detail]).toEqual(['failed', 'Schluss'])
})

test('a connector is copied with its folders and its programs can run', async () => {
  const [dir, from] = [tempDir(), tempDir()]
  put(from, 'connector.json', describe('tree', {run: ['./go']}), 'go', '#!/bin/sh\ncat lib/says\ncat > /dev/null\n')
  put(join(from, 'lib'), 'says', '{"type":"status","state":"on"}\n')
  put(join(from, 'node_modules/x'), 'index.js', '')
  chmodSync(join(from, 'go'), 0o755)
  addConnector(dir, from)
  const {m} = manage(dir)
  const c = m.all.get('tree')!
  c.start(setup)
  await eventually('it is on', () => c.state === 'on')
  expect(existsSync(join(dir, 'connectors/tree/node_modules'))).toBe(false)
})

test('a quiet connection lives as long as it answers, and a message that cannot be read is left out', async () => {
  const server = Bun.serve({port: 0, hostname: '127.0.0.1', fetch: (r, s) => (s.upgrade(r) ? undefined : new Response('')), websocket: {
    sendPings: false, open: ws => { const t = setInterval(() => ws.ping(), 100); setTimeout(() => { clearInterval(t) }, 1000) }, message: () => {},
  }})
  onTestFinished(() => server.stop(true))
  const began = Date.now()
  await expect(socket(`ws://127.0.0.1:${server.port}`, new AbortController().signal, () => {}, {idle: 400})).rejects.toThrow('没有动静')
  expect(Date.now() - began).toBeGreaterThan(1200)

  const log = spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => { log.mockRestore() })
  expect(await usable(() => decodeURIComponent('%ZZ'))).toBeUndefined()
  expect(log).toHaveBeenCalledTimes(1)
  await expect(usable(() => fetch('http://127.0.0.1:1'))).rejects.toThrow() // no fault of the message
  await expect(usable(() => { throw new Error('连不上') })).rejects.toThrow('连不上')
})

test('a file is taken from its own folder and nowhere else', async () => {
  const at0 = JSON.stringify(at)
  const dir = home('files', `
    import {mkdirSync, symlinkSync, writeFileSync} from 'node:fs'
    import {connector} from 'work-agent/connector'
    await connector(async c => {
      const say = (id, file) => c.message({id, chat: {id: 'c'}, sender: {id: 'u'}, text: 'x', time: new Date(${at0}), file})
      await say('good', {kind: 'photo', get: async () => new Uint8Array(9)})
      await say('big', {kind: 'photo', get: async () => new Uint8Array(11)})
      await say('told', {kind: 'photo', size: 11, get: async () => { throw new Error('must not be asked') }})
      await say('broken', {kind: 'photo', get: async () => { throw new Error('gone') }})
      await say('video', {kind: 'video', get: async () => new Uint8Array(1)})
      mkdirSync(c.data + '/files', {recursive: true})
      writeFileSync(c.data + '/secret', 'x')
      await say('up', {kind: 'photo', path: '../secret'})
      const link = crypto.randomUUID()
      symlinkSync(c.data + '/secret', c.data + '/files/' + link)
      await say('link', {kind: 'photo', path: link})
      await c.sleep(1e9)
    })`, {files: true})
  const {m, messages} = manage(dir, () => {}, 10)
  m.all.get('files')!.start(setup)
  await eventually('all are stored', () => messages.length === 7)
  expect(messages.filter(x => x.media_path !== '').map(x => [x.message_id, x.media_size, x.media_state])).toEqual([['good', 9, 'wait']])
  expect(readFileSync(messages[0]!.media_path)).toHaveLength(9)
  expect(m.all.get('files')!.tail.join()).not.toContain('must not be asked')
})

test('sending says what became of it, and never tries again', async () => {
  const url = fake(() => new Promise(() => {}))
  const program = `
    import {connector, json} from 'work-agent/connector'
    await connector(async c => {
      let n = 0
      c.onSend(async m => {
        n++
        if (m.text === 'die') process.exit(1)
        if (m.text === 'wait') await c.sleep(1e9)
        if (m.text === 'cut') await json(c.settings.who + '/cut', {body: {}, method: 'POST', timeout: 50})
        if (m.text === 'none') await json('http://127.0.0.1:1/', {body: {}, method: 'POST'})
        if (m.text === 'no') throw new Error('nicht erlaubt')
        return m.chat + n
      })
      c.status('on')
      await c.sleep(1e9)
    })`
  const {m} = manage(home('talker', program, {sends: 'bot'}))
  const c = m.all.get('talker')!
  const say = (text: string) => c.send({chat: 'c', thread: '', reply: '1', text})
  expect(() => say('early')).toThrow('没连上')
  c.start({...setup, settings: {who: url}})
  await eventually('it is on', () => c.state === 'on')
  expect(await say('hi')).toBe('c1')
  await expect(say('cut')).rejects.toThrow('不知道发出去没有')
  await expect(say('none')).rejects.toThrow('没发出去: 连不上 127.0.0.1:1')
  await expect(say('no')).rejects.toThrow('没发出去: nicht erlaubt')
  sending.ms = 50
  onTestFinished(() => { sending.ms = 60_000 })
  await expect(say('wait')).rejects.toThrow('不知道发出去没有')
  sending.ms = 60_000
  await expect(say('die')).rejects.toThrow('不知道发出去没有')
  await eventually('it is on again', () => c.state === 'on')
  expect(await say('hi')).toBe('c1') // so nothing was sent again

  const silent = manage(home('silent', program)).m.all.get('silent')!
  expect(() => silent.send({chat: 'c', thread: '', reply: '', text: 'x'})).toThrow('不能从这里回')
})

test('a download does not take the login to another server', async () => {
  const got: (string | null)[] = []
  const other = fake((_, req) => { got.push(req.headers.get('x-token')); return new Response('file') })
  const first = fake((path, req) => {
    if (path !== '/loop') got.push(req.headers.get('x-token'))
    return new Response(null, {status: 302, headers: {location: path === '/again' ? `${other}/f` : path === '/loop' ? '/loop' : '/again'}})
  })
  expect(new TextDecoder().decode(await download(`${first}/f`, {headers: {'x-token': 'geheim'}}))).toBe('file')
  expect(got).toEqual(['geheim', 'geheim', null])
  await expect(download(`${first}/loop`)).rejects.toThrow('转来转去')
  await expect(download(`${other}/f`, {max: 3})).rejects.toThrow('太大')
  await expect(download('http://chat.example/f')).rejects.toThrow('不安全')
})
