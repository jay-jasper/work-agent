import {expect, test} from 'bun:test'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {contains} from './bench.ts'
import {put, readFile} from './git.ts'
import {newOffice} from './office.ts'
import {eventually, send, split} from './rig.ts'

const PROGRAM = `
import {appendFileSync} from 'node:fs'
import {connector} from 'work-agent/connector'
await connector(async c => {
  c.onSend(async m => {
    appendFileSync('sent', JSON.stringify(m) + '\\n')
    if (m.text === 'no') throw new Error('没有权限')
    return 'new-' + m.text
  })
  c.status('on')
  await c.message({id: '1', chat: {id: 'c', name: '群'}, sender: {id: 'u', name: '陈'}, text: '在吗', time: new Date(), mention: true, thread: 't',
    file: {kind: 'photo', name: 'a.png', get: async () => new TextEncoder().encode('\\x89PNG')}})
  await c.sleep(1e9)
})`

async function office(o: object = {}) {
  const made = await newOffice()
  put(join(made.r.home, 'connectors/demo'), 'main.ts', PROGRAM,
    'connector.json', JSON.stringify({name: 'demo', title: '演示', group: 'own', sends: 'user', files: true, fields: [], ...o}))
  return made
}

test('the user answers a message, and it is settled', async () => {
  const o = await office()
  await o.call('POST', '/ui/connectors/demo', {On: true, Agreed: false, Files: true, Settings: {}, Secrets: {}})
  await eventually('the message is there', () => o.own.findMessages({platform: 'demo'}).length === 1)
  await eventually('it is on', async () => 'demo' in (await o.call<{Answering: object}>('GET', '/ui/desk')).Answering)
  expect((await o.call<{Answering: object}>('GET', '/ui/desk')).Answering).toEqual({demo: {As: 'user', Draft: false}})
  const Keys = ['msg|demo|c|1']
  await o.call('POST', '/ui/replies', {Keys, Text: ' '}, 400)
  contains(JSON.stringify(await o.call('POST', '/ui/replies', {Keys, Text: 'no'}, 500)), '没有权限')
  expect(o.own.findMessages({platform: 'demo'})).toHaveLength(1)
  await o.call('POST', '/ui/replies', {Keys, Text: ' 在 '})
  await o.call('POST', '/ui/replies', {Keys, Text: '在'}, 400) // a second click
  const sent = readFile(o.r.home, 'connectors/demo/sent').trim().split('\n').map(l => JSON.parse(l) as object)
  expect(sent).toEqual([{chat: 'c', thread: 't', reply: '1', text: 'no'}, {chat: 'c', thread: 't', reply: '1', text: '在'}])
  expect(o.own.findMessages({platform: 'demo', message: 'new-在', limit: 1})[0]).toMatchObject({is_self: true, text: '在', chat_name: '群'})
  expect((await o.call<{Items: unknown[]}>('GET', '/ui/inbox')).Items).toEqual([])
  contains(JSON.stringify(await o.call('POST', '/ui/replies/draft', {Key: Keys[0], Wish: ''}, 400)), '没有让模型看')

  // Nobody without a session gets here.
  expect((await send('POST', `${split(o.link).base}/ui/replies`, JSON.stringify({Keys, Text: 'x'}))).code).toBe(401)
})

test('a file is taken over only if the user wants that', async () => {
  const o = await office()
  const on = (Files: boolean) => o.call('POST', '/ui/connectors/demo', {On: true, Agreed: false, Files, Settings: {}, Secrets: {}})
  await on(false)
  await eventually('the message is there', () => o.own.findMessages({platform: 'demo'}).length === 1)
  expect(o.own.findMessages({platform: 'demo'})[0]).toMatchObject({media_type: 'photo', media_name: 'a.png', media_path: '', media_state: ''})
  expect(existsSync(join(o.r.home, 'media'))).toBe(false)
})
