import {expect, test} from 'bun:test'
import {enc} from '../../src/flow/engine.ts'
import {ROLE} from '../../src/flow/history.ts'
import {tell, type Story} from '../../src/flow/story.ts'
import {emptyAssessment, newStep, newTask, newVersion, type State, type Step} from '../../src/flow/types.ts'

test('the story of a task', () => {
  let now = Date.UTC(2026, 0, 2, 10)
  const steps: Step[] = []
  const step = (Version: number, Round: number, State: State, Role: string, wait: number, took: number, Output: string, Error = '') => {
    const start = now + wait * 1000
    now = start + took * 1000
    steps.push(newStep({
      Version, Round, State, Role, Output, Error, StartedAt: new Date(start), EndedAt: new Date(now), CostUSD: 0.5, CostKnown: true,
      Engine: took > 0 ? 'claude' : '',
    }))
  }
  const a = {
    ...emptyAssessment(), type: 'feature', size: 'S', risk: 'high', files: [{path: 'a.go', new: false}],
    criteria: [{id: 'C1', text: '拒绝超额', test: '', manual_check: ''}, {id: 'C2', text: '文案自然', test: '', manual_check: '看'}],
  }
  const v = {...newVersion(1, 1), Assessment: a, Mode: 'write_review' as const, ApprovedDigest: '', LockedTests: {'a_test.go': '1'}}
  const versions = new Map([[1, v]])
  const check = (state: State, stops: string, acts: string): Story => {
    const s = tell(newTask({State: state, Version: 1, UpdatedAt: new Date(now + 60_000)}), versions, steps)
    expect(s.Stops.map(x => `${x.Name}:${x.State}`).join(' '), state).toBe(stops)
    expect(s.Acts.map(x => `${x.Title}[${x.Tone}]${x.Say}`).join(' | '), state).toBe(acts)
    return s
  }

  step(1, 1, 'ASSESSING', 'evaluator', 0, 30, enc(a))
  step(1, 1, 'ASSESSING', 'challenger', 0, 30, '{"objections":[{"blocking":true,"field":"risk","claim":"低估了"}]}')
  let s = check('WRITING_TESTS', '评估:ok 写测试:now 你批准: 写代码: 跑测试: 审查: 你拍板: 合入:', '准备[]')
  expect(s.Acts[0]!.Beats[1]).toMatchObject({Tone: 'fix', Say: '挑出 1 个问题，1 个必须改'})
  expect(s.Acts[0]!.Beats[1]!.Points[0]).toBe('风险：低估了')
  expect(s.Live?.Title).toBe('正在写验收测试')
  step(1, 1, 'WRITING_TESTS', 'test_checker', 0, 10,
    '{"coverage":[{"criterion":"C1","file":""},{"criterion":"C2","file":""}],"red":"not_red","together":"not_red"}')
  s = check('AWAITING_APPROVAL', '评估:ok 写测试:ok 你批准:you 写代码: 跑测试: 审查: 你拍板: 合入:', '准备[ok]定下 2 条完成标准，备好 1 个测试文件，按高风险处理')
  expect(s.Acts[0]!.Beats[2]!.Say).toBe('漏了 1 条标准') // C2 is for the user to check
  const prepared = '准备[ok]定下 2 条完成标准，备好 1 个测试文件，按高风险处理 | '
  check('CANCELLED', '评估:ok 写测试:ok 你批准:bad 写代码: 跑测试: 审查: 你拍板: 合入:', `${prepared}你决定不做[you]代码没有合进去`)

  v.ApprovedDigest = 'x'
  check('IMPLEMENTING', '评估:ok 写测试:ok 你批准:ok 写代码:now 跑测试: 审查: 你拍板: 合入:', `${prepared}你批准开工[you]`)
  step(1, 0, 'IMPLEMENTING', 'worker', 100, 60, '{"summary":"加了限额。\\n改了两处","decisions":["四舍五入"]}')
  step(1, 0, 'GATING', ROLE.gate, 0, 0, '$ go test ./...\nok')
  step(1, 0, 'REVIEWING', 'reviewer', 0, 20,
    '{"findings":[{"blocking":true,"file":"a.go","problem":"漏了边界"}],"criteria":[{"id":"C1","met":false,"evidence":"没看到"}]}')
  step(1, 0, 'REVIEWING', ROLE.rework, 0, 0, '审查没过: 漏了边界')
  const first = `${prepared}你批准开工[you] | 动手和检查[fix]没通过，退回去改`
  s = check('IMPLEMENTING', '评估:ok 写测试:ok 你批准:ok 写代码:now 跑测试: 审查: 你拍板: 合入:', first)
  expect(s.Acts[2]!.Beats).toHaveLength(3)
  expect(s.Acts[2]!.Beats[0]).toMatchObject({Say: '加了限额', Points: ['改了两处', '自己决定：四舍五入']})
  expect(s).toMatchObject({Waited: 100, Worked: 150, Reworks: 1, Loops: [{From: 5, To: 3}]})
  step(1, 1, 'IMPLEMENTING', 'worker', 0, 10, '{"summary":"补了边界"}')
  step(1, 1, 'GATING', ROLE.gate, 0, 0, '$ go test ./...\nFAIL', '测试命令失败')
  check('NEEDS_YOU', '评估:ok 写测试:ok 你批准:ok 写代码:ok 跑测试:bad 审查: 你拍板: 合入:', `${first} | 第 1 次返工[fix]`)
  steps.at(-1)!.Error = ''
  step(1, 1, 'REVIEWING', 'reviewer', 0, 20, '{"findings":[],"criteria":[{"id":"C1","met":true}]}')
  const second = `${first} | 第 1 次返工[ok]都通过了`
  check('AWAITING_MERGE', '评估:ok 写测试:ok 你批准:ok 写代码:ok 跑测试:ok 审查:ok 你拍板:you 合入:', second)
  step(1, 1, 'MERGING', ROLE.gate, 200, 0, '$ go test ./...')
  check('DONE', '评估:ok 写测试:ok 你批准:ok 写代码:ok 跑测试:ok 审查:ok 你拍板:ok 合入:ok', `${second} | 你同意合并[you] | 合入[ok]编译和测试都通过`)

  // An answer that cannot be read is no reason to show nothing.
  const unread = tell(newTask({State: 'ASSESSING', Version: 0}), new Map(), [{...steps[0]!, Output: '???'}])
  expect(unread.Acts[0]!.Beats[0]!.Say).toBe('跑完了')
})
