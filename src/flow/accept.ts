import type {ProjectConfig} from '../config.ts'
import {attempt, Fault, join, text, wrap} from '../errors.ts'
import {recorder} from './assess.ts'
import {enc, lastPart, runJSON, type Engine} from './engine.ts'
import {isLocked, linkEscapes, runClean, runCommands} from './gate.ts'
import {
  block, diffBlock, redVerdicts, testCheckerPrompt, testCheckSchema, testsEitherPrompt, testsGreenPrompt, testsLaterPrompt, testsMissingPrompt,
  testsRedPrompt, testsRetryPrompt, testWriterPrompt,
} from './prompts.ts'
import {matchAny, pathIn} from './repo.ts'
import {isTestFile, sorted} from './rules.ts'
import type {Criterion, Step, Task, Version} from './types.ts'
import {
  blob, commit, diff, dirtyPaths, flowWorktree, git, gitLine, ignoredFiles, literal, removeAll, resetTo, snapshot, splitZ, tempWorktree,
} from './workspace.ts'

export interface Coverage { criterion: string; file: string; test: string }

/** The checker's answer. */
export interface TestCheck {
  coverage: Coverage[]
  /** Why the new files alone fail. */
  red: string
  /** Why all acceptance tests together fail. */
  together: string
  /** Expectations that a correct implementation would not meet. */
  wrong: string[]
  note: string
}

export function validateTestCheck(c: TestCheck): void {
  for (const r of [c.red, c.together]) if (!redVerdicts.includes(r)) throw new Fault(`未知的失败原因 ${JSON.stringify(r)}`)
}

/**
 * Has acceptance tests written, proves them, commits them to t.Worktree and locks them in v. If v already carries
 * TestsCommit, LockedTests and TestNote of an earlier version, those tests stay and only uncovered criteria get new
 * ones. Only signal limits the sessions. Every engine run is added to steps. On error v is unchanged and the worktree is
 * back at the commit it started from.
 */
export async function writeTests(
  signal: AbortSignal, writer: Engine, checker: Engine, t: Task, v: Version, p: ProjectConfig, steps: Step[],
): Promise<void> {
  const notes = v.TestNote === '' ? [] : [v.TestNote]
  const done = (note?: string) => {
    if (note !== undefined) notes.push(note)
    v.TestNote = notes.join('\n')
  }
  if (v.Assessment.type === 'investigation') return done('类型为 investigation，不写验收测试')

  const {paths: dirty} = await dirtyPaths(t.Worktree)
  if (dirty.length > 0) throw new Fault(`写验收测试之前有改动没有提交: ${dirty.join(', ')}`)
  const start = await gitLine(t.Worktree, 'rev-parse', 'HEAD')
  try {
    await write(signal, writer, checker, t, v, p, steps, start, notes, done)
  } catch (e) {
    throw join(e, await attempt(() => resetTo(t.Worktree, start)))
  }
}

async function write(
  signal: AbortSignal, writer: Engine, checker: Engine, t: Task, v: Version, p: ProjectConfig, steps: Step[], start: string, notes: string[],
  done: (note?: string) => void,
): Promise<void> {
  const a = v.Assessment
  const wt = t.Worktree
  // The gate runs the commands for every other type, so they have to pass before anybody works on it. An earlier version
  // that got through this function has left a note; there may be half an implementation by now.
  const later = v.TestNote !== '' || Object.keys(v.LockedTests).length > 0 || v.Replaced.length > 0
  if (!later) {
    const {ok, output} = await runClean(signal, wt, p)
    if (!ok) throw new Fault(`写验收测试之前，仓库的测试命令就没有通过:\n${lastPart(output)}`, 'baselineRed')
  }
  if (a.type === 'docs') return done('类型为 docs，不写验收测试')
  const criteria = a.criteria.filter(c => c.manual_check.trim() === '')
  if (criteria.length === 0) return done('所有完成标准都只能人工检查，没有写验收测试')

  let round = 0 // the number of writer runs so far
  const step = (): Partial<Step> => ({TaskID: t.ID, Version: v.N, Round: round, State: 'WRITING_TESTS'})
  /**
   * The checker's answer and the criteria that no file in locked covers. result is about the run of the commands on the
   * new files, '' when there are none.
   */
  const check = async (locked: Record<string, string>, result: string): Promise<{answer: TestCheck; missing: Criterion[]}> => {
    const tests = await diff(wt, t.BaseCommit, ...sorted(Object.keys(locked)))
    const prompt = testCheckerPrompt + block('criteria', '完成标准', enc(criteria)) + diffBlock('tests_diff', '验收测试', tests) + result
    const before = await snapshot(wt)
    let answer: TestCheck
    try {
      const rec = recorder(checker, {schema: testCheckSchema, validate: validateTestCheck}, step(), steps)
      answer = (await runJSON(signal, rec, {role: 'test_checker', dir: wt, prompt}, testCheckSchema, validateTestCheck)).value
    } catch (e) {
      throw wrap('检查验收测试失败', e)
    }
    let after = ''
    const unread = await attempt(async () => {
      after = await snapshot(wt)
    })
    if (after !== before) {
      const e = join(new Fault('检查验收测试的会话改动了 worktree，结果作废'), unread)
      steps.at(-1)!.Error = text(e)
      throw e
    }
    const covers = (c: Criterion) => answer.coverage.some(x => x.criterion === c.id && isLocked(locked, x.file))
    return {answer, missing: criteria.filter(c => !covers(c))}
  }

  let todo = criteria
  let checkerNote = ''
  if (Object.keys(v.LockedTests).length > 0) {
    const {answer, missing} = await check(v.LockedTests, '')
    if (missing.length === 0) return done('已锁定的测试覆盖了所有完成标准，没有写新测试')
    todo = missing
    checkerNote = answer.note
  }
  let prompt = testWriterPrompt
  if (later) prompt += `\n\n${testsLaterPrompt}`
  prompt += `\n\n${a.type === 'refactor' ? testsGreenPrompt : a.type === 'test' ? testsEitherPrompt : testsRedPrompt}`
  prompt += block('request', '用户的需求', t.Request) + block('assessment', '批准前的评估', enc(a))
  if (v.Replaced.length > 0) prompt += block('replaced_tests', '检查者撤掉的测试和理由，不要再犯同样的错', enc(v.Replaced))

  const title = (t.Title || a.title).split(/\s+/).filter(w => w !== '').join(' ')
  const r: TestRound = {wt, start, good: start, head: start, locked: v.LockedTests, deny: a.deny, message: `test: 验收测试 #${t.ID} ${title}`}
  let retried = false
  let extended = false
  for (let extra = ''; ;) { // at most 3 rounds: the first, one after a failure and one for missing coverage
    round++
    let full = prompt + block('criteria', '要写测试的完成标准', enc(todo)) + extra
    if (Object.keys(r.locked).length > 0) full += block('locked_tests', '已经定下的测试文件，不能改', sorted(Object.keys(r.locked)).join('\n'))
    if (checkerNote !== '') full += block('checker_note', '检查者上一次的说明', checkerNote)
    const ignored = await ignoredFiles(wt)
    try {
      await recorder(writer, undefined, step(), steps).run(signal, {role: 'test_writer', dir: wt, prompt: full, write: true})
    } catch (e) {
      throw wrap('写验收测试失败', e)
    }
    const written = await commitRound(r, ignored)
    const {files} = written
    let {problem} = written
    let output = ''
    let missing: Criterion[] = []
    if (problem === '') {
      const base = await runOnBase(signal, t, r.head, files, p)
      const {ok} = base
      output = base.output
      if (ok && a.type !== 'refactor' && a.type !== 'test') problem = '只加入新测试的基线代码上，测试命令没有失败，说明测试没有验证还没实现的功能'
      else if (!ok && a.type === 'refactor') problem = 'refactor 的测试要固定现有行为，但在基线代码上没有通过'
      else {
        const locked = {...r.locked}
        for (const f of files) locked[f] = await blob(wt, f)
        let result = block('new_files', '这一轮新建的文件', files.join('\n')) +
          block('test_output', `只加入这些文件的基线代码上测试命令的输出，命令${ok ? '通过' : '失败'}了`, output)
        // Tests of different rounds can clash, which the worker could not repair. The task worktree holds all of them, on
        // the base or on the code written so far.
        const together = Object.keys(r.locked).length > 0 ? await runClean(signal, wt, p) : {ok: true, output: ''}
        if (!together.ok) result += block('together_output', '所有验收测试一起运行失败时的输出', together.output)
        const checked = await check(locked, result)
        const c = checked.answer
        missing = checked.missing
        checkerNote = c.note
        let proven = '新测试在现有代码上已通过'
        if (!ok) {
          if (c.red === 'missing_feature') proven = '新测试在现有代码上失败，检查者确认原因是功能缺失'
          else if (c.red === 'missing_symbol') proven = '新测试在现有代码上因缺少待实现的符号而编译失败，没有逐个证明它们会失败'
          else problem = `失败是测试本身的错误，不能证明功能缺失: ${c.note}`
          // The implementation could not meet them, and locked tests stay.
          if (c.wrong.length > 0) problem = `测试的期望和完成标准不符: ${c.wrong.join('; ')}`
        }
        if (problem === '' && !together.ok && c.together !== 'missing_feature' && c.together !== 'missing_symbol') {
          problem = `新测试和之前的验收测试放在一起时有错: ${c.note}`
          output = together.output
        }
        if (problem === '') {
          r.good = r.head
          r.locked = locked
          notes.push(`${proven}（${files.join(', ')}）`)
        }
      }
    }

    if (problem !== '') {
      if (retried) throw new Fault(`验收测试重写后仍然不合格: ${problem}\n${lastPart(output)}`)
      retried = true
      extra = `\n\n${testsRetryPrompt}${block('problem', '程序发现的问题', problem)}`
      if (output !== '') extra += block('test_output', '测试命令的输出', output)
    } else if (missing.length === 0) {
      v.TestsCommit = r.head
      v.LockedTests = r.locked
      return done()
    } else {
      if (extended) throw new Fault(`补了一轮后仍有完成标准没有测试: ${enc(missing)}`)
      extended = true
      todo = missing
      extra = `\n\n${testsMissingPrompt}`
    }
    if (r.head !== start) extra += diffBlock('tests_diff', '验收测试', await diff(wt, start))
  }
}

/** What the writer's next run builds on. Everything written since start stays one commit. */
interface TestRound {
  wt: string
  message: string
  start: string
  /** The last commit whose tests were accepted; its files are fixed. */
  good: string
  /** The last commit, whose tests may still need a correction. */
  head: string
  locked: Record<string, string>
  deny: readonly string[]
}

/**
 * Commits the files written since good and returns them. If the last run broke the rules, its changes are dropped and
 * problem says why. ignored are the files git ignored before that run.
 */
async function commitRound(r: TestRound, ignored: readonly string[]): Promise<{files: string[]; problem: string}> {
  await flowWorktree(r.wt)
  await git(r.wt, 'reset', '-q', r.good) // keeps the files
  const files: string[] = []
  const bad: string[] = []
  for (const e of splitZ((await dirtyPaths(r.wt)).raw)) {
    const f = e.slice(3)
    const fine = e.startsWith('?? ') && !f.endsWith('/') && isTestFile(f) && !isLocked(r.locked, f) && // "/": a nested repository
      !matchAny(r.deny, f) && !linkEscapes(r.wt, f)
    if (fine) files.push(f)
    else bad.push(f)
  }
  const known = new Set(ignored)
  for (const f of await ignoredFiles(r.wt)) {
    if (known.has(f)) continue
    bad.push(`${f}（被 git 忽略）`)
    removeAll(pathIn(r.wt, f)) // resetTo would keep it
  }
  if (bad.length === 0 && files.length > 0) {
    await git(r.wt, 'reset', '-q', r.start)
    r.head = (await commit(r.wt, r.message)).commit
    return {files, problem: ''}
  }
  await resetTo(r.wt, r.head)
  return {files: [], problem: bad.length > 0 ? `只能新建测试文件，这次写的已全部撤销，因为动了: ${bad.join(', ')}` : '没有写出任何测试文件'}
}

/**
 * Runs the test commands on t.BaseCommit plus only the given files of commit, so that neither the worker's code nor other
 * new tests can decide the result.
 */
async function runOnBase(
  signal: AbortSignal, t: Task, from: string, files: readonly string[], p: ProjectConfig,
): Promise<{ok: boolean; output: string}> {
  const {dir, remove} = await tempWorktree(t.RepoPath, 'proof-', t.BaseCommit)
  try {
    await git(dir, 'checkout', '-q', from, '--', ...literal(files))
    return await runCommands(signal, dir, p)
  } finally {
    await remove()
  }
}
