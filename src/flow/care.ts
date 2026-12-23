import {randomBytes} from 'node:crypto'
import {existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, dirname, isAbsolute, join} from 'node:path'
import {attempt, Fault, text, wrap} from '../errors.ts'
import type {Routes} from './api.ts'
import {backup, backupDir} from './backup.ts'
import type {Daemon} from './daemon.ts'
import {seal} from './seal.ts'
import {getSecret, setSecret} from './secret.ts'
import {freeAt, needSpace, room, sizeText} from './space.ts'
import {dayText} from './todos.ts'
import {upgradePath, upgradeRoutes, upgrading, type UpgradeInfo, type UpgradeResult} from './upgrade.ts'

// What keeps the workstation itself in order: a backup every day, and an eye on the disk.

/** Milliseconds after the start of the daemon until the first backup, and after one that failed. Tests change them. */
export const firstBackup = {after: 5 * 60_000, again: 60 * 60_000}

/** Dir is a second place, '' for none. It gets encrypted copies only. */
interface BackupChoice { On: boolean; Keep: number; Dir: string }
interface LastBackup { At: string; Path: string; Copy: string; Problem: string }

const CHOICE = 'autobackup'
const LAST = 'autobackup/last'
const HAS_PASSWORD = 'autobackup/sealed'
const PREFIX = 'work-agent-auto-'
const OURS = /^work-agent-auto-\d{8}-\d{6}\.zip$/

/** Tells the copies of this computer from those of another one in the same folder. It is in no backup, which may be restored elsewhere. */
function computer(home: string): string {
  const path = join(home, 'computer')
  try {
    const id = readFileSync(path, 'utf8')
    if (/^[0-9a-f]{8}$/.test(id)) return id
  } catch {
    // The first time.
  }
  const id = randomBytes(4).toString('hex')
  writeFileSync(path, id, {mode: 0o600})
  return id
}

const choiceOf = (d: Daemon): BackupChoice => ({On: true, Keep: 7, Dir: '', ...d.store.pref<BackupChoice>(CHOICE)})
const lastOf = (d: Daemon): LastBackup => d.store.pref<LastBackup>(LAST) ?? {At: '', Path: '', Copy: '', Problem: ''}

/** The password for the copies in the second place. Another computer needs it for a restore, so the user has to know it. */
export const backupPassword = (): Promise<string> => getSecret('WORK_AGENT_BACKUP_PASSWORD', 'backup')

/** Removes all but made and the newest others that are like it. Their names sort by time, but a clock can have been wrong. */
function prune(made: string, ours: RegExp, keep: number): void {
  const dir = dirname(made)
  const others = readdirSync(dir).filter(n => ours.test(n) && n !== basename(made))
  for (const name of others.sort().reverse().slice(keep - 1)) rmSync(join(dir, name))
}

/** Makes the backup of the day. */
export function autoBackup(d: Daemon, now: Date): void {
  const c = choiceOf(d)
  const last = lastOf(d)
  if (!c.On || d.saving || now.getTime() - d.started < firstBackup.after) return
  const today = last.At !== '' && dayText(new Date(last.At)) === dayText(now)
  if (today && (last.Problem === '' || now.getTime() - Date.parse(last.At) < firstBackup.again)) return
  d.saving = true
  d.work.go(async () => {
    const made: LastBackup = {At: now.toISOString(), Path: '', Copy: '', Problem: ''}
    const failed = await attempt(async () => {
      if (today && last.Path !== '' && existsSync(last.Path)) {
        made.Path = last.Path // only the copy is missing, and one more here for each try would push out those of other days
      } else {
        needSpace(d.home)
        made.Path = await backup(d.signal, d.home, d.runner.cfg.storage.db_path, now, PREFIX)
        prune(made.Path, OURS, c.Keep)
      }
      if (c.Dir === '') return
      try {
        const password = await backupPassword()
        if (password === '') throw new Fault('没有密码，不加密的不往外放')
        if (!statSync(c.Dir, {throwIfNoEntry: false})?.isDirectory()) throw new Fault('这个文件夹现在不在')
        needSpace(c.Dir)
        const id = computer(d.home)
        const to = join(c.Dir, `${basename(made.Path, '.zip')}-${id}.zip.sealed`)
        await seal(d.signal, made.Path, to, password)
        made.Copy = to
        prune(to, new RegExp(`^${PREFIX}\\d{8}-\\d{6}-${id}\\.zip\\.sealed$`), c.Keep)
      } catch (e) {
        throw wrap(`这台电脑上的备份好了，第二处 ${c.Dir} 没放成`, e)
      }
    })
    d.saving = false
    if (d.signal.aborted) return
    if (failed !== undefined) {
      made.Problem = text(failed)
      console.error(`[flow] 自动备份没做成: ${made.Problem}`)
    }
    // A disk without any space must not end the daemon and the agents.
    const lost = await attempt(async () => {
      d.store.setPref(LAST, made)
      if (made.Problem === '' || (today && made.Problem === last.Problem)) return
      d.put({Key: `care|backup|${dayText(now)}`, Kind: 'care', Title: '今天的自动备份没做成', Body: `${made.Problem}\n\n一小时后会再试。`, Link: '#settings/data', TaskID: 0})
      await d.tell(0, '工作站的自动备份没做成')
    })
    if (lost !== undefined) console.error(`[flow] 自动备份的结果没记下: ${text(lost)}`)
  })
}

/** The least free space of the places that the workstation writes to. */
const freeSpace = (d: Daemon): number => Math.min(...[d.home, d.runner.cfg.dispatcher.workspace_root].filter(p => p !== '').map(freeAt))

/** Tells once when the disk gets full, and again only after there was enough space. */
export async function watchSpace(d: Daemon, now: Date): Promise<void> {
  const free = freeSpace(d)
  const told = d.store.pref<number>('space/told') ?? Infinity // the limit that was told about
  if (free >= room.warn * 1.2) {
    if (told !== Infinity) d.store.setPref('space/told', null)
    return
  }
  const limit = free < room.stop ? room.stop : free < room.warn ? room.warn : Infinity
  if (limit >= told) return
  d.store.setPref('space/told', limit)
  const Title = `磁盘只剩 ${sizeText(free)} 了`
  d.put({
    Key: `care|space|${now.getTime()}`, Kind: 'care', Title, Link: '#settings/data', TaskID: 0,
    Body: limit === room.stop ? '腾出空间以前，不能交新的任务，也不做自动备份。在做的任务会接着做，但随时可能写不进去。' : `少于 ${sizeText(room.stop)} 时就不能交新的任务了。`,
  })
  await d.tell(0, Title)
}

/** Passes on what an upgrade left, which ran while no daemon did. */
export async function tellUpgrade(d: Daemon): Promise<void> {
  let r: UpgradeResult
  try {
    r = JSON.parse(readFileSync(upgradePath(d.home), 'utf8')) as UpgradeResult
  } catch {
    return
  }
  rmSync(upgradePath(d.home), {force: true})
  d.put({Key: `care|upgrade|${r.At}`, Kind: 'care', Title: r.OK ? '工作站换好版本了' : '没有换版本', Body: r.Text, Link: '#settings/data', TaskID: 0})
  await d.tell(0, r.OK ? '工作站换好版本了' : '工作站没有换版本，原因在收件箱')
}

/** The page for data and backups. */
interface Care {
  Backup: BackupChoice & {Last: LastBackup; Password: boolean; Place: string}
  Free: string
  Low: boolean
  Upgrade: UpgradeInfo
}

function saveBackup(d: Daemon, q: BackupChoice & {Password: string}): Promise<void> {
  const Dir = q.Dir.trim().replace(/^~(?=\/|$)/, homedir()).replace(/(?<=.)\/+$/, '')
  if (!Number.isInteger(q.Keep) || q.Keep < 1 || q.Keep > 100) throw new Fault('留几份要在 1 到 100 之间', 'input')
  if (Dir !== '' && !isAbsolute(Dir)) throw new Fault('文件夹要写完整的路径', 'input')
  if (Dir !== '' && !statSync(Dir, {throwIfNoEntry: false})?.isDirectory()) throw new Fault(`没有这个文件夹: ${Dir}`, 'input')
  if (Dir !== '' && Dir === dirname(join(backupDir(d.home), 'x'))) throw new Fault('第二处要和第一处不一样', 'input')
  const has = d.store.pref<boolean>(HAS_PASSWORD) ?? false
  if (q.Password !== '' && q.Password.length < 12) throw new Fault('密码至少 12 个字符', 'input')
  if (Dir !== '' && q.Password === '' && !has) throw new Fault('放到第二处要先定一个密码', 'input')
  const save = async () => {
    if (q.Password !== '') {
      await setSecret('backup', q.Password)
      d.store.setPref(HAS_PASSWORD, true)
    }
    const before = choiceOf(d)
    d.store.setPref(CHOICE, {On: q.On, Keep: q.Keep, Dir} satisfies BackupChoice)
    if (Dir !== before.Dir || q.Password !== '') d.store.setPref(LAST, {...lastOf(d), At: '', Problem: ''}) // so that the new place gets one today
  }
  return save()
}

export const careRoutes = (d: Daemon): Routes => ({
  ...upgradeRoutes(d),
  'GET /ui/care': async (): Promise<Care> => ({
    Backup: {...choiceOf(d), Last: lastOf(d), Password: d.store.pref<boolean>(HAS_PASSWORD) ?? false, Place: backupDir(d.home)},
    Free: sizeText(freeSpace(d)), Low: freeSpace(d) < room.warn, Upgrade: await upgrading(d),
  }),
  'POST /ui/settings/backup': q => saveBackup(d, q.read<BackupChoice & {Password: string}>({type: 'object', properties: {
    On: {type: 'boolean'}, Keep: {type: 'integer'}, Dir: {type: 'string'}, Password: {type: 'string'},
  }})),
})
