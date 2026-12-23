import {Database} from 'bun:sqlite'
import {expect} from 'bun:test'
import {existsSync, symlinkSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {configOf, emptyProject, type Config, type ProjectConfig} from '../../src/config.ts'
import {text} from '../../src/errors.ts'
import type {TestCheck} from '../../src/flow/accept.ts'
import type {Challenge} from '../../src/flow/assess.ts'
import type {Decision} from '../../src/flow/decide.ts'
import {newResult, type Engine, type RunRequest, type RunResult} from '../../src/flow/engine.ts'
import {Runner} from '../../src/flow/runner.ts'
import type {Judgement, Review, WorkResult} from '../../src/flow/steps.ts'
import {Store} from '../../src/flow/store.ts'
import {
  emptyAssessment, newTask as taskOf, type Assessment, type Outcome, type State, type Step, type Task, type Version,
} from '../../src/flow/types.ts'
import {volume} from '../../src/flow/space.ts'
import {commitAll, gitRun, never, newRepo, newTask, put, tempDir, place} from './git.ts'

volume.free = () => 2 ** 40 // no test depends on the disk of the machine

/** The repository's test command: every *_test.go is a shell script that has to succeed, and a function may exist only once. */
export const checkScript = `twice=$(grep -h '^# func' *_test.go pkg/*_test.go 2>/dev/null | sort | uniq -d)
[ -z "$twice" ] || { echo "redeclared $twice"; exit 1; }
for f in *_test.go pkg/*_test.go; do
	[ -e "$f" ] || continue
	echo "run $f"
	sh "./$f" || { echo "FAIL $f"; exit 1; }
done
touch leftover.txt cache.local
echo dirty >> a.txt
`

export const shCheck = (given: Partial<ProjectConfig> = {}): ProjectConfig =>
  ({...emptyProject(), test_commands: ['sh check.sh'], hard_rules_confirmed: true, ...given})

export type Hook = (req: RunRequest, signal: AbortSignal) => RunResult | Promise<RunResult>

/** A session's answer in JSON. */
export const answer = (json: unknown): RunResult => newResult({json, session: 's1', costUSD: 0.1, costKnown: true})
export const wrote = (): RunResult => newResult({text: '写好了'})
export const workResult = (given: Partial<WorkResult> = {}): WorkResult => ({summary: '', decisions: [], needs_scope: [], blocked: '', ...given})

export const approval = (): Review => ({findings: [], criteria: [{id: 'C1', met: true, evidence: 'pkg/limit_test.go'}]})
export const rejection = (problem: string): Review =>
  ({...approval(), findings: [{blocking: true, file: 'pkg/x.go', line: 1, input: '100 次', problem}]})

export const redMissing = 'missing_feature'
export const redNone = 'not_red'

/** The checker's answer. Each pair is criterion=file. */
export function verdictOn(red: string, ...pairs: string[]): TestCheck {
  const coverage = pairs.map(p => {
    const [criterion = '', file = ''] = p.split('=')
    return {criterion, file, test: '整个文件'}
  })
  return {coverage, red, together: red, wrong: [], note: ''}
}

/** Runs tasks in a real repository with a scripted engine. Hooks replace the default answer of a role. */
export class Bench implements Engine {
  readonly name = 'claude'
  readonly cfg: Config
  readonly store: Store
  readonly dbPath = join(tempDir(), 'sub', 'flow.db')
  runner!: Runner
  assessment: Assessment
  readonly reqs: RunRequest[] = []
  readonly waited: Task[] = []
  /** What went wrong where a throw would only fail a session. settle reports it. */
  readonly problems: string[] = []
  readonly #hooks = new Map<string, Hook>()

  constructor(readonly repo: string) {
    this.assessment = {
      ...emptyAssessment(), title: '限流 功能', type: 'feature', size: 'M', risk: 'medium', files: [{path: 'pkg/x.go', new: false}], allow: ['pkg/x.go'],
      criteria: [{id: 'C1', text: '有限流', test: 'grep', manual_check: ''}], evidence: [{path: 'pkg/x.go', line: 1, note: ''}],
    }
    this.cfg = configOf({
      flow: {max_rework: 3, max_writers: 2, step_timeout_minutes: 1}, dispatcher: {workspace_root: dirname(repo), default_base_branch: 'main'},
    })
    this.cfg.dispatcher.repos = [place(repo)]
    this.cfg.dispatcher.projects.repo = shCheck()
    this.store = new Store(this.dbPath)
    this.restart()
  }

  async run(signal: AbortSignal, req: RunRequest): Promise<RunResult> {
    this.reqs.push(req)
    const hook = this.#hooks.get(req.role)
    return hook ? hook(req, signal) : this.answer(req)
  }

  /** The default answer. */
  answer(req: RunRequest): RunResult {
    switch (req.role) {
      case 'evaluator':
        return answer(structuredClone(this.assessment))
      case 'challenger':
        return answer({objections: []} satisfies Challenge)
      case 'test_writer':
        put(req.dir, 'pkg/limit_test.go', 'grep -q limit pkg/x.go\n')
        return wrote()
      case 'test_judge':
        return answer({wrong: []} satisfies Judgement)
      case 'test_checker':
        return answer(verdictOn(redMissing, 'C1=pkg/limit_test.go'))
      case 'worker':
        put(req.dir, 'pkg/x.go', `x limit ${this.calls('worker')}\n`)
        return answer(workResult({summary: '加了限流', decisions: ['用固定窗口']}))
      case 'reviewer':
        return answer(approval())
      default:
        return newResult({text: '调研报告'})
    }
  }

  /** A new runner on the same store, as after a restart of the daemon. */
  restart(): void {
    this.runner = new Runner(this.store, {claude: this}, this.cfg, t => {
      const saved = this.store.getTask(t.ID)
      this.check(saved.State === t.State, `onWaiting before the state was stored: ${saved.State}, ${t.State}`)
      this.waited.push(t)
    })
  }

  /** hook undefined: the default answer again. */
  on(role: string, hook?: Hook): void {
    if (hook) this.#hooks.set(role, hook)
    else this.#hooks.delete(role)
  }

  /** For use in hooks. */
  check(ok: boolean, what: string): void {
    if (!ok) this.problems.push(what)
  }

  asked(role: string): RunRequest[] {
    return this.reqs.filter(r => r.role === role)
  }

  calls(role: string): number {
    return this.asked(role).length
  }

  task(id: number): Task {
    return this.store.getTask(id)
  }

  version(id: number, n = 1): Version {
    return this.store.getVersion(id, n)
  }

  steps(id: number): Step[] {
    return this.store.listSteps(id)
  }

  outcome(id: number): Outcome {
    return this.store.getOutcome(id)
  }

  async start(want: State): Promise<Task> {
    return this.settle((await this.runner.start(never, 'repo', '加限流')).ID, want)
  }

  /** Waits until no task runs any more. */
  async settle(id: number, want: State): Promise<Task> {
    await this.runner.wait()
    const t = this.task(id)
    expect(this.problems).toEqual([])
    if (t.State !== want) throw new Error(`state ${t.State}, want ${want}; reason: ${t.Reason}`)
    return t
  }

  async digest(id: number): Promise<string> {
    return (await this.runner.shown(id)).digest
  }

  /** Sends a decision on what is shown now and does not wait for the work. */
  async send(id: number, action: string, given: Partial<Decision> = {}, signal = never): Promise<Task> {
    return this.runner.decide(signal, {taskID: id, digest: await this.digest(id), action, ...given})
  }

  async decide(id: number, action: string, feedback: string, want: State): Promise<Task> {
    await this.send(id, action, {feedback})
    return this.settle(id, want)
  }

  /** A file on the base branch. */
  base(file: string): string {
    return gitRun(this.repo, 'show', `main:${file}`)
  }

  /** Changes the database behind the store's back. */
  sql(q: string): void {
    const db = new Database(this.dbPath)
    try {
      db.run('PRAGMA busy_timeout=5000')
      db.run(q)
    } finally {
      db.close()
    }
  }

  /** Makes the store fail to save tasks in the given state until the returned function is called. */
  refuseSave(s: State): () => void {
    this.sql(`CREATE TRIGGER broken BEFORE UPDATE ON flow_tasks WHEN NEW.state='${s}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
    return () => this.sql('DROP TRIGGER broken')
  }
}

export function newBench(): Bench {
  const repo = newRepo()
  put(repo, 'check.sh', checkScript, 'pkg/x.go', 'x\n', 'other/y.go', 'y\n')
  commitAll(repo, 'check')
  return new Bench(repo)
}

/** A bench whose repository has settings of its own and where everything may be changed. */
export function newSettingsBench(): Bench {
  const b = newBench()
  put(b.repo, '.claude/settings.json', '{}\n')
  commitAll(b.repo, 'settings')
  b.assessment.allow = ['**']
  return b
}

/** A task worktree with check.sh on the base. */
export async function gateTask(): Promise<Task> {
  const repo = newRepo()
  put(repo, 'check.sh', checkScript, 'pkg/x.go', 'x\n', 'other/y.go', 'y\n')
  symlinkSync('../..', join(repo, 'out')) // already there, leads out of a worktree
  const BaseCommit = commitAll(repo, 'check')
  const {wt, branch} = await newTask(repo, 7)
  return taskOf({ID: 7, Version: 1, Title: '限流', Request: '加限流', RepoPath: repo, BaseBranch: 'main', BaseCommit, Branch: branch, Worktree: wt})
}

/** head '' accepts any commit. */
export function assertClean(wt: string, head = ''): void {
  expect(gitRun(wt, 'status', '--porcelain')).toBe('')
  if (head !== '') expect(gitRun(wt, 'rev-parse', 'HEAD')).toBe(head)
}

/** Exactly these files are locked, as they are in the last commit. */
export function assertLocked(wt: string, v: Version, ...files: string[]): void {
  expect(v.LockedTests).toEqual(Object.fromEntries(files.map(f => [f, gitRun(wt, 'rev-parse', `HEAD:${f}`)])))
  assertClean(wt, v.TestsCommit)
}

export function contains(s: string, ...parts: string[]): void {
  for (const p of parts) expect(s).toContain(p)
}

/** The error of a call that has to fail. */
export async function refusal(call: Promise<unknown>): Promise<unknown> {
  try {
    await call
  } catch (e) {
    return e
  }
  throw new Error('no error')
}

export const messageOf = async (call: Promise<unknown>): Promise<string> => text(await refusal(call))
export const exists = (...p: string[]): boolean => existsSync(join(...p))
