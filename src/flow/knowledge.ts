import {lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parse as parseYAML, stringify} from 'yaml'
import {Fault, text} from '../errors.ts'
import {Mutex} from '../sync.ts'
import {checkLength, cutBytes} from './api.ts'
import {oneLine} from './history.ts'
import {isSet, NEVER, pageTypes, type PageType} from './types.ts'
import {git} from './workspace.ts'

// What the user knows, as one Markdown file for each page, so that every editor and agent can read it. The names in the
// front matter are those of the Open Knowledge Format. Nothing else is stored: what the page shows is read from the files.

/** Where a statement comes from. [^1] in the text is the first one. */
export interface Evidence {
  /** repo://<name>/<path>#L1-L9, session://<tool>/<id>, or #msg/… for what the workstation has. */
  resource: string
  /** The words it rests on. Of code, they have to stay in the file; '' once the user has vouched for the statement. */
  quote: string
}

export interface Page {
  /** The name of the file without .md, '' for a new page. */
  ID: string
  Type: PageType
  Title: string
  Body: string
  Repo: string
  /** Nobody has checked what is there now. */
  Draft: boolean
  /** An agent wrote it. */
  Agent: boolean
  At: Date
  Checked: Date
  Sources: Evidence[]
}

const maxPage = 256 << 10
const USER = 'human:me'
const AGENT = 'work-agent/claude'

export const pagesDir = (home: string): string => join(home, 'knowledge')

/** Only fields of these shapes count, because the user may have written them by hand. */
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const time = (v: unknown): Date => {
  const t = new Date(str(v))
  return Number.isNaN(t.getTime()) ? NEVER : t
}

const FRONT = /^\ufeff?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

/** Splits a file. A front matter that cannot be read stays in the text, so that saving the page does not lose it. */
function split(content: string): {meta: Record<string, unknown>; body: string} {
  const m = FRONT.exec(content)
  if (m) {
    try {
      return {meta: obj(parseYAML(m[1]!)), body: content.slice(m[0].length).trim()}
    } catch {
      // Not YAML.
    }
  }
  return {meta: {}, body: content.trim()}
}

export function parsePage(ID: string, content: string, changed: Date): Page {
  const {meta, body} = split(content)
  const made = obj(meta.generated)
  const At = isSet(time(made.at)) ? time(made.at) : changed
  const Checked = arr(meta.verified).map(obj).filter(v => str(v.by).startsWith('human:')).map(v => time(v.at))
    .reduce((a, b) => (a > b ? a : b), NEVER)
  const Agent = str(made.by) !== '' && !str(made.by).startsWith('human:')
  return {
    ID, Type: pageTypes.find(t => t === meta.type) ?? '说明', Title: str(meta.title) || ID, Body: body, Repo: str(meta.repo), Draft: Agent && Checked < At,
    Agent, At, Checked, Sources: arr(meta.sources).map(obj).map(s => ({resource: str(s.resource), quote: str(s.quote)})),
  }
}

/** Keeps what else the user has put into the front matter of old. */
function formatPage(p: Page, old: string): string {
  const meta = {
    ...split(old).meta, type: p.Type, title: p.Title, repo: p.Repo || undefined, status: p.Draft ? 'draft' : 'stable',
    generated: {by: p.Agent ? AGENT : USER, at: p.At.toISOString()},
    verified: isSet(p.Checked) ? [{by: USER, at: p.Checked.toISOString()}] : undefined,
    sources: p.Sources.length > 0 ? p.Sources.map((s, i) => ({id: String(i + 1), resource: s.resource, quote: s.quote || undefined})) : undefined,
  }
  return `---\n${stringify(meta, {lineWidth: 0})}---\n\n${p.Body.trim()}\n`
}

const fileOf = (home: string, id: string): string => {
  if (id === '' || id.startsWith('.') || /[/\\\0]/.test(id)) throw new Fault('没有这一页', 'input')
  return join(pagesDir(home), `${id}.md`)
}

/** The content and the time of a page's file, undefined without one. A link could lead anywhere, so it is no page. */
function read(home: string, id: string): {content: string; at: Date} | undefined {
  const path = fileOf(home, id)
  const s = lstatSync(path, {throwIfNoEntry: false})
  return s?.isFile() && s.size <= 2 * maxPage ? {content: readFileSync(path, 'utf8'), at: s.mtime} : undefined
}

export function getPage(home: string, id: string): Page {
  const f = read(home, id)
  if (!f) throw new Fault('这一页已经不在了', 'input')
  return parsePage(id, f.content, f.at)
}

/** All pages, the last written first. */
export function listPages(home: string): Page[] {
  let names: string[] = []
  try {
    names = readdirSync(pagesDir(home)).filter(n => n.endsWith('.md') && !n.startsWith('.'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  return names.flatMap(n => {
    const id = n.slice(0, -3)
    const f = read(home, id)
    return f ? [parsePage(id, f.content, f.at)] : []
  }).sort((a, b) => b.At.getTime() - a.At.getTime())
}

export function searchPages(home: string, q: string): Pick<Page, 'ID' | 'Title' | 'Type'>[] {
  const terms = q.toLowerCase().split(/\s+/u).filter(t => t !== '')
  if (terms.length === 0) return []
  return listPages(home).filter(p => terms.every(t => `${p.Title}\n${p.Body}\n${p.Repo}`.toLowerCase().includes(t))).slice(0, 8)
    .map(({ID, Title, Type}) => ({ID, Title, Type}))
}

const writing = new Mutex()

/** Records the folder in its own git history. Without that a page is still saved, only the way back is missing. */
async function record(dir: string, what: string): Promise<void> {
  try {
    if (!lstatSync(join(dir, '.git'), {throwIfNoEntry: false})) await git(dir, 'init', '-q')
    await git(dir, 'add', '-A')
    if (await git(dir, 'status', '--porcelain') === '') return
    await git(dir, '-c', 'user.name=work-agent', '-c', 'user.email=work-agent@localhost', 'commit', '-q', '-m', what)
  } catch (e) {
    console.error(`[flow] 知识库的历史没记下: ${text(e)}`)
  }
}

/** Changes the folder, with what somebody else changed before in a record of its own. */
const change = <T>(home: string, what: string, fn: (dir: string) => T): Promise<T> => writing.with(async () => {
  const dir = pagesDir(home)
  mkdirSync(dir, {recursive: true, mode: 0o700})
  await record(dir, '在别处改的')
  const made = fn(dir)
  await record(dir, what)
  return made
})

/** A name for a new page that files, links and Obsidian take. */
function nameOf(home: string, title: string): string {
  const base = cutBytes(oneLine(title, 60).replace(/[/\\:*?"<>|\x00-\x1f\s()[\]#^%]+/g, '-'), 120).replace(/^[-.]+|[-.]+$/g, '') || '没有标题'
  let name = base
  for (let n = 2; lstatSync(fileOf(home, name), {throwIfNoEntry: false}); n++) name = `${base}-${n}`
  return name
}

/** Writes a page and returns it with its ID. */
export function savePage(home: string, given: Page): Promise<Page> {
  const p = {...given, Title: oneLine(given.Title, 200)}
  if (p.Title === '') throw new Fault('写一个标题', 'input')
  if (p.Body.trim() === '') throw new Fault('还没写内容', 'input')
  checkLength('内容', p.Body, maxPage)
  return change(home, `${given.ID === '' ? '新增' : '修改'} ${p.Title}`, dir => {
    const old = p.ID === '' ? undefined : read(home, p.ID)
    if (p.ID === '') p.ID = nameOf(home, p.Title)
    const tmp = join(dir, '.new') // first complete, because an editor may be watching
    writeFileSync(tmp, formatPage(p, old?.content ?? ''), {mode: 0o600})
    renameSync(tmp, fileOf(home, p.ID))
    return p
  })
}

export const deletePage = (home: string, id: string): Promise<void> => change(home, `删除 ${getPage(home, id).Title}`, () => rmSync(fileOf(home, id)))

/** The lines of a text that say something, without their indentation, and which lines they are. */
function linesOf(content: string): {joined: string; numbers: number[]} {
  const lines = content.split('\n').map((l, i) => ({l: l.trim().replace(/\s+/g, ' '), n: i + 1})).filter(x => x.l !== '')
  return {joined: lines.map(x => x.l).join('\n'), numbers: lines.map(x => x.n)}
}

/**
 * Finds the quote in content and returns its first and last line. Spaces and empty lines do not count. A quote of a few
 * signs would be found anywhere, so it proves nothing.
 */
export function locate(content: string, quote: string): [number, number] | undefined {
  const q = linesOf(quote).joined
  if (q.replace(/[^\p{L}\p{N}]/gu, '').length < 6) return undefined
  const {joined, numbers} = linesOf(content)
  const at = joined.indexOf(q)
  if (at < 0) return undefined
  const line = (end: number) => numbers[joined.slice(0, end).split('\n').length - 1]!
  return [line(at), line(at + q.length)]
}

/** The repository and the path of a source in code, undefined for another one. */
export function codeOf(resource: string): {repo: string; path: string} | undefined {
  const m = /^repo:\/\/([^/]+)\/(.+?)(?:#L\d+(?:-L\d+)?)?$/.exec(resource)
  return m ? {repo: m[1]!, path: m[2]!} : undefined
}
