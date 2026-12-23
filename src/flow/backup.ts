import {Database} from 'bun:sqlite'
import {
  chmodSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, type Dirent,
} from 'node:fs'
import {dirname, join, relative, sep} from 'node:path'
import {attempt, Fault, join as joinErrors, text, wrap} from '../errors.ts'
import {tryLock} from '../flock.ts'
import {ZipReader, ZipWriter, type ZipEntry} from '../zip.ts'
import {cutBytes, type Routes} from './api.ts'
import {choicesPath} from './choices.ts'
import {lockPath, type Daemon} from './daemon.ts'
import {DeskStore, local} from './deskstore.ts'
import {enc} from './engine.ts'
import {oneLine} from './history.ts'
import {listPages, pagesDir} from './knowledge.ts'
import {isSealed, unseal} from './seal.ts'
import {isSet} from './types.ts'

// Names in a backup.
const FLOW_DB = 'flow.db'
const OWN_DB = 'work_agent.db'
const SETTINGS = 'settings.json'
const CONNECTORS = 'connectors.json'
const MANIFEST = 'manifest.json'
const KIND = 'work-agent backup'

/** How the data of a restore gets to its place. Tests have it fail. */
export const disk = {rename: renameSync}

/** Not existsSync, which also says no to what may not be looked at: a backup would silently lack it. */
const there = (path: string): boolean => statSync(path, {throwIfNoEntry: false}) !== undefined

/** 20060102-150405 in local time. */
const stamp = (d: Date): string => local(d).slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

export const backupDir = (home: string): string => join(dirname(home), 'backups')

/**
 * Writes a zip with everything that the workstation stores, and the user's own texts as files that other programs read.
 * Returns its path. db is the file of the desk. The config file and the keychain are not in it. It may run while the
 * daemon does.
 */
export async function backup(signal: AbortSignal, home: string, db: string, now: Date, prefix = 'work-agent-'): Promise<string> {
  const flow = join(home, FLOW_DB)
  if (!there(flow)) throw new Fault(`${home} 里还没有数据，没有要备份的`)
  const dir = backupDir(home)
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const tmp = mkdtempSync(join(dir, 'tmp-'))
  try {
    const file = join(tmp, 'backup.zip')
    const zip = new ZipWriter(file, now)
    try {
      const add = (name: string, content: string) => zip.add(signal, name, [Buffer.from(content)])
      const addFile = (name: string, from: string) => zip.add(signal, name, createReadStream(from))
      await add(MANIFEST, enc({Kind: KIND, At: now}))
      for (const [name, from] of [[FLOW_DB, flow], [OWN_DB, db]] as const) {
        if (!there(from)) continue
        try {
          copyDB(from, join(tmp, name))
        } catch (e) {
          throw wrap(`备份 ${from}`, e)
        }
        await addFile(name, join(tmp, name))
      }
      if (there(choicesPath(home))) await addFile(SETTINGS, choicesPath(home))
      if (there(join(home, CONNECTORS))) await addFile(CONNECTORS, join(home, CONNECTORS))
      const files = join(home, 'files')
      for (const e of filesIn(files)) {
        const path = join(e.parentPath, e.name)
        if (e.isFile()) await addFile(`files/${relative(files, path).split(sep).join('/')}`, path)
      }
      for (const {ID} of listPages(home)) await addFile(`knowledge/${ID}.md`, join(pagesDir(home), `${ID}.md`))
      if (there(join(tmp, OWN_DB))) await addTexts(join(tmp, OWN_DB), add)
      zip.finish()
    } finally {
      zip.close()
    }
    const path = join(dir, `${prefix}${stamp(now)}.zip`)
    if (there(path)) throw new Fault(`已经有 ${path}`)
    renameSync(file, path)
    return path
  } finally {
    rmSync(tmp, {recursive: true, force: true})
  }
}

/** Everything below dir. The recursive form of readdir would also enter links to other directories, and never leave a loop. */
function filesIn(dir: string): Dirent[] {
  try {
    return readdirSync(dir, {withFileTypes: true}).flatMap(e => (e.isDirectory() ? filesIn(join(dir, e.name)) : [e]))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}

/**
 * Makes a consistent copy of a database that others may be writing to.
 * shortcut: the daemon answers nothing meanwhile, about a second for 300 MB; use a Worker when databases get much larger.
 */
function copyDB(from: string, to: string): void {
  const db = new Database(from, {readwrite: true})
  try {
    db.run('PRAGMA busy_timeout=10000')
    db.run('VACUUM INTO ?', [to])
  } finally {
    db.close()
  }
  chmodSync(to, 0o600)
}

/** Characters that some file system does not take in a name. */
const NOT_IN_NAMES = /[/\\:*?"<>|\x00-\x1f]+/g

/** A line of a CSV file. A spreadsheet would run what begins like a formula, so that gets a quote in front. */
const csvLine = (row: readonly string[]): string => `${row
  .map(c => (/^[=+\-@\t\r]/.test(c) ? `'${c}` : c))
  .map(c => (/[",\r\n]|^\s/.test(c) ? `"${c.replaceAll('"', '""')}"` : c)).join(',')}\n`

/** Adds todos, notes and reports in a readable form. db is a copy, opening it may change it. */
async function addTexts(db: string, add: (name: string, content: string) => Promise<void>): Promise<void> {
  const s = new DeskStore(db)
  try {
    const at = (d: Date) => (isSet(d) ? local(d) : '')
    await add('可读/待办.csv', '\ufeff' + [ // or Excel does not read it as UTF-8
      ['编号', '标题', '说明', '项目', '优先级', '状态', '截止', '重复', '创建', '更新'],
      ...s.listTodos(1_000_000).map(t =>
        [t.task_key, t.title, t.description, t.project_name, t.priority, t.status, t.due, t.repeat, at(t.created_at), at(t.updated_at)]),
    ].map(csvLine).join(''))
    for (const [i, n] of s.listNotes().entries()) {
      const title = cutBytes(oneLine(n.title, 60).replace(NOT_IN_NAMES, ' '), 60)
      await add(`可读/笔记/${String(i + 1).padStart(3, '0')} ${title}.md`, `# ${n.title}\n\n${n.content}\n`)
    }
    for (const r of s.listReports()) await add(`可读/日报/${r.report_date.replace(NOT_IN_NAMES, '-')}.md`, `${r.content_markdown}\n`)
  } finally {
    s.close()
  }
}

/** Whether a file of a backup is for the workstation. The others are for the user to read. */
function wanted({name, regular}: ZipEntry): boolean {
  if ([MANIFEST, FLOW_DB, OWN_DB, SETTINGS, CONNECTORS].includes(name)) return true
  if (!/^(?:files|knowledge)\//.test(name) || !regular) return false
  if (/[\\\0]/.test(name) || name.split('/').some(p => p === '' || p === '.' || p === '..')) throw new Fault(`备份里有不该有的路径 ${JSON.stringify(name)}`)
  return true
}

/**
 * Puts the data of the backup from in the place of what is there, which it moves to a directory that it returns. The
 * daemon must not run. After an error everything is as it was, or the error says where the data is. password is asked for an
 * encrypted backup.
 */
export async function restore(
  signal: AbortSignal, home: string, db: string, given: string, now: Date, password: (failed: boolean) => Promise<string> = async () => '',
): Promise<string> {
  mkdirSync(home, {recursive: true, mode: 0o700})
  const unlock = tryLock(lockPath(home))
  if (!unlock) throw new Fault('工作站还在运行，先运行 work-agent flow stop')
  try {
    const tmp = mkdtempSync(join(home, 'restore-'))
    try {
      let from = given
      if (there(given) && isSealed(given)) {
        from = join(tmp, 'opened.zip')
        const wrong = await attempt(async () => unseal(signal, given, from, await password(false)))
        if (wrong !== undefined) {
          if (signal.aborted) throw wrong
          await unseal(signal, given, from, await password(true)) // the one stored here may be newer than the backup
        }
      }
      const found = await unpackAll(signal, from, tmp)
      return replace(tmp, join(backupDir(home), `before-${stamp(now)}`), [
        {name: FLOW_DB, to: join(home, FLOW_DB)},
        // A backup without it is from a computer that has none.
        ...(found.has(OWN_DB) ? [{name: OWN_DB, to: db}] : []),
        {name: SETTINGS, to: choicesPath(home)},
        {name: CONNECTORS, to: join(home, CONNECTORS)},
        {name: 'files', to: join(home, 'files')},
        {name: 'knowledge', to: pagesDir(home)},
      ], found)
    } finally {
      rmSync(tmp, {recursive: true, force: true})
    }
  } finally {
    unlock()
  }
}

/** Unpacks and checks a backup. Returns what is in it, by the first part of the names. */
async function unpackAll(signal: AbortSignal, from: string, tmp: string): Promise<Set<string>> {
  let zip: ZipReader
  try {
    zip = new ZipReader(from)
  } catch (e) {
    throw wrap(`打不开备份 ${from}`, e)
  }
  const found = new Set<string>()
  try {
    for (const e of zip.entries.filter(wanted)) {
      const to = join(tmp, e.name)
      mkdirSync(dirname(to), {recursive: true, mode: 0o700})
      await zip.unpack(signal, e, to)
      found.add(e.name.split('/')[0]!)
    }
  } finally {
    zip.close()
  }
  if (!found.has(FLOW_DB) || kindOf(join(tmp, MANIFEST)) !== KIND) throw new Fault(`${from} 不是工作站的备份`)
  for (const name of [FLOW_DB, OWN_DB]) {
    if (!found.has(name)) continue
    try {
      checkDB(join(tmp, name))
    } catch (e) {
      throw wrap(`备份里的 ${name} 坏了`, e)
    }
  }
  return found
}

function kindOf(manifest: string): unknown {
  try {
    return statSync(manifest).size < 1 << 16 ? (JSON.parse(readFileSync(manifest, 'utf8')) as {Kind?: unknown} | null)?.Kind : undefined
  } catch {
    return undefined
  }
}

function checkDB(path: string): void {
  const db = new Database(path, {readwrite: true})
  try {
    const [says] = Object.values(db.query<Record<string, string>, []>('PRAGMA quick_check(1)').get() ?? {})
    if (says !== 'ok') throw new Fault(says ?? '检查没有结果')
  } finally {
    db.close()
  }
}

/**
 * Moves what is at the places to aside, and what was found from tmp to the places. If a step fails, those before it are
 * undone. Without an await, so that Ctrl-C cannot end the program in the middle.
 * shortcut: a rename does not leave its file system, so a db_path on another one is refused; copy it when somebody needs that.
 */
function replace(tmp: string, aside: string, places: readonly {name: string; to: string}[], found: ReadonlySet<string>): string {
  mkdirSync(dirname(aside), {recursive: true, mode: 0o700})
  mkdirSync(aside, {mode: 0o700}) // never one that is there: the data of an earlier restore may be in it
  const moved: [from: string, to: string][] = []
  const move = (from: string, to: string) => {
    disk.rename(from, to)
    moved.push([from, to])
  }
  try {
    for (const {name, to} of places) {
      // A log left behind would be applied to the new file.
      for (const end of ['', '-wal', '-shm']) if (there(to + end)) move(to + end, join(aside, name + end))
      if (!found.has(name)) continue
      mkdirSync(dirname(to), {recursive: true, mode: 0o700})
      move(join(tmp, name), to)
    }
    return aside
  } catch (e) {
    const stuck: unknown[] = []
    for (const [from, to] of moved.reverse()) {
      try {
        disk.rename(to, from)
      } catch (again) {
        stuck.push(again)
      }
    }
    if (stuck.length > 0) throw wrap(`没有恢复完，原来的数据在 ${aside}`, joinErrors(e, ...stuck))
    try {
      rmdirSync(aside)
    } catch {
      // An empty directory does no harm.
    }
    throw new Fault(`没有恢复，现在的数据没有动: ${text(e)}`, [], e)
  }
}

export const backupRoutes = (d: Daemon): Routes => ({
  'POST /ui/backup': async () => ({Path: await backup(d.signal, d.home, d.runner.cfg.storage.db_path, new Date())}),
})
