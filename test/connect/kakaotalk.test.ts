import {expect, test} from 'bun:test'
import {brief, freePort, run} from './bench.ts'

const KEY = 'a1b2c3d4e5f6a7b8c9'
const payload = (utterance: string) => ({
  userRequest: {
    timezone: 'Asia/Seoul', params: {}, block: {id: 'b1', name: '폴백 블록'}, utterance, lang: 'ko',
    user: {id: 'user-key-1', type: 'botUserKey', properties: {plusfriendUserKey: 'p1', isFriend: true}},
  },
  contexts: [], bot: {id: 'bot1', name: 'bot'}, action: {name: 'skill', clientExtra: null, params: {}, id: 's1', detailParams: {}},
})

test('KakaoTalk asks for an answer and gets one that writes nothing', async () => {
  const port = await freePort()
  const r = run('kakaotalk', {settings: {port: String(port)}, secrets: {secret: KEY}})
  await r.on()
  const ask = (body: unknown, key = KEY) =>
    fetch(`http://127.0.0.1:${port}/skill`, {method: 'POST', body: JSON.stringify(body), headers: {'x-api-key': key}})
  const res = await ask(payload('안녕'))
  expect([res.status, await res.json()]).toEqual([200, {version: '2.0', data: {}}])
  const {at, id, ...m} = brief((await r.got(1))[0]!)
  expect(m).toEqual({chat: 'user-key-1 KakaoTalk 用户 user-k', from: 'user-key-1 KakaoTalk 用户 user-k', text: '안녕', me: true})
  expect((await ask(payload('x'), 'wrong')).status).toBe(401)
  expect((await ask({})).status).toBe(400)
  // Kakao asks once, so what could not be stored is tried again here.
  let full = true
  r.refuse = () => (full ? '磁盘满了' : '')
  expect((await ask(payload('둘'))).status).toBe(200)
  await r.until('it was refused', () => r.stderr.includes('磁盘满了'))
  full = false
  expect((await r.got(2))[1]!.text).toBe('둘')
  expect(r.messages[1]!.message_id).not.toBe(id)
  expect(await r.stop()).toBe(0)
})

test('KakaoTalk needs a key that nobody guesses', async () => {
  const r = run('kakaotalk', {settings: {port: String(await freePort())}, secrets: {secret: '1234'}})
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed')))
  expect(r.states).toEqual(['connecting', 'failed 密钥至少要 16 位'])
})
