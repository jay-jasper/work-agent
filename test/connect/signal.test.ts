import {expect, setDefaultTimeout, test} from 'bun:test'
import {readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tempDir} from '../flow/git.ts'
import {brief, run} from './bench.ts'

setDefaultTimeout(60_000)

const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000
const at = (n: number) => new Date(start + n * 60_000).toISOString()
const [ME, CHEN, LI] = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000003']

/** Answers as signal-cli jsonRpc does. The files beside it say what has happened. */
const PROGRAM = `
import {appendFileSync, existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
const at = name => import.meta.dir + '/' + name
const say = o => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...o}) + '\\n')
const tell = name => {
  if (!existsSync(at(name))) return
  for (const envelope of JSON.parse(readFileSync(at(name), 'utf8'))) {
    say({method: 'receive', params: {subscription: 0, result: {envelope, account: '+15550000001'}}})
  }
  rmSync(at(name)) // the server sends nothing twice
}
appendFileSync(at('log'), JSON.stringify(process.argv.slice(2)) + '\\n')
const me = {number: '+15550000001', aci: '${ME}'}
let rest = ''
process.stdin.on('data', async d => {
  const all = (rest + d).split('\\n')
  rest = all.pop()
  for (const {id, method, params} of all.map(l => JSON.parse(l))) {
    appendFileSync(at('log'), JSON.stringify({method, params}) + '\\n')
    if (method === 'listAccounts') say({id, result: existsSync(at('linked')) ? [me] : []})
    if (method === 'startLink') say({id, result: {deviceLinkUri: 'sgnl://linkdevice?uuid=' + Math.random() + '&pub_key=k'}})
    if (method === 'finishLink') {
      if (existsSync(at('slow'))) { rmSync(at('slow')); say({id, error: {code: -1, message: 'Link request timed out, please try again.'}}); continue }
      writeFileSync(at('linked'), '')
      say({id, result: me})
    }
    if (method === 'listContacts') {
      say({id, result: [{number: null, uuid: params.recipient[0], name: '', profile: {givenName: '李', familyName: null}}]})
    }
    if (method === 'send') {
      if (params.recipient?.[0] === '+15550000009') say({id, error: {code: -1, message: 'Failed to send message due to rate limiting'}})
      else say({id, result: {timestamp: 1234, results: [{type: params.groupId === 'No==' ? 'IDENTITY_FAILURE' : 'SUCCESS'}]}})
    }
    if (method === 'subscribeReceive') { say({id, result: 0}); tell('queue') }
  }
})
process.stdin.on('end', () => { tell('late'); process.exit(0) })
`

function signal(queue: object[], o: {linked?: boolean} = {}) {
  const dir = tempDir()
  const path = join(dir, 'signal-cli')
  writeFileSync(path, `#!${process.execPath}\n${PROGRAM}`, {mode: 0o755})
  writeFileSync(join(dir, 'queue'), JSON.stringify(queue))
  if (o.linked !== false) writeFileSync(join(dir, 'linked'), '')
  const log = () => readFileSync(join(dir, 'log'), 'utf8')
  return {dir, log, given: {settings: {path}, data: tempDir()}}
}

const from = (id: string, name: string, n: number, data: object) => ({
  source: id, sourceNumber: null, sourceUuid: id, sourceName: name, sourceDevice: 1, timestamp: start + n * 60_000,
  dataMessage: {timestamp: start + n * 60_000, message: null, expiresInSeconds: 0, ...data},
})
const group = {groupInfo: {groupId: 'Zz==', groupName: '项目', revision: 3, type: 'DELIVER'}}
const queue = [
  from(CHEN, 'Chen', 1, {message: '在吗'}),
  from(CHEN, 'Chen', 2, {message: '\ufffc 和 \ufffc 看下', ...group, mentions: [
    {name: '', number: null, uuid: ME, start: 0, length: 1}, {name: '', number: null, uuid: LI, start: 4, length: 1},
  ]}),
  from(LI, '李', 3, {message: '好', ...group}),
  from(LI, '李', 4, {groupInfo: {...group.groupInfo, type: 'UPDATE'}}),
  from(LI, '李', 5, {reaction: {emoji: '👍', targetSentTimestamp: start}, ...group}),
  from(CHEN, 'Chen', 6, {attachments: [{contentType: 'image/png', filename: 'a.png', id: 'x', size: 9}]}),
  from(CHEN, 'Chen', 7, {attachments: [{contentType: 'audio/aac', filename: null, id: 'y', size: 8, isVoiceNote: true}]}),
  {...from(ME, 'Me', 8, {}), dataMessage: undefined, syncMessage: {sentMessage: {
    destinationNumber: null, destinationUuid: LI, timestamp: start + 8 * 60_000, message: '周五见',
  }}},
  {...from(CHEN, 'Chen', 9, {}), dataMessage: undefined, typingMessage: {action: 'STARTED'}},
  from(CHEN, 'Chen', 10, {sticker: {packId: 'p', stickerId: 1}}),
]

test('Signal is linked with a QR code and then read', async () => {
  const {dir, log, given} = signal(queue, {linked: false})
  writeFileSync(join(dir, 'slow'), '')
  const r = run('signal', given)
  const direct = {chat: `${CHEN} Chen`, from: `${CHEN} Chen`, me: true}
  expect((await r.got(7)).map(brief)).toEqual([
    {...direct, id: `${start + 60_000}-${CHEN}`, text: '在吗', at: at(1)},
    {chat: 'Zz== 项目', from: `${CHEN} Chen`, id: `${start + 120_000}-${CHEN}`, text: '@我 和 @李 看下', at: at(2), me: true},
    {chat: 'Zz== 项目', from: `${LI} 李`, id: `${start + 180_000}-${LI}`, text: '好', at: at(3)},
    {...direct, id: `${start + 360_000}-${CHEN}`, text: '[图片] a.png', at: at(6), file: 'photo a.png 9'},
    {...direct, id: `${start + 420_000}-${CHEN}`, text: '[语音]', at: at(7), file: 'audio  8'},
    {chat: `${LI} 李`, from: `${ME} 我`, id: `${start + 480_000}-${ME}`, text: '周五见', at: at(8), self: true},
    {...direct, id: `${start + 600_000}-${CHEN}`, text: '[表情]', at: at(10), file: 'sticker  0'},
  ])
  await r.on()
  const codes = r.shown.filter(s => s.kind === 'qr').map(s => s.value)
  expect(codes.length).toBe(2) // the first one was not scanned in time
  expect(codes[0]).toStartWith('sgnl://linkdevice?')
  expect(r.shown.at(-1)!.kind).toBe('')
  expect(JSON.parse(log().split('\n')[0]!)).toEqual([
    '--config', join(given.data, 'signal-cli'), 'jsonRpc', '--receive-mode', 'manual', '--ignore-attachments', '--ignore-stories',
      '--ignore-avatars', '--ignore-stickers',
  ])
  expect(log()).not.toMatch(/"method":"send/)
  const file = join(given.data, 'waiting.jsonl')
  await r.until('nothing is kept', () => statSync(file).size === 0)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  rmSync(join(dir, 'linked'))
  await r.until('it sees that the phone has unlinked it', () => r.states.some(s => s.startsWith('failed 手机上取消了')))
})

test('Signal keeps what was not stored, also what arrives while it stops', async () => {
  const {dir, given} = signal(queue.slice(0, 3))
  writeFileSync(join(dir, 'late'), JSON.stringify([from(LI, '李', 20, {message: '最后一条'})]))
  const r = run('signal', given)
  r.refuse = m => (m.text === '好' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(await r.stop()).toBe(0)
  const next = run('signal', given)
  expect((await next.got(4)).map(m => m.text)).toEqual(['在吗', '@我 和 @李 看下', '好', '最后一条'])
  await next.until('nothing is kept', () => readFileSync(join(given.data, 'waiting.jsonl'), 'utf8') === '')
})

test('Signal without signal-cli tells how to get it', async () => {
  const r = run('signal', {settings: {path: join(tempDir(), 'none')}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed 运行不了') && s.includes('brew install signal-cli')))
})

test('Signal sends to people and groups, and goes on when it cannot', async () => {
  const {log, given} = signal([])
  const r = run('signal', given)
  await r.on()
  expect(await r.send({chat: CHEN, reply: `${start}-${CHEN}`, text: '好\n的'})).toBe(`1234-${ME}`)
  expect(await r.send({chat: 'Zz==', reply: `${start}-${LI}`, text: '行'})).toBe(`1234-${ME}`)
  const sent = log().split('\n').filter(l => l.includes('"method":"send"')).map(l => (JSON.parse(l) as {params: object}).params)
  expect(sent).toEqual([
    {account: '+15550000001', message: '好\n的', recipient: [CHEN], quoteTimestamp: start, quoteAuthor: CHEN},
    {account: '+15550000001', message: '行', groupId: 'Zz==', quoteTimestamp: start, quoteAuthor: LI},
  ])
  await expect(r.send({chat: '+15550000009', reply: `${start}-${LI}`, text: 'x'})).rejects.toThrow('rate limiting')
  await expect(r.send({chat: 'No==', reply: `${start}-${LI}`, text: 'x'})).rejects.toThrow('IDENTITY_FAILURE')
  expect(await r.send({chat: CHEN, reply: `${start}-${CHEN}`, text: 'y'})).toBe(`1234-${ME}`)
  expect(r.states.some(s => /^(?:failed|retrying)/.test(s))).toBe(false)
})
