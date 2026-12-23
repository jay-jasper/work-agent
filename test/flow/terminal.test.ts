import {expect, setDefaultTimeout, test} from 'bun:test'
import {chmodSync, mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {YAML} from 'bun'
import {configOf, emptyProject, type ProjectConfig} from '../../src/config.ts'
import {isKind, text} from '../../src/errors.ts'
import {confirmWord, maxStepError} from '../../src/flow/api.ts'
import {lockFree, stopDaemon} from '../../src/flow/client.ts'
import {newResult} from '../../src/flow/engine.ts'
import {emptyView} from '../../src/flow/page.ts'
import {draftRules, resolveRepo} from '../../src/flow/repos.ts'
import {applyHardRules} from '../../src/flow/rules.ts'
import {cardText, logText, plain, statusText, stepText} from '../../src/flow/terminal.ts'
import {isSet, newStep, newTask} from '../../src/flow/types.ts'
import {answer, approval, contains, exists, messageOf, refusal} from './bench.ts'
import {put, tempDir, place} from './git.ts'
import {newRig} from './rig.ts'

setDefaultTimeout(60_000)

test('text of others cannot control the terminal', () => {
  for (const [given, want] of [
    ['a\tb\nc', 'a\tb\nc'],
    ['\x1b[31m红\x1b[0m\x07', '红'],
    ['\x1b]0;标题\x07x', 'x'],
    ['\x1b]8;;http://e\x1b\\链接', '链接'],
    ['\x1b]0;没有结束\n下一行', '0;没有结束\n下一行'],
    ['旧\r新\b\x00\x7f\u009b2J', '旧新2J'],
    ['a\u202eb\u2066c', 'abc'],
    ['\x1bc清屏\x1b(B', '清屏'],
    ['\x1b[31\x1b[31m没有结束的在前', '31没有结束的在前'],
    ['\x1b]0;一\n风险 高\n二\x07没有吃掉中间的内容', '0;一\n风险 高\n二没有吃掉中间的内容'],
  ] as const) expect(plain(given)).toBe(want)
  expect(confirmWord('\x1b[1m限流 功能')).toBe('限流')
})

test('the card in the terminal', async () => {
  const r = await newRig()
  put(r.repo, 'b.txt', '没提交\n')
  r.assessment.questions = [{text: '按单注还是按期？', default: '按单注'}, {text: '备注？', default: ''}]
  r.on('challenger', () => answer({objections: [{blocking: true, field: 'risk', claim: '漏了\n撤单\x1b[2J路径', suggest: 'high',
    evidence: r.assessment.evidence}]}))
  r.on('reviewer', () => answer({...approval(), findings: [{blocking: false, file: 'pkg/x.go', line: 1, input: '', problem: '窗口边界会放过两倍'}]}))
  let {task} = await r.begin()
  await r.c.saveDraft(task.ID, 'agent 的草稿')
  await r.c.cancel(task.ID)
  let c = await r.c.card(task.ID)
  contains(c.Text, '#1', '限流 功能', '加限流', '功能', '风险 高', '有限流', '按单注还是按期？', '默认：按单注', '备注？', '没有默认答案', '漏了\n', '撤单路径', '没提交',
    'agent 的草稿', '不是用户写的', '请求取消', 'pkg/x.go', 'pkg/limit_test.go')
  expect(c.Text).not.toContain('\n撤单')
  expect(c).toMatchObject({Digest: await r.digest(task.ID), State: 'AWAITING_APPROVAL', CancelRequested: true})
  expect(c.Actions).toContain('approve')
  await r.c.decide(task.ID, c.Digest, 'approve', confirmWord(c.Title), '', c.CancelRequested)
  expect(await messageOf(r.c.card(task.ID))).toContain('正在')
  task = await r.reach(task.ID, 'AWAITING_MERGE')
  c = await r.c.card(task.ID)
  contains(c.Text, '满足', '依据：pkg/limit_test.go', '用固定窗口', '窗口边界会放过两倍', '2 个文件', '合并到 main', '按单注', '漏了',
    `git -C '${task.Worktree}' diff ${task.BaseCommit}...${task.Branch}`)

  await r.c.decide(task.ID, c.Digest, 'cancel', confirmWord(c.Title), '不需要了', false)
  contains((await r.reach(task.ID, 'CANCELLED')).Reason, '不需要了', 'worktree remove')
})

test('the card shows the whole request', () => {
  const request = `${'长'.repeat(5000)}最后一句`
  contains(cardText({...emptyView(), Task: newTask({Request: request})}), request)
})

test('the log cuts long errors', async () => {
  const r = await newRig()
  const {task} = await r.begin()
  r.store.addStep(newStep({TaskID: task.ID, Role: 'worker', Error: '错'.repeat(100 << 10)}))
  const steps = await r.c.log(task.ID)
  for (const {Error} of [steps.at(-1)!, await r.c.logStep(task.ID, steps.length)]) {
    expect(Buffer.byteLength(Error)).toBeLessThanOrEqual(maxStepError)
    expect(Error).toContain('太长')
  }
})

test('errors in the log are plain', () => {
  const s = newStep({Error: `${'长'.repeat(197)}\x1b[31mred\x1b[0m\u202e`})
  for (const said of [logText([s]), stepText(s)]) {
    expect(said).not.toMatch(/[\x1b\u202e]|\[31/)
    expect(said).toContain('长red')
  }
})

test('the log and the report of an investigation', async () => {
  const r = await newRig()
  r.assessment.type = 'investigation'
  r.on('investigator', () => newResult({text: `调研结论${'字'.repeat(100 << 10)}`, costUSD: 0.5, costKnown: true}))
  const {task} = await r.begin()
  let st = await r.c.status(task.ID)
  expect(st.Report).toBe('')
  await r.c.decide(task.ID, st.Digest, 'approve', '限流', '', false)
  await r.reach(task.ID, 'DONE')
  st = await r.c.status(task.ID)
  const size = Buffer.byteLength(st.Report)
  expect(size > 60 << 10 && size <= 64 << 10).toBe(true)
  expect(st.Report).toStartWith('调研结论字')
  expect(st.Report).not.toContain('\uFFFD')
  expect(st.Report).toContain('太长')
  contains(statusText(st), '已完成', '调研结论')

  const steps = await r.c.log(task.ID)
  const last = steps.at(-1)!
  expect(last).toMatchObject({Role: 'investigator', Engine: 'claude', CostUSD: 0.5})
  expect(isSet(last.StartedAt)).toBe(true)
  expect(steps.every(s => s.Output === '')).toBe(true)
  contains(logText(steps), '调研', 'claude', '0.50', String(steps.length))
  const one = await r.c.logStep(task.ID, steps.length)
  const long = Buffer.byteLength(one.Output)
  expect(one.ID === last.ID && long > 190 << 10 && long <= 200 << 10).toBe(true)
  expect(one.Output).toContain('太长')
  for (const n of [0, -1, steps.length + 1]) expect(await refusal(r.c.logStep(task.ID, n))).toMatchObject({status: 400})
  expect(await refusal(r.c.log(99))).toMatchObject({status: 404})
})

test('a repository has one name', () => {
  const root = tempDir()
  const outside = tempDir()
  put(outside, 'other/.git/HEAD', 'x')
  put(root, 'Web-Shop/.git/HEAD', 'x', 'example/.git/HEAD', 'x', 'plain/a.txt', 'x', 'example/sub/.git/HEAD', 'x')
  const project = (...aliases: string[]): ProjectConfig => ({...emptyProject(), aliases})
  const c = configOf({dispatcher: {workspace_root: root}})
  expect(() => resolveRepo(c, 'example')).toThrow('名单还是空的') // what is there does not count by itself
  c.dispatcher.repos = ['Web-Shop', 'example'].map(n => place(join(root, n)))
  c.dispatcher.projects = {'WEB-shop': project('商城', 'Sho'), example: project('both', 'web-shop'),
    gone: project('old')} // the key's case does not matter
  for (const [given, want] of [
    ['web-shop', 'Web-Shop'], ['商城', 'Web-Shop'], ['SHO', 'Web-Shop'], [' example ', 'example'], [join(root, 'example'), 'example'],
    [`${root}/example/`, 'example'],
  ] as const) expect(resolveRepo(c, given)).toBe(want)
  for (const given of ['', '.', '..', 'web-sho', 'plain', 'gone', 'old', '../example', 'example/sub', root, join(root, 'plain'), join(root,
    'example/sub'),
    join(outside, 'other'), join(root, '商城'), join(outside, 'example')]) {
    let e: unknown
    try {
      resolveRepo(c, given)
    } catch (x) {
      e = x
    }
    expect(isKind(e, 'input'), given).toBe(true)
    contains(text(e), 'Web-Shop', '商城')
    expect(text(e)).not.toContain('old、')
  }
  c.dispatcher.projects.example!.aliases.push('sho')
  expect(() => resolveRepo(c, 'sho')).toThrow('不唯一')
})

test('a task can be started with an alias', async () => {
  const r = await newRig()
  r.cfg.dispatcher.projects.repo!.aliases = ['限流仓']
  for (const name of ['限流仓', 'REPO', r.repo]) expect(await r.c.start(name, '加限流')).toMatchObject({Repo: 'repo', RepoPath: r.repo})
  for (let i = 0; i < 3; i++) await r.page()
})

test('stopping the daemon', async () => {
  const r = await newRig()
  const entered = Promise.withResolvers<void>()
  r.on('evaluator', (_, signal) => {
    entered.resolve()
    return new Promise((_done, fail) => signal.addEventListener('abort', () => fail(signal.reason)))
  })
  await r.c.start('repo', '加限流')
  await entered.promise
  expect(await messageOf(stopDaemon(r.home, false))).toContain('正在进行')
  expect(await stopDaemon(r.home, true)).toBe(true)
  expect(lockFree(r.home)).toBe(true)
  expect(await stopDaemon(r.home, false)).toBe(false)
  r.on('evaluator')
  await r.serve()
  await r.reach(1, 'AWAITING_APPROVAL')
})

test('a draft of the rules', () => {
  const root = tempDir()
  put(root, 'api/.git/HEAD', 'x', 'api/internal/Wallet/sub/pay/a.go', 'x', 'api/node_modules/wallet/a.js', 'x', 'api/vendor/auth/a.go', 'x',
    'api/.worktrees/flow-1/order/a.go', 'x', 'api/db/migrations/1.sql', 'x', 'api/权限/a.go', 'x', 'api/pkg/util/order.go', 'x', 'bare/.git/HEAD', 'x')
  const c = configOf({dispatcher: {workspace_root: root}})
  c.dispatcher.repos = ['api', 'bare'].map(n => place(join(root, n)))
  let said = draftRules(c, 'API')
  const given = YAML.parse(said) as Record<string, unknown>
  const {api} = configOf({dispatcher: {projects: given}}).dispatcher.projects
  for (const rule of api!.hard_rules) {
    expect(rule).toMatchObject({risk: 'high'})
    expect(rule.name !== '' && rule.keywords.length > 0).toBe(true)
  }
  expect(api!.hard_rules.flatMap(x => x.paths).sort()).toEqual(['db/migrations/**', 'internal/Wallet/**', 'internal/Wallet/sub/pay/**', '权限/**'])
  contains(said, 'hard_rules_confirmed: false', '改成 true')
  expect(applyHardRules(api!, 'x', ['internal/Wallet/a.go'], 'low').hits).toHaveLength(2)
  const locked = join(root, 'bare', 'closed\nx')
  mkdirSync(locked, 0)
  try {
    said = draftRules(c, 'bare')
    if (process.getuid?.() !== 0) expect(said).toContain('# 读不到、没有检查的目录: "closed\\nx"')
    expect(YAML.parse(said)).toEqual({bare: {hard_rules: [], hard_rules_confirmed: false}})
  } finally {
    chmodSync(locked, 0o700)
  }
  expect(exists(root, 'api', 'config')).toBe(false)
})
