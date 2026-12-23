import type {Challenge} from './assess.ts'
import type {TestCheck} from './accept.ts'
import {oneLine, ROLE} from './history.ts'
import {read, words} from './page.ts'
import {assessmentSchema, challengeSchema, judgeSchema, reviewSchema, testCheckSchema, workSchema} from './prompts.ts'
import type {Judgement, Review, WorkResult} from './steps.ts'
import {isFinal, isWaiting, newVersion, type Assessment, type Mode, type State, type Step, type Task, type Version} from './types.ts'

/**
 * Tells what happened to a task in the user's words: the stations it went through and what each step concluded. Its
 * raw material, the steps, only says that a session ended.
 */
export interface Story {
  Stops: Stop[]
  /** The ways back. */
  Loops: Loop[]
  Acts: Act[]
  /** What is going on now. */
  Live: {Title: string; What: string; Since: Date} | null
  /** Seconds of the agents' sessions. */
  Worked: number
  /** Seconds the task waited for the user before a decision. */
  Waited: number
  Cost: number
  /** Of some session. */
  CostUnknown: boolean
  Reworks: number
}

/** A station of the task's way. */
export interface Stop {
  Key: string
  Name: string
  What: string
  State: 'ok' | 'now' | 'you' | 'bad' | 'skip' | '' // you: waits for the user, bad: stopped there, skip: was not needed, '': not reached
  Times: number
  Seconds: number
}

/** From and To are indexes in Stops. */
export interface Loop { From: number; To: number; Times: number; Why: string }

/** A part of the story: preparation, a round of work or a decision of the user. */
export interface Act { Kind: string; Title: string; Say: string; Tone: Tone; Start: Date; End: Date; Beats: Beat[] }

/** fix: found something that is dealt with next, bad: failed. */
export type Tone = 'ok' | 'fix' | 'bad' | 'you' | ''

/** A step with its conclusion. */
export interface Beat {
  Kind: string
  Stop: string
  Title: string
  Say: string
  Tone: Tone
  Engine: string
  Points: string[]
  Seconds: number
  At: Date
}

const NAMES: Record<string, string> = {
  plan: '评估', tests: '写测试', approve: '你批准', build: '写代码', gate: '跑测试', review: '审查', decide: '你拍板', merge: '合入', look: '调研', report: '报告',
}
const WHATS: Record<string, string> = {
  plan: '一个会话读代码，定要改哪些文件、做成什么样、风险多高；另一个会话专门挑它的错。',
  tests: '先写验收测试，再由另一个会话检查有没有漏掉哪条标准。以后就靠这些测试判断做没做成。',
  approve: '你看过要改什么、做成什么样，同意了才动代码。',
  build: '照批准的内容改代码。不许改范围外的文件，也不许改验收测试。',
  gate: '程序自己编译、跑全部测试、核对改动范围，不用 AI。',
  review: '一个没参与写代码的会话独立检查改动。没过就退回去改。',
  decide: '你看过结果，决定合不合。',
  merge: '合进去之前，在临时目录里再跑一遍测试。',
  look: '只读代码，写一份报告，不改任何文件。',
  report: '报告写好了，给你看。',
}

/** The station of the work that is done in a state. */
const STOP_OF: Partial<Record<State | '', string>> = {
  ASSESSING: 'plan', WRITING_TESTS: 'tests', AWAITING_APPROVAL: 'approve', IMPLEMENTING: 'build', UPDATING_BASE: 'build', GATING: 'gate',
  REVIEWING: 'review', AWAITING_MERGE: 'decide', MERGING: 'merge', PUSHING: 'merge',
}

function stopsOf(m: Mode): Stop[] {
  let keys = ['plan', 'tests', 'approve', 'build', 'gate', 'review', 'decide', 'merge']
  if (m === 'investigate') keys = ['plan', 'approve', 'look', 'report']
  else if (m === 'single') keys = keys.filter(k => k !== 'review')
  return keys.map(k => ({Key: k, Name: NAMES[k]!, What: WHATS[k]!, State: '', Times: 0, Seconds: 0}))
}

const seconds = (from: Date, to: Date): number => (to.getTime() - from.getTime()) / 1000
const newBeat = (given: Partial<Beat> & {At: Date}): Beat =>
  ({Kind: '', Stop: '', Title: '', Say: '', Tone: '', Engine: '', Points: [], Seconds: 0, ...given})

class Teller {
  readonly story: Story
  /** Station of the last step. */
  from = ''

  constructor(mode: Mode) {
    this.story = {Stops: stopsOf(mode), Loops: [], Acts: [], Live: null, Worked: 0, Waited: 0, Cost: 0, CostUnknown: false, Reworks: 0}
  }

  at(key: string): number {
    return this.story.Stops.findIndex(x => x.Key === key)
  }

  loop(from: string, to: string, Why: string): void {
    const From = this.at(from)
    const To = this.at(to)
    if (From < 0 || To < 0 || From <= To) return
    const known = this.story.Loops.find(l => l.From === From && l.To === To)
    if (known) known.Times++
    else this.story.Loops.push({From, To, Times: 1, Why})
  }

  /** Puts b into the current act, or into a new one when fresh says so. */
  add(Kind: string, Title: string, fresh: boolean, b: Beat): Act {
    const acts = this.story.Acts
    if (fresh || acts.at(-1)?.Kind !== Kind) {
      acts.push({Kind, Title, Say: '', Tone: '', Start: new Date(b.At.getTime() - b.Seconds * 1000), End: b.At, Beats: []})
    }
    const a = acts.at(-1)!
    a.Beats.push(b)
    a.End = b.At
    const stop = this.story.Stops[this.at(b.Stop)]
    if (stop) {
      stop.Times++
      stop.Seconds += b.Seconds
    }
    return a
  }

  /** Adds a decision of the user. The time before it, since the last step, was theirs. */
  decided(key: string, title: string, say: string, last: Date | undefined, at: Date): void {
    const a = this.add('you', title, true, newBeat({Kind: 'you', Stop: key, Title: title, Say: say, Tone: 'you', At: at}))
    a.Say = say
    a.Tone = 'you'
    if (last && at > last) {
      a.Start = last
      this.story.Waited += seconds(last, at)
    }
  }

  /** Says where the task is now. */
  finish(t: Task, v: Version | undefined, approved: boolean, last: Date | undefined): void {
    const {Stops, Acts} = this.story
    const wasApproved = v !== undefined && v.ApprovedDigest !== ''
    if (wasApproved && !approved && !isFinal(t.State) && t.State !== 'AWAITING_APPROVAL') { // nothing has been done since
      this.decided('approve', '你批准开工', '', last, t.UpdatedAt)
      last = t.UpdatedAt
    }
    let key = STOP_OF[t.State] ?? ''
    let mark: Stop['State'] = 'now'
    switch (t.State) {
      case 'DONE':
        for (const x of Stops) x.State = x.Times === 0 && !['approve', 'decide', 'merge', 'report'].includes(x.Key) ? 'skip' : 'ok'
        return
      case 'AWAITING_APPROVAL':
      case 'AWAITING_MERGE':
        mark = 'you'
        break
      case 'NEEDS_YOU':
        mark = 'bad'
        key = STOP_OF[t.ResumeState] ?? this.from
        break
      case 'CANCELLED':
        mark = 'bad'
        key = this.from
        if (!wasApproved && (key === 'plan' || key === 'tests')) key = 'approve'
        else if (Acts.at(-1)?.Say === '都通过了') key = 'decide'
        this.decided('', '你决定不做', '代码没有合进去', last, t.UpdatedAt)
        break
      default:
        this.story.Live = {Title: words[t.State] ?? '', What: WHATS[key] ?? '', Since: last && last > t.UpdatedAt ? last : t.UpdatedAt}
    }
    if (key === 'build' && this.at('look') >= 0) {
      key = 'look'
      if (this.story.Live) Object.assign(this.story.Live, {Title: '正在调研', What: WHATS[key]})
    }
    const now = this.at(key)
    Stops.forEach((x, i) => {
      if (i === now) x.State = mark
      else if (i < now) x.State = x.Times === 0 && x.Key !== 'approve' && x.Key !== 'decide' ? 'skip' : 'ok'
    })
  }
}

/** Makes the story of t. versions are its assessments by number; one may be missing. */
export function tell(t: Task, versions: ReadonlyMap<number, Version>, steps: readonly Step[]): Story {
  const mode = versions.get(t.Version)?.Mode ?? ''
  const s = new Teller(mode)
  const {story} = s
  const approved = new Set<number>()
  let last: Date | undefined // when the last step ended
  let fresh = false // the next work begins a new round
  steps.forEach((st, i) => {
    const v = versions.get(st.Version) ?? newVersion(0, 0)
    const working = st.State !== 'ASSESSING' && st.State !== 'WRITING_TESTS' && !isWaiting(st.State)
    if (working && v.ApprovedDigest !== '' && !approved.has(st.Version)) {
      approved.add(st.Version)
      s.decided('approve', '你批准开工', '', last, st.StartedAt)
      if (st.Role === ROLE.gate && v.Assessment.type === 'test' && Object.keys(v.LockedTests).length > 0) {
        s.add('build', '动手和检查', true, newBeat({
          Kind: 'worker', Title: '写代码', Tone: 'ok', At: st.StartedAt, Say: '不用写。任务只要测试，写好的测试在现有代码上已经通过',
        }))
      }
    }
    const b = newBeat({
      Kind: st.Role, Stop: STOP_OF[st.State] ?? '', Title: words[st.Role] ?? '', Engine: st.Engine, At: st.EndedAt,
      Seconds: Math.max(0, seconds(st.StartedAt, st.EndedAt)),
    })
    if (st.Engine !== '') {
      story.Worked += b.Seconds
      story.Cost += st.CostUSD
      story.CostUnknown ||= !st.CostKnown
    }
    conclude(b, v, st, !steps.slice(0, i).some(x => x.Role === st.Role && x.Version === st.Version && x.Error === ''))
    if (st.Role === ROLE.override) {
      s.loop(s.from, 'plan', '你提了意见')
      s.decided(STOP_OF[st.State] ?? '', '你提了意见', clip(st.Output), last, st.EndedAt)
    } else if (st.Role === ROLE.reject) {
      s.loop('decide', 'build', '你退回')
      s.decided('decide', '你退回去改', clip(st.Output), last, st.EndedAt)
      fresh = true
    } else if (st.State === 'MERGING' || st.State === 'PUSHING') {
      s.decided('decide', st.State === 'PUSHING' ? '你同意推送' : '你同意合并', '', last, st.StartedAt)
      Object.assign(s.add('merge', '合入', true, b), {Say: b.Say, Tone: b.Tone})
    } else if (st.State === 'ASSESSING' || st.State === 'WRITING_TESTS') {
      s.add('plan', st.Version > 1 ? '重新准备' : '准备', false, b)
    } else if (st.Role === ROLE.rework) {
      story.Reworks++
      s.loop(b.Stop, 'build', '没过，返工')
      const before = story.Acts.at(-1)
      if (!before || (before.Kind === 'build' && before.Beats.at(-1)!.Tone === 'ok')) {
        b.Stop = '' // it is no work of its own
        s.add('build', '动手和检查', false, b)
      }
      Object.assign(story.Acts.at(-1)!, {Say: '没通过，退回去改', Tone: 'fix'})
      fresh = st.State !== 'IMPLEMENTING' // a part that cannot be merged is made again in the same round
    } else if (st.Role === ROLE.scope || st.Role === ROLE.scopeRequest) {
      s.loop(b.Stop, 'plan', '超出范围')
      b.Stop = ''
      Object.assign(s.add('build', '动手和检查', false, b), {Say: '超出批准的范围，要重新请你批准', Tone: 'fix'})
      fresh = true
    } else if (isWaiting(st.State)) {
      s.add('you', b.Title, true, b)
    } else {
      let title = '动手和检查'
      if (st.Role === 'investigator') {
        title = '调研'
        b.Stop = 'look'
      } else if (st.Round > 0) title = `第 ${st.Round} 次返工`
      else if (fresh) title = '接着改'
      if (st.Role === ROLE.conflict) b.Stop = ''
      const a = s.add('build', title, fresh, b)
      a.Say = b.Tone === 'ok' && (st.Role === 'reviewer' || (mode === 'single' && st.Role === ROLE.gate)) ? '都通过了' : ''
      a.Tone = b.Tone
      fresh = false
    }
    s.from = STOP_OF[st.State] ?? s.from
    if (!last || st.EndedAt > last) last = st.EndedAt
  })
  const planning = t.State === 'ASSESSING' || t.State === 'WRITING_TESTS'
  story.Acts.forEach((a, i) => {
    if (a.Kind !== 'plan' || (i === story.Acts.length - 1 && planning)) return
    const n = steps.find(st => st.EndedAt.getTime() === a.End.getTime())?.Version ?? 0
    const v = versions.get(n)
    if (v) sumUp(a, v)
  })
  s.finish(t, versions.get(t.Version), approved.has(t.Version), last)
  for (const a of story.Acts) { // a round that was left before its end
    if (a.Kind !== 'build' || a.Say !== '') continue
    if (a.Title !== '调研' && a.Tone === 'ok' && !story.Live) Object.assign(a, {Tone: '', Say: '没走完就停下了'})
    else if (a.Tone === 'bad') a.Say = a.Beats.at(-1)!.Say
  }
  return story
}

function sumUp(a: Act, v: Version): void {
  const tests = Object.keys(v.LockedTests).length
  const {risk, criteria} = v.Assessment
  a.Tone = 'ok'
  a.Say = `定下 ${criteria.length} 条完成标准${tests > 0 ? `，备好 ${tests} 个测试文件` : ''}`
  if (risk !== '') a.Say += `，按${words[risk] ?? ''}风险处理${v.RuleHits.length > 0 ? `（${v.RuleHits.join('、')}）` : ''}`
  const b = a.Beats.at(-1)!
  if (b.Tone === 'bad') Object.assign(a, {Tone: 'bad', Say: b.Say})
}

/** Makes one line of text that is short enough to show. */
const clip = (s: string): string => oneLine(s, 300)

/** Says what st found out. first is false when the role has worked on this version before. */
function conclude(b: Beat, v: Version, st: Step, first: boolean): void {
  if (st.Error !== '') {
    b.Tone = 'bad'
    b.Say = clip(st.Error.split('\n', 1)[0]!)
    if (st.Role === ROLE.gate) Object.assign(b, {Tone: 'fix', Say: `没通过：${b.Say}`, Points: commandsOf(st.Output)})
    return
  }
  b.Tone = 'ok'
  try {
    b.Say = findings(b, v, st, first)
  } catch { // an answer that an older version of the program accepted
    Object.assign(b, {Tone: '', Say: '跑完了', Points: []})
  }
}

function findings(b: Beat, v: Version, st: Step, first: boolean): string {
  const point = (s: string) => b.Points.push(clip(s))
  const criteria = new Map(v.Assessment.criteria.map(c => [c.id, c]))
  const byHand = (id: string) => (criteria.get(id)?.manual_check ?? '') !== ''
  const problems = (found: string[], fine: string, lead = ''): string => {
    if (found.length === 0) return fine
    b.Tone = 'fix'
    return lead + found.join('，')
  }
  switch (st.Role) {
    case 'evaluator': {
      const a = read<Assessment>(st.Output, assessmentSchema)
      for (const c of a.criteria) point(`完成标准：${c.text}`)
      return `${words[a.type] ?? ''}类的任务，改动${words[a.size] ?? ''}，风险${words[a.risk] ?? ''}，会动 ${a.files.length} 个文件`
    }
    case 'challenger': {
      const {objections} = read<Challenge>(st.Output, challengeSchema)
      for (const o of objections) point(`${words[o.field] ?? ''}：${o.claim}`)
      const must = objections.filter(o => o.blocking).length
      return problems(objections.length > 0 ? [`挑出 ${objections.length} 个问题`, `${must} 个必须改`] : [], '没挑出错')
    }
    case 'splitter':
      return '想好了怎么拆'
    case 'test_writer':
      return first ? '写好了验收测试' : '按检查结果补写'
    case 'test_checker': {
      const c = read<TestCheck>(st.Output, testCheckSchema)
      const all = c.coverage.filter(x => !byHand(x.criterion))
      const missing = all.filter(x => x.file === '')
      for (const x of missing) point(`还没有测试：${criteria.get(x.criterion)?.text || x.criterion}`)
      for (const w of c.wrong) point(`写错了：${w}`)
      return problems([
        ...(missing.length > 0 ? [`漏了 ${missing.length} 条标准`] : []),
        ...(c.wrong.length > 0 ? [`${c.wrong.length} 处写错`] : []),
        ...(c.red === 'test_broken' || c.together === 'test_broken' ? ['测试本身跑不起来'] : []),
      ], `${all.length} 条标准都有测试`)
    }
    case 'test_judge': {
      const {wrong} = read<Judgement>(st.Output, judgeSchema)
      for (const w of wrong) point(`${w.file}：${w.why}`)
      return problems(wrong.length > 0 ? [`撤掉 ${wrong.length} 个不对的测试文件`] : [], '原来的测试都还对')
    }
    case 'worker': {
      const w = read<WorkResult>(st.Output, workSchema)
      const summary = w.summary.trim()
      const say = opening(summary) || '写完了'
      const rest = summary.startsWith(say) ? summary.slice(say.length) : summary
      for (const l of rest.replace(/^[。 \n]+/, '').split('\n')) if (l.trim() !== '') point(l.trim())
      for (const d of w.decisions) point(`自己决定：${d}`)
      for (const n of w.needs_scope) point(`想改范围外的：${n}`)
      if (w.needs_scope.length > 0) return problems(['要改范围外的文件才能做完'], '')
      if (w.blocked === '') return say
      b.Tone = 'bad'
      return `做不下去：${clip(w.blocked)}`
    }
    case ROLE.gate: {
      b.Points = commandsOf(st.Output)
      const line = st.Output.split('\n', 1)[0]!
      return line.startsWith('“') ? line : '编译和测试都通过' // a part of a split task
    }
    case 'reviewer': {
      const r = read<Review>(st.Output, reviewSchema)
      const must = r.findings.filter(f => f.blocking)
      const hints = r.findings.filter(f => !f.blocking)
      const all = r.criteria.filter(c => !byHand(c.id))
      const unmet = all.filter(c => !c.met)
      for (const f of must) point(`必须改，${f.file}：${f.problem}`)
      for (const c of unmet) point(`没确认满足：${criteria.get(c.id)?.text || c.id}。${c.evidence}`)
      for (const f of hints) point(`提醒，${f.file}：${f.problem}`)
      return problems([
        ...(must.length > 0 ? [`${must.length} 个问题必须改`] : []),
        ...(unmet.length > 0 ? [`${unmet.length} 条标准没确认满足`] : []),
      ], `通过，${all.length} 条标准都满足`, '没通过：') + (hints.length > 0 ? `，另有 ${hints.length} 条提醒` : '')
    }
    case 'investigator':
      return '报告写好了'
    case 'push':
      return '推上去了'
    case ROLE.rework:
    case ROLE.scope:
    case ROLE.scopeRequest:
      b.Tone = 'fix'
      return clip(st.Output)
    case ROLE.conflict:
      b.Tone = 'fix'
      b.Points = st.Output.split(/\s+/u).filter(x => x !== '')
      return '和最新代码有冲突，先解决冲突'
    default:
      return clip(st.Output)
  }
}

/** The first sentence of s, which has no blank space around it. */
const opening = (s: string): string => oneLine(/^[^。\n]+/.exec(s)?.[0].trim() ?? s, 120)

/** Lists the commands whose output a gate has recorded. */
const commandsOf = (output: string): string[] => output.split('\n').filter(l => l.startsWith('$ ')).map(l => clip(l.slice(2)))
