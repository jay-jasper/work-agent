// The names of these fields are what the pages read and what is stored, so they are the same as in the first version of
// the program. Names in lower case are what agents answer with; prompts.ts has the schemas.

export type State =
  | 'ASSESSING' | 'WRITING_TESTS' | 'AWAITING_APPROVAL' | 'IMPLEMENTING' | 'GATING' | 'REVIEWING'
  | 'UPDATING_BASE' // the base goes into the task branch, then GATING
  | 'AWAITING_MERGE' | 'MERGING'
  | 'PUSHING' // the task branch goes to the remote with a merge request
  | 'NEEDS_YOU' | 'DONE' | 'CANCELLED'

/** Only a human can move the task on. */
export const isWaiting = (s: State | ''): boolean => s === 'AWAITING_APPROVAL' || s === 'AWAITING_MERGE' || s === 'NEEDS_YOU'
export const isFinal = (s: State | ''): boolean => s === 'DONE' || s === 'CANCELLED'

export type Mode = 'investigate' | 'migration' | 'write_review' | 'single' | 'split_advice' | 'split' | ''

/** What a time is before it is set. */
export const NEVER = new Date('0001-01-01T00:00:00Z')
export const isSet = (d: Date): boolean => d.getTime() > NEVER.getTime()

/** Of the pages of the knowledge base. */
export const pageTypes = ['说明', '做法', '决定', '故障'] as const
export type PageType = (typeof pageTypes)[number]

export interface Task {
  ID: number
  Repo: string
  RepoPath: string
  Request: string
  Title: string
  BaseBranch: string
  BaseCommit: string
  Branch: string
  Worktree: string
  State: State
  /** Where a retry goes on after NEEDS_YOU. */
  ResumeState: State | ''
  Version: number
  Rework: number
  /** The commit of the worktree when the current step began. */
  StepCommit: string
  /** The last commit that passed the gate; review and merge accept no other. */
  CheckedCommit: string
  WorkerSession: string
  Reason: string
  Feedback: string
  Draft: string
  CancelRequested: boolean
  MergedCommit: string
  /** The merge request, or where to make it by hand. */
  MR: string
  CreatedAt: Date
  UpdatedAt: Date
  /** Not stored: the daemon sets these when it answers. */
  Stalled?: boolean
  /** Why nothing works on it for now, if it goes on by itself. */
  Held?: string
  RepoTitle?: string
}

export interface Evidence { path: string; line: number; note: string }
export interface Criterion { id: string; text: string; test: string; manual_check: string }
export interface FileChange { path: string; new: boolean }
export interface Question { text: string; default: string }

export interface Assessment {
  title: string
  type: string // bugfix feature refactor investigation test docs migration
  size: string // S M L
  risk: string // low medium high
  files: FileChange[]
  allow: string[]
  deny: string[]
  criteria: Criterion[]
  questions: Question[]
  out_of_scope: string[]
  split_plan: string[]
  evidence: Evidence[]
}

export interface Objection { blocking: boolean; field: string; claim: string; suggest: string; evidence: Evidence[] }
export interface ReplacedTest { file: string; why: string }

/** One piece of a large task. */
export interface Part {
  title: string
  task: string
  /** Of Assessment.files. */
  files: string[]
  allow: string[]
  /** Shared interfaces: done before the others start. */
  first: boolean
}

export interface Version {
  TaskID: number
  N: number
  Assessment: Assessment
  Rounds: Objection[][]
  Disputes: Objection[]
  RuleHits: string[]
  Mode: Mode
  TestsCommit: string
  /** Path to blob. */
  LockedTests: Record<string, string>
  /** Locked tests that this version removed because they were wrong. */
  Replaced: ReplacedTest[]
  TestNote: string
  ApprovedDigest: string
  /** How a large task can be divided, null if it cannot. */
  Parts: Part[] | null
}

export interface Step {
  ID: number
  TaskID: number
  Version: number
  Round: number
  State: State
  Role: string
  Engine: string
  InputDigest: string
  Output: string
  Error: string
  CostUSD: number
  CostKnown: boolean
  StartedAt: Date
  EndedAt: Date
}

/** What a task turned out to be, to learn from. */
export interface Outcome {
  TaskID: number
  PredictedSize: string
  ActualSize: string
  PredictedRisk: string
  ActualRisk: string
  MissedFiles: string[]
  UserOverrides: string[]
  ReworkReasons: string[]
  Rework: number
  MergedCommit: string
}

export const emptyAssessment = (): Assessment => ({
  title: '', type: '', size: '', risk: '', files: [], allow: [], deny: [], criteria: [], questions: [], out_of_scope: [], split_plan: [], evidence: [],
})

export const newVersion = (TaskID: number, N: number): Version => ({
  TaskID, N, Assessment: emptyAssessment(), Rounds: [], Disputes: [], RuleHits: [], Mode: '', TestsCommit: '', LockedTests: {}, Replaced: [],
  TestNote: '', ApprovedDigest: '', Parts: null,
})

export const newTask = (given: Partial<Task> = {}): Task => ({
  ID: 0, Repo: '', RepoPath: '', Request: '', Title: '', BaseBranch: '', BaseCommit: '', Branch: '', Worktree: '', State: 'ASSESSING', ResumeState: '',
  Version: 0, Rework: 0, StepCommit: '', CheckedCommit: '', WorkerSession: '', Reason: '', Feedback: '', Draft: '', CancelRequested: false,
  MergedCommit: '', MR: '', CreatedAt: NEVER, UpdatedAt: NEVER, ...given,
})

export const newStep = (given: Partial<Step> = {}): Step => ({
  ID: 0, TaskID: 0, Version: 0, Round: 0, State: 'ASSESSING', Role: '', Engine: '', InputDigest: '', Output: '', Error: '', CostUSD: 0, CostKnown: false,
  StartedAt: NEVER, EndedAt: NEVER, ...given,
})
