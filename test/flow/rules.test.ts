import {cleanPath} from '../../src/flow/repo.ts'
import {expect, test} from 'bun:test'
import {mkdirSync, symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {
  applyHardRules, chooseMode, escapes, isLockFile, isTestOrGenerated, mergeDisputes, sizeOf, sorted, validateAssessment, verifyAssessment,
  verifyObjections, type FileStat,
} from '../../src/flow/rules.ts'
import type {Assessment, Evidence, Mode, Objection} from '../../src/flow/types.ts'
import {put, tempDir} from './git.ts'
import {assessment, project} from './judge.ts'

const stat = (path: string, added: number, deleted = 0): FileStat => ({path, added, deleted})
const stats = (n: number, lines: number): FileStat[] =>
  Array.from({length: n}, (_, i) => stat(`a${String.fromCharCode(97 + i)}.go`, Math.floor(lines / n) + (i === 0 ? lines % n : 0)))

test.each<[string, FileStat[], string]>([
  ['3 files 100', stats(3, 100), 'S'],
  ['3 files 101', stats(3, 101), 'M'],
  ['4 files 10', stats(4, 10), 'M'],
  ['10 files 400', stats(10, 400), 'M'],
  ['10 files 401', stats(10, 401), 'L'],
  ['11 files', stats(11, 11), 'L'],
  ['added+deleted', [stat('a.go', 60, 41)], 'M'],
  ['ignored', [...stats(3, 100), stat('x_test.go', 999), stat('x_gen.go', 999), stat('docs/swagger.json', 999), stat('web/dist/a.js', 999)], 'S'],
  ['empty', [], 'S'],
])('size: %s', (_, files, want) => expect(sizeOf(files)).toBe(want))

test('files that do not count', () => {
  for (const p of ['a_test.go', 'a_gen.go', 'x/a.pb.go', 'docs/swagger.yaml', 'docs/docs.go', 'web/dist/a.js', 'a.test.ts', 'a.spec.tsx',
    'x/a.test.mjs', 'x/testdata/f.json']) expect([p, isTestOrGenerated(p)]).toEqual([p, true])
  for (const p of ['limits.test.go', 'a.spec.yaml', 'a.test.config.ts', 'a.go', 'docs/readme.md', 'internal/docs.go', 'distant/a.go', 'testing.go'])
    expect([p, isTestOrGenerated(p)]).toEqual([p, false])
  const locks = ['go.sum', 'x/bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'npm-shrinkwrap.json']
  expect([...locks, 'lock.go', 'x.go.sum'].filter(isLockFile)).toEqual(locks)
})

test('paths are cleaned and sorted as in Go', () => {
  expect(['', './a/', 'a//b/../c', '../', '/'].map(cleanPath)).toEqual(['.', 'a', 'a/c', '..', '/'])
  expect(['', '/a', '..', '../', 'a/../../b', '..a', 'a/..', 'a'].filter(escapes)).toEqual(['', '/a', '..', '../', 'a/../../b'])
  expect(sorted(['😀', '\uff01', 'b', 'B', 'a'])).toEqual(['B', 'a', 'b', '\uff01', '😀'])
})

const rules = {
  hard_rules: [
    {name: '钱包', paths: ['internal/logic/wallet'], keywords: ['钱包', 'Settle'], risk: 'high'},
    {name: '配置', paths: ['*.yaml'], keywords: [], risk: 'medium'},
  ],
}

test.each<[string, string, string, string[], string, string[]]>([
  ['path', 'x', 'low', ['internal/logic/wallet/a.go'], 'high', ['钱包']],
  ['keyword', '改一下钱包余额', 'low', ['a.go'], 'high', ['钱包']],
  ['keyword case', 'please SETTLE it', 'low', [], 'high', ['钱包']],
  ['dot slash', 'x', 'low', ['./internal/logic/wallet/a.go'], 'high', ['钱包']],
  ['dotdot', 'x', 'low', ['internal/x/../logic/wallet/a.go'], 'high', ['钱包']],
  ['no hit', 'x', 'low', ['a.go'], 'low', []],
  ['agent high', 'x', 'high', ['a.go'], 'high', []],
  ['never lower', 'x', 'high', ['a.yaml'], 'high', ['配置']],
  ['raise medium', 'x', 'low', ['a.yaml'], 'medium', ['配置']],
  ['highest wins', '钱包', 'low', ['a.yaml'], 'high', ['钱包', '配置']],
  ['unknown risk', 'x', '', ['a.go'], 'high', []],
  ['bogus risk', 'x', 'critical', [], 'high', []],
])('hard rules: %s', (_, request, risk, paths, want, hits) =>
  expect(applyHardRules(project({...rules, hard_rules_confirmed: true}), request, paths, risk)).toEqual({risk: want, hits}))

test('unconfirmed rules make everything high risk', () =>
  expect(applyHardRules(project(rules), 'x', [], 'low')).toEqual({risk: 'high', hits: ['该仓还没确认风险规则']}))

test.each<[string, string, string, string, Mode]>([
  ['investigation', 'investigation', 'S', 'high', 'investigate'],
  ['migration L', 'migration', 'L', 'high', 'split_advice'],
  ['migration M', 'migration', 'M', 'high', 'migration'],
  ['investigation L', 'investigation', 'L', 'high', 'investigate'],
  ['L high', 'feature', 'L', 'high', 'split_advice'],
  ['M high', 'feature', 'M', 'high', 'write_review'],
  ['L low', 'feature', 'L', 'low', 'split_advice'],
  ['S low', 'bugfix', 'S', 'low', 'single'],
  ['S medium', 'bugfix', 'S', 'medium', 'write_review'],
  ['S unknown', 'bugfix', 'S', '', 'write_review'],
  ['M low', 'bugfix', 'M', 'low', 'write_review'],
])('mode: %s', (_, type, size, risk, want) => expect(chooseMode({type, size, risk})).toBe(want))

const open = (field: string, suggest: string, blocking = true): Objection => ({blocking, field, suggest, claim: '', evidence: []})

test.each<[string, Objection[], string, string]>([
  ['raise', [open('size', 'L'), open('risk', 'high')], 'L', 'high'],
  ['never lower', [open('size', 'S'), open('risk', 'low')], 'M', 'medium'],
  ['non blocking', [open('risk', 'high', false)], 'M', 'medium'],
  ['bad value', [open('risk', 'critical')], 'M', 'medium'],
  ['other field', [open('files', 'L')], 'M', 'medium'],
  ['highest', [open('size', 'L'), open('size', 'M')], 'L', 'medium'],
])('disputes: %s', (_, given, size, risk) => {
  const a = assessment({size: 'M', risk: 'medium'})
  expect(mergeDisputes(a, given)).toEqual({...a, size, risk})
  expect(a).toMatchObject({size: 'M', risk: 'medium'})
})

function repository(): string {
  const root = tempDir()
  const outside = tempDir()
  put(root, 'a.go', 'one\ntwo\nthree\n', 'nonl.go', '1\n2\n3')
  put(outside, 'secret.go', 'x\n')
  symlinkSync(outside, join(root, 'link'))
  mkdirSync(join(root, 'd'))
  return root
}
const at = (path: string, line = 0): Evidence => ({path, line, note: ''})
const existing = (path: string) => ({path, new: false})
const good = (given: Partial<Assessment> = {}): Assessment => assessment({
  type: 'bugfix', size: 'S', risk: 'low', files: [existing('a.go'), {path: 'new.go', new: true}], allow: ['a.go', 'internal/**'],
  criteria: [{id: 'c1', text: 't', test: '', manual_check: ''}], evidence: [at('a.go', 3), at('a.go')], ...given,
})

test.each<[string, Partial<Assessment>, string]>([
  ['missing existing', {files: [existing('nope.go')]}, '不存在'],
  ['line too big', {evidence: [at('a.go', 4)]}, '行号超过文件行数 3'],
  ['escape evidence', {evidence: [at('../x')]}, '越出仓库'],
  ['escape file', {files: [existing('../a.go')]}, '文件路径无效'],
  ['symlink out', {evidence: [at('link/secret.go')]}, '符号链接指向仓库外'],
  ['symlink in files', {files: [existing('link/secret.go')]}, '符号链接指向仓库外'],
  ['directory in files', {files: [existing('d')]}, '是目录'],
  ['no trailing newline', {evidence: [at('nonl.go', 4)]}, '行号超过文件行数 3'],
  ['absolute allow', {allow: ['/etc']}, '范围路径无效'],
  ['escape deny', {deny: ['a/../../b']}, '范围路径无效'],
  ['bad type', {type: 'chore'}, '未知类型'],
  ['bad size', {size: 'XL'}, '未知大小'],
  ['no files', {files: []}, '缺少会改的文件'],
  ['no criteria', {criteria: []}, '缺少完成标准'],
  ['docs no files', {type: 'docs', files: []}, '缺少会改的文件'],
  ['docs no criteria', {type: 'docs', criteria: []}, '缺少完成标准'],
  ['4 questions', {questions: Array(4).fill({text: '', default: ''})}, '问题最多 3 个'],
  ['no evidence', {evidence: []}, '缺少依据'],
  ['investigation no evidence', {type: 'investigation', files: [], criteria: [], evidence: []}, '缺少依据'],
  ['L no split', {size: 'L'}, '缺少拆分方案'],
  ['L blank split', {size: 'L', split_plan: ['一', ' ']}, '拆分方案有空的一份'],
  ['5 parts', {size: 'L', split_plan: [...'一二三四五']}, '拆分方案最多 4 份'],
  ['negative line', {evidence: [at('a.go', -1)]}, '行号无效'],
  ['line of a directory', {evidence: [at('d', 1)]}, '目录没有行号'],
])('one problem: %s', (_, given, want) => expect(verifyAssessment(repository(), good(given))).toEqual([expect.stringContaining(want)]))

test.each<[string, Partial<Assessment>]>([
  ['good', {}],
  ['last line without newline', {evidence: [at('nonl.go', 3)]}],
  ['investigation', {type: 'investigation', files: [], criteria: []}],
  ['investigation L needs no split plan', {type: 'investigation', files: [], criteria: [], size: 'L'}],
  ['L in 4 parts', {size: 'L', split_plan: [...'一二三四']}],
])('no problem: %s', (_, given) => expect(verifyAssessment(repository(), good(given))).toEqual([]))

test('an assessment is checked without the files too', () => {
  expect(() => validateAssessment(good({type: 'x'}))).toThrow('x')
  validateAssessment(good({files: [existing('nope.go')]}))
})

test('an assessment cannot plan settings', () => {
  const plan = (path: string) => () => validateAssessment(assessment({
    type: 'docs', size: 'S', files: [{path, new: true}], criteria: [{id: '', text: '', test: '', manual_check: ''}], evidence: [at('')]}))
  expect(plan('x/.claude/skills/a.md')).toThrow('.claude')
  expect(plan('pkg/AGENTS.md')).toThrow('由人自己改')
  plan('pkg/a.md')()
})

test('objections need evidence that exists', () => {
  const claim = (claim: string, ...evidence: Evidence[]): Objection => ({blocking: true, field: 'files', suggest: '', claim, evidence})
  const given = [
    claim('ok', at('a.go', 2)), claim('none'), claim('bad', at('nope.go'), at('a.go', 99), at('../a.go'), at('link/secret.go')),
    claim('partial', at('nope.go'), at('a.go', 1)),
  ]
  expect(verifyObjections(repository(), given)).toEqual([claim('ok', at('a.go', 2)), claim('partial', at('a.go', 1))])
  expect(given[3]!.evidence).toHaveLength(2)
})
