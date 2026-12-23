import {expect, test} from 'bun:test'
import {basename, join} from 'node:path'
import {actions} from '../../src/flow/decide.ts'
import type {RunRequest, RunResult} from '../../src/flow/engine.ts'
import {apart, partsDone, partsProblem, type Splitting} from '../../src/flow/parts.ts'
import {emptyAssessment, type Part} from '../../src/flow/types.ts'
import {answer, exists, newBench, workResult, type Bench} from './bench.ts'
import {gitRun, put} from './git.ts'

const slow = 120_000
const part = (title: string, files: string[], allow: string[] = [], first = false): Part => ({title, task: title, files, allow, first})

test('partsProblem names what is wrong', () => {
  const a = {
    ...emptyAssessment(), allow: ['a/**', 'b/*.go'],
    files: [{path: 'a/x.go', new: false}, {path: 'b/y.go', new: false}, {path: 'api/t.go', new: true}],
  }
  const good = [part('一', ['a/x.go'], ['a/sub/**']), part('二', ['b/y.go'], ['b/*.go']), part('接口', ['./api/t.go'], [], true)] as const
  const [one, two, api] = good
  expect(partsProblem(a, good)).toBe('')
  const cases: [string, Part[]][] = [
    ['b/y.go 属于 0 份', [one, api]],
    ['a/x.go 属于 2 份', [one, part('又', ['a/x.go', 'b/y.go']), api]],
    ['评估里没有这个文件: c.go', [...good, part('多', ['c.go'])]],
    ['评估没有允许这个范围: c/**', [...good, part('多', [], ['c/**'])]],
    ['没有可以改的路径', [...good, part('空', [])]],
    ['最多 4 份', [...good, one, two]],
    ['只能有一份先做', [one, two, api, part('又', ['a/x.go'], [], true)]],
  ]
  for (const [want, parts] of cases) expect(partsProblem(a, parts)).toContain(want)
})

test('apart joins the parts that could meet', () => {
  const p = (title: string, ...paths: string[]) => part(title, [], paths)
  const cases: [string, Part[]][] = [
    ['一|二', [p('一', 'a/**'), p('二', 'ab/**')]],
    ['一；二|三', [p('一', 'a/**'), p('二', 'a/b.go'), p('三', 'c/*.go')]],
    ['一；三；二', [p('一', 'a/x.go'), p('二', 'b/**'), p('三', 'a/**', 'b/y.go')]],
    ['先|一|二', [p('一', 'a/**'), part('先', [], ['a/t.go'], true), p('二', 'b/**')]],
    ['甲；乙', [p('甲', '**/*.sql'), p('乙', 'db/x.go', 'db/x.sql')]],
    ['目录；里面的', [p('目录', 'a'), p('里面的', 'a/b.go')]],
  ]
  for (const [want, parts] of cases) expect(apart(parts).map(x => x.title).join('|')).toBe(want)
})

/** A task in three parts: a shared one and two that can go together. */
function large(): Bench {
  const b = newBench()
  Object.assign(b.assessment, {
    size: 'L', split_plan: ['一', '二'], allow: ['pkg/**'],
    files: [{path: 'pkg/x.go', new: false}, {path: 'other/y.go', new: false}, {path: 'api/t.go', new: true}],
  })
  b.on('splitter', () => answer({
    parts: [part('限流', ['pkg/x.go'], ['pkg/**']), part('调用方', ['other/y.go']), part('接口', ['api/t.go'], [], true)],
  } satisfies Splitting))
  return b
}

const isAbout = (req: RunRequest, title: string): boolean => req.prompt.includes(`\n<part>\n{"title":"${title}"`)

/** Writes the file of the part that req is about. */
function piece(req: RunRequest): RunResult {
  for (const [title, file] of [['接口', 'api/t.go'], ['限流', 'pkg/x.go'], ['调用方', 'other/y.go']] as const) {
    if (!isAbout(req, title)) continue
    put(req.dir, file, `limit ${file}\n`)
    return answer(workResult({summary: file, decisions: [`定了 ${file}`]}))
  }
  throw new Error('no part in the prompt')
}

test('a large task is done in parts', async () => {
  const b = large()
  let inside = 0
  const both = Promise.withResolvers<void>()
  const seen: Record<string, boolean> = {}
  b.on('worker', async req => {
    b.check(!exists(req.dir, 'pkg/limit_test.go'), 'the acceptance tests are in the way')
    b.check(req.prompt.includes('grep -q limit pkg/x.go'), 'the worker does not know the acceptance tests')
    seen[basename(req.dir)] = exists(req.dir, 'api/t.go')
    if (++inside === 3) both.resolve()
    if (inside > 1) { // the two that go together wait for each other
      const late = await Promise.race([both.promise, Bun.sleep(20_000).then(() => true)])
      b.check(!late, 'the parts ran one after the other')
    }
    return piece(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  const v = b.version(ID)
  expect(v.Parts?.map(p => p.first)).toEqual([true, false, false])
  expect(actions({State: 'AWAITING_APPROVAL'}, v)).toEqual(['run_split', 'run_as_one', 'revise', 'cancel'])
  const task = await b.decide(ID, 'run_split', '', 'AWAITING_MERGE')
  expect(seen).toEqual({'part-1-0': false, 'part-1-1': true, 'part-1-2': true}) // whether the shared part was there
  expect(b.calls('reviewer')).toBe(1)
  for (const want of ['+limit other/y.go', '+limit pkg/x.go']) expect(b.asked('reviewer')[0]!.prompt).toContain(want)
  expect(await partsDone(task, b.version(ID))).toEqual([true, true, true])
  expect(gitRun(b.repo, 'branch', '--list', 'agent/part-*')).toBe('')
  expect(exists(join(b.repo, '.worktrees', 'part-1-1'))).toBe(false)
  await b.decide(ID, 'merge', '', 'DONE')
  expect(b.base('other/y.go')).toBe('limit other/y.go')
  expect(b.base('pkg/limit_test.go')).not.toBe('')
}, slow)

test('parts that do not fit are done again, and only those', async () => {
  const b = large()
  let stray = 0
  let broken = true
  b.on('worker', req => {
    if (isAbout(req, '限流')) {
      if (++stray === 1) put(req.dir, 'other/y.go', 'not mine\n')
      else b.check(req.prompt.includes('不属于这一份的文件: other/y.go'), 'the worker is not told why')
    }
    return broken && isAbout(req, '调用方') ? answer(workResult({blocked: '缺少说明'})) : piece(req)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  const task = await b.decide(ID, 'run_split', '', 'NEEDS_YOU')
  expect(stray).toBe(2)
  expect(task.Reason).toContain('“调用方”无法继续: 缺少说明')
  expect(await partsDone(task, b.version(ID))).toEqual([true, true, false])
  broken = false
  await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
  expect(stray).toBe(2)
  // What the user sends back is for one worker, who sees the whole.
  b.on('worker', req => {
    b.check(basename(req.dir) === 'flow-1', `rework in ${req.dir}`)
    put(req.dir, 'pkg/x.go', 'limit again\n')
    return answer(workResult())
  })
  await b.decide(ID, 'reject', '再改', 'AWAITING_MERGE')
}, slow)

test('without a usable split the task has no parts', async () => {
  const b = large()
  let n = 0
  b.on('splitter', req => {
    b.check(++n !== 2 || req.prompt.includes('属于 0 份'), 'not told what was wrong')
    return answer({parts: [{...part('只有一份', ['pkg/x.go']), task: 'x'}]} satisfies Splitting)
  })
  const {ID} = await b.start('AWAITING_APPROVAL')
  expect(n).toBe(2)
  expect(b.version(ID).Parts).toBeNull()
  expect(actions({State: 'AWAITING_APPROVAL'}, b.version(ID))).not.toContain('run_split')
}, slow)
