import {expect, test} from 'bun:test'
import {existsSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {Fault} from '../../src/errors.ts'
import {ask} from '../../src/flow/ask.ts'
import {newResult, type RunRequest} from '../../src/flow/engine.ts'
import {readFiles, saidIn, setVoiceCommand} from '../../src/flow/media.ts'
import {contains} from './bench.ts'
import {fakeEngine} from './fake.ts'
import {never, readFile, tempDir} from './git.ts'
import {ago, deskDaemon, say} from './office.ts'
import {captureLog} from './rig.ts'

const PNG = Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1')

/** A daemon with files in messages. file stores one, look has them read. */
function reader(says = () => newResult({text: '一张报错截图：NPE'})) {
  const reqs: (RunRequest & {had: string})[] = []
  const {d, k} = deskDaemon({claude: fakeEngine(req => {
    const name = /当前目录里的 (\S+) /.exec(req.prompt)![1]!
    reqs.push({...req, had: readFile(req.dir, name)})
    return says()
  }, 'claude')})
  const dir = tempDir()
  const file = (id: string, media_type: string, media_name: string, data: string | Uint8Array, at = ago(1)) => {
    writeFileSync(join(dir, id), data)
    say(k.store, id, '7', '张', '看下这个', at, {media_type, media_name, media_path: join(dir, id), media_state: 'wait'})
    return join(dir, id)
  }
  const look = async () => {
    readFiles(d, new Date())
    await d.work.wait()
  }
  const of = (id: string) => k.store.findMessages({platform: 'telegram', message: id, limit: 1})[0]!
  return {d, k, reqs, file, look, of}
}

test('a picture is read by the model, a text without it', async () => {
  const {d, reqs, file, look, of} = reader()
  file('1', 'photo', 'a.png', PNG)
  file('2', 'document', 'app.log', 'java.lang.NullPointerException\n')
  await look()
  expect(reqs).toHaveLength(1)
  expect(reqs[0]).toMatchObject({role: 'reader', model: 'haiku', had: PNG.toString()})
  expect(reqs[0]!.write).toBeFalsy()
  expect(existsSync(reqs[0]!.dir)).toBe(false)
  expect([of('1').media_text, of('2').media_text]).toEqual(['一张报错截图：NPE', 'java.lang.NullPointerException'])
  expect(saidIn(of('1'))).toBe('看下这个\n（图片里：一张报错截图：NPE）')
  const found = await ask(d, never, {Q: 'NullPointerException', Model: false})
  contains(JSON.stringify(found), 'NullPointerException')
  await look()
  expect(reqs).toHaveLength(1)
})

test('a voice message needs a command', async () => {
  captureLog()
  const {d, reqs, file, look, of} = reader()
  file('1', 'audio', 'a.ogg', 'OggS\0sound')
  await look()
  expect(of('1')).toMatchObject({media_state: 'failed', media_text: '还没设置把语音转成文字的命令'})
  expect(saidIn(of('1'))).toBe('看下这个')
  expect(() => setVoiceCommand(d, 'whisper')).toThrow('{file}')
  setVoiceCommand(d, '"/usr/bin/tail" -c 5 {file}')
  file('2', 'audio', 'b.ogg', 'OggS\0sound')
  await look()
  expect([of('2').media_state, of('2').media_text, reqs.length]).toEqual(['done', 'sound', 0])
})

test('what cannot be read says so, and a limit only puts it off', async () => {
  captureLog()
  const {d, reqs, file, look, of} = reader()
  file('1', 'document', 'a.zip', 'PK\x03\x04\0')
  await look()
  expect(of('1')).toMatchObject({media_state: 'failed', media_text: '这种文件读不了'})
  d.runner.budget.setLimits({DayUSD: 0, TaskUSD: 0, DayRuns: 1, TaskRuns: 0})
  d.store.addSpending(0, 'claude', 'ask', 0, true)
  file('2', 'photo', 'a.png', PNG)
  await look()
  expect([of('2').media_state, reqs.length]).toEqual(['wait', 0])
  d.runner.budget.setLimits({DayUSD: 0, TaskUSD: 0, DayRuns: 0, TaskRuns: 0})
  d.reading.again = new Date(0)
  await look()
  expect(of('2').media_state).toBe('done')
})

test('a file that always fails does not keep the others', async () => {
  captureLog()
  const {d, file, look, of} = reader(() => { throw new Fault('API Error 500', ['environment', 'passing']) })
  file('1', 'photo', 'a.png', PNG)
  for (let i = 0; i < 6; i++) {
    expect(of('1').media_state).toBe('wait')
    d.reading.again = new Date(0)
    await look()
  }
  expect(of('1').media_state).toBe('failed')
})

test('an old file goes, what it said stays', async () => {
  const {file, look, of} = reader()
  const path = file('1', 'document', 'a.txt', 'alt', ago(24 * 40))
  const fresh = file('2', 'document', 'b.txt', 'neu')
  await look()
  expect([existsSync(path), existsSync(fresh)]).toEqual([false, true])
  expect([of('1').media_path, of('1').media_state, of('2').media_text]).toEqual(['', 'failed', 'neu'])
})

test.if(process.platform === 'darwin')('a photo of an iPhone is turned into one that the model can open', async () => {
  const {reqs, file, look, of} = reader()
  const dir = tempDir()
  // One red pixel.
  writeFileSync(join(dir, 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'))
  Bun.spawnSync(['/usr/bin/sips', '-Z', '64', '-s', 'format', 'heic', 'a.png', '--out', 'a.heic'], {cwd: dir})
  file('1', 'photo', 'IMG_1.HEIC', new Uint8Array(await Bun.file(join(dir, 'a.heic')).arrayBuffer()))
  await look()
  expect([of('1').media_state, of('1').media_text]).toEqual(['done', '一张报错截图：NPE'])
  expect(reqs[0]!.had.slice(0, 2)).not.toBe('')
  contains(reqs[0]!.prompt, 'file.jpg')
})
