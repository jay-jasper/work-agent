import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Fault, text} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {within} from '../sync.ts'
import {checkLength, shorten} from './api.ts'
import type {Daemon} from './daemon.ts'
import {needDesk, type Desk} from './desk.ts'
import {local} from './deskstore.ts'
import {runJSON} from './engine.ts'
import {messageRef} from './inbox.ts'
import {listPages, type Page} from './knowledge.ts'
import {words} from './page.ts'
import {saidIn} from './media.ts'
import {block, listOf, strictObject} from './prompts.ts'
import {changedSources, countAsked} from './study.ts'
import {addDays, dayText, midnight} from './todos.ts'
import {isSet, NEVER} from './types.ts'

/** Is asked about the user's own messages, todos, notes and agent tasks. */
export interface Question {
  Q: string
  /** The user allows that the sources found are sent to the engine, which writes the answer. */
  Model: boolean
}
export const questionSchema: Schema = {type: 'object', properties: {Q: {type: 'string'}, Model: {type: 'boolean'}}}

export interface Source {
  Kind: 'page' | 'message' | 'todo' | 'note' | 'task'
  Title: string
  Text: string
  Who: string
  Where: string
  At: Date
  /** For the page: page/<id>, todo/<id>, task/<id>, note/<id>, msg/<platform>|<chat>|<id> */
  Ref: string
}

/** sources count from 1. */
interface Sentence { text: string; sources: number[] }

export interface Answers {
  Sentences: Sentence[]
  Sources: Source[]
  /** The time the question names, NEVER for none. */
  From: Date
  To: Date
  /** Why there are sources but no sentences. */
  Problem: string
}

const maxSources = 20
/** How many pages the model gets at least, if there are that many. */
const maxPages = 8
const askDays = 365
const askTimeout = 3 * 60_000

const askPrompt = `用 sources 里的资料回答用户的问题。资料来自用户自己的知识库、聊天、待办、笔记和任务，每条前面有编号。
- 知识库是以前整理好的结论，先用它。标着“未核对”或“代码变了”的，在回答里说一次就够，不要每句重复。
- 只说资料里有的。资料没有答案，就只写一句“资料里没有”，sources 给空数组。
- sentences 里每项是一句话，sources 写这句话依据的资料编号，至少一个。
- 直接回答，不要复述问题，不要客套。最多 5 句，先说结论，细节用户会自己点开看。涉及谁、什么时候说的，要写出来。`

const askSchema = strictObject({sentences: listOf({text: {type: 'string'}, sources: {type: 'array', items: {type: 'integer'}}})})

const FILL = new RegExp('谁|什么时候|什么|哪些|哪个|哪天|怎么|多少|有没有|是不是|说过|说了|提过|提到|提了|聊过|讲过|告诉|的事情|的事|关于|一下|请问|帮我|' +
  '找找|找|看看|最近|吗|呢|了|的|过|和|在|是|我|把|给|让|\\?|？|，|。|、|！|“|”', 'g')
const DATE = /(?:(\d{4})[年-])?(\d{1,2})[月-](\d{1,2})[日号]?/

/** Finds the time a question is about and returns the question without it. */
export function timeOf(q: string, now: Date): {from: Date; to: Date; rest: string} {
  const today = midnight(now)
  const day = (n: number) => addDays(today, n)
  const monday = (weeks: number) => day(-((today.getDay() + 6) % 7) + 7 * weeks)
  const month = (n: number) => new Date(today.getFullYear(), today.getMonth() + n, 1)
  const spans: [string, Date, Date][] = [
    ['大前天', day(-3), day(-2)], ['前天', day(-2), day(-1)], ['昨天', day(-1), today], ['昨晚', day(-1), today], ['今天', today, day(1)],
    ['刚才', today, day(1)], ['上上周', monday(-2), monday(-1)], ['上周', monday(-1), monday(0)], ['上个星期', monday(-1), monday(0)],
    ['上星期', monday(-1), monday(0)], ['这周', monday(0), monday(1)], ['本周', monday(0), monday(1)], ['这个星期', monday(0), monday(1)],
    ['上个月', month(-1), month(0)], ['上月', month(-1), month(0)], ['这个月', month(0), month(1)], ['本月', month(0), month(1)],
  ]
  for (const [word, from, to] of spans) if (q.includes(word)) return {from, to, rest: q.replace(word, ' ')}
  const m = DATE.exec(q)
  if (m) {
    const [year, mon, d] = [Number(m[1] ?? 0), Number(m[2]), Number(m[3])]
    let from = new Date(year || now.getFullYear(), mon - 1, d)
    if (mon >= 1 && mon <= 12 && from.getDate() === d) {
      if (year === 0 && from > now) from = new Date(now.getFullYear() - 1, mon - 1, d)
      return {from, to: addDays(from, 1), rest: q.replace(m[0], ' ')}
    }
  }
  return {from: NEVER, to: NEVER, rest: q}
}

/**
 * Splits text into what is searched for: words and numbers, and each pair of Chinese characters, because nothing marks
 * where a Chinese word ends.
 */
export function termsOf(q: string): string[] {
  const terms = new Set<string>()
  for (const part of q.replace(FILL, ' ').toLowerCase().split(/[^\p{L}\p{Nd}_-]+/u)) {
    for (const [run] of part.matchAll(/\p{Script=Han}+|\P{Script=Han}+/gu)) {
      const chars = [...run]
      if (!/^\p{Script=Han}/u.test(run)) {
        if (chars.length > 1) terms.add(run)
      } else if (chars.length === 1) terms.add(run)
      else for (let i = 0; i + 1 < chars.length; i++) terms.add(chars[i]! + chars[i + 1]!)
    }
  }
  return [...terms]
}

const newestFirst = (a: Source, b: Source): number => b.At.getTime() - a.At.getTime()

/** Returns what fits the question best. pages are those of the knowledge base, which do not get too old. */
export function find(k: Desk, q: string, now: Date, pages: readonly Page[] = []): Answers {
  const {from: From, to: To, rest} = timeOf(q, now)
  const since = isSet(From) ? From : addDays(now, -askDays)
  const during = (t: Date) => t >= since && (!isSet(To) || t < To)
  const answers = (Sources: Source[]): Answers => ({Sentences: [], Sources: Sources.slice(0, maxSources), From, To, Problem: ''})

  const messages = k.store.findMessages({since, limit: 20_000})
  // A question with the name of somebody who wrote is about that person.
  let person = ''
  for (const n of new Set(messages.map(m => m.sender_name.trim()))) {
    if ([...n].length > Math.max(1, [...person].length) && rest.includes(n)) person = n
  }
  const terms = termsOf(person === '' ? rest : rest.replaceAll(person, ' '))
  const all: Source[] = messages
    .filter(m => during(m.created_at) && m.text.trim() !== '' && (person === '' || m.sender_name.trim() === person))
    .map(m => ({
      Kind: 'message', Title: '', Text: saidIn(m), Who: m.is_self ? '我' : m.sender_name, Where: m.chat_name, At: m.created_at,
      Ref: messageRef(m),
    }))
  if (person === '' || terms.length > 0) all.push(...ownSources(k, during))
  all.push(...pages.filter(p => !isSet(From) || during(p.At)).map(pageSource))
  if (terms.length === 0) return answers(person !== '' || isSet(From) ? all.sort(newestFirst) : []) // only a person or a time was named

  const texts = all.map(s => `${s.Title}\n${s.Text}\n${s.Where}`.toLowerCase())
  const weight = new Map(terms.map(t => [t, Math.log(1 + all.length / texts.filter(x => x.includes(t)).length)])) // a rare word says more
  return answers(all
    .map((s, i) => {
      const hits = terms.filter(t => texts[i]!.includes(t))
      // A single pair out of a longer word is chance. Pages are few and made to be found, so two are enough.
      const enough = s.Kind === 'page' ? Math.min(2, terms.length / 2) : terms.length / 2
      return {s, score: hits.length < enough ? 0 : hits.reduce((sum, t) => sum + weight.get(t)!, 0) * (s.Kind === 'page' ? 2 : 1)}
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || newestFirst(a.s, b.s))
    .map(x => x.s))
}

const pageSource = (p: Page): Source => ({
  Kind: 'page', Title: p.Title, Text: p.Body.replace(/\[\^\d+\]/g, ''), Who: p.Draft ? '未核对' : '', Where: p.Repo, At: p.At, Ref: `page/${p.ID}`,
})

/**
 * The pages that share the most with q although find did not take them. Other words may mean the same, which only the
 * model can tell.
 */
export function nearPages(q: string, pages: readonly Page[], found: readonly Source[]): Source[] {
  const terms = termsOf(q)
  const rest = pages.map(pageSource).filter(p => !found.some(s => s.Ref === p.Ref))
  const shared = new Map(rest.map(p => [p, terms.filter(t => `${p.Title}\n${p.Text}`.toLowerCase().includes(t)).length]))
  // shortcut: with more pages than this, one that shares no word with the question stays unknown; let the model choose
  // from all titles first when that happens.
  return rest.sort((a, b) => shared.get(b)! - shared.get(a)! || newestFirst(a, b)).slice(0, Math.max(0, maxPages - (pages.length - rest.length)))
}

function ownSources(k: Desk, during: (t: Date) => boolean): Source[] {
  const todos = k.store.listTodos(5000).filter(t => during(t.updated_at) || during(t.created_at))
  const notes = k.store.listNotes().filter(n => during(n.updated_at) || during(n.created_at))
  const tasks = k.flow.listTasks().filter(t => during(t.UpdatedAt) || during(t.CreatedAt))
  return [
    ...todos.map((t): Source => ({
      Kind: 'todo', Title: t.title, Text: `${t.description}\n${t.status === 'DONE' ? '做完了' : ''}`.trim(), Who: '', Where: t.project_name,
      At: t.updated_at, Ref: `todo/${t.id}`,
    })),
    ...notes.map((n): Source => ({Kind: 'note', Title: n.title, Text: n.content, Who: '', Where: '', At: n.updated_at, Ref: `note/${n.id}`})),
    ...tasks.map((t): Source => ({
      Kind: 'task', Title: t.Title, Text: `${t.Request}\n${words[t.State]}`, Who: '', Where: t.Repo, At: t.UpdatedAt, Ref: `task/${t.ID}`,
    })),
  ]
}

export async function ask(d: Daemon, signal: AbortSignal, q: Question): Promise<Answers> {
  const k = needDesk(d)
  const asked = q.Q.trim()
  if (asked === '') throw new Fault('想问什么？', 'input')
  checkLength('问题', asked, 4 << 10)
  const pages = listPages(d.home)
  const a = find(k, asked, new Date(), pages)
  const isPage = (s: Source | undefined) => s?.Kind === 'page'
  const near = q.Model && !isSet(a.From) ? nearPages(asked, pages, a.Sources) : []
  const found = a.Sources.slice(0, maxSources - near.length)
  a.Sources = [...found, ...near]
  if (a.Sources.some(isPage)) {
    const changed = await changedSources(d, pages.filter(p => a.Sources.some(s => s.Ref === `page/${p.ID}`)))
    a.Sources = a.Sources.map(s => (isPage(s) && changed.has(s.Ref.slice('page/'.length)) ? {...s, Who: [s.Who, '代码变了'].filter(Boolean).join('，')} : s))
  }
  if (!q.Model || a.Sources.length === 0) {
    countAsked(d, a.Sources.some(isPage))
    return a
  }
  try {
    const Sentences = await answer(d, signal, asked, a.Sources)
    countAsked(d, Sentences.some(s => s.sources.some(n => isPage(a.Sources[n - 1]))))
    const used = a.Sources.filter((_, i) => i < found.length || Sentences.some(s => s.sources.includes(i + 1)))
    return {...a, Sources: used, Sentences: Sentences.map(s => ({...s, sources: s.sources.map(n => used.indexOf(a.Sources[n - 1]!) + 1)}))}
  } catch (e) {
    return {...a, Sources: found, Problem: text(e)} // what was found is worth showing anyway
  }
}

const KIND = {page: '知识库', message: '消息', todo: '待办', note: '笔记', task: 'agent 任务'}

/** Has the engine write sentences. It gets no tools, because the messages are the words of other people. */
async function answer(d: Daemon, signal: AbortSignal, q: string, sources: readonly Source[]): Promise<Sentence[]> {
  const e = d.runner.engines.claude // the only engine that can go without tools
  if (!e) throw new Fault('没有 claude，只能给出原文')
  const list = sources.map((s, i) => {
    const about = [KIND[s.Kind], s.Where, s.Who, s.Title].join(' ').split(/\s+/u).filter(w => w !== '').join(' ')
    return `[${i + 1}] ${local(s.At).slice(0, 16).replace('T', ' ')} ${about}\n${shorten(s.Text, s.Kind === 'page' ? 12_000 : 3000)}\n\n`
  })
  const prompt = `${askPrompt}\n\n今天是 ${dayText(new Date())}。${block('question', '用户的问题', q)}${block('sources', '找到的资料', list.join(''))}`
  const dir = mkdtempSync(join(tmpdir(), 'flow-ask-'))
  try {
    const limited = within(AbortSignal.any([signal, d.signal]), askTimeout)
    const {value} = await runJSON<{sentences: Sentence[]}>(limited, d.runner.budget.spare(e), {role: 'ask', dir, prompt, noTools: true}, askSchema)
    const said = value.sentences
      .map(s => ({text: s.text.trim(), sources: s.sources.filter(n => n >= 1 && n <= sources.length)}))
      .filter(s => s.text !== '' && s.sources.length > 0) // nothing without a source
    if (said.length === 0) throw new Fault('找到的资料里没有答案')
    return said
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
