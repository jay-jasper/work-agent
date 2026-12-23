import {expect, test} from 'bun:test'
import {isKind} from '../../src/errors.ts'
import {
  checkRule, decideClue, deleteRule, draftRules, followMerged, judgedTasks, newLearned, rulesOf, rulesPage, saveRule, stats,
  type Judged, type Learned, type RuleInput,
} from '../../src/flow/learn.ts'
import {emptyAssessment, newTask, type Outcome} from '../../src/flow/types.ts'
import {newBench} from './bench.ts'
import {commitAll, gitRun, put} from './git.ts'

const slow = 120_000

function ended(ID: number, files: string[], size: string, risk: string, out: Partial<Outcome>): Judged {
  return {
    task: newTask({ID, Repo: 'repo', Request: `需求 ${ID}`}), wrong: false,
    first: {...emptyAssessment(), type: 'feature', size, risk, files: files.map(path => ({path, new: false}))},
    out: {
      TaskID: ID, PredictedSize: size, ActualSize: '', PredictedRisk: risk, ActualRisk: '', MissedFiles: [], UserOverrides: [], ReworkReasons: [],
      Rework: 0, MergedCommit: '', ...out,
    },
  }
}

test('rules are made from mistakes', () => {
  const tasks = [
    ended(1, ['bet/a.go'], 'S', 'low', {ActualSize: 'M', ActualRisk: 'low', MissedFiles: ['proto/bet.proto', 'bet/a_test.go']}),
    ended(2, ['bet/b.go', 'user/u.go'], 'S', 'low', {ActualSize: 'L', ActualRisk: 'low', MissedFiles: ['proto/bet.proto']}),
    ended(3, ['bet/c.go'], 'S', 'low', {ActualSize: 'S', ActualRisk: 'low'}),
    ended(4, ['user/u.go'], 'M', 'low', {ActualSize: 'S', ActualRisk: 'high'}),
  ]
  const got = draftRules('repo', tasks)
  expect(got).toHaveLength(3)
  expect(got[0]).toMatchObject({Risk: 'high', Paths: ['user/**'], From: [4], Fixes: 1, Harms: 1})
  expect(got[1]).toMatchObject({Size: 'M', Paths: ['bet/**'], Fixes: 2, Harms: 1, State: 'draft'})
  expect(got[2]).toMatchObject({Files: ['proto/bet.proto'], Paths: ['bet/**'], Fixes: 2, Harms: 1})
  for (const l of got) checkRule(l) // a draft that nobody could switch on would be useless
  tasks[2]!.wrong = true // the user says that it had to be repaired
  expect(draftRules('repo', tasks)[0]).toMatchObject({Risk: 'medium', From: [3]})
})

test('rules raise assessments', async () => {
  const b = newBench()
  const add = (given: Partial<Learned>) => b.store.putDoc('rule', 0, newLearned({Repo: 'repo', Paths: ['pkg/**'], ...given}))
  const id = add({Why: '这里估小过', Risk: 'high', Size: 'M', Files: ['other/y.go'], State: 'on'})
  add({Why: '没同意', Size: 'L', State: 'draft'})
  add({Repo: 'else', Why: '别的仓库', Size: 'L', State: 'on'})
  Object.assign(b.assessment, {size: 'S', risk: 'low'})
  const {ID} = await b.start('AWAITING_APPROVAL')
  const v = b.version(ID)
  expect([v.Assessment.size, v.Assessment.risk, v.RuleHits, v.Mode]).toEqual(['M', 'high', ['经验：这里估小过'], 'write_review'])
  expect(b.calls('evaluator')).toBe(2)
  expect(b.asked('evaluator')[1]!.prompt).toContain('以前改这里时漏掉过 other/y.go')
  const l = b.store.getDoc<Learned>('rule', id)
  expect(l.Hits).toBe(1)
  expect(Date.now() - Date.parse(l.LastHit)).toBeLessThan(slow)
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE') // the gate does not mistake it for something new
}, slow)

test('commits that repair a merged task are followed', async () => {
  const b = newBench()
  const {ID} = await b.start('AWAITING_APPROVAL')
  await b.decide(ID, 'approve', '', 'AWAITING_MERGE')
  await b.decide(ID, 'merge', '', 'DONE')
  const {store: s, repo} = b
  expect(judgedTasks(s)).toHaveLength(1)
  const look = async () => {
    await Promise.all([followMerged(s, new Date()), followMerged(s, new Date())]) // together they do not tell twice either
    return rulesPage(s).Clues
  }
  put(repo, 'other/y.go', 'y\nmore\n')
  commitAll(repo, 'fix: something else')
  put(repo, 'pkg/x.go', `${gitRun(repo, 'show', 'HEAD:pkg/x.go')}\none more\n`)
  commitAll(repo, 'fix: only adds')
  put(repo, 'pkg/x.go', 'rewritten limit\n')
  commitAll(repo, 'feat: rewrite')
  expect(await look()).toEqual([])
  gitRun(repo, 'reset', '-q', '--hard', 'HEAD~1')
  put(repo, 'pkg/x.go', 'limit repaired\n')
  commitAll(repo, '修复限额算错')
  const found = await look()
  expect(found).toHaveLength(1)
  expect(found[0]!.Value).toMatchObject({Subject: '修复限额算错', Task: ID})
  expect(found[0]!.Value.Reason).toContain('pkg/x.go')
  expect(await look()).toHaveLength(1)

  decideClue(s, found[0]!.ID, true)
  const page = rulesPage(s)
  expect([page.Clues.length, page.Rules.length]).toEqual([0, 1])
  const rule = page.Rules[0]!
  expect(rule.Value).toMatchObject({State: 'draft', Paths: ['pkg/**']})
  const q: RuleInput = {ID: 0, Repo: 'repo', Why: 'x', Paths: [], Keywords: [], Risk: '', Size: '', Files: [], On: true}
  saveRule(s, {...q, ID: rule.ID, Why: rule.Value.Why, Paths: rule.Value.Paths, Risk: rule.Value.Risk})
  const refused = (call: () => unknown) => {
    let e: unknown
    try {
      call()
    } catch (x) {
      e = x
    }
    expect(isKind(e, 'input')).toBe(true)
  }
  refused(() => deleteRule(s, rule.ID))
  for (const bad of [{Risk: 'high'}, {Paths: ['a/**']}, {Paths: ['../a'], Risk: 'high'}, {Paths: ['a'], Risk: 'low'}])
    refused(() => saveRule(s, {...q, ...bad}))
  const on = rulesOf(s, 'repo')
  expect(on).toHaveLength(1)
  expect(on[0]!.Value.Key).toBeTruthy()
  expect(stats(s)).toMatchObject({Merged: 1, Repaired: 1, Wrong: 1})
}, slow)
