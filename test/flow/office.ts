import {onTestFinished} from 'bun:test'
import {readdirSync} from 'node:fs'
import {join} from 'node:path'
import {configOf} from '../../src/config.ts'
import {Daemon, desktop} from '../../src/flow/daemon.ts'
import {openDesk, type Desk} from '../../src/flow/desk.ts'
import {newMessage, type DeskStore, type Message} from '../../src/flow/deskstore.ts'
import type {Engine} from '../../src/flow/engine.ts'
import {Store} from '../../src/flow/store.ts'
import {isRepo} from '../../src/flow/repos.ts'
import {never, place, tempDir} from './git.ts'
import {newRig, wantCode, type Rig} from './rig.ts'

export const HOUR = 3_600_000
export const ago = (hours: number): Date => new Date(Date.now() - hours * HOUR)

/** Stores a message in Telegram from who in the chat 群<chat>. */
export function say(s: DeskStore, message_id: string, chat: string, who: string, text: string, created_at: Date, given: Partial<Message> = {}): void {
  s.saveMessage(newMessage({platform: 'telegram', chat_id: chat, chat_name: `群${chat}`, sender_name: who, message_id, text, created_at, ...given}))
}

export interface Office {
  r: Rig
  own: DeskStore
  link: string
  /** Sends body as JSON, checks the status and returns the answer. */
  call<T = unknown>(method: string, path: string, body?: unknown, code?: number): Promise<T>
}

/** A rig with personal data of its own and a page that is logged in. */
export async function newOffice(): Promise<Office> {
  const r = await newRig()
  await r.stop()
  r.cfg.storage.db_path = join(tempDir(), 'own.db') // the first daemon may have made a report by now
  r.store.setPref('daily', {Morning: '', Evening: '', Weekend: false}) // nothing that depends on the time of the day
  await r.serve()
  await r.c.open()
  const link = await r.page()
  const call = async <T>(method: string, path: string, body: unknown = {}, code = 200) =>
    JSON.parse(wantCode(`${method} ${path}`, await r.ask(link, method, path, body), code).body) as T
  return {r, own: r.own(), link, call}
}

/** A daemon that does not run, with personal data and the repositories in root. told has its notifications. */
export function deskDaemon(engines: Record<string, Engine> = {}, root = ''): {d: Daemon; k: Desk; told: string[]} {
  const home = tempDir()
  const store = new Store(join(home, 'flow.db'))
  const cfg = configOf({storage: {db_path: join(home, 'own.db')}, dispatcher: {workspace_root: root}})
  if (root !== '') cfg.dispatcher.repos = readdirSync(root).map(n => join(root, n)).filter(isRepo).map(p => place(p))
  const k = openDesk(cfg, store)!
  const told: string[] = []
  const before = desktop.notify
  desktop.notify = async what => { told.push(what) }
  onTestFinished(() => {
    desktop.notify = before
    k.store.close()
    store.close()
  })
  return {d: new Daemon(never, store, engines, cfg, {path: '', hash: ''}, home, () => {}, k), k, told}
}

/** Has fn see the local time of a zone. */
export function inZone<T>(zone: string, fn: () => T): T {
  const before = process.env.TZ
  process.env.TZ = zone
  try {
    return fn()
  } finally {
    if (before === undefined) process.env.TZ = 'UTC' // what bun test uses; without a value the zone would stay
    else process.env.TZ = before
  }
}
