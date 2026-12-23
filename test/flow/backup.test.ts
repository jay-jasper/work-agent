import {Database} from 'bun:sqlite'
import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {
  chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import {dirname, join} from 'node:path'
import {text} from '../../src/errors.ts'
import {tryLock} from '../../src/flock.ts'
import {backup, disk, restore} from '../../src/flow/backup.ts'
import {lockPath} from '../../src/flow/daemon.ts'
import {DeskStore, newTodo} from '../../src/flow/deskstore.ts'
import {hashOf, Store} from '../../src/flow/store.ts'
import {environ} from '../../src/proc.ts'
import {ZipReader, ZipWriter} from '../../src/zip.ts'
import {messageOf, refusal} from './bench.ts'
import {never, put, readFile, tempDir} from './git.ts'
import {newRig} from './rig.ts'

setDefaultTimeout(60_000)

/**
 * A backup that the version in Go wrote, of two small databases, settings and two files. Its zip has data descriptors.
 */
const BY_GO = `
  UEsDBBQACAAIAGN4ll0AAAAAAAAAAAAAAAANAAkAbWFuaWZlc3QuanNvblVUBQAB6lgqa6pW8s7MS1GyUirPL8rWTUxPzStRSEpMzi4tUNJRcixRslIyMjAy0zU00jUyCjE0tTIwtjIw0zOyND
  E1NtI2MLEyMFCqBQQAAP//UEsHCEkQ7gpKAAAARAAAAFBLAwQUAAgACABjeJZdAAAAAAAAAAAAAAAABwAJAGZsb3cuZGJVVAUAAepYKmsKDvTJLElVSMsvyk0sUTBmYGJgZGRwUFBgYGBgZGBg
  YGZAACYGBgYWJD4jA2HAyKA3cyMv4w8GJsZYBsZYxsOENAwrkMLILq6oyNgoXJKYlJOalpNfHl9QlJpWjGAxOQe5Ooa4KoQ4Ovm4KiDEFTSyUysVQlwjQhQCgjx9HYMiFbxdI3UUyhJzSlMh4n
  7+IQp+oT4+msZMbOLuiowMmXkpqRXFhTmZJanxiaUl+WB+PMLMeEMEGxSvHCAn8oIiifEzA+NnQp4ZBcMEcDMy80tXKCVVKqTnK3GB4/83A+NvQtpGwTADLMz8nBWAAAAA//9QSwcIQruecfAA
  AAAABgAAUEsDBBQACAAIAGN4ll0AAAAAAAAAAAAAAAANAAkAd29ya19hZ2VudC5kYlVUBQAB6lgqawoO9MksSVVIyy/KTSxRMGZgYmBkZHBQUGBgYGBkYGBgZkAAJgYGBhYkPiMDYcDIoDdzIy
  /jDwYmhrsMDHcZzxLSQFXQmMvILi4uzthsWZKYlJOal1+SWgwmmJyDXB1DXBVCHJ18XBXAQgoamSkKIa4RIQoBQZ6+jkGRCt6ukToKJZklOakQcT//EAW/UB8fHYXk/LyS1LwSDOHEktT0/KJK
  VHEFF1c3x1CfEAX14uSixJLkjILEFHUdhZLE9GJcCqNj1XUUkotSE0tSU+ITMewpLUjBKqOpycQmbivOyJCZl5JaUVyYk1mSGp9YWpIP5seDvRlvCKZA8coBCiJeUCQxLmdgXE4oMEfBAIJwRg
  5BdVVFQVPTPMOn/ROfd3YoPNvR+rR36tPWjqcTOp629T7rW4FIX9GxRgZGZrqGRroGhiEGBlZgFIVNjAsc/78YGH8RcsIoGF6AlVmQM88QEAAA//9QSwcIFzSQZ2MBAAAABgAAUEsDBBQACAAI
  AGN4ll0AAAAAAAAAAAAAAAANAAkAc2V0dGluZ3MuanNvblVUBQAB6lgqa6pWCi/KLEktKlayMqkFBAAA//9QSwcIR1nvShMAAAANAAAAUEsDBBQACAAIAGN4ll0AAAAAAAAAAAAAAAANAAkAZm
  lsZXMvMy8xLnBuZ1VUBQAB6lgqayrISwcEAAD//1BLBwiQAxiDCQAAAAMAAABQSwMEFAAIAAgAY3iWXQAAAAAAAAAAAAAAAA0ACQBmaWxlcy8zLzIudHh0VVQFAAHqWCprAQAA//9QSwcIAAAA
  AAUAAAAAAAAAUEsDBBQACAgIAGN4ll0AAAAAAAAAAAAAAAARAAkA5Y+v6K+7L+W+heWKni5jc3ZVVAUAAepYKmsATACz/++7v+e8luWPtyzmoIfpopgs6K+05piOLOmhueebrizkvJjlhYjnuq
  cs54q25oCBLOaIquatoizph43lpI0s5Yib5bu6LOabtOaWsAoBAAD//1BLBwhs9BTeVgAAAEwAAABQSwMEFAAICAgAY3iWXQAAAAAAAAAAAAAAACIACQDlj6/or7sv56yU6K6wLzAwMSDlj5Hn
  iYgg5riF5Y2VLm1kVVQFAAHqWCprUlZ42j/xeWeHwrMdrU97p3JxPW3teDqh42lb77O+FVyAAAAA//9QSwcI1J9MvSYAAAAeAAAAUEsBAhQAFAAIAAgAY3iWXUkQ7gpKAAAARAAAAA0ACQAAAA
  AAAAAAAAAAAAAAAG1hbmlmZXN0Lmpzb25VVAUAAepYKmtQSwECFAAUAAgACABjeJZdQruecfAAAAAABgAABwAJAAAAAAAAAAAAAACOAAAAZmxvdy5kYlVUBQAB6lgqa1BLAQIUABQACAAIAGN4
  ll0XNJBnYwEAAAAGAAANAAkAAAAAAAAAAAAAALwBAAB3b3JrX2FnZW50LmRiVVQFAAHqWCprUEsBAhQAFAAIAAgAY3iWXUdZ70oTAAAADQAAAA0ACQAAAAAAAAAAAAAAYwMAAHNldHRpbmdzLm
  pzb25VVAUAAepYKmtQSwECFAAUAAgACABjeJZdkAMYgwkAAAADAAAADQAJAAAAAAAAAAAAAAC6AwAAZmlsZXMvMy8xLnBuZ1VUBQAB6lgqa1BLAQIUABQACAAIAGN4ll0AAAAABQAAAAAAAAAN
  AAkAAAAAAAAAAAAAAAcEAABmaWxlcy8zLzIudHh0VVQFAAHqWCprUEsBAhQAFAAICAgAY3iWXWz0FN5WAAAATAAAABEACQAAAAAAAAAAAAAAUAQAAOWPr+ivuy/lvoXlip4uY3N2VVQFAAHqWC
  prUEsBAhQAFAAICAgAY3iWXdSfTL0mAAAAHgAAACIACQAAAAAAAAAAAAAA7gQAAOWPr+ivuy/nrJTorrAvMDAxIOWPkeeJiCDmuIXljZUubWRVVAUAAepYKmtQSwUGAAAAAAgACAAzAgAAbQUA
  AAAA`

interface Place { base: string; home: string; db: string }
const place = (base = tempDir()): Place => ({base, home: join(base, 'flow'), db: join(base, 'data', 'own.db')})

/** Everything below a directory with its content, or the hash of a long one, without the lock. */
function contents(dir: string): Record<string, string> {
  const all = readdirSync(dir, {recursive: true, encoding: 'utf8'}).filter(n => lstatSync(join(dir, n)).isFile() && !n.endsWith('daemon.lock'))
  return Object.fromEntries(all.sort().map(n => {
    const content = readFileSync(join(dir, n), 'latin1')
    return [n, content.length > 100 ? hashOf(content) : content]
  }))
}

/** Data as the workstation leaves it. word tells it from other data. */
function fillIn(p: Place, word: string): void {
  const [flow, own] = [new Store(join(p.home, 'flow.db')), new DeskStore(p.db)]
  flow.setPref('x', word)
  own.saveTodo(newTodo({task_key: 'k1', title: word}))
  flow.close()
  own.close()
  put(p.home, 'files/3/1.png', word, 'settings.json', JSON.stringify({Root: word}))
}

const wordOf = (home: string): string | undefined => {
  const s = new Store(join(home, 'flow.db'))
  try {
    return s.pref<string>('x')
  } finally {
    s.close()
  }
}
const leftovers = (p: Place): string[] =>
  [p.home, join(p.base, 'backups')].filter(d => existsSync(d)).flatMap(d => readdirSync(d)).filter(n => /^(?:restore|tmp)-/.test(n))

async function unzip(path: string): Promise<Record<string, string>> {
  const z = new ZipReader(path)
  const dir = tempDir()
  try {
    const out: Record<string, string> = {}
    for (const [i, e] of z.entries.entries()) {
      await z.unpack(never, e, join(dir, String(i)))
      out[e.name] = readFileSync(join(dir, String(i)), 'utf8')
    }
    return out
  } finally {
    z.close()
  }
}

/** A zip with these files, given as name, content, name, content. */
async function zipOf(...files: (string | Uint8Array)[]): Promise<string> {
  const path = join(tempDir(), 'x.zip')
  const z = new ZipWriter(path, new Date())
  for (let i = 0; i < files.length; i += 2) await z.add(never, String(files[i]), [Buffer.from(files[i + 1]!)])
  z.finish()
  z.close()
  return path
}

const MANIFEST = '{"Kind":"work-agent backup","At":"2026-12-22T00:00:00Z"}'
/** The bytes of a small sound database. */
function smallDB(): Buffer {
  const path = join(tempDir(), 'x.db')
  const db = new Database(path)
  db.run('CREATE TABLE t (x)')
  db.close()
  return readFileSync(path)
}

test('a backup is made while the data is in use, and restored', async () => {
  const p = place()
  const {home, db} = p
  const now = new Date(2026, 11, 22, 8, 5, 9)
  const s = new Store(join(home, 'flow.db'))
  const own = new DeskStore(db)
  s.setPref('x', 'before')
  own.saveTodo(newTodo({task_key: 'k1', title: '=1+1', description: 'a "b", c\nd'}))
  own.saveNote({id: '', title: '发布/清单: 一二三四五六七八九十一二三四五六七八九十', content: '先合再推', category: '', tags: [], created_at: now, updated_at: now})
  own.saveReport('2026-12-21', '# 日报')
  put(home, 'files/3/1.png', 'png', 'settings.json', '{"Writers":4}', 'connectors.json', '{"slack":{"On":true}}')
  symlinkSync(join(home, 'settings.json'), join(home, 'files/3/link'))
  put(home, 'knowledge/发版.md', '先打标签', 'knowledge/.git/config', 'x')
  const path = await backup(never, home, db, now) // while both are open
  expect(path).toBe(join(p.base, 'backups', 'work-agent-20261222-080509.zip'))
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
  expect(leftovers(p)).toEqual([])
  const files = await unzip(path)
  const note = '可读/笔记/001 发布 清单  一二三四五六七八九十一二三四五.md' // 60 bytes, and nothing that a file system refuses
  expect(Object.keys(files)).toEqual(
    ['manifest.json', 'flow.db', 'work_agent.db', 'settings.json', 'connectors.json', 'files/3/1.png', 'knowledge/发版.md', '可读/待办.csv', note, '可读/日报/2026-12-21.md'])
  expect(files['files/3/1.png']).toBe('png')
  expect(files['可读/待办.csv']).toStartWith('\ufeff编号,标题,说明')
  expect(files['可读/待办.csv']).toContain('\nk1,\'=1+1,"a ""b"", c\nd",')
  expect(files[note]).toContain('\n\n先合再推\n')
  expect(files['可读/日报/2026-12-21.md']).toBe('# 日报\n')
  expect(await messageOf(backup(never, home, db, now))).toContain('已经有')

  s.setPref('x', 'after')
  own.close()
  s.close()
  put(home, 'files/3/1.png', 'changed', 'files/4/1.png', 'new', 'knowledge/发版.md', '改过')
  put(p.base, 'x.zip', 'PK')
  const before = contents(p.base)
  expect(await messageOf(restore(never, home, db, join(p.base, 'x.zip'), now))).toContain('打不开备份')
  expect(contents(p.base)).toEqual(before)

  const aside = await restore(never, home, db, path, now)
  expect(aside).toBe(join(p.base, 'backups', 'before-20261222-080509'))
  expect(statSync(aside).mode & 0o777).toBe(0o700)
  expect(wordOf(home)).toBe('before')
  expect(readFile(home, 'files/3/1.png')).toBe('png')
  expect(existsSync(join(home, 'files/4'))).toBe(false)
  expect(readFile(aside, 'files/4/1.png')).toBe('new')
  expect([readFile(home, 'knowledge/发版.md'), readFile(aside, 'knowledge/发版.md')]).toEqual(['先打标签', '改过'])
  expect(existsSync(join(aside, 'knowledge/.git/config'))).toBe(true) // the history goes with it
  expect(existsSync(join(aside, 'work_agent.db'))).toBe(true)
  expect(readFile(home, 'connectors.json')).toBe('{"slack":{"On":true}}')
  for (const f of [db, join(home, 'flow.db'), join(home, 'files/3/1.png'), join(home, 'settings.json')]) expect(statSync(f).mode & 0o777).toBe(0o600)
  expect(leftovers(p)).toEqual([])
})

test('a backup of the version in Go', async () => {
  const p = place()
  const zip = join(p.base, 'go.zip')
  writeFileSync(zip, Buffer.from(BY_GO, 'base64'))
  const files = await unzip(zip)
  expect(files['files/3/2.txt']).toBe('')
  expect(files['可读/笔记/001 发版 清单.md']).toBe('# 发版 清单\n\n先合再推\n')
  await restore(never, p.home, p.db, zip, new Date())
  expect(wordOf(p.home)).toBe('by go')
  const own = new DeskStore(p.db)
  onTestFinished(() => own.close())
  expect(own.listNotes().map(n => n.title)).toEqual(['发版 清单'])
  expect(contents(join(p.home, 'files'))).toEqual({'3/1.png': 'png', '3/2.txt': ''})
  expect(readFile(p.home, 'settings.json').trim()).toBe('{"Writers":4}')
})

test('what is there comes back when any step of a restore fails', async () => {
  onTestFinished(() => { disk.rename = renameSync })
  const other = place()
  fillIn(other, 'theirs')
  const zip = await backup(never, other.home, other.db, new Date())
  let steps = 0
  for (let bad = 1; ; bad++) {
    const p = place()
    fillIn(p, 'mine')
    put(p.home, 'flow.db-wal', 'a log', 'flow.db-shm', 'its index') // as after a crash
    put(dirname(p.db), 'own.db-wal', 'another log')
    const before = contents(p.base)
    steps = 0
    disk.rename = (from, to) => {
      if (++steps === bad) throw new Error('disk on fire')
      renameSync(from, to)
    }
    const failed = await restore(never, p.home, p.db, zip, new Date()).then(() => '', text)
    if (failed === '') break
    expect(failed).toContain('现在的数据没有动: disk on fire')
    expect(contents(p.base), `step ${bad}`).toEqual(before)
    expect(leftovers(p)).toEqual([])
    expect(readdirSync(join(p.base, 'backups'))).toEqual([])
  }
  expect(steps).toBeGreaterThanOrEqual(11) // 7 things to put aside and 4 to put in their place
})

test('nothing is lost even when a failed restore cannot be undone', async () => {
  onTestFinished(() => { disk.rename = renameSync })
  const other = place()
  fillIn(other, 'theirs')
  const zip = await backup(never, other.home, other.db, new Date())
  for (let bad = 2; bad <= 8; bad++) {
    const p = place()
    fillIn(p, 'mine')
    const before = Object.values(contents(p.base))
    let steps = 0
    disk.rename = (from, to) => {
      if (++steps >= bad) throw new Error('disk on fire')
      renameSync(from, to)
    }
    const said = await messageOf(restore(never, p.home, p.db, zip, new Date()))
    expect(said).toContain(`没有恢复完，原来的数据在 ${join(p.base, 'backups', 'before-')}`)
    expect(Object.values(contents(p.base))).toEqual(expect.arrayContaining(before))
  }
})

test('a restore that has to stop before it begins', async () => {
  const now = new Date()
  const p = place()
  fillIn(p, 'mine')
  const zip = await backup(never, p.home, p.db, now)
  const before = contents(p.base)
  const refuse = async (says: string, given = zip, signal = never) => {
    expect(await messageOf(restore(signal, p.home, p.db, given, now))).toContain(says)
    expect(contents(p.base), says).toEqual(before)
    expect(leftovers(p)).toEqual([])
  }
  const unlock = tryLock(lockPath(p.home))!
  await refuse('工作站还在运行')
  unlock()
  await refuse('打不开备份', join(p.base, 'none.zip'))
  await refuse('', zip, AbortSignal.abort())

  // The data of an earlier restore in the same second is not overwritten.
  const aside = await restore(never, p.home, p.db, zip, now)
  const first = contents(aside)
  await refusal(restore(never, p.home, p.db, zip, now))
  expect(contents(aside)).toEqual(first)
  expect(wordOf(p.home)).toBe('mine')

  // A directory that cannot be written to, met after the first database is in its place.
  const q = place()
  fillIn(q, 'mine')
  const held = contents(q.base)
  chmodSync(dirname(q.db), 0o500)
  const said = await messageOf(restore(never, q.home, q.db, zip, now))
  chmodSync(dirname(q.db), 0o700)
  expect(said).toContain('现在的数据没有动')
  expect(contents(q.base)).toEqual(held)
})

test('what a backup does not have', async () => {
  const p = place()
  expect(await messageOf(backup(never, p.home, p.db, new Date()))).toContain('还没有数据')
  expect(readdirSync(p.base)).toEqual([])

  new Store(join(p.home, 'flow.db')).close()
  const zip = await backup(never, p.home, p.db, new Date())
  expect(Object.keys(await unzip(zip))).toEqual(['manifest.json', 'flow.db'])
  const q = place()
  fillIn(q, 'mine')
  const own = readFileSync(q.db, 'latin1')
  const aside = await restore(never, q.home, q.db, zip, new Date())
  expect(readFileSync(q.db, 'latin1')).toBe(own) // it is from a computer without personal data
  expect(wordOf(q.home)).toBeUndefined()
  expect([existsSync(join(q.home, 'files')), existsSync(join(q.home, 'settings.json'))]).toEqual([false, false])
  expect([readFile(aside, 'files/3/1.png'), readFile(aside, 'settings.json')]).toEqual(['mine', '{"Root":"mine"}'])
})

test('links to directories are not followed', async () => {
  const p = place()
  fillIn(p, 'here')
  put(p.base, 'elsewhere/secret.txt', 'x')
  symlinkSync(join(p.base, 'elsewhere'), join(p.home, 'files', 'link'))
  symlinkSync(join(p.home, 'files'), join(p.home, 'files', '3', 'loop'))
  const zip = new ZipReader(await backup(never, p.home, p.db, new Date()))
  try {
    expect(zip.entries.map(e => e.name).filter(n => n.startsWith('files/'))).toEqual(['files/3/1.png'])
  } finally {
    zip.close()
  }
})

test('a backup that is stopped leaves nothing', async () => {
  const p = place()
  fillIn(p, 'mine')
  await refusal(backup(AbortSignal.abort(), p.home, p.db, new Date()))
  expect(readdirSync(join(p.base, 'backups'))).toEqual([])
})

test('files that are no backup, or not a sound one', async () => {
  const db = smallDB()
  const torn = Buffer.concat([db.subarray(0, 100), Buffer.alloc(db.length - 100, 7)])
  const good = ['manifest.json', MANIFEST, 'flow.db', db]
  for (const [says, files] of [
    ['不是工作站的备份', []],
    ['不是工作站的备份', ['flow.db', db]],
    ['不是工作站的备份', ['manifest.json', MANIFEST]],
    ['不是工作站的备份', ['manifest.json', '{"Kind":"other"}', 'flow.db', db]],
    ['不是工作站的备份', ['manifest.json', 'null', 'flow.db', db]],
    ['不是工作站的备份', ['manifest.json', `${MANIFEST}${' '.repeat(1 << 16)}`, 'flow.db', db]],
    ['flow.db 坏了', ['manifest.json', MANIFEST, 'flow.db', torn]],
    ['work_agent.db 坏了', [...good, 'work_agent.db', 'not a database, but long enough to be looked at '.repeat(20)]],
    ['EEXIST', [...good, 'flow.db', db]],
    ['不该有的路径', [...good, 'files/../flow.db-wal', 'x']],
    ['不该有的路径', [...good, 'files/../../../x', 'x']],
    ['不该有的路径', [...good, 'files//x', 'x']],
    ['不该有的路径', [...good, 'files/./x', 'x']],
    ['不该有的路径', [...good, 'files/..\\x', 'x']],
  ] as [string, (string | Uint8Array)[]][]) {
    const p = place()
    fillIn(p, 'mine')
    const before = contents(p.base)
    expect(await messageOf(restore(never, p.home, p.db, await zipOf(...files), new Date()))).toContain(says)
    expect(contents(p.base), says).toEqual(before)
    expect(leftovers(p)).toEqual([])
  }

  // Other names are for the user to read, or not from us.
  const p = place()
  await restore(never, p.home, p.db, await zipOf(...good, '../evil', 'x', '/evil', 'x', 'flow.db-wal', 'x', 'files', 'x', 'Files/x', 'x',
    'daemon.json', 'x', 'files/3/', ''), new Date())
  expect(Object.keys(contents(p.base))).toEqual(['flow/flow.db'])
})

/** Changes the bytes of a zip with one file. at counts from the start of the entry in its list. */
async function forged(change: (zip: Buffer, listed: number, end: number) => Buffer | void, content = 'hello '.repeat(1000)): Promise<string> {
  const path = await zipOf('a', content)
  const b = readFileSync(path)
  const end = b.length - 22
  writeFileSync(path, change(b, b.readUInt32LE(end + 16), end) ?? b)
  return path
}

test('zips that are damaged or lie', async () => {
  for (const [name, says, path] of [
    ['too short', '不完整', await forged(b => b.subarray(0, b.length - 1))],
    ['the end is missing', '不完整', await forged((b, _, end) => b.subarray(0, end))],
    ['something in front', '目录的位置', await forged(b => Buffer.concat([Buffer.from('xx'), b]))],
    ['more files than there are', '数量不对', await forged((b, _, end) => { b.writeUInt16LE(2, end + 10) })],
    ['a long name', '目录看不懂', await forged((b, listed) => { b.writeUInt16LE(9999, listed + 28) })],
    ['another checksum', '内容不对', await forged((b, listed) => { b.writeUInt32LE(1, listed + 16) })],
    ['another content', '', await forged(b => { b[40]! ^= 0xff })],
    ['larger than it says', '比它说的大', await forged((b, listed) => { b.writeUInt32LE(10, listed + 24) })],
    ['smaller than it says', '内容不对', await forged((b, listed) => { b.writeUInt32LE(9999, listed + 24) })],
    ['a part of the packed content', '', await forged((b, listed) => { b.writeUInt32LE(9, listed + 20) })],
    ['packed content beyond the files', '位置不对', await forged((b, listed) => { b.writeUInt32LE(99_999, listed + 20) })],
    ['a place that is no file', '位置不对', await forged((b, listed) => { b.writeUInt32LE(3, listed + 42) })],
    ['a place beyond the files', '位置不对', await forged((b, listed) => { b.writeUInt32LE(99_999, listed + 42) })],
    ['encrypted', '加了密', await forged((b, listed) => { b[listed + 8]! |= 1 })],
    ['another method', '压缩方法', await forged((b, listed) => { b.writeUInt16LE(12, listed + 10) })],
    ['zip64 for a file', 'zip64', await forged((b, listed) => { b.writeUInt32LE(0xffff_ffff, listed + 24) })],
    ['zip64 for the list', 'zip64', await forged((b, _, end) => { b.writeUInt32LE(0xffff_ffff, end + 16) })],
    ['zip64 for the number', 'zip64', await forged((b, _, end) => { b.writeUInt16LE(0xffff, end + 10) })],
  ] as const) {
    const failed = await refusal(unzip(path)).catch(() => { throw new Error(`${name}: no error`) })
    expect(text(failed), name).toContain(says)
  }
})

test('zips in other forms', async () => {
  // Stored without compression, as some programs do with small files.
  const stored = await forged((b, listed) => {
    b.writeUInt16LE(0, listed + 10)
    b.writeUInt32LE(b.readUInt32LE(listed + 24), listed + 20)
    const content = Buffer.from('x'.repeat(5))
    return Buffer.concat([b.subarray(0, 31), content, b.subarray(listed)].map((part, i) => {
      if (i === 2) part.writeUInt32LE(31 + content.length, part.length - 22 + 16)
      return part
    }))
  }, 'x'.repeat(5))
  expect(await unzip(stored)).toEqual({a: 'xxxxx'})
  expect(await unzip(await forged((b, _, end) => {
    b.writeUInt16LE(3, end + 20)
    return Buffer.concat([b, Buffer.from('abc')]) // a comment
  }, 'x'))).toEqual({a: 'x'})
  // Links and directories are no files.
  for (const [mode, regular] of [[0o120777, false], [0o040755, false], [0o100644, true], [0, true]] as const) {
    const z = new ZipReader(await forged((b, listed) => { b.writeUInt16LE(mode, listed + 40) }))
    expect(z.entries.map(e => e.regular)).toEqual([regular])
    z.close()
  }
  const big = Buffer.alloc(5 << 20, 'random enough? ')
  const path = await zipOf('空/大.bin', big, 'empty', '')
  const back = await unzip(path)
  expect(back['空/大.bin'] === big.toString()).toBe(true)
  expect(back.empty).toBe('')
  expect(statSync(path).size).toBeLessThan(1 << 20)
  await refusal(zipOf('a', 'x').then(p => new ZipWriter(p, new Date()))) // never over something
})

test('backups from the page and the terminal', async () => {
  const r = await newRig()
  r.own().saveTodo(newTodo({title: '改限额', task_key: 'k1'}))
  await r.c.open()
  const link = await r.page()
  const res = await r.ask(link, 'POST', '/ui/backup')
  expect(res.code).toBe(200)
  const {Path} = JSON.parse(res.body) as {Path: string}
  expect(dirname(Path)).toBe(join(dirname(r.home), 'backups'))
  expect((await unzip(Path))['可读/待办.csv']).toContain('改限额')
  expect(await messageOf(restore(never, r.home, r.cfg.storage.db_path, Path, new Date()))).toContain('工作站还在运行')
  rmSync(Path)

  const dir = tempDir()
  put(dir, 'config.yaml', `storage:\n  db_path: ${r.cfg.storage.db_path}\n`)
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), 'flow', ...args, '-c', join(dir, 'config.yaml')], {
      cwd: dir, env: {...environ(), HOME: dir, WORK_AGENT_FLOW_HOME: r.home}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    return {code: await p.exited, out: out + err}
  }
  const made = await run('backup')
  expect(made.code).toBe(0)
  expect(made.out).toContain('里面有聊天原文')
  const [zip = ''] = readdirSync(dirname(Path))
  expect(made.out).toContain(zip)
  expect((await unzip(join(dirname(Path), zip)))['可读/待办.csv']).toContain('改限额')
  // Only the user may restore, whatever else would be wrong.
  const refused = await run('restore', 'none.zip')
  expect(refused.code).toBe(1)
  expect(refused.out).toContain('交互式终端')
})
