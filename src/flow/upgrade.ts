import {spawn} from 'node:child_process'
import {chmodSync, closeSync, copyFileSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {attempt, Fault, text, wrap} from '../errors.ts'
import {environ, killGroup, runGroup} from '../proc.ts'
import {sleep, within} from '../sync.ts'
import type {Routes} from './api.ts'
import {backup} from './backup.ts'
import {connect, lockFree, spawnDaemon, stopDaemon} from './client.ts'
import {endLeft} from './crash.ts'
import {selfVersion, writePrivate, type Daemon} from './daemon.ts'
import {lastPart} from './engine.ts'
import {gitLine} from './repo.ts'

// Puts another build in the place of the running program. A process of its own does it, because the daemon has to stop.

/** Milliseconds until a new program has to answer. Tests shorten it. */
export const upgradeWait = {ms: 30_000}
/** Set for the command that the page starts, which has no terminal. */
export const FROM_PAGE = 'WORK_AGENT_FROM_PAGE'

/** What came of an upgrade. The next daemon tells it. */
export interface UpgradeResult { At: string; OK: boolean; Text: string }
export const upgradePath = (home: string): string => join(home, 'upgrade.json')
const oldOf = (program: string): string => `${program}.old`
/** Where the page has it built. It is copied from there. */
const builtOf = (program: string): string => `${program}.new`

/** The program as a file, '' when it runs from its sources. */
const program = (): string => (Bun.isStandaloneExecutable ? process.execPath : '')

interface Upgrade { home: string; config: string; db: string; program: string; file: string }

/**
 * Tries the program at o.file, backs up, stops the daemon, puts the file in the place of o.program and starts it. If it
 * does not answer, the old program comes back and an error says why. The old one stays next to the new one.
 */
export async function upgrade(signal: AbortSignal, o: Upgrade): Promise<string> {
  const file = resolve(o.file)
  if (!statSync(file, {throwIfNoEntry: false})?.isFile()) throw new Fault(`没有这个文件: ${file}`)
  if (readFileSync(file).equals(readFileSync(o.program))) throw new Fault('和正在用的一模一样，不用换')
  const next = `${o.program}.next`
  try {
    copyFileSync(file, next) // first, because file may be the old program, which is replaced
    chmodSync(next, 0o755)
    const ran = await runGroup(within(signal, 30_000), {argv: [next, 'version'], cwd: o.home, env: environ()})
    if (ran.error ?? ran.exit) throw wrap('新的程序跑不起来，没有换', ran.error ?? ran.exit)
    if (!/^work-agent \S+\s*$/.test(ran.stdout)) throw new Fault('这个文件不是 work-agent，没有换')
    const saved = await backup(signal, o.home, o.db, new Date())
    await stopDaemon(o.home, false)
    const failed = await attempt(async () => {
      const {atime, mtime} = statSync(o.program)
      copyFileSync(o.program, oldOf(o.program)) // a copy, so that there is a program at every moment
      utimesSync(oldOf(o.program), atime, mtime) // the page shows it
      renameSync(next, o.program)
      await startAndCheck(o)
    })
    if (failed === undefined) return `换好了。原来的留在 ${oldOf(o.program)}，换之前的备份在 ${saved}。`
    const stuck = await attempt(async () => {
      if (!existsSync(next)) { // it was put in place
        renameSync(o.program, `${o.program}.bad`)
        renameSync(oldOf(o.program), o.program)
      }
      await startAndCheck(o)
    })
    if (stuck !== undefined) throw new Fault(`新的起不来，换回原来的也没成: ${text(stuck)}\n程序在 ${dirname(o.program)}，换之前的备份在 ${saved}。新的起不来是因为: ${text(failed)}`)
    throw new Fault(`新的起不来，已经换回原来的，数据没有动。换之前的备份在 ${saved}。\n${text(failed)}`)
  } finally {
    rmSync(next, {force: true})
  }
}

/** Starts o.program as the daemon. If it does not answer in time, nothing of it is left. */
async function startAndCheck(o: Upgrade): Promise<void> {
  const from = logSize(o.home)
  const pid = await spawnDaemon(o.home, o.config, [o.program])
  for (const end = Date.now() + upgradeWait.ms; Date.now() < end; await sleep(100)) {
    if ((await attempt(() => connect(o.home))) === undefined) return
  }
  killGroup(pid, 'SIGTERM')
  for (let i = 0; i < 100 && !lockFree(o.home); i++) await sleep(100)
  const stuck = !lockFree(o.home)
  killGroup(pid, 'SIGKILL')
  if (stuck) endLeft(o.home) // its agents would go on in the worktrees
  let log = ''
  await attempt(() => { log = readFileSync(join(o.home, 'daemon.log')).subarray(from).toString() })
  throw new Fault(`${upgradeWait.ms / 1000} 秒没有回应\n${lastPart(log)}`.trim())
}

const logSize = (home: string): number => statSync(join(home, 'daemon.log'), {throwIfNoEntry: false})?.size ?? 0

/** Runs upgrade and leaves its result for the next daemon. */
export async function upgradeNow(signal: AbortSignal, o: Omit<Upgrade, 'program'>, fromPage: boolean): Promise<string> {
  if (program() === '') throw new Fault('现在是直接从源码运行的，不用换：重新启动就是新的')
  let Text = ''
  const failed = await attempt(async () => { Text = await upgrade(signal, {...o, program: program()}) })
  if (fromPage && o.file === builtOf(program())) rmSync(o.file, {force: true})
  writePrivate(upgradePath(o.home), {At: new Date().toISOString(), OK: failed === undefined, Text: failed === undefined ? Text : text(failed)} satisfies UpgradeResult)
  if (failed !== undefined) throw failed
  return Text
}

/** Source is the directory that the program was built in, '' if that is not known. The times are '' if not known. */
export interface UpgradeInfo { Program: string; Version: string; Built: string; Source: string; Commit: string; Old: string; Doing: string }

/** The directory with the sources of the program, if it lies in dist of one. */
function sourceOf(path: string): string {
  const root = dirname(dirname(path))
  try {
    const {name} = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {name?: string}
    return basename(dirname(path)) === 'dist' && name === 'work-agent' ? root : ''
  } catch {
    return ''
  }
}

const changedAt = (path: string): string => statSync(path, {throwIfNoEntry: false})?.mtime.toISOString() ?? ''

export async function upgrading(d: Daemon): Promise<UpgradeInfo> {
  const Program = program()
  const Source = Program === '' ? '' : sourceOf(Program)
  let Commit = ''
  if (Source !== '') await attempt(async () => { Commit = await gitLine(Source, 'log', '-1', '--format=%cI') })
  return {Program, Version: selfVersion(), Built: changedAt(Program), Source, Commit, Old: Program === '' ? '' : changedAt(oldOf(Program)), Doing: d.upgrading}
}

/** Builds the program from its sources to a file next to it. The command is the one of package.json. */
async function build(signal: AbortSignal, root: string, to: string): Promise<void> {
  const {scripts} = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {scripts: {build: string}}
  const [bin, ...args] = scripts.build.split(' ')
  const out = args.indexOf('--outfile')
  const bun = Bun.which('bun')
  if (bin !== 'bun' || out < 0) throw new Fault('package.json 里的 build 命令认不出来')
  if (bun === null) throw new Fault('没有找到 bun，没法编译')
  args[out + 1] = to
  const ran = await runGroup(within(signal, 10 * 60_000), {argv: [bun, ...args], cwd: root, env: environ(), merge: true})
  if (ran.error ?? ran.exit) throw new Fault(`没有编译成: ${text(ran.error ?? ran.exit)}\n${lastPart(ran.stdout)}`)
}

/** Has a process of its own put file in the place of the program. It stops this daemon. */
function handOver(d: Daemon, file: string): void {
  const log = openSync(join(d.home, 'daemon.log'), 'a', 0o600)
  try {
    const child = spawn(program(), ['flow', 'upgrade', file, '--config', d.config.path], {
      cwd: d.home, env: {...environ(), WORK_AGENT_FLOW_HOME: d.home, [FROM_PAGE]: '1'}, detached: true, stdio: ['ignore', log, log],
    })
    child.once('error', e => console.error(`[flow] 升级没能开始: ${text(e)}`))
    child.once('exit', () => { d.upgrading = '' }) // still here, so it did not get as far as stopping this daemon
    child.unref()
  } finally {
    closeSync(log)
  }
}

export const upgradeRoutes = (d: Daemon): Routes => ({
  'POST /ui/upgrade': q => {
    const {Back} = q.read<{Back: boolean}>({type: 'object', properties: {Back: {type: 'boolean'}}})
    const path = program()
    if (path === '') throw new Fault('现在是直接从源码运行的，不用换：重新启动就是新的', 'input')
    if (d.upgrading !== '') throw new Fault('正在换', 'input')
    if (!d.runner.idle()) throw new Fault('有任务正在做，等它停下再换', 'input')
    if (Back) {
      if (!existsSync(oldOf(path))) throw new Fault('没有留着上一个版本', 'input')
      d.upgrading = '正在换回上一个版本'
      return handOver(d, oldOf(path))
    }
    const root = sourceOf(path)
    if (root === '') throw new Fault('找不到源码。在终端用 work-agent flow upgrade 新程序的路径', 'input')
    d.upgrading = '正在编译'
    d.work.go(async () => {
      const failed = await attempt(async () => {
        await build(d.signal, root, builtOf(path))
        d.upgrading = '正在换'
        handOver(d, builtOf(path))
      })
      if (failed === undefined || d.signal.aborted) return
      d.upgrading = ''
      d.put({Key: `care|upgrade|${Date.now()}`, Kind: 'care', Title: '没有换版本', Body: text(failed), Link: '#settings/data', TaskID: 0})
      await d.tell(0, '工作站没有换版本，原因在收件箱')
    })
  },
})
