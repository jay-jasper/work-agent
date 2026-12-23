import {Database} from 'bun:sqlite'
import {expect, setDefaultTimeout, test} from 'bun:test'
import {appendFileSync, mkdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {agentHomes, Transcripts, type SessionPage} from '../../src/flow/sessions.ts'
import {never, tempDir} from './git.ts'
import {captureLog, eventually, newRig, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString()
const json = (v: unknown): string => `${JSON.stringify(v)}\n`

/** A line of an answer of Claude. */
const said = (sessionId: string, cwd: string, id: string, model: string, min: number, out: number, more: object = {}): string => json({
  type: 'assistant', sessionId, cwd, gitBranch: 'dev', entrypoint: 'cli', timestamp: ago(min), message: {id, model, usage: {
    input_tokens: 1000, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 30,
    cache_creation: {ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20}, ...more,
  }},
})
const user = (sessionId: string, content: unknown, more: object = {}): string =>
  json({type: 'user', sessionId, cwd: '/w/api', timestamp: ago(50), message: {content}, ...more})

function add(dir: string, name: string, content: string): string {
  const p = join(dir, name)
  mkdirSync(dirname(p), {recursive: true})
  appendFileSync(p, content)
  return p
}

function newTranscripts(root = '/w') {
  const [claude, codex, db] = [tempDir(), tempDir(), join(tempDir(), 's.db')]
  return {claude, codex, db, open: () => new Transcripts(db, claude, codex, root)}
}

async function outputs(x: Transcripts): Promise<Record<string, number>> {
  const total: Record<string, number> = {}
  for (const u of await x.usage('2000-01-01')) total[u.Model] = (total[u.Model] ?? 0) + u.Tokens.Output
  return total
}

test('sessions and usage from the files of both CLIs', async () => {
  const root = tempDir()
  const api = join(root, 'api')
  const flow = join(api, '.worktrees', 'flow-7')
  mkdirSync(flow, {recursive: true})
  const {claude, codex, db, open} = newTranscripts(root)
  add(claude, 'projects/p/s1.jsonl', user('s1', '<command>x', {cwd: api}) + user('s1', [{type: 'text', text: '修限额'}], {cwd: api}) +
    said('s1', api, 'm1', 'claude-opus-5-6', 49, 1) + said('s1', api, 'm1', 'claude-opus-5-6', 49, 500) + // one message in two lines
    'not json\n' + said('s1', api, 'm2', 'claude-opus-5-6[1m]', 40, 100, {speed: 'fast'}))
  add(claude, 'projects/p/s1/subagents/a.jsonl', said('s1', '/elsewhere', 'm3', 'claude-haiku-5-5', 45, 10))
  add(claude, 'projects/p/s2.jsonl', said('s2', flow, 'm1', 'claude-opus-5-6', 49, 500) + said('s2', flow, 'm9', 'gpt-x', 5, 3)) // a fork repeats m1
  const cid = '01a29a42-dd83-7523-af2c-aab8e3a0c733'
  const counted = json({timestamp: ago(29), type: 'event_msg', payload: {type: 'token_count', info: {
    total_token_usage: {total_tokens: 110}, last_token_usage: {input_tokens: 100, cached_input_tokens: 60, output_tokens: 10},
  }}})
  add(codex, `sessions/2026/rollout-x-${cid}.jsonl`,
    json({timestamp: ago(30), type: 'session_meta', payload: {id: cid, cwd: api, originator: 'codex_exec', git: {branch: 'main'}}}) +
    json({timestamp: ago(30), type: 'turn_context', payload: {model: 'gpt-y'}}) + counted + counted)
  add(claude, 'sessions/1.json', JSON.stringify({pid: process.pid, sessionId: 's1', status: 'busy'}))
  add(claude, 'sessions/2.json', '{"pid":999999,"sessionId":"s2","status":"busy"}')

  const x = open()
  try {
    expect(statSync(db).mode & 0o777).toBe(0o600)
    expect(x.known()).toBe(false)
    await x.scan(never)
    expect(x.problem).toBe('')
    expect(x.known()).toBe(true)
    const list = await x.list(new Date())
    expect(list).toHaveLength(3)
    const [s2, cx, s1] = list as [typeof list[0], typeof list[0], typeof list[0]]
    expect(s1).toMatchObject({
      ID: 's1', Title: '修限额', Repo: 'api', Branch: 'dev', Now: 'busy', Output: 610, Command: `cd '${api}' && claude --resume s1`, Priced: true,
    })
    const want = (1000 * 4 + 500 * 20 + 12.5 * 4 + 40 * 4) / 1e6 + 2 * (1000 * 4 + 100 * 20 + 12.5 * 4 + 40 * 4) / 1e6 +
      (1000 * .1 + 10 * .5 + 12.5 * .1 + 40 * .1) / 1e6
    expect(s1!.Cost).toBeCloseTo(want, 9)
    expect(s2).toMatchObject({Task: 7, Repo: 'api', Now: '', Output: 3, Priced: false})
    expect(cx).toMatchObject({Tool: 'codex', Headless: true, Branch: 'main', Output: 10})
    expect(cx!.Command).toEndWith(`codex resume ${cid}`)

    // Only what is new is read, also behind a line that was not complete.
    const line = said('s1', api, 'm5', 'claude-opus-5-6', 1, 7)
    add(claude, 'projects/p/s1.jsonl', line.slice(0, 40))
    await x.scan(never)
    add(claude, 'projects/p/s1.jsonl', line.slice(40))
    await x.scan(never)
    rmSync(join(claude, 'projects/p/s2.jsonl'))
    await x.scan(never)
    expect(await outputs(x)).toEqual({'claude-haiku-5-5': 10, 'claude-opus-5-6': 607, 'gpt-x': 3, 'gpt-y': 10})
    expect((await x.usage('2000-01-01')).every(u => u.Repo === 'api')).toBe(true)
    expect((await x.usage('2000-01-01')).filter(u => u.Task).map(u => u.Model)).toEqual(['gpt-x'])
  } finally {
    x.close()
  }
})

test('long lines, a file written anew, and lines of another version', async () => {
  const {claude, open} = newTranscripts()
  const image = 'QUJD'.repeat(300_000) // the line is longer than several pieces
  const p = add(claude, 'projects/p/a.jsonl', user('a', [{type: 'image', source: {data: image}}, {type: 'text', text: 'x'}]) +
    said('a', '/w/api', 'm1', 'gpt-x', 9, 1) + user('a', `  ${'中文 '.repeat(200_000)}`) +
    said('a', '/w/api', 'm7', 'gpt-x', 3, 1000, {input_tokens: 'many'}) +
    json({type: 'assistant', sessionId: 'a', timestamp: 'yesterday', message: {id: 'm8', model: 'gpt-x', usage: {output_tokens: 1000}}}) +
    said('a', '/w/api', 'm2', 'gpt-x', 9, 2))
  const x = open()
  try {
    await x.scan(never)
    expect(x.problem).toBe('')
    const [a] = await x.list(new Date())
    expect(a).toMatchObject({Title: `${'中文 '.repeat(27).slice(0, 80)}…`, Output: 3, Repo: 'api'})
    writeFileSync(p, said('a', '/w/api', 'm2', 'gpt-x', 9, 2) + said('a', '/w/api', 'm3', 'gpt-x', 9, 4))
    await x.scan(never)
    expect(await outputs(x)).toEqual({'gpt-x': 7})
  } finally {
    x.close()
  }
})

test('a scan that is cut off goes on from there, and others have their turn meanwhile', async () => {
  const {claude, db, open} = newTranscripts()
  const n = 3000
  const lines = Array.from({length: n}, (_, i) => said('a', '/w/api', `m${i}`, 'gpt-x', 9, 1, {pad: 'x'.repeat(1000)}))
  const p = add(claude, 'projects/p/a.jsonl', lines.join(''))
  const offset = () => {
    const other = new Database(db)
    try {
      return other.query<{offset: number}, []>('SELECT offset FROM files').get()?.offset ?? 0
    } finally {
      other.close()
    }
  }
  const x = open()
  try {
    const end = new AbortController()
    let turns = 0
    const count = setInterval(() => {
      if (++turns === 1) return
      end.abort()
      clearInterval(count)
    }, 0)
    await x.scan(end.signal)
    clearInterval(count)
    expect(turns).toBe(2)
    expect(x.problem).toBe('')
    expect(x.scanning).toBe(false)
    const first = offset()
    expect(first).toBeLessThan(statSync(p).size)
    const half = (await outputs(x))['gpt-x'] ?? 0
    expect(half).toBeLessThan(n)
    await Promise.all([x.scan(never), x.scan(never)]) // the second has nothing to do
    expect(offset()).toBe(statSync(p).size)
    expect(await outputs(x)).toEqual({'gpt-x': n})
  } finally {
    x.close()
  }
})

test('which sessions are open now', () => {
  const {claude, open} = newTranscripts()
  const x = open()
  try {
    expect(x.running().size).toBe(0)
    for (const [i, s] of [
      JSON.stringify({pid: process.pid, sessionId: 'mine', status: 'waiting'}), '{"pid":1,"sessionId":"of another user","status":"busy"}',
      '{"pid":999999,"sessionId":"dead","status":"busy"}', '{"pid":0,"sessionId":"zero"}', '{"pid":-1,"sessionId":"all"}',
      '{"pid":"1","sessionId":"text"}', '{"pi',
    ].entries()) add(claude, `sessions/${i}.json`, s)
    expect(Object.fromEntries(x.running())).toEqual({mine: 'idle', 'of another user': 'busy'})
  } finally {
    x.close()
  }
})

test('the page about sessions', async () => {
  const r = await newRig()
  await r.c.open()
  const link = await r.page()
  const page = async () => JSON.parse(wantCode('sessions', await r.ask(link, 'GET', '/ui/sessions'), 200).body) as SessionPage
  expect(await page()).toEqual({Reading: false, Done: 0, Total: 0, Problem: '', Sessions: [], Usage: []})
  await r.stop()

  // After a restart, with sessions.
  const {claude, codex} = newTranscripts()
  add(claude, 'projects/p/a.jsonl', user('a', '改限额') + said('a', '/w/api', 'm1', 'claude-opus-5-6', 9, 5))
  const before = agentHomes.of
  agentHomes.of = () => ({claude, codex})
  try {
    captureLog()
    await r.serve()
    await r.c.open()
    const again = await r.page()
    await eventually('the files are read', async () => {
      const p = JSON.parse(wantCode('sessions', await r.ask(again, 'GET', '/ui/sessions'), 200).body) as SessionPage
      return !p.Reading && p.Sessions[0]?.Title === '改限额' && p.Usage[0]?.Tokens.Output === 5
    })
  } finally {
    agentHomes.of = before
  }
})

test('what was said in a session of Codex', async () => {
  const {codex, open} = newTranscripts()
  const id = '01a29a42-dd83-7523-af2c-aab8e3a0c733'
  const item = (role: string, text: string) => json({timestamp: ago(5), type: 'response_item', payload: {type: 'message', role, content: [{type: 'input_text', text}]}})
  add(codex, `sessions/2026/rollout-x-${id}.jsonl`, json({timestamp: ago(9), type: 'session_meta', payload: {id, cwd: '/w/api', originator: 'codex_cli', git: {branch: 'main'}}}) +
    item('developer', '规矩') + item('user', '<environment_context>x') + item('user', '修限额') + item('assistant', '修好了'))
  const x = open()
  await x.scan(never)
  expect(await x.said('codex', id)).toBe('用户：修限额\n\nagent：修好了')
  expect([await x.said('claude', id), await x.said('codex', `x-${id}`), await x.said('codex', '../x')]).toEqual(['', '', ''])
  x.close()
})
