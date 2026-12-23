import {realpathSync} from 'node:fs'
import {basename, dirname, join as path} from 'node:path'
import {engineAllowed, ROLES, type Config, type ProjectConfig} from '../config.ts'
import {attempt, Fault, isKind, join, text, wrap} from '../errors.ts'
import {Group, Mutex, Semaphore, sleep} from '../sync.ts'
import {attach, attached, checkFiles, type Attachment} from './attach.ts'
import {Budget} from './budget.ts'
import {decide, shown, type Card, type Decision} from './decide.ts'
import type {Engine} from './engine.ts'
import {nextTry, type Hold} from './hold.ts'
import {oneLine, outcome} from './history.ts'
import {dropTree} from './parts.ts'
import {block} from './prompts.ts'
import {limitOf, Quotas} from './quota.ts'
import {baseBranch, project} from './repofile.ts'
import {repoDir, repoTitle, resolveRepo} from './repos.ts'
import {guarded} from './settings.ts'
import {needSpace} from './space.ts'
import {step} from './steps.ts'
import type {Store} from './store.ts'
import {isFinal, isWaiting, newTask, type Outcome, type Task, type Version} from './types.ts'
import {branchCommit, createWorktree, flowWorktree, git, gitLine, preflight, resetTo, worktrees} from './workspace.ts'

/** For calls made after their signal, the daemon's, has ended. */
export const stopping = (): Fault => new Fault('daemon 正在停止，请重新启动后再试', 'stopping')

/** A failure that repeating the step cannot fix. */
export const askUser = (why: string): Fault => new Fault(`需要你处理: ${why}`, 'askUser')

export const orDefault = (n: number, def: number): number => (n <= 0 ? def : n)

/** A step timeout, which is set in minutes, as Go writes it, such as 30m0s. */
function minutes(ms: number): string {
  const m = Math.round(ms / 60_000)
  return `${m < 60 ? '' : `${Math.floor(m / 60)}h`}${m % 60}m0s`
}

/** What a session that was cut off left. Session is '' if only its files can be used. */
interface Half {
  Session: string
  Engine: string
  /** The commit under the files. */
  At: string
}

/** running is held by the work on a task, so that there is never a second one, deciding by a decision about it. */
interface Locks { deciding: Mutex; running: Mutex }

/**
 * Drives every task in the background. The signals given to start, decide and resume limit that work, not just the
 * call: pass the daemon's, never a request's.
 */
export class Runner {
  /**
   * Throws for engines that are not fit for use; without it every engine is allowed. write tells a session that changes
   * files from one that only reads. Set it before the first start.
   */
  qualified?: (engine: string, write: boolean) => void | Promise<void>
  /**
   * Reports that the rules have changed since the start, so that no step may begin. If it throws, the new rules cannot
   * be used, and the task waits for the user. Set it before the first start.
   */
  outdated?: () => boolean | Promise<boolean>
  /** The directory for what the user attached to tasks, '' for none. Set it before the first start. */
  files = ''
  /** Is told when a task is held for the first time for some reason. */
  onHold?: (t: Task, h: Hold) => void | Promise<void>
  /** One worktree at a time, because git locks the repository. */
  readonly trees = new Mutex()
  readonly budget: Budget
  readonly quotas: Quotas
  /** All that use an engine take it from here. */
  readonly engines: Record<string, Engine>

  readonly #writers: Semaphore // a place for each session that may write
  readonly #locks = new Map<number, Locks>()
  readonly #working = new Map<number, number>() // tasks that the background, start or decide is busy with
  readonly #group = new Group()

  /** onWaiting is called after a task has stopped for the user or is done, once that is stored. */
  constructor(
    readonly store: Store, engines: Record<string, Engine>, readonly cfg: Config, public onWaiting?: (t: Task) => void | Promise<void>,
  ) {
    this.budget = new Budget(store)
    this.quotas = new Quotas(store)
    this.engines = Object.fromEntries(Object.entries(engines).map(([name, e]) => [name, this.quotas.guarded(name, e)]))
    this.#writers = new Semaphore(orDefault(cfg.flow.max_writers, 2))
  }

  /** Milliseconds. */
  stepTimeout(): number {
    return orDefault(this.cfg.flow.step_timeout_minutes, 30) * 60_000
  }

  /** The settings of a repository. */
  project(repo: string): Promise<ProjectConfig> {
    return project(this, repo)
  }

  baseBranch(repo: string): Promise<string> {
    return baseBranch(this, repo)
  }

  /** The paths of what the user attached to a task. */
  attached(id: number): string[] {
    return attached(this.files, id)
  }

  shown(id: number): Promise<Card> {
    return shown(this, id)
  }

  outcome(t: Task): Promise<Outcome> {
    return outcome(this, t)
  }

  /** The engine of a role for t, limited like every session of the flow. */
  async engine(t: Pick<Task, 'ID' | 'Repo' | 'BaseCommit'>, role: string): Promise<Engine> {
    const own = this.cfg.flow.engines[role] || 'claude'
    if (!engineAllowed(await this.project(t.Repo), own)) throw askUser(`仓库 ${repoTitle(this.cfg, t.Repo)} 的 allowed_engines 不允许 ${own}（角色 ${role}）`)
    // One that is used up too says which of the two is back first.
    const name = (this.quotas.of(own) && await this.#standIn(own, t.Repo, role === 'worker' || role === 'test_writer')) ?? own
    const found = Object.hasOwn(this.engines, name) ? this.engines[name] : undefined
    if (!found) throw askUser(`没有引擎 ${name}（角色 ${role}）`)
    const e = name === own ? found : this.quotas.standing(found, own)
    return this.#limited(t.ID === 0 ? this.budget.spare(e) : this.budget.counted(e, t.ID), t.BaseCommit, this.attached(t.ID), () => t.ID !== 0 && this.urgent(t.ID))
  }

  /** The engine that can do the work of one without quota, if the user chose one. It may have none either. */
  async #standIn(own: string, repo: string, write: boolean): Promise<string | undefined> {
    const name = this.quotas.standIns()[own]
    if (name === undefined || !Object.hasOwn(this.engines, name) || !engineAllowed(await this.project(repo), name)) return undefined
    const unfit = await attempt(async () => {
      await this.qualified?.(name, false)
      if (write) await this.qualified?.(name, true)
    })
    return unfit === undefined ? name : undefined
  }

  /**
   * Gives each session the step timeout, refuses an engine that is not fit for it, guards the settings files, which
   * have to match the commit base, and lets only so many sessions write at once. Waiting does not use up the timeout.
   */
  #limited(e: Engine, base: string, files: string[], first: () => boolean): Engine {
    return {
      name: e.name,
      run: async (signal, given) => {
        const req = {...given, timeout: given.timeout || this.stepTimeout()}
        const leave = req.write ? await this.#writers.acquire(signal, first) : undefined
        try {
          try { // now, because the program may have been updated since the task was started
            await this.qualified?.(e.name, req.write ?? false)
          } catch (unfit) {
            throw wrap('需要你处理', unfit, 'askUser')
          }
          if (files.length > 0) {
            req.files = files
            req.prompt += block('attachments', '用户随需求附上的截图和文件的路径，需要时打开看', files.join('\n'))
          }
          try {
            return await guarded(req.dir, base, () => e.run(signal, req))
          } catch (failed) {
            if (!isKind(failed, 'timeout')) throw failed
            const hint = '如果任务本来就要这么久，在配置里调大 flow.step_timeout_minutes'
            throw new Fault(`${text(failed)}（每一步限 ${minutes(req.timeout)}）。${hint}`, [], failed)
          }
        } finally {
          leave?.()
        }
      },
    }
  }

  /**
   * Creates a task and returns without waiting for it. asked is what resolveRepo accepts. from is for a repair of a
   * task whose branch was pushed: the local branch to build on, and that task. After is a task that has to be done first.
   */
  async start(
    signal: AbortSignal, asked: string, given: string, files: readonly Attachment[] = [], from?: {Branch: string; Fixes: number},
    order: {After?: number; Urgent?: boolean} = {},
  ): Promise<Task> {
    if (signal.aborted) throw stopping()
    const request = given.trim()
    if (request === '') throw new Fault('需求不能为空', 'input')
    checkFiles(files)
    const before = order.After ? this.#before(order.After) : undefined
    const repo = await resolveRepo(this.cfg, asked)
    needSpace(repoDir(this.cfg, repo))
    try {
      for (const role of ROLES) {
        const e = await this.engine(newTask({Repo: repo}), role)
        if (role !== 'test_writer') await this.qualified?.(e.name, false) // an investigation has the worker read
        if (role === 'test_writer' || role === 'worker') await this.qualified?.(e.name, true)
      }
    } catch (e) {
      throw new Fault(text(e), 'input', e)
    }
    const t = newTask({
      Repo: repo, RepoPath: repoDir(this.cfg, repo), Request: request, Title: oneLine(request, 40),
      BaseBranch: from?.Branch ?? await this.baseBranch(repo), Version: 1,
    })
    try {
      const {commit, warnings} = await preflight(t.RepoPath, t.BaseBranch)
      Object.assign(t, {BaseCommit: commit, StepCommit: commit, Reason: warnings.join('\n')})
    } catch (e) {
      throw new Fault(text(e), 'input', e)
    }
    if (signal.aborted) throw stopping() // again, because the checks take a while
    this.store.createTask(t)
    if (from) this.store.setPref(`fix/${t.ID}`, from.Fixes)
    if (order.Urgent) this.setUrgent(t.ID, true)
    if (before) this.store.setPref(`hold/${t.ID}`, {At: 0, After: before.ID, Kind: 'after', Tries: 0, Why: `等 ${before.ID} 号任务（${before.Title}）做完再开始。`} satisfies Hold)
    const done = this.busy(t.ID) // in the same turn, so that a daemon that stops when idle does not miss it
    try {
      await this.#settle(t, () => attach(this.files, t.ID, files))
      if (!before) this.launch(signal, t.ID, false)
      return {...t}
    } finally {
      done()
    }
  }

  /** Gives a new task its directory. Without one it cannot be done. */
  async #settle(t: Task, before: () => unknown): Promise<void> {
    try {
      await before()
      const {path: dir, branch} = await createWorktree(t.RepoPath, t.ID, t.BaseCommit)
      Object.assign(t, {Worktree: dir, Branch: branch})
    } catch (e) {
      t.State = 'CANCELLED'
      t.Reason = text(e)
      throw join(e, await attempt(() => this.store.save(t)))!
    }
    this.store.save(t)
  }

  /** Makes the directory of a task whose daemon died before it had one. */
  async #resettle(t: Task): Promise<void> {
    const name = `flow-${t.ID}`
    const failed = await attempt(() => this.#settle(t, async () => {
      // Only what that daemon left goes. Somebody's work on this branch would be on top of another commit.
      const at = await branchCommit(t.RepoPath, `agent/${name}`).catch(() => '')
      if (at === t.BaseCommit) await dropTree(t.RepoPath, name)
    }))
    if (failed !== undefined) console.error(`[flow] 任务 ${t.ID} 的目录没建成，已取消: ${text(failed)}`)
  }

  /** The task that another one has to wait for, undefined if it is done. */
  #before(id: number): Task | undefined {
    const t = this.store.listTasks().find(x => x.ID === id)
    if (!t) throw new Fault(`没有 ${id} 号任务，没法等它`, 'input')
    if (t.State === 'CANCELLED') throw new Fault(`${id} 号任务已经取消了，没法等它`, 'input')
    return t.State === 'DONE' ? undefined : t
  }

  /** Why nothing works on a task for now, undefined if it is not held. */
  held(id: number): Hold | undefined {
    const h = this.store.pref<Hold | null>(`hold/${id}`)
    return h && !h.Off ? h : undefined
  }

  /** Has a task that was stopped before it began wait again for the one before it. Returns false if there is none. */
  waitAgain(id: number): boolean {
    const h = this.store.pref<Hold | null>(`hold/${id}`)
    if (!h?.Off || h.After === 0) return false
    this.store.setPref(`hold/${id}`, {...h, Off: false} satisfies Hold)
    return true
  }

  /** Forgets that a task was held. */
  release(id: number): void {
    if (this.store.pref(`hold/${id}`)) this.store.setPref(`hold/${id}`, null)
  }

  /** Keeps what a session of the worker left in the task's directory when it was cut off, for the next one. */
  keepHalf(t: Task, h: Omit<Half, 'At'>): void {
    this.store.setPref(`half/${t.ID}`, {...h, At: t.StepCommit} satisfies Half)
  }

  #half(t: Task): Half | undefined {
    const h = this.store.pref<Half | null>(`half/${t.ID}`)
    return h && t.State === 'IMPLEMENTING' && h.At === t.StepCommit ? h : undefined
  }

  /** What a session that was cut off left. It is given out once, so that work that breaks a session cannot do so forever. */
  takeHalf(t: Task): Half | undefined {
    const h = this.#half(t)
    this.#dropHalf(t.ID)
    return h
  }

  #dropHalf(id: number): void {
    if (this.store.pref(`half/${id}`)) this.store.setPref(`half/${id}`, null)
  }

  /** Brings the task's directory back to where the step began. */
  async #reset(t: Task): Promise<void> {
    this.#dropHalf(t.ID)
    await resetTo(t.Worktree, t.StepCommit)
  }

  /** The sessions of an urgent task are the next to write when others wait too. */
  urgent(id: number): boolean {
    return this.store.pref<boolean>(`urgent/${id}`) ?? false
  }

  setUrgent(id: number, on: boolean): void {
    this.store.setPref(`urgent/${id}`, on)
  }

  /** Has a task on which nothing was done yet begin at what the base branch is now. */
  async rebase(t: Task): Promise<void> {
    const {commit} = await preflight(t.RepoPath, t.BaseBranch)
    await resetTo(t.Worktree, commit)
    this.store.save({...t, BaseCommit: commit, StepCommit: commit})
  }

  /** Carries out what the user chose. Nothing an agent can call may lead here. */
  async decide(signal: AbortSignal, d: Decision): Promise<Task> {
    if (signal.aborted) throw stopping()
    const done = this.busy(d.taskID) // until the work on it has started
    try {
      return await this.#lock(d.taskID).deciding.with(() => decide(this, signal, d))
    } finally {
      done()
    }
  }

  /** Keeps text for the feedback field of the page; only the user can make it count. */
  saveDraft(id: number, draft: string): void {
    this.store.setDraft(id, draft)
  }

  /** Asks the user to cancel the task. A working task stops for the user at the end of its current step. */
  requestCancel(id: number): void {
    this.store.setCancelRequested(id)
  }

  /**
   * Returns when no task runs any more, because each waits, has ended or its signal is aborted. To stop, abort the
   * signal first: a launch that came before that is counted here, and none can follow.
   */
  wait(): Promise<void> {
    return this.#group.wait()
  }

  /** Counts the task as worked on until the returned function is called. */
  busy(id: number): () => void {
    this.#working.set(id, (this.#working.get(id) ?? 0) + 1)
    return () => {
      const left = this.#working.get(id)! - 1
      if (left === 0) this.#working.delete(id)
      else this.#working.set(id, left)
    }
  }

  /** Reports whether anything works on the task now. A task in a working state that nothing works on is stalled. */
  working(id: number): boolean {
    return this.#working.has(id)
  }

  busyNow(): Set<number> {
    return new Set(this.#working.keys())
  }

  /** Reports that nothing works on any task. */
  idle(): boolean {
    return this.#working.size === 0
  }

  #lock(id: number): Locks {
    let l = this.#locks.get(id)
    if (!l) this.#locks.set(id, (l = {deciding: new Mutex(), running: new Mutex()}))
    return l
  }

  /** Works on a task in the background. After the end of signal it does nothing; resume finds the task later. */
  launch(signal: AbortSignal, id: number, dirty: boolean): void {
    if (signal.aborted) return
    const h = this.held(id)
    if (h) this.store.setPref(`hold/${id}`, {...h, Off: true} satisfies Hold)
    const done = this.busy(id)
    this.#group.go(async () => {
      let waiting: Task | undefined
      try {
        waiting = await this.#lock(id).running.with(() => this.#run(signal, id, dirty))
      } catch (e) {
        console.error(`[flow] 任务 ${id} 停下了，状态没能保存，重启后从这一步继续: ${text(e)}`)
      } finally {
        done()
      }
      if (!waiting) return
      try { // last, because the user may decide before it returns
        await this.onWaiting?.(waiting)
      } catch (e) {
        console.error(`[flow] 任务 ${id} 的提醒出错: ${text(e)}`)
      }
    })
  }

  /**
   * Takes the steps of a task until it waits, ends or signal is aborted, and returns the task if it now waits or is
   * done. dirty: the first step was cut off and left its files.
   */
  async #run(signal: AbortSignal, id: number, dirty: boolean): Promise<Task | undefined> {
    while (!signal.aborted) {
      const t = await persist(() => this.store.getTask(id))
      if (isWaiting(t.State) || isFinal(t.State)) return undefined
      let stop = ''
      if (t.CancelRequested) {
        stop = '有 agent 或终端命令请求取消这个任务，所以它做完上一步就停下了。同意取消就点“不做了”；要继续就点“重试”，请求会清掉。'
      } else {
        try {
          if (await this.outdated?.()) return undefined // the next daemon, with the new rules, resumes it
        } catch (e) {
          stop = `配置文件改过，但新的用不了，所以没有按旧配置继续: ${text(e)}\n修好配置后点“重试”。`
        }
        stop ||= this.budget.stop(id, t.State)
      }
      if (stop !== '') {
        const stuck = dirty ? await attempt(() => this.#reset(t)) : undefined
        needsYou(t, stop + (stuck === undefined ? '' : `\n没能还原任务目录: ${text(stuck)}`))
        await persist(() => this.store.save(t))
        return t
      }
      const took = await this.#attempt(signal, t, dirty)
      dirty = false
      if (!took) return undefined
      const {next, version} = took
      await persist(() => this.store.save(next, version))
      this.release(id)
      if (next.State === 'DONE') {
        try { // Without --force git keeps a worktree in which somebody left something.
          await git(next.RepoPath, 'worktree', 'remove', next.Worktree)
        } catch (e) {
          next.Reason = `任务已完成，但任务目录没有删掉: ${text(e)}`
          await persist(() => this.store.save(next))
        }
        return next
      }
      if (isWaiting(next.State)) return next
      if (isFinal(next.State)) return undefined
    }
  }

  /**
   * Takes the step of t.State, repeats it once if it fails, and returns the task to save with a version to save along,
   * or undefined when signal ended first or the task is held. t stays as it is stored, so a failed try leaves nothing behind.
   */
  async #attempt(signal: AbortSignal, t: Task, dirty: boolean): Promise<{next: Task; version?: Version} | undefined> {
    let last: unknown
    for (let first = true; ; first = false) {
      const next = {...t}
      try {
        await flowWorktree(t.Worktree)
      } catch (e) {
        needsYou(next, `任务的目录或仓库用不了了: ${text(e)}`)
        return {next}
      }
      let failed: unknown
      try {
        if (dirty && !this.#half(t)) await this.#reset(t)
        const version = await step(this, signal, next, last)
        // Stored together with the state: whatever happens next starts from here.
        next.StepCommit = await gitLine(t.Worktree, 'rev-parse', 'HEAD')
        return {next, version}
      } catch (e) {
        failed = e
      }
      if (signal.aborted) return undefined
      if (first && !isKind(failed, 'environment') && !isKind(failed, 'baselineRed') && !isKind(failed, 'askUser')) {
        last = failed
        dirty = true
        continue
      }
      let reason = text(failed)
      if (isKind(failed, 'baselineRed')) {
        reason = `还没有改任何代码，基线上的测试就已经失败。如果是本机环境的问题，处理后重试；如果要修基线，修好后取消这个任务重新发起。\n${reason}`
      }
      let again = nextTry(failed, this.store.pref<Hold | null>(`hold/${t.ID}`) ?? undefined, Date.now())
      const stuck = again && this.#half(t) ? undefined : await attempt(() => this.#reset(t))
      if (stuck !== undefined) {
        reason += `\n没能还原任务目录: ${text(stuck)}`
        again = undefined
      }
      if (again) {
        const spent = limitOf(failed)?.engine
        const other = spent && await this.#standIn(spent, t.Repo, ['WRITING_TESTS', 'IMPLEMENTING', 'UPDATING_BASE'].includes(t.State))
        if (other && !this.quotas.of(other)) Object.assign(again, {At: 0, Why: `${spent} 的额度用完了，换 ${other} 接着做。`} satisfies Partial<Hold>)
        await persist(() => this.store.setPref(`hold/${t.ID}`, again))
        if (again.Tries === 1) {
          const untold = await attempt(() => this.onHold?.(t, again))
          if (untold !== undefined) console.error(`[flow] 任务 ${t.ID} 的提醒出错: ${text(untold)}`)
        }
        return undefined
      }
      const back = {...t}
      needsYou(back, reason)
      return {next: back}
    }
  }

  /**
   * Continues all tasks after a restart, each from the beginning of its step. Wait for it before the first start and
   * decide: it removes temporary worktrees, which could be theirs.
   */
  async resume(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw stopping()
    const tasks = this.store.listTasks()
    for (const repo of new Set(tasks.map(t => t.RepoPath))) await removeLeftovers(repo)
    for (const t of tasks) if (!isFinal(t.State) && t.Worktree === '') await this.#resettle(t)
    for (const t of this.store.listTasks()) if (!isWaiting(t.State) && !isFinal(t.State) && !this.held(t.ID)) this.launch(signal, t.ID, true)
  }
}

/** Repeats a store operation for a moment, because a finished step is expensive to lose. */
async function persist<T>(op: () => T): Promise<T> {
  for (let wait = 100; ; wait *= 2) {
    try {
      return op()
    } catch (e) {
      if (wait >= 2000) throw e
      await sleep(wait)
    }
  }
}

/** Stops t for the user; a retry repeats the current step. */
export function needsYou(t: Task, reason: string): void {
  t.ResumeState = t.State
  t.State = 'NEEDS_YOU'
  t.Reason = reason
}

/** Removes the temporary worktrees of a daemon that died. Problems are only logged. */
async function removeLeftovers(repo: string): Promise<void> {
  let parent: string
  let trees: Awaited<ReturnType<typeof worktrees>>
  try {
    trees = await worktrees(repo)
  } catch (e) {
    console.error(`[flow] 读不到 ${repo} 的 worktree: ${text(e)}`)
    return
  }
  try {
    parent = realpathSync(path(repo, '.worktrees'))
  } catch {
    return // no task has used it yet
  }
  for (const w of trees.slice(1)) { // the first is the main one
    if (dirname(w.path) !== parent || !LEFTOVER.test(basename(w.path)) || w.branch !== '') continue
    const stuck = await attempt(() => git(repo, 'worktree', 'remove', '--force', w.path))
    if (stuck !== undefined) console.error(`[flow] 遗留的临时 worktree ${w.path} 没删掉: ${text(stuck)}`)
  }
}

const LEFTOVER = /^(?:merge|proof)-[0-9]+$/
