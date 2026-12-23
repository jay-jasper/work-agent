import {expect, setDefaultTimeout, test} from 'bun:test'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {RunRequest} from '../../src/flow/engine.ts'
import {getPage, listPages, savePage, type Page} from '../../src/flow/knowledge.ts'
import {agentHomes} from '../../src/flow/sessions.ts'
import {compose, countAsked, type Study} from '../../src/flow/study.ts'
import {addDays} from '../../src/flow/todos.ts'
import {NEVER} from '../../src/flow/types.ts'
import {newWorktree} from '../../src/flow/workspace.ts'
import {answer, contains, exists} from './bench.ts'
import {commitAll, gitRun, put, tempDir} from './git.ts'
import {deskDaemon, newOffice, type Office} from './office.ts'
import {eventually} from './rig.ts'

setDefaultTimeout(60_000)

interface Known { Pages: (Page & {Changed: number[]})[]; Studies: {ID: number; Value: Study}[]; Asked: number; Known: number }
const NONE = {Kind: 'code', Repo: '', Q: '', Tool: '', Session: '', Page: ''}
const point = (text: string, path: string, ...quotes: string[]) => ({text, evidence: quotes.map(quote => ({path, quote}))})
const written = (...points: unknown[]) => ({pages: [{type: '说明', title: '单注限额', points}]})

async function studied(o: Office, q: object): Promise<Known> {
  const {ID} = await o.call<{ID: number}>('POST', '/ui/studies', {...NONE, ...q})
  await eventually('the study is told about', () => o.own.getInbox(`study|${ID}`) !== undefined)
  return o.call<Known>('GET', '/ui/pages')
}

async function office(): Promise<Office> {
  const o = await newOffice()
  put(o.r.repo, 'pkg/limit.go', 'package pkg\n\n// Max is for one bet.\nconst Max = 5000\n')
  commitAll(o.r.repo, 'limit')
  put(o.r.repo, '.env', 'PASSWORD=never') // only in the user's checkout
  return o
}

test('a question about the code becomes a page, which notices when the code changes', async () => {
  const o = await office()
  const seen: RunRequest[] = []
  let env = true
  let reply: unknown = written(point('一注最多 5000。\n见 [这里](https://evil.example)', './pkg/limit.go', 'const Max = 5000'),
    point('编的', 'pkg/limit.go', 'const Min = 1000'), point('没有依据', 'pkg/limit.go'), point('逃出去', '../../flow/flow.db', 'SQLite format 3'),
    point('只算一注', 'pkg/limit.go', '// Max is for one bet.\nconst Max = 5000', 'const Max = 5000'))
  o.r.on('study', req => {
    seen.push(req)
    env = exists(req.dir, '.env')
    return answer(reply)
  })
  await o.call('POST', '/ui/studies', {...NONE, Repo: 'nope', Q: 'x'}, 400)
  await o.call('POST', '/ui/studies', {...NONE, Repo: 'repo', Q: ' '}, 400)
  let {Pages: [p], Studies} = await studied(o, {Repo: 'repo', Q: '单注限额是多少？'})
  expect(Studies).toEqual([])
  expect(p).toMatchObject({Title: '单注限额', Repo: 'repo', Draft: true, Agent: true, Changed: [], Sources: [
    {resource: 'repo://repo/pkg/limit.go#L4'}, {resource: 'repo://repo/pkg/limit.go#L3-L4'},
  ]})
  expect(p!.Body).toBe('一注最多 5000。 见 [这里] (https://evil.example)[^1]\n\n- 只算一注[^2][^1]')
  contains(seen[0]!.prompt, '单注限额是多少？')
  expect([seen[0]!.write ?? false, env, gitRun(o.r.repo, 'branch', '--list', 'agent/study-*')]).toEqual([false, false, ''])
  expect(o.own.listInbox(NEVER).find(i => i.Kind === 'page')?.Link).toBe(`#page/${encodeURIComponent('单注限额')}`)

  // Moving the code is no change, another number is one.
  put(o.r.repo, 'pkg/limit.go', 'package pkg\n\nimport "x"\n\n// Max is for one bet.\nconst Max = 5000\n')
  commitAll(o.r.repo, 'moved')
  expect((await o.call<Known>('GET', '/ui/pages')).Pages[0]!.Changed).toEqual([])
  await o.call('POST', '/ui/pages/right', {ID: p!.ID})
  put(o.r.repo, 'pkg/limit.go', 'package pkg\n\n// Max is for one bet.\nconst Max = 8000\n')
  commitAll(o.r.repo, 'more')
  p = (await o.call<Known>('GET', '/ui/pages')).Pages[0]
  expect(p).toMatchObject({Draft: false, Changed: [1, 2]})
  const asked = await o.call<{Sources: {Kind: string; Who: string; Ref: string}[]}>('POST', '/ui/ask', {Q: '单注限额', Model: false})
  expect(asked.Sources[0]).toMatchObject({Kind: 'page', Who: '代码变了', Ref: 'page/单注限额'})

  // The agent looks again. The page stays the same one and has to be checked again.
  reply = written(point('一注最多 8000。', 'pkg/limit.go', 'const Max = 8000'))
  const again = await studied(o, {Kind: 'check', Page: p!.ID})
  expect(again.Pages).toMatchObject([{ID: p!.ID, Draft: true, Changed: [], Body: '一注最多 8000。[^1]'}])
  contains(seen.at(-1)!.prompt, 'const Max = 5000', '一注最多 5000')

  // The user may also say that a page is right although the code is another one.
  put(o.r.repo, 'pkg/limit.go', 'package pkg\n\nvar Max = load()\n')
  commitAll(o.r.repo, 'loaded')
  await o.call('POST', '/ui/pages/right', {ID: p!.ID})
  expect((await o.call<Known>('GET', '/ui/pages')).Pages[0]).toMatchObject({Draft: false, Changed: [], Sources: [{quote: ''}]})

  // Without any proof there is no page, and the reason stays until the user has seen it.
  reply = written(point('编的', 'pkg/limit.go', 'const Min = 1000'))
  const none = await studied(o, {Repo: 'repo', Q: '下限呢'})
  expect(none).toMatchObject({Pages: [{}], Studies: [{Value: {State: 'failed', Title: '下限呢'}}], Asked: 1, Known: 1})
  await o.call('POST', `/ui/studies/${none.Studies[0]!.ID}/delete`)
  expect((await o.call<Known>('GET', '/ui/pages')).Studies).toEqual([])
})

test('what the user writes, and what a study must not overwrite', async () => {
  const o = await office()
  const own = {ID: '', Type: '做法', Title: '发版', Body: '先打标签', Repo: '', Sources: [{resource: '#msg%2Fx', quote: '张工说的'}]}
  await o.call('POST', '/ui/pages', {...own, Type: '别的'}, 400)
  const p = await o.call<Page>('POST', '/ui/pages', own)
  expect((await o.call<Known>('GET', '/ui/pages')).Pages).toMatchObject([{ID: '发版', Draft: false, Agent: true, Sources: [{quote: '张工说的'}]}])
  await o.call('POST', '/ui/pages', {...own, ID: p.ID, Body: '先跑测试', Sources: []})
  expect(getPage(o.r.home, p.ID)).toMatchObject({Agent: false, Body: '先跑测试', Sources: [{quote: '张工说的'}]})
  await o.call('POST', '/ui/studies', {...NONE, Kind: 'check', Page: p.ID}, 400) // nothing in the code to compare with
  expect((await o.call<{Pages: unknown[]}>('GET', '/ui/search?q=%E6%B5%8B%E8%AF%95')).Pages).toEqual([{ID: '发版', Title: '发版', Type: '做法'}])

  await savePage(o.r.home, {...getPage(o.r.home, p.ID), Sources: [{resource: 'repo://repo/pkg/limit.go#L4', quote: 'const Max = 1'}]})
  o.r.on('study', async () => {
    await o.call('POST', '/ui/pages', {...own, ID: p.ID, Body: '我刚改的'})
    return answer(written(point('一注最多 5000。', 'pkg/limit.go', 'const Max = 5000')))
  })
  const {Pages} = await studied(o, {Kind: 'check', Page: p.ID})
  expect(Pages.map(x => x.Body).sort()).toEqual(['一注最多 5000。[^1]', '我刚改的'])
  await o.call('POST', '/ui/pages/delete', {ID: p.ID})
  expect(listPages(o.r.home).length).toBe(1)
  await o.call('POST', '/ui/pages/delete', {ID: '../flow'}, 400)
})

test('a session becomes pages', async () => {
  const home = tempDir()
  const before = agentHomes.of
  agentHomes.of = () => ({claude: home, codex: join(home, 'none')})
  const line = (type: string, content: unknown, more: object = {}) =>
    `${JSON.stringify({type, sessionId: 's1', cwd: '/w/shop', timestamp: new Date().toISOString(), message: {role: type, content}, ...more})}\n`
  mkdirSync(join(home, 'projects/p'), {recursive: true})
  writeFileSync(join(home, 'projects/p/s1.jsonl'), line('user', '修登录') + line('user', '<system>别写我</system>') + line('user', '也别写', {isMeta: true}) +
    line('assistant', [{type: 'thinking', thinking: '想'}, {type: 'text', text: '原因是刷新令牌被用了两次'}]) + 'broken\n' +
    line('user', [{type: 'tool_result', content: '工具输出'}]) + line('user', '不对，不要加锁，改成单飞。api_key: abc123456789'))
  let prompt = ''
  try {
    const o = await newOffice()
    await o.call('GET', '/ui/sessions')
    await eventually('the session is known', async () => (await o.call<{Sessions: unknown[]}>('GET', '/ui/sessions')).Sessions.length === 1)
    o.r.on('study', req => {
      prompt = req.prompt
      expect(req.noTools).toBe(true)
      return answer({pages: [
        {type: '故障', title: '登录跳回', points: [point('刷新令牌被用了两次。', '', '刷新令牌被用了两次'), point('密钥', '', 'api_key: abc123456789')]},
        {type: '决定', title: '编的', points: [point('没人说过', '', '这句话会话里没有')]},
      ]})
    })
    await o.call('POST', '/ui/studies', {...NONE, Kind: 'session', Tool: 'claude', Session: '../s1'}, 400)
    const {Pages} = await studied(o, {Kind: 'session', Tool: 'claude', Session: 's1'})
    expect(Pages).toMatchObject([{Title: '登录跳回', Type: '故障', Repo: 'shop', Draft: true, Body: '刷新令牌被用了两次。[^1]', Sources: [{resource: 'session://claude/s1'}]}])
    contains(prompt, '用户：修登录', 'agent：原因是')
    expect(prompt).not.toMatch(/别写|工具输出|：想/)
    o.r.on('study', () => answer({pages: []}))
    expect((await studied(o, {Kind: 'session', Tool: 'claude', Session: 's1'})).Pages.length).toBe(1)
    expect(o.own.listInbox(NEVER).some(i => i.Title.includes('没有值得记的'))).toBe(true)
  } finally {
    agentHomes.of = before
  }
})

test('a study that a stop cut off is ended', async () => {
  const o = await office()
  await o.r.stop()
  const s: Study = {Kind: 'code', Title: 'x', Repo: 'repo', Tool: '', Session: '', Page: '', State: 'running', Problem: '', At: new Date().toISOString()}
  const ID = o.r.store.putDoc('study', 0, s)
  await newWorktree(o.r.repo, `study-${ID}`, gitRun(o.r.repo, 'rev-parse', 'HEAD').trim())
  await o.r.serve()
  expect(o.r.store.getDoc<Study>('study', ID)).toMatchObject({State: 'failed'})
  expect(exists(o.r.repo, '.worktrees', `study-${ID}`)).toBe(false)
})

test('secrets stay out, harmless words do not', async () => {
  const all = async (text: string) => (await compose({type: '说明', title: 't', points: [point(text, 'f', 'quote')]}, async (_, quote) => ({resource: 'f', quote}))) !== undefined
  for (const s of ['密码是 abc12345', 'token = "a1b2c3d4e5"', '用 ghp_0123456789abcdefghij', 'api_hash: 0123abcd4567']) expect(await all(s), s).toBe(false)
  for (const s of ['token 是由后端签发的，一小时过期', '密码: 存成 bcrypt', 'const token = await login()']) expect(await all(s), s).toBe(true)
})

test('the weeks that are counted', () => {
  const {d} = deskDaemon()
  const now = new Date(2026, 11, 23)
  countAsked(d, true, addDays(now, -40))
  countAsked(d, true, now)
  countAsked(d, false, now)
  expect(d.store.pref<unknown>('asked')).toEqual({'2026-12-21': [2, 1]})
})
