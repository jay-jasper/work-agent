import {Database, type SQLQueryBindings} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import {chmodSync, closeSync, existsSync, mkdirSync, openSync} from 'node:fs'
import {dirname} from 'node:path'
import {Fault, wrap} from '../errors.ts'
import {emptyAssessment, type Assessment, type Mode, type Outcome, type State, type Step, type Task, type Version} from './types.ts'

// The first version of the program, in Go, reads and writes the same file. Do not change a table without a way back.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS flow_tasks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repo TEXT NOT NULL, repo_path TEXT NOT NULL, request TEXT NOT NULL, title TEXT NOT NULL,
	base_branch TEXT NOT NULL, base_commit TEXT NOT NULL, branch TEXT NOT NULL, worktree TEXT NOT NULL,
	state TEXT NOT NULL, resume_state TEXT NOT NULL,
	version INTEGER NOT NULL, rework INTEGER NOT NULL,
	step_commit TEXT NOT NULL, checked_commit TEXT NOT NULL, worker_session TEXT NOT NULL, reason TEXT NOT NULL, feedback TEXT NOT NULL,
	draft TEXT NOT NULL, cancel_requested INTEGER NOT NULL, merged_commit TEXT NOT NULL,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS flow_versions (
	task_id INTEGER NOT NULL, n INTEGER NOT NULL,
	assessment TEXT NOT NULL, rounds TEXT NOT NULL, disputes TEXT NOT NULL, rule_hits TEXT NOT NULL,
	mode TEXT NOT NULL, tests_commit TEXT NOT NULL, locked_tests TEXT NOT NULL, replaced_tests TEXT NOT NULL,
	test_note TEXT NOT NULL, approved_digest TEXT NOT NULL,
	PRIMARY KEY (task_id, n)
);
CREATE TABLE IF NOT EXISTS flow_steps (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	task_id INTEGER NOT NULL, version INTEGER NOT NULL, round INTEGER NOT NULL,
	state TEXT NOT NULL, role TEXT NOT NULL, engine TEXT NOT NULL,
	input_digest TEXT NOT NULL, output TEXT NOT NULL, error TEXT NOT NULL,
	cost_usd REAL NOT NULL, cost_known INTEGER NOT NULL,
	started_at TEXT NOT NULL, ended_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS flow_steps_task ON flow_steps(task_id, id);
CREATE TABLE IF NOT EXISTS flow_outcomes (
	task_id INTEGER PRIMARY KEY,
	predicted_size TEXT NOT NULL, actual_size TEXT NOT NULL, predicted_risk TEXT NOT NULL, actual_risk TEXT NOT NULL,
	missed_files TEXT NOT NULL, user_overrides TEXT NOT NULL, rework_reasons TEXT NOT NULL,
	rework INTEGER NOT NULL, merged_commit TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS flow_keys (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS flow_notices (task_id INTEGER PRIMARY KEY, digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS flow_prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS flow_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, value TEXT NOT NULL);`

/** What each session used up. at is in ms. The sessions of tasks from before there was this table are in flow_steps. */
const SPENDING = `
CREATE TABLE flow_spending (
	id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
	task_id INTEGER NOT NULL, engine TEXT NOT NULL, role TEXT NOT NULL, cost_usd REAL NOT NULL, cost_known INTEGER NOT NULL
);
CREATE INDEX flow_spending_at ON flow_spending(at);
CREATE INDEX flow_spending_task ON flow_spending(task_id);
INSERT INTO flow_spending (at, task_id, engine, role, cost_usd, cost_known)
	SELECT unixepoch(ended_at) * 1000, task_id, engine, role, cost_usd, cost_known FROM flow_steps WHERE engine <> '';`

/** Columns that came after the first release of a table. */
const ADDED = [
  ['flow_tasks', 'mr_url', "TEXT NOT NULL DEFAULT ''"],
  ['flow_versions', 'parts', "TEXT NOT NULL DEFAULT 'null'"],
] as const

type Row = Record<string, string | number | null>
type Values = Record<string, SQLQueryBindings>

const at = (d: Date): string => d.toISOString()
const str = (v: unknown): string => String(v ?? '')
/** Lists that Go stored as null are empty ones here. */
const list = <T>(v: unknown): T[] => (JSON.parse(str(v)) as T[] | null) ?? []
const nanos = (d: Date): bigint => BigInt(d.getTime()) * 1_000_000n
export const hashOf = (s: string): string => createHash('sha256').update(s).digest('hex')

const notFound = (what: string) => new Fault(`没有找到 ${what}`, 'notFound')

/** A value of a small collection with its id. */
export interface Doc<T> { ID: number; Value: T }

const taskValues = (t: Task): Values => ({
  repo: t.Repo, repo_path: t.RepoPath, request: t.Request, title: t.Title, base_branch: t.BaseBranch, base_commit: t.BaseCommit, branch: t.Branch,
  worktree: t.Worktree, state: t.State, resume_state: t.ResumeState, version: t.Version, rework: t.Rework, step_commit: t.StepCommit,
  checked_commit: t.CheckedCommit, worker_session: t.WorkerSession, reason: t.Reason, feedback: t.Feedback, merged_commit: t.MergedCommit,
  mr_url: t.MR, created_at: at(t.CreatedAt), updated_at: at(t.UpdatedAt),
})

const taskOf = (r: Row): Task => ({
  ID: Number(r.id), Repo: str(r.repo), RepoPath: str(r.repo_path), Request: str(r.request), Title: str(r.title), BaseBranch: str(r.base_branch),
  BaseCommit: str(r.base_commit), Branch: str(r.branch), Worktree: str(r.worktree), State: str(r.state) as State,
  ResumeState: str(r.resume_state) as State | '', Version: Number(r.version), Rework: Number(r.rework), StepCommit: str(r.step_commit),
  CheckedCommit: str(r.checked_commit), WorkerSession: str(r.worker_session), Reason: str(r.reason), Feedback: str(r.feedback), Draft: str(r.draft),
  CancelRequested: r.cancel_requested === 1, MergedCommit: str(r.merged_commit), MR: str(r.mr_url), CreatedAt: new Date(str(r.created_at)),
  UpdatedAt: new Date(str(r.updated_at)),
})

const stepOf = (r: Row): Step => ({
  ID: Number(r.id), TaskID: Number(r.task_id), Version: Number(r.version), Round: Number(r.round), State: str(r.state) as State, Role: str(r.role),
  Engine: str(r.engine), InputDigest: str(r.input_digest), Output: str(r.output), Error: str(r.error), CostUSD: Number(r.cost_usd),
  CostKnown: r.cost_known === 1, StartedAt: new Date(str(r.started_at)), EndedAt: new Date(str(r.ended_at)),
})

export class Store {
  readonly #db: Database

  constructor(path: string) {
    try {
      mkdirSync(dirname(path), {recursive: true, mode: 0o700})
      closeSync(openSync(path, 'a', 0o600)) // first, so that the file never exists with a looser mode
      this.#db = new Database(path)
      this.#db.run('PRAGMA busy_timeout=5000')
      this.#db.run('PRAGMA journal_mode=WAL')
      this.#db.run('PRAGMA synchronous=NORMAL')
      this.#db.run(SCHEMA)
      for (const [table, column, type] of ADDED) {
        const known = this.#db.query<{name: string}, []>(`PRAGMA table_info(${table})`).all()
        if (!known.some(c => c.name === column)) this.#db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
      }
      this.#db.transaction(() => { // or two programs would both take over the old ones
        if (!this.#one("SELECT 1 FROM sqlite_master WHERE name='flow_spending'")) this.#db.run(SPENDING)
      }).immediate()
      for (const p of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(p)) chmodSync(p, 0o600)
    } catch (e) {
      throw wrap('打开数据库失败', e)
    }
  }

  close(): void {
    this.#db.close()
  }

  #all(sql: string, ...args: SQLQueryBindings[]): Row[] {
    return this.#db.query<Row, SQLQueryBindings[]>(sql).all(...args)
  }

  #one(sql: string, ...args: SQLQueryBindings[]): Row | null {
    return this.#db.query<Row, SQLQueryBindings[]>(sql).get(...args)
  }

  /** Returns how many rows changed and the id of a new one. */
  #run(sql: string, ...args: SQLQueryBindings[]): {changes: number; id: number} {
    const r = this.#db.query<Row, SQLQueryBindings[]>(sql).run(...args)
    return {changes: r.changes, id: Number(r.lastInsertRowid)}
  }

  #insert(table: string, v: Values, or = ''): number {
    const names = Object.keys(v)
    return this.#run(`INSERT ${or} INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...Object.values(v)).id
  }

  #update(id: number, v: Values): void {
    const {changes} = this.#run(`UPDATE flow_tasks SET ${Object.keys(v).map(k => `${k}=?`).join(', ')} WHERE id=?`, ...Object.values(v), id)
    if (changes === 0) throw notFound(`任务 ${id}`)
  }

  /** Inserts t, filling in its id and the times that are not set. */
  createTask(t: Task): void {
    const now = new Date()
    if (t.CreatedAt.getTime() < 0) t.CreatedAt = now
    if (t.UpdatedAt.getTime() < 0) t.UpdatedAt = now
    t.ID = this.#insert('flow_tasks', {...taskValues(t), draft: t.Draft, cancel_requested: t.CancelRequested})
  }

  /**
   * Saves t with a version and new steps: all of it or nothing. UpdatedAt becomes now. Draft and CancelRequested are
   * left alone: the page may have set them since t was read.
   */
  save(t: Task, v?: Version | null, steps: Step[] = []): void {
    this.#db.transaction(() => {
      t.UpdatedAt = new Date()
      this.#update(t.ID, taskValues(t))
      if (v) this.saveVersion(v)
      for (const s of steps) this.addStep(s)
    })()
  }

  // The setters below leave UpdatedAt alone, because the digest covers it and a draft must not void what the user sees.

  setDraft(id: number, text: string): void {
    this.#update(id, {draft: text})
  }

  setCancelRequested(id: number): void {
    this.#update(id, {cancel_requested: 1})
  }

  /** The repository of these tasks is somewhere else now. */
  moveTasks(repo: string, path: string): void {
    this.#run('UPDATE flow_tasks SET repo_path=? WHERE repo=?', path, repo)
  }

  /** Drops the draft and the cancel request that the user has seen. What arrived later stays. */
  clearRequests(id: number, draft: string, cancel: boolean): void {
    const {changes} = this.#run(
      `UPDATE flow_tasks SET draft=CASE WHEN draft=? THEN '' ELSE draft END, cancel_requested=CASE WHEN ? THEN 0 ELSE cancel_requested END WHERE id=?`,
      draft, cancel, id)
    if (changes === 0) throw notFound(`任务 ${id}`)
  }

  getTask(id: number): Task {
    const r = this.#one('SELECT * FROM flow_tasks WHERE id=?', id)
    if (!r) throw notFound(`任务 ${id}`)
    return taskOf(r)
  }

  /** All tasks, newest first. */
  listTasks(): Task[] {
    return this.#all('SELECT * FROM flow_tasks ORDER BY id DESC').map(taskOf)
  }

  saveVersion(v: Version): void {
    this.#insert('flow_versions', {
      task_id: v.TaskID, n: v.N, assessment: JSON.stringify(v.Assessment), rounds: JSON.stringify(v.Rounds), disputes: JSON.stringify(v.Disputes),
      rule_hits: JSON.stringify(v.RuleHits), mode: v.Mode, tests_commit: v.TestsCommit, locked_tests: JSON.stringify(v.LockedTests),
      replaced_tests: JSON.stringify(v.Replaced), test_note: v.TestNote, approved_digest: v.ApprovedDigest, parts: JSON.stringify(v.Parts),
    }, 'OR REPLACE')
  }

  getVersion(taskID: number, n: number): Version {
    const r = this.#one('SELECT * FROM flow_versions WHERE task_id=? AND n=?', taskID, n)
    if (!r) throw notFound(`任务 ${taskID} 的第 ${n} 版`)
    const a = JSON.parse(str(r.assessment)) as Record<string, unknown>
    const known = Object.fromEntries(Object.entries(a).filter(([, x]) => x !== null)) as Partial<Assessment>
    return {
      TaskID: taskID, N: n, Assessment: {...emptyAssessment(), ...known}, Rounds: list<Version['Rounds'][number] | null>(r.rounds).map(x => x ?? []),
      Disputes: list(r.disputes), RuleHits: list(r.rule_hits), Mode: str(r.mode) as Mode, TestsCommit: str(r.tests_commit),
      LockedTests: (JSON.parse(str(r.locked_tests)) as Record<string, string> | null) ?? {}, Replaced: list(r.replaced_tests), TestNote: str(r.test_note),
      ApprovedDigest: str(r.approved_digest), Parts: JSON.parse(str(r.parts)) as Version['Parts'],
    }
  }

  /** Inserts s, filling in its id. */
  addStep(s: Step): void {
    s.ID = this.#insert('flow_steps', {
      task_id: s.TaskID, version: s.Version, round: s.Round, state: s.State, role: s.Role, engine: s.Engine, input_digest: s.InputDigest,
      output: s.Output, error: s.Error, cost_usd: s.CostUSD, cost_known: s.CostKnown, started_at: at(s.StartedAt), ended_at: at(s.EndedAt),
    })
  }

  /** The steps of a task in the order they were made. */
  listSteps(taskID: number): Step[] {
    return this.#all('SELECT * FROM flow_steps WHERE task_id=? ORDER BY id', taskID).map(stepOf)
  }

  addSpending(task: number, engine: string, role: string, usd: number, known: boolean): void {
    this.#insert('flow_spending', {at: Date.now(), task_id: task, engine, role, cost_usd: usd, cost_known: known})
  }

  /** What sessions used up, of a task or since a time. */
  spent({task, since}: {task?: number; since?: Date}): {USD: number; Runs: number; Unknown: number} {
    const r = this.#one(`SELECT coalesce(sum(cost_usd), 0) usd, count(*) runs, coalesce(sum(cost_known = 0), 0) unknown FROM flow_spending
      WHERE at >= ? AND (? = 0 OR task_id = ?)`, since?.getTime() ?? 0, task ?? 0, task ?? 0)!
    return {USD: Number(r.usd), Runs: Number(r.runs), Unknown: Number(r.unknown)}
  }

  saveOutcome(o: Outcome): void {
    this.#insert('flow_outcomes', {
      task_id: o.TaskID, predicted_size: o.PredictedSize, actual_size: o.ActualSize, predicted_risk: o.PredictedRisk, actual_risk: o.ActualRisk,
      missed_files: JSON.stringify(o.MissedFiles), user_overrides: JSON.stringify(o.UserOverrides), rework_reasons: JSON.stringify(o.ReworkReasons),
      rework: o.Rework, merged_commit: o.MergedCommit,
    }, 'OR REPLACE')
  }

  getOutcome(taskID: number): Outcome {
    const r = this.#one('SELECT * FROM flow_outcomes WHERE task_id=?', taskID)
    if (!r) throw notFound(`任务 ${taskID} 的结果`)
    return {
      TaskID: taskID, PredictedSize: str(r.predicted_size), ActualSize: str(r.actual_size), PredictedRisk: str(r.predicted_risk),
      ActualRisk: str(r.actual_risk), MissedFiles: list(r.missed_files), UserOverrides: list(r.user_overrides), ReworkReasons: list(r.rework_reasons),
      Rework: Number(r.rework), MergedCommit: str(r.merged_commit),
    }
  }

  /** Stores the hash of a secret for the workstation, and forgets expired ones. kind is login or session. */
  addKey(kind: string, key: string, expires: Date): void {
    this.#run('DELETE FROM flow_keys WHERE expires_at<?', nanos(new Date()))
    this.#run('INSERT INTO flow_keys (hash, kind, expires_at) VALUES (?,?,?)', hashOf(key), kind, nanos(expires))
  }

  hasKey(kind: string, key: string): boolean {
    return this.#one('SELECT 1 FROM flow_keys WHERE hash=? AND kind=? AND expires_at>=?', hashOf(key), kind, nanos(new Date())) !== null
  }

  /** Reports whether key is valid, and makes it invalid. */
  useKey(kind: string, key: string): boolean {
    return this.#run('DELETE FROM flow_keys WHERE hash=? AND kind=? AND expires_at>=?', hashOf(key), kind, nanos(new Date())).changes === 1
  }

  /** Makes the key with that hash invalid. */
  dropKey(kind: string, hash: string): void {
    this.#run('DELETE FROM flow_keys WHERE hash=? AND kind=?', hash, kind)
  }

  /** Reports whether the user was never told about digest before, and records that they now are. */
  claimNotice(taskID: number, digest: string): boolean {
    return this.#run(`INSERT INTO flow_notices (task_id, digest) VALUES (?,?)
      ON CONFLICT (task_id) DO UPDATE SET digest=excluded.digest WHERE digest<>excluded.digest`, taskID, digest).changes === 1
  }

  pref<T>(key: string): T | undefined {
    const r = this.#one('SELECT value FROM flow_prefs WHERE key=?', key)
    return r ? (JSON.parse(str(r.value)) as T) : undefined
  }

  setPref(key: string, v: unknown): void {
    this.#insert('flow_prefs', {key, value: JSON.stringify(v)}, 'OR REPLACE')
  }

  // Small collections that only this program reads are JSON in one table: reviews, templates, schedules, rules.

  /** Stores v and returns its id. An id of 0 makes a new one. */
  putDoc(kind: string, id: number, v: unknown): number {
    if (id === 0) return this.#insert('flow_docs', {kind, value: JSON.stringify(v)})
    if (this.#run('UPDATE flow_docs SET value=? WHERE id=? AND kind=?', JSON.stringify(v), id, kind).changes === 0) throw notFound(`${kind} ${id}`)
    return id
  }

  getDoc<T>(kind: string, id: number): T {
    const r = this.#one('SELECT value FROM flow_docs WHERE id=? AND kind=?', id, kind)
    if (!r) throw notFound(`${kind} ${id}`)
    return JSON.parse(str(r.value)) as T
  }

  /** The newest first. */
  listDocs<T>(kind: string): Doc<T>[] {
    return this.#all('SELECT id, value FROM flow_docs WHERE kind=? ORDER BY id DESC', kind).map(r => ({ID: Number(r.id), Value: JSON.parse(str(r.value)) as T}))
  }

  deleteDoc(kind: string, id: number): void {
    this.#run('DELETE FROM flow_docs WHERE id=? AND kind=?', id, kind)
  }
}
