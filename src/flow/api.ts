import {Fault, chain, isKind, text, wrap} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'
import type {Attachment} from './attach.ts'
import type {Daemon} from './daemon.ts'
import {actions} from './decide.ts'
import {oneLine} from './history.ts'
import {buttons, fill, words} from './page.ts'
import {cardText, plain} from './terminal.ts'
import {repoTitle} from './repos.ts'
import {isFinal, isWaiting, type Assessment, type Mode, type Objection, type State, type Step, type Task} from './types.ts'
import {openUI} from './ui.ts'

/**
 * Changes when a client and a daemon of different builds would misunderstand each other. /api/ping and /api/stop have
 * to stay as they are, because a new client replaces an old daemon with them.
 */
export const apiVersion = 1

// In bytes.
/** Encoded; the limits of the texts are checked after decoding. */
export const maxBody = 2 << 20
export const maxFeedback = 64 << 10
const maxRequest = 256 << 10
const maxReport = 64 << 10
export const maxOutput = 200 << 10
export const maxStepError = 16 << 10

/** An error with the HTTP status that it is answered with. In a client it is a refusal by the daemon. */
export class Refusal extends Fault {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const TOO_LONG = '内容太长'
export const busy = (): Refusal => new Refusal(409, '有任务正在进行，等它停下后再停止 daemon')
export const noAction = (): Refusal => new Refusal(400, '没有这个操作')

export function checkLength(what: string, given: string, max: number): void {
  if (Buffer.byteLength(given) > max) throw new Refusal(413, `${TOO_LONG}：${what}最多 ${max >> 10} KB`)
}

/** The first max bytes of s, without a character that this would cut in two. */
export const cutBytes = (s: string, max: number): string =>
  Buffer.byteLength(s) <= max ? s : new TextDecoder('utf-8', {ignoreBOM: true}).decode(Buffer.from(s).subarray(0, max), {stream: true})

const CUT = '\n…（内容太长，后面的没有给出）'

/** Cuts s to at most max bytes and says so. */
export const shorten = (s: string, max: number): string => (Buffer.byteLength(s) <= max ? s : cutBytes(s, max - Buffer.byteLength(CUT)) + CUT)

export interface Pong { version: string; api: number }

/** What agents and terminals learn about a task. It must never hold a page key or URL. */
export interface Status {
  Task: Task
  Mode: Mode
  /** Null until it is done. */
  Assessment: Assessment | null
  RuleHits: string[]
  Disputes: Objection[]
  /** What the user can choose now. */
  Actions: string[]
  /** Names this content in Client.decide. */
  Digest: string
  /** What the user has to do, '' for nothing. */
  Todo: string
  /** Of the last failed steps, newest first. */
  Errors: string[]
  /** Of a finished investigation. */
  Report: string
}

/** What the terminal shows before a decision. Digest belongs to exactly this Text. */
export interface TextCard {
  Title: string
  Text: string
  Digest: string
  State: State
  Actions: string[]
  /** Text shows the request. */
  CancelRequested: boolean
}

/** Says what the user has to do in a state. */
export function todo(s: State): string {
  if (s === 'AWAITING_APPROVAL') return '等你决定是否开工'
  if (s === 'AWAITING_MERGE') return '等你决定是否合并'
  return s === 'NEEDS_YOU' ? '任务停下了，需要你处理' : ''
}

/**
 * Reports a task in a working state that nothing works on, as after a store failure. working is what the runner said
 * before t was read: a task may have moved on between the two.
 */
const stalled = (d: Daemon, t: Task, working: boolean): boolean =>
  !isWaiting(t.State) && !isFinal(t.State) && !working && !d.runner.working(t.ID) && d.respawn === undefined && !d.runner.held(t.ID)

/** t as the command line and other agents get it. */
const told = (d: Daemon, t: Task, working: boolean): Task => {
  const held = isWaiting(t.State) || isFinal(t.State) || working ? undefined : d.runner.held(t.ID)
  return {...t, Stalled: stalled(d, t, working), RepoTitle: repoTitle(d.runner.cfg, t.Repo), ...(held && {Held: held.Why})}
}

export function list(d: Daemon): Task[] {
  const working = d.runner.busyNow()
  return d.store.listTasks().map(t => told(d, t, working.has(t.ID)))
}

export async function status(d: Daemon, id: number): Promise<Status> {
  const working = d.runner.working(id)
  const {task, version: v, digest} = await d.runner.shown(id)
  const steps = d.store.listSteps(id)
  const done = v.Mode === 'investigate' && task.State === 'DONE'
  const report = done ? steps.findLast(s => s.Role === 'investigator' && s.Error === '' && s.Output !== '') : undefined
  return {
    Task: told(d, task, working), Mode: v.Mode, Assessment: v.N > 0 ? v.Assessment : null, RuleHits: v.RuleHits,
    Disputes: v.Disputes,
    Actions: actions(task, v, d.store.pref(`fix/${id}`) !== undefined), Digest: digest, Todo: todo(task.State),
    Errors: steps.filter(s => s.Error !== '').slice(-3).reverse().map(s => oneLine(s.Error, 500)), Report: shorten(report?.Output ?? '', maxReport),
  }
}

const notWaiting = (state = ''): Fault => new Fault(`任务现在没有需要用户决定的事${state && `：${state}`}`, 'notWaiting')

export async function card(d: Daemon, id: number): Promise<TextCard> {
  const c = await d.runner.shown(id)
  if (!isWaiting(c.task.State)) throw notWaiting(words[c.task.State])
  const v = await fill(d, c)
  return {
    Title: c.task.Title, Text: cardText({...v, Task: told(d, v.Task, false)}), Digest: c.digest, State: c.task.State, Actions: actions(c.task, c.version, d.store.pref(`fix/${id}`) !== undefined),
    CancelRequested: c.task.CancelRequested,
  }
}

/** Returns the steps of a task without their outputs or, if n is given, the nth step with its output. */
export function log(d: Daemon, id: number, n: string | null): Step[] | Step {
  d.store.getTask(id)
  const steps = d.store.listSteps(id).map(s => ({...s, Error: shorten(s.Error, maxStepError)}))
  if (!n) return steps.map(s => ({...s, Output: ''}))
  const s = /^\+?\d+$/.test(n) ? steps[Number(n) - 1] : undefined
  if (!s) throw new Fault(`没有第 ${n} 步，这个任务有 ${steps.length} 步`, 'input')
  return {...s, Output: shorten(s.Output, maxOutput)}
}

/**
 * What the user has to type in the terminal, a word from the title: its first word, the first 4 characters of a title
 * without spaces, or all of a title whose first word is a single character.
 */
export function confirmWord(given: string): string {
  const title = plain(given).trim() // what the user sees, and can type
  const [first = '', ...rest] = title.split(/\s+/u)
  const chars = [...title]
  if (rest.length === 0 && chars.length > 4) return chars.slice(0, 4).join('')
  return [...first].length >= 2 ? first : title
}

export interface DecideRequest {
  ID: number
  Digest: string
  Action: string
  Confirm: string
  Feedback: string
  /** The card showed a cancel request. */
  CancelSeen: boolean
}

/**
 * Serves the terminal command. The confirm word keeps agents from approving by accident or for convenience. It is no
 * protection against a hostile local process: whoever can read daemon.json can also read the title.
 */
export async function decideInTerminal(d: Daemon, q: DecideRequest): Promise<Task> {
  if (!buttons.has(q.Action)) throw noAction()
  checkLength('意见', q.Feedback, maxFeedback)
  const t = d.store.getTask(q.ID)
  if (q.Confirm === '' || q.Confirm !== confirmWord(t.Title)) throw new Refusal(403, '确认词不对，什么都没有改变')
  // The draft stays: the terminal does not offer it. The cancel request is settled if the card showed it.
  return d.runner.decide(d.signal, {taskID: q.ID, digest: q.Digest, action: q.Action, feedback: q.Feedback, cancelRequested: q.CancelSeen})
}

/**
 * Stops the daemon unless something works on a task. again is the config file of a client that found the daemon's rules
 * outdated: then the daemon restarts with it once the running steps are done.
 */
function requestStop(d: Daemon, force: boolean, again: string): void {
  if (!force && !d.runner.idle()) {
    if (again !== '') d.restart(again)
    throw busy()
  }
  d.stop() // a task that is working is resumed by the next daemon
}

export async function start(d: Daemon, repo: string, request: string, files: readonly Attachment[] = [], order?: {After: number; Urgent: boolean}): Promise<Task> {
  checkLength('需求', request, maxRequest)
  return d.runner.start(d.signal, repo, request, files, undefined, order)
}

// How requests are read and answered.

/** A request to a route. */
export class Asked {
  constructor(
    readonly params: Readonly<Record<string, string>>, readonly query: URLSearchParams, readonly body: unknown,
    /** What the browser calls itself. */
    readonly agent = '',
  ) {}

  /** 0, which no task has, when the path has no number. */
  get id(): number {
    return /^\d{1,15}$/.test(this.params.id ?? '') ? Number(this.params.id) : 0
  }

  /** Reads the body. The case of names does not matter, and what is missing or null is empty. */
  read<T>(schema: Schema): T {
    try {
      return readAny<T>(schema, this.body)
    } catch (e) {
      throw wrap('请求不是有效的 JSON', e, 'input')
    }
  }
}

/** Returns what is answered as JSON, or a whole Response. */
export type Handler = (q: Asked) => unknown
/** By method and path, such as `GET /ui/tasks/{id}`. limit is how many bytes the body may have, maxBody by default. */
export type Routes = Record<string, Handler | {limit: number; run: Handler}>

/** Decodes JSON that this or an older version of the program, or a page, has written: names in any case, unknown ones ignored. */
export const readAny = <T>(schema: Schema, v: unknown): T => decode<T>(schema, folded(schema, v), false)

function folded(s: Schema, v: unknown): unknown {
  if (s.type === 'array') return Array.isArray(v) ? v.map(x => folded(s.items, x)) : v
  if (s.type !== 'object' || typeof v !== 'object' || v === null || Array.isArray(v)) return v
  const given = Object.entries(v)
  if (!s.properties) return Object.fromEntries(given.map(([k, x]) => [k, folded(s.additionalProperties as Schema, x)]))
  const names = Object.keys(s.properties)
  return Object.fromEntries(given.flatMap(([k, x]) => {
    const name = names.find(n => n === k) ?? names.find(n => n.toLowerCase() === k.toLowerCase())
    return name === undefined ? [] : [[name, folded(s.properties[name]!, x)]]
  }))
}

/** The HTTP status and the text for an error. */
export function problem(e: unknown): {status: number; error: string} {
  const error = text(e)
  if (isKind(e, 'notFound')) return {status: 404, error: '没有这个任务'}
  for (const x of chain(e)) if (x instanceof Refusal) return {status: x.status, error}
  if (error.startsWith(TOO_LONG)) return {status: 413, error} // from checkFiles
  if (isKind(e, 'notWaiting')) return {status: 409, error}
  if (isKind(e, 'stopping')) return {status: 503, error}
  return {status: isKind(e, 'input') ? 400 : 500, error}
}

const json = (status: number, v: unknown): Response =>
  new Response(JSON.stringify(v ?? null), {status, headers: {'Content-Type': 'application/json; charset=utf-8'}})

async function bodyOf(req: Request, limit: number): Promise<unknown> {
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for await (const part of req.body ?? []) {
      size += part.length
      if (size <= limit) parts.push(part)
      else parts.length = 0 // read on: a client that is still sending would get a closed connection instead of the answer
    }
  } catch (e) {
    throw wrap('请求没有收完', e, 'input')
  }
  if (size > limit) throw new Refusal(413, TOO_LONG)
  try {
    return JSON.parse(Buffer.concat(parts).toString())
  } catch (e) {
    throw wrap('请求不是有效的 JSON', e, 'input')
  }
}

/** Finds the route for a request and answers it. before runs first and throws for those who may not use the routes. */
export function router(routes: Routes, before: (req: Request) => void = () => {}): (req: Request, url: URL) => Promise<Response | undefined> {
  const table = Object.entries(routes).map(([pattern, h]) => {
    const [method = '', path = ''] = pattern.split(' ')
    const {limit, run} = typeof h === 'function' ? {limit: maxBody, run: h} : h
    return {method, path: new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`), limit, run}
  })
  return async (req, url) => {
    const method = req.method === 'HEAD' ? 'GET' : req.method
    const here = table.flatMap(r => {
      const m = r.path.exec(url.pathname)
      return m ? [{...r, groups: m.groups ?? {}}] : []
    })
    if (here.length === 0) return undefined
    const r = here.find(x => x.method === method)
    if (!r) return new Response('Method Not Allowed', {status: 405, headers: {Allow: here.map(x => x.method).join(', ')}})
    try {
      before(req)
      const params = Object.fromEntries(Object.entries(r.groups).map(([k, v]) => [k, decodeURIComponent(v)]))
      const answer = await r.run(new Asked(params, url.searchParams, method === 'POST' ? await bodyOf(req, r.limit) : undefined, req.headers.get('user-agent') ?? ''))
      return answer instanceof Response ? answer : json(200, answer)
    } catch (e) {
      const {status, error} = problem(e)
      return json(status, {error})
    }
  }
}

const str: Schema = {type: 'string'}
const bool: Schema = {type: 'boolean'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})

export const apiRoutes = (d: Daemon, version: string): Routes => ({
  'GET /api/ping': (): Pong => ({version, api: apiVersion}),
  'POST /api/stop': q => {
    const {Force, Restart} = q.read<{Force: boolean; Restart: string}>(obj({Force: bool, Restart: str}))
    requestStop(d, Force, Restart)
  },
  'GET /api/tasks': () => list(d),
  'POST /api/tasks': async q => {
    const {Repo, Request: request} = q.read<{Repo: string; Request: string}>(obj({Repo: str, Request: str}))
    return told(d, await start(d, Repo, request), true)
  },
  'GET /api/tasks/{id}': q => status(d, q.id),
  'GET /api/tasks/{id}/card': q => card(d, q.id),
  'GET /api/log/{id}': q => log(d, q.id, q.query.get('step')),
  'POST /api/tasks/{id}/draft': q => {
    const {Text} = q.read<{Text: string}>(obj({Text: str}))
    checkLength('意见', Text, maxFeedback)
    d.runner.saveDraft(q.id, Text)
  },
  'POST /api/tasks/{id}/cancel': q => d.requestCancel(q.id),
  'POST /api/tasks/{id}/open': async q => {
    const {task} = await d.runner.shown(q.id)
    if (!isWaiting(task.State)) throw notWaiting()
    await openUI(d, task.ID)
    return 'opened'
  },
  'POST /api/open': async () => {
    await openUI(d, 0)
    return 'opened'
  },
  'POST /api/decide': q => decideInTerminal(d, q.read<DecideRequest>(obj({
    ID: {type: 'integer'}, Digest: str, Action: str, Confirm: str, Feedback: str, CancelSeen: bool,
  }))),
})
