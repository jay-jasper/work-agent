import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {firstBackup} from '../../src/flow/care.ts'
import {restore} from '../../src/flow/backup.ts'
import {desktop} from '../../src/flow/daemon.ts'
import {isSealed, seal, unseal} from '../../src/flow/seal.ts'
import {volume} from '../../src/flow/space.ts'
import {Store} from '../../src/flow/store.ts'
import {messageOf} from './bench.ts'
import {never, tempDir} from './git.ts'
import {captureLog, eventually, newRig, secrets, wantCode, type Rig} from './rig.ts'

setDefaultTimeout(60_000)

const GB = 2 ** 30
const plenty = volume.free // as the bench has it
/** Has the disk look as if it had so much space. */
function free(bytes: number): void {
  onTestFinished(() => { volume.free = plenty })
  volume.free = () => bytes
}
function told(): string[] {
  const all: string[] = []
  const before = desktop.notify
  onTestFinished(() => { desktop.notify = before })
  desktop.notify = async s => { all.push(s) }
  return all
}
/** Stops the daemon and starts it again: the first thing it does is what is due. */
async function again(r: Rig): Promise<string> {
  await r.stop()
  await r.serve()
  await r.c.open()
  let link = await r.page()
  while (r.pages.length > 0) link = r.pages.shift()!
  return link
}

test('sealed files', async () => {
  const dir = tempDir()
  const [plain, sealed, back] = [join(dir, 'a'), join(dir, 'b'), join(dir, 'c')]
  for (const size of [0, 1, 200_000]) {
    writeFileSync(plain, Buffer.alloc(size, 'x'))
    await seal(never, plain, sealed, '一个很长的密码 123')
    expect([isSealed(sealed), isSealed(plain), readFileSync(sealed).includes('xxxx')]).toEqual([true, false, false])
    expect(await messageOf(unseal(never, sealed, back, 'wrong'))).toContain('密码不对')
    expect(existsSync(back)).toBe(false)
    await unseal(never, sealed, back, '一个很长的密码 123')
    expect(readFileSync(back).equals(readFileSync(plain))).toBe(true)
    for (const at of [25, -20, -1]) { // head, content or tag
      const broken = Buffer.from(readFileSync(sealed))
      broken[at < 0 ? broken.length + at : at]! ^= 1
      writeFileSync(back, broken)
      expect(await messageOf(unseal(never, back, join(dir, 'd'), '一个很长的密码 123'))).toContain('密码不对')
      expect(existsSync(join(dir, 'd'))).toBe(false)
    }
    for (const f of [sealed, back]) await Bun.file(f).delete()
  }
})

test('a backup every day, and an encrypted copy', async () => {
  onTestFinished(() => { firstBackup.after = Infinity; secrets.clear() })
  const r = await newRig()
  const here = join(dirname(r.home), 'backups')
  const there = join(tempDir(), 'disk')
  mkdirSync(there)
  mkdirSync(here)
  for (let i = 10; i < 20; i++) writeFileSync(join(here, `work-agent-auto-202612${i}-080000.zip`), '')
  writeFileSync(join(here, 'work-agent-20261201-080000.zip'), '') // the user's own
  writeFileSync(join(here, 'work-agent-auto-20991231-080000.zip'), '') // of a wrong clock
  const others = [1, 2, 3, 4].map(i => `work-agent-auto-2026121${i}-080000-0123abcd.zip.sealed`) // of another computer
  for (const n of others) writeFileSync(join(there, n), '')
  await r.c.open()
  const first = await r.page()
  const body = {On: true, Keep: 3, Dir: there, Password: ''}
  wantCode('no password', await r.ask(first, 'POST', '/ui/settings/backup', body), 400, '密码')
  wantCode('short', await r.ask(first, 'POST', '/ui/settings/backup', {...body, Password: 'short'}), 400, '12')
  wantCode('no such place', await r.ask(first, 'POST', '/ui/settings/backup', {...body, Dir: join(there, 'none'), Password: 'long enough 123'}), 400, '没有这个文件夹')
  wantCode('the same place', await r.ask(first, 'POST', '/ui/settings/backup', {...body, Dir: here, Password: 'long enough 123'}), 400, '不一样')
  wantCode('saved', await r.ask(first, 'POST', '/ui/settings/backup', {...body, Password: 'long enough 123'}), 200)
  expect(readdirSync(there).sort()).toEqual(others)

  firstBackup.after = 0
  const link = await again(r)
  const care = async () => JSON.parse((await r.ask(link, 'GET', '/ui/care')).body)
  await eventually('the backup is made', async () => (await care()).Backup.Last.At !== '')
  const {Last, Password} = (await care()).Backup
  expect([Last.Problem, Password]).toEqual(['', true])
  const autos = readdirSync(here).filter(n => n.includes('auto')).sort()
  expect(autos).toEqual(['work-agent-auto-20261219-080000.zip', expect.stringMatching(/^work-agent-auto-\d{8}-\d{6}\.zip$/), 'work-agent-auto-20991231-080000.zip'])
  expect(readdirSync(here)).toContain('work-agent-20261201-080000.zip')
  const id = readFileSync(join(r.home, 'computer'), 'utf8')
  expect([Last.Copy, statSync(Last.Copy).mode & 0o777]).toEqual([join(there, autos[1]!.replace('.zip', `-${id}.zip.sealed`)), 0o600])
  expect(readdirSync(there)).toHaveLength(5)

  await again(r) // no second one on this day
  expect(readdirSync(there)).toHaveLength(5)
  await r.stop()

  // Another computer.
  const home = join(tempDir(), 'flow')
  expect(await messageOf(restore(never, home, join(home, 'own.db'), Last.Copy, new Date(), async () => 'wrong'))).toContain('密码不对')
  await restore(never, home, join(home, 'own.db'), Last.Copy, new Date(), async failed => (failed ? 'long enough 123' : 'a newer password'))
  expect(existsSync(join(home, 'computer'))).toBe(false) // this one is not that computer
  expect(existsSync(join(home, 'flow.db'))).toBe(true)
  expect(readdirSync(home).filter(n => n.startsWith('restore-'))).toEqual([])
})

test('a second place that is gone', async () => {
  const {again: usual} = firstBackup
  onTestFinished(() => { Object.assign(firstBackup, {after: Infinity, again: usual}); secrets.clear() })
  const said = told()
  const r = await newRig()
  secrets.set('backup', 'long enough 123')
  r.store.setPref('autobackup', {On: true, Keep: 3, Dir: join(tempDir(), 'unplugged')})
  firstBackup.after = 0
  const link = await again(r)
  await eventually('it is told', () => said.some(s => s.includes('自动备份没做成')))
  const {Last} = JSON.parse((await r.ask(link, 'GET', '/ui/care')).body).Backup
  expect(Last.Problem).toContain('第二处')
  expect(existsSync(Last.Path)).toBe(true) // the one here is made all the same
  expect(readdirSync(join(dirname(r.home), 'backups'))).toHaveLength(1)

  // Each new try is for the copy only, or it would push out the backups of the other days.
  firstBackup.again = 0
  for (let i = 0; i < 2; i++) {
    const {At} = r.store.pref<{At: string}>('autobackup/last')!
    await again(r)
    await eventually('it is tried again', () => r.store.pref<{At: string}>('autobackup/last')!.At !== At)
  }
  expect(r.store.pref<object>('autobackup/last')).toMatchObject({Path: Last.Path, Problem: Last.Problem})
  expect(readdirSync(join(dirname(r.home), 'backups'))).toHaveLength(1)
  expect(said.filter(s => s.includes('自动备份'))).toHaveLength(1)
})

test('a disk without any space does not end the daemon', async () => {
  const set = Store.prototype.setPref
  onTestFinished(() => { firstBackup.after = Infinity; Store.prototype.setPref = set })
  const r = await newRig()
  const log = captureLog()
  r.store.setPref('autobackup', {On: true, Keep: 3, Dir: ''})
  Store.prototype.setPref = function (key: string, v: unknown) {
    if (key === 'autobackup/last') throw new Error('database or disk is full')
    set.call(this, key, v)
  }
  firstBackup.after = 0
  const link = await again(r)
  await eventually('it is in the log', () => log.some(l => l.includes('没记下: database or disk is full')))
  wantCode('it still runs', await r.ask(link, 'GET', '/ui/care'), 200)
})

test('a full disk', async () => {
  const said = told()
  const r = await newRig()
  free(3 * GB)
  await again(r)
  await eventually('it is told', () => said.length === 1)
  expect(said[0]).toBe('磁盘只剩 3.0 GB 了')
  await again(r)
  expect(said).toHaveLength(1) // once
  await r.c.start('repo', '加限流')

  free(GB / 2)
  expect(await messageOf(r.c.start('repo', '加限流'))).toContain('磁盘只剩 0.5 GB')
  const link = await again(r)
  await eventually('it is told again', () => said.filter(s => s.startsWith('磁盘')).length === 2)
  expect((await r.ask(link, 'GET', '/ui/inbox')).body).toContain('不能交新的任务')

  free(100 * GB)
  await again(r)
  await eventually('it is forgotten', () => r.store.pref('space/told') === null)
})
