import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Fault, text} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {checkLength, shorten, type Routes} from './api.ts'
import type {Daemon} from './daemon.ts'
import {runJSON} from './engine.ts'
import {oneLine} from './history.ts'
import {codeOf, deletePage, getPage, listPages, locate, savePage, type Evidence, type Page} from './knowledge.ts'
import {dropTree} from './parts.ts'
import {block, listOf, strictObject} from './prompts.ts'
import {repoPath} from './repos.ts'
import {checkLinks} from './settings.ts'
import {addDays, dayText, midnight} from './todos.ts'
import {NEVER, pageTypes, type PageType} from './types.ts'
import {branchCommit, git, newWorktree} from './workspace.ts'

// Pages that an agent writes: from the code, from a session, or again after the code has changed. Each statement needs
// words that the program finds in the source; the others are left out. The user decides what stays.

export const STUDY = 'study'
const ASKED = 'asked'
const maxPages = 3
const sessionTimeout = 10 * 60_000

export interface Study {
  Kind: 'code' | 'session' | 'check'
  Title: string
  Repo: string
  /** Of a session. */
  Tool: string
  Session: string
  /** The one that is checked again. */
  Page: string
  State: 'running' | 'failed'
  Problem: string
  At: string
}

const RULES = `- 每一页由 points 组成，每条一两句话。最多 8 条，只留回答这个问题要的。第一条直接给结论，后面的按读的人需要的顺序写。写给几个月后忘了细节的用户看，用中文，不要客套。
- 每条都要有 evidence：quote 从来源里逐字复制，一到八行，要能证明这句话。程序会去来源里找 quote，找不到的那条会被删掉。
- type：说明（现在是怎样的）、做法（一步步怎么做）、决定（为什么这样选、否掉了什么）、故障（现象、原因、修法）。
- 不要写密钥、密码、token 和个人隐私，quote 里也不要有。`

export const codePrompt = `用户对这个仓库有一个问题。阅读当前目录里的代码，回答它，写成知识库里的一页，以后不用再查。你只能读，不能改任何文件。
- 只写代码里能证明的。没查到就少写，不要猜。写原因和规则，不要罗列文件和函数签名。
- evidence 的 path 是相对仓库根目录的文件路径。
- 只给一页。代码里完全没有答案，pages 就给空数组。
${RULES}`

export const checkPrompt = `知识库里的 page 是以前根据这个仓库的代码写的，changed 是现在代码里已经找不到的依据。阅读当前目录里的代码，重新写出这一页：还对的保留，不对的改掉，不再成立的删掉。你只能读，不能改任何文件。
- 标题不变，除非它说的已经不对。只给一页。
- evidence 的 path 是相对仓库根目录的文件路径。sources 里不是代码的依据可以照抄 quote，path 写空字符串。
${RULES}`

export const sessionPrompt = `session 是用户和编程 agent 的一次会话。找出以后还用得上、又很难从代码里看出来的东西，写成知识库的页面。
- 值得写的：用户纠正了 agent 的地方；失败后修好并且验证过的问题；选了什么、否掉了什么、为什么；部署或排查的步骤；业务规则。
- 不要写：做了哪些改动的流水账，函数和文件清单，只对这次有用的事，没有验证过的猜测。
- 多数会话没有什么可写，这时 pages 给空数组。最多 ${maxPages} 页，一页一件事。
- evidence 的 path 写空字符串，quote 从会话里复制。
${RULES}`

const str: Schema = {type: 'string'}
interface Written { type: PageType; title: string; points: {text: string; evidence: {path: string; quote: string}[]}[] }
const writtenSchema = strictObject({pages: listOf({
  type: {type: 'string', enum: [...pageTypes]}, title: str, points: listOf({text: str, evidence: listOf({path: str, quote: str})}),
})})

/** What looks like a secret. Something harmless that is left out costs little. */
const SECRET = new RegExp('-----BEGIN|\\b(?:sk|ghp|gho|glpat|xox[abp]|AKIA)[-_]?[A-Za-z0-9_-]{14,}|' +
  '(?:api_?(?:key|hash)|secret|token|passw(?:or)?d|密码|密钥)["\'`]?\\s*(?:[:=：]|是)\\s*["\'`]?(?=[^\\s"\'`]*\\d)[\\w+/=.-]{8,}', 'i')

/** Finds the evidence and says what it is called on the page, undefined if it is not there. */
type Find = (path: string, quote: string) => Promise<Evidence | undefined>

/** Makes the text of a page. Links come only from the program, because the words may be those of somebody else. */
export async function compose(w: Written, find: Find): Promise<Pick<Page, 'Body' | 'Sources'> | undefined> {
  const Sources: Evidence[] = []
  const said: string[] = []
  for (const p of w.points) {
    const line = p.text.trim().replace(/\s*\n\s*/g, ' ').replaceAll('](', '] (').replaceAll('[^', '[')
    if (line === '' || SECRET.test(line)) continue
    const marks = new Set<number>()
    for (const e of p.evidence) {
      const s = SECRET.test(e.quote) ? undefined : await find(e.path, e.quote)
      if (!s) continue
      let n = Sources.findIndex(x => x.resource === s.resource && x.quote === s.quote)
      if (n < 0) n = Sources.push(s) - 1
      marks.add(n + 1)
    }
    if (marks.size > 0) said.push(`${said.length > 0 ? '- ' : ''}${line}${[...marks].map(n => `[^${n}]`).join('')}`)
  }
  if (said.length === 0) return undefined
  return {Body: [said[0], said.slice(1).join('\n')].join('\n\n').trim(), Sources}
}

/** The text of a file at a commit, undefined without one. */
async function fileAt(repo: string, commit: string, file: string): Promise<string | undefined> {
  if (file === '' || file.startsWith('/') || file.split('/').includes('..')) return undefined
  return git(repo, 'show', `${commit}:${file}`).catch(() => undefined)
}

const inCode = (repo: string, path: string, commit: string): Find => async (given, quote) => {
  const file = given.replace(/^\.\//, '')
  const content = await fileAt(path, commit, file)
  const at = content === undefined ? undefined : locate(content, quote)
  return at && {resource: `repo://${repo}/${file}#L${at[0]}${at[1] > at[0] ? `-L${at[1]}` : ''}`, quote}
}

async function baseOf(d: Daemon, given: string): Promise<{repo: string; path: string; commit: string}> {
  const {name: repo, path} = repoPath(d.runner.cfg, given)
  return {repo, path, commit: await branchCommit(path, await d.runner.baseBranch(repo))}
}

/** The files that pages quote, at the last commit that was asked for. */
const read = new Map<string, {commit: string; files: Map<string, string | undefined>}>()

/** Returns for each page the sources in code, counted from 1, whose words are not there any more. Nothing is said of a repository that is gone. */
export async function changedSources(d: Daemon, pages: readonly Page[]): Promise<Map<string, number[]>> {
  const bases = new Map<string, Promise<{path: string; commit: string} | undefined>>()
  const gone = async (s: Evidence): Promise<boolean> => {
    const c = codeOf(s.resource)
    if (!c || s.quote === '') return false
    if (!bases.has(c.repo)) bases.set(c.repo, baseOf(d, c.repo).catch(() => undefined))
    const base = await bases.get(c.repo)
    if (!base) return false
    let known = read.get(base.path)
    if (known?.commit !== base.commit) read.set(base.path, known = {commit: base.commit, files: new Map()})
    if (!known.files.has(c.path)) known.files.set(c.path, await fileAt(base.path, base.commit, c.path))
    const content = known.files.get(c.path)
    return content === undefined || locate(content, s.quote) === undefined
  }
  const out = new Map<string, number[]>()
  for (const p of pages) {
    const numbers: number[] = []
    for (const [i, s] of p.Sources.entries()) if (await gone(s)) numbers.push(i + 1)
    if (numbers.length > 0) out.set(p.ID, numbers)
  }
  return out
}

const drafted = (given: Partial<Page>): Page => ({
  ID: '', Type: '说明', Title: '', Body: '', Repo: '', Draft: true, Agent: true, At: new Date(), Checked: NEVER, Sources: [], ...given,
})

/** Works in a copy of the base branch, where nothing is that git does not know, such as a file with passwords. */
async function fromCode(d: Daemon, id: number, s: Study, old: Page | undefined): Promise<Page[]> {
  const {repo, path, commit} = await baseOf(d, s.Repo)
  const e = await d.runner.engine({ID: 0, Repo: repo, BaseCommit: commit}, 'reviewer')
  await checkLinks(path, commit)
  const name = `study-${id}`
  const {path: dir} = await newWorktree(path, name, commit)
  const given = async (): Promise<{prompt: string; find: Find}> => {
    const code = inCode(repo, path, commit)
    if (!old) return {prompt: codePrompt + block('question', '用户的问题', s.Title), find: code}
    const gone = (await changedSources(d, [old])).get(old.ID) ?? []
    const list = (all: Evidence[]) => all.map(x => `${x.resource}\n${x.quote}`).join('\n\n')
    const others = old.Sources.filter(x => !codeOf(x.resource))
    return {
      prompt: checkPrompt + block('page', '这一页', `${old.Type}：${old.Title}\n\n${old.Body}`) +
        block('changed', '代码里找不到了的依据', list(gone.map(n => old.Sources[n - 1]!))) + block('sources', '其他依据', list(old.Sources.filter((_, i) => !gone.includes(i + 1)))),
      find: async (file, quote) => (file === '' ? others.find(x => x.quote.trim() === quote.trim()) : code(file, quote)),
    }
  }
  try {
    const {prompt, find} = await given()
    const {value} = await runJSON<{pages: Written[]}>(d.signal, e, {role: 'study', dir, prompt}, writtenSchema)
    const w = value.pages[0]
    if (!w) throw new Fault('代码里没有找到答案')
    const made = await compose(w, find)
    if (!made) throw new Fault('给出的说法都找不到依据，所以没有存')
    const page = drafted({Type: w.type, Title: w.title.trim() || s.Title, Repo: repo, ...made})
    // What the user has changed meanwhile stays, and this becomes a page beside it.
    return [old && getPage(d.home, old.ID).At.getTime() === old.At.getTime() ? {...page, ID: old.ID} : page]
  } finally {
    await dropTree(path, name)
  }
}

async function fromSession(d: Daemon, s: Study): Promise<Page[]> {
  const {claude} = d.runner.engines
  if (!claude) throw new Fault('没有 claude，整理不了')
  const said = await d.agents!.said(s.Tool, s.Session)
  if (said === '') throw new Fault('会话记录已经不在了，或者里面没有对话')
  const resource = `session://${s.Tool}/${s.Session}`
  const dir = mkdtempSync(join(tmpdir(), 'flow-study-'))
  try {
    const req = {role: 'study', dir, prompt: sessionPrompt + block('session', '会话', said), noTools: true, timeout: sessionTimeout}
    const {value} = await runJSON<{pages: Written[]}>(d.signal, d.runner.budget.spare(claude), req, writtenSchema)
    const pages: Page[] = []
    for (const w of value.pages.slice(0, maxPages)) {
      const made = await compose(w, async (_, quote) => (locate(said, quote) ? {resource, quote} : undefined))
      if (made) pages.push(drafted({Type: w.type, Title: w.title.trim() || s.Title, Repo: s.Repo, ...made}))
    }
    return pages
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

interface StudyInput { Kind: string; Repo: string; Q: string; Tool: string; Session: string; Page: string }

/** Starts the work, which takes minutes, and puts the result into the inbox. */
export async function startStudy(d: Daemon, q: StudyInput): Promise<{ID: number}> {
  const s: Study = {Kind: 'code', Title: oneLine(q.Q, 200), Repo: q.Repo, Tool: '', Session: '', Page: '', State: 'running', Problem: '', At: new Date().toISOString()}
  let old: Page | undefined
  if (q.Kind === 'session') {
    const row = d.agents?.session(q.Tool, q.Session)
    if (!row) throw new Fault('没有这个会话', 'input')
    Object.assign(s, {Kind: 'session', Title: row.title || '没有标题的会话', Repo: row.repo, Tool: q.Tool, Session: q.Session})
  } else if (q.Kind === 'check') {
    old = getPage(d.home, q.Page)
    const repo = old.Sources.map(x => codeOf(x.resource)?.repo).find(Boolean)
    if (!repo) throw new Fault('这一页没有代码里的依据，核对不了', 'input')
    Object.assign(s, {Kind: 'check', Title: old.Title, Repo: repo, Page: old.ID})
  } else {
    checkLength('问题', q.Q, 4 << 10)
    if (s.Title === '') throw new Fault('想问什么？', 'input')
    s.Repo = repoPath(d.runner.cfg, q.Repo).name
  }
  const same = d.store.listDocs<Study>(STUDY).some(({Value: v}) =>
    v.State === 'running' && v.Kind === s.Kind && v.Title === s.Title && v.Repo === s.Repo && v.Session === s.Session && v.Page === s.Page)
  if (same) throw new Fault('这件事已经在查了', 'input')
  const ID = d.store.putDoc(STUDY, 0, s)
  d.work.go(async () => {
    let said: {Title: string; Body: string; Link: string}
    try {
      const made: Page[] = []
      for (const p of s.Kind === 'session' ? await fromSession(d, s) : await fromCode(d, ID, s, old)) made.push(await savePage(d.home, p))
      d.store.deleteDoc(STUDY, ID)
      said = {
        Title: made.length === 0 ? `“${s.Title}”里没有值得记的` : made.length === 1 ? `知识库：${made[0]!.Title}` : `“${s.Title}”整理出 ${made.length} 页`,
        Body: made.length === 0 ? '' : '还没核对过，看一眼再决定留不留。', Link: made.length === 0 ? '' : `#page/${encodeURIComponent(made[0]!.ID)}`,
      }
    } catch (e) {
      if (d.signal.aborted) return // dropStudies tells about it after the restart
      d.store.putDoc(STUDY, ID, {...s, State: 'failed', Problem: text(e)} satisfies Study)
      said = {Title: `没查成：${s.Title}`, Body: shorten(text(e), 2000), Link: '#page/'}
    }
    d.put({Key: `study|${ID}`, Kind: 'page', ...said, TaskID: 0})
    await d.tell(0, said.Title)
  })
  return {ID}
}

/** Ends what a daemon before this one did not finish. */
export async function dropStudies(d: Daemon): Promise<void> {
  for (const {ID, Value: s} of d.store.listDocs<Study>(STUDY)) {
    if (s.State !== 'running') continue
    if (s.Kind !== 'session') {
      try {
        await dropTree(repoPath(d.runner.cfg, s.Repo).path, `study-${ID}`)
      } catch {
        // The repository is gone, and its worktrees with it.
      }
    }
    d.store.putDoc(STUDY, ID, {...s, State: 'failed', Problem: '工作站中途停了，没有查完。可以重新发起。'} satisfies Study)
  }
}

/** Questions of a week, and how many of them a page answered. */
type Weeks = Record<string, [asked: number, known: number]>
const weekOf = (t: Date): string => dayText(addDays(midnight(t), -((t.getDay() + 6) % 7)))

export function countAsked(d: Daemon, known: boolean, now = new Date()): void {
  const all = d.store.pref<Weeks>(ASKED) ?? {}
  const [asked, hits] = all[weekOf(now)] ?? [0, 0]
  const kept = Object.entries(all).filter(([week]) => week >= weekOf(addDays(now, -21)))
  d.store.setPref(ASKED, {...Object.fromEntries(kept), [weekOf(now)]: [asked + 1, hits + (known ? 1 : 0)]} satisfies Weeks)
}

function askedLately(d: Daemon): {Asked: number; Known: number} {
  const weeks = Object.entries(d.store.pref<Weeks>(ASKED) ?? {}).filter(([week]) => week >= weekOf(addDays(new Date(), -21)))
  return {Asked: weeks.reduce((n, [, w]) => n + w[0], 0), Known: weeks.reduce((n, [, w]) => n + w[1], 0)}
}

/** p as the user vouches for it. What the code does not say any more is not asked about again. */
async function vouched(d: Daemon, p: Page): Promise<Page> {
  const gone = (await changedSources(d, [p])).get(p.ID) ?? []
  return {...p, Draft: false, Checked: new Date(), Sources: p.Sources.map((s, i) => (gone.includes(i + 1) ? {...s, quote: ''} : s))}
}

interface PageInput { ID: string; Type: string; Title: string; Body: string; Repo: string; Sources: Evidence[] }

async function saveByUser(d: Daemon, q: PageInput): Promise<Page> {
  const Type = pageTypes.find(t => t === q.Type)
  if (!Type) throw new Fault('没有这种页面', 'input')
  const now = new Date()
  const old = q.ID === '' ? drafted({Repo: q.Repo, Sources: q.Sources}) : await vouched(d, getPage(d.home, q.ID))
  const Agent = q.ID === '' && q.Sources.length > 0 // an answer of Claude that the user keeps
  return savePage(d.home, {...old, Type, Title: q.Title, Body: q.Body, Draft: false, Agent, At: now, Checked: now})
}

const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const id = obj({ID: str})

export const studyRoutes = (d: Daemon): Routes => ({
  'GET /ui/pages': async () => {
    const pages = listPages(d.home)
    const changed = await changedSources(d, pages)
    return {Pages: pages.map(p => ({...p, Changed: changed.get(p.ID) ?? []})), Studies: d.store.listDocs<Study>(STUDY), ...askedLately(d)}
  },
  'POST /ui/pages': q => saveByUser(d, q.read<PageInput>(obj({
    ID: str, Type: str, Title: str, Body: str, Repo: str, Sources: {type: 'array', items: obj({resource: str, quote: str})},
  }))),
  'POST /ui/pages/right': async q => savePage(d.home, await vouched(d, getPage(d.home, q.read<{ID: string}>(id).ID))),
  'POST /ui/pages/delete': q => deletePage(d.home, q.read<{ID: string}>(id).ID),
  'POST /ui/studies': q => startStudy(d, q.read<StudyInput>(obj({Kind: str, Repo: str, Q: str, Tool: str, Session: str, Page: str}))),
  'POST /ui/studies/{id}/delete': q => {
    if (d.store.getDoc<Study>(STUDY, q.id).State === 'running') throw new Fault('还在查，等它停下', 'input')
    d.store.deleteDoc(STUDY, q.id)
  },
})
