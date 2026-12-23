import {createHash} from 'node:crypto'
import {chmodSync, mkdirSync, readFileSync, statSync, type BigIntStats} from 'node:fs'
import {join as path} from 'node:path'
import type {Config} from '../config.ts'
import {Fault, text, wrap} from '../errors.ts'
import {tryLock} from '../flock.ts'
import {runGroup} from '../proc.ts'
import {decode, type Schema} from '../schema.ts'
import {Mutex, sleep, within} from '../sync.ts'
import {writePrivate} from './daemon.ts'
import {doctor, type Check} from './doctor.ts'
import {cleanEnv, enc, engineNames, newEngines, type Engine, type Installed} from './engine.ts'
import {oneLine} from './history.ts'
import {plain} from './terminal.ts'

/** What was checked. A result counts only for the same engine, version and arguments. */
export interface Identity { engine: string; version: string; args: string }
export interface Diagnosis extends Identity { at: string; checks: Check[] }

const keyOf = (i: Identity): string => `${i.engine} ${i.version} ${i.args}`

const str: Schema = {type: 'string'}
const diagnoses: Schema = {type: 'object', additionalProperties: {type: 'object', properties: {
  engine: str, version: str, args: str, at: str,
  checks: {type: 'array', items: {type: 'object', properties: {name: str, kind: str, ok: {type: 'boolean'}, detail: str}}},
}}}

const isInstalled = (e: Engine): e is Installed => 'bin' in e && 'args' in e

/** A digest of all argument lists that the engine can use, with placeholders. */
export function shape(e: Installed): string {
  const all = [false, true].flatMap(write => ['', 'SESSION'].map(session =>
    e.args({role: '', dir: '', prompt: '', schema: 'SCHEMA', session, write, commands: ['COMMAND']})))
  return createHash('sha256').update(enc(all)).digest('hex').slice(0, 12)
}

const sameFile = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size

/** Remembers what each program answered to --version for as long as its file stays the same. */
export class Versions {
  #lock = new Mutex()
  #seen = new Map<string, {file: BigIntStats; text: string}>()

  async identify(signal: AbortSignal, e: Engine): Promise<Identity> {
    if (!isInstalled(e)) throw new Fault(`${e.name} 不是本机程序，没法检查`)
    const bin = Bun.which(e.bin, {PATH: process.env.PATH ?? ''})
    if (bin === null) throw new Fault(`没有找到引擎 ${e.name}: ${e.bin}`)
    // shortcut: a wrapper that stays the same while the program behind it changes keeps the old version until the
    // daemon restarts; read the version every time if such wrappers get used.
    const file = statSync(bin, {bigint: true})
    return this.#lock.with(async () => {
      let known = this.#seen.get(bin)
      // The inode too, because packages may carry the same fixed time in every version.
      if (!known || !sameFile(known.file, file)) {
        // bin as sessions use it, because a program may look at its name
        const ran = await runGroup(within(signal, 15_000), {argv: [bin, '--version'], cwd: process.cwd(), env: cleanEnv(e.name)})
        const version = oneLine(plain(ran.stdout), 100)
        const problem = ran.error ?? ran.exit
        if (problem || version === '') throw wrap(`读不到 ${e.name} 的版本（${bin} --version）`, problem ?? new Fault('没有输出'))
        known = {file, text: version}
        this.#seen.set(bin, known)
      }
      return {engine: e.name, version: known.text, args: shape(e)}
    }, signal)
  }
}

export const doctorPath = (home: string): string => path(home, 'doctor.json')

export function readDiagnoses(home: string): Record<string, Diagnosis> {
  try {
    return decode<Record<string, Diagnosis>>(diagnoses, JSON.parse(readFileSync(doctorPath(home), 'utf8')), false)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw wrap(`读不了引擎检查的结果 ${doctorPath(home)}`, e)
  }
}

export async function saveDiagnosis(home: string, id: Identity, checks: Check[]): Promise<void> {
  let release = tryLock(path(home, 'doctor.lock'))
  while (!release) {
    await sleep(20)
    release = tryLock(path(home, 'doctor.lock'))
  }
  try {
    writePrivate(doctorPath(home), {...readDiagnoses(home), [keyOf(id)]: {...id, at: new Date().toISOString(), checks} satisfies Diagnosis})
  } finally {
    release()
  }
}

/** The failed checks for a kind of session. checked is false if there were none for it. */
export function fitFor(checks: Check[], kind: 'read' | 'write'): {bad: string[]; checked: boolean} {
  const own = checks.filter(c => c.kind === '' || c.kind === kind)
  return {bad: own.filter(c => !c.ok).map(c => c.name), checked: own.some(c => c.kind === kind)}
}

/** Returns the check for Runner.qualified. It throws if the engine is not fit for such a session. */
export function qualified(engines: Record<string, Engine>, home: string): (engine: string, write: boolean) => Promise<void> {
  const seen = new Versions()
  const always = new AbortController().signal
  return async (name, write) => {
    const e = engines[name]
    if (!e) throw new Fault(`没有引擎 ${name}`)
    const id = await seen.identify(always, e)
    const {bad, checked} = fitFor(readDiagnoses(home)[keyOf(id)]?.checks ?? [], write ? 'write' : 'read')
    if (bad.length === 0 && checked) return
    const why = bad.length > 0 ? `没有通过: ${bad.join('、')}` : '还没有检查过'
    throw new Fault(`引擎 ${name} 的当前版本（${id.version}）不能用于${write ? '写入' : '只读'}会话，${why}。请运行 work-agent flow doctor ${name}`)
  }
}

/** Runs doctor on the named engine and stores the result for the daemon. checks gets the results also if storing fails. */
export async function diagnose(
  signal: AbortSignal, cfg: Config, home: string, name: string, progress: (what: string) => void, checks: Check[] = [],
): Promise<{version: string; checks: Check[]}> {
  mkdirSync(home, {recursive: true, mode: 0o700})
  chmodSync(home, 0o700)
  const e = engineNames.some(n => n === name) ? newEngines(cfg, home)[name] : undefined
  if (!e) throw new Fault(`没有引擎 ${JSON.stringify(name)}，可以检查的有 ${engineNames.join('、')}`)
  const id = await new Versions().identify(signal, e)
  const found = await doctor(signal, e, home, progress)
  if (signal.aborted) throw wrap('检查没有做完，没有保存结果', signal.reason, 'cancelled')
  checks.push(...found)
  let now: Identity | undefined
  let problem: unknown
  try {
    now = await new Versions().identify(signal, e)
  } catch (x) {
    problem = x
  }
  if (!now || keyOf(now) !== keyOf(id)) {
    throw new Fault(`检查期间 ${name} 的版本变了，没有保存结果，请重新运行${problem ? `\n${text(problem)}` : ''}`, [], problem)
  }
  await saveDiagnosis(home, id, checks)
  return {version: id.version, checks}
}
