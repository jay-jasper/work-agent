// What the tests of the judging parts share.
import {expect} from 'bun:test'
import {readdirSync, symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {emptyProject, type ProjectConfig} from '../../src/config.ts'
import {failed, newResult, type Engine, type RunRequest} from '../../src/flow/engine.ts'
import {emptyAssessment, newTask, type Assessment, type Task} from '../../src/flow/types.ts'
import {commitAll, gitRun, newRepo, newTask as newWorktree, put} from './git.ts'

/**
 * The repository's test command: every *_test.go is a shell script that has to succeed, and a "# func Name" line may
 * occur only once, like a name in a Go package.
 */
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

export const project = (given: Partial<ProjectConfig> = {}): ProjectConfig => ({...emptyProject(), ...given})
export const shCheck = project({test_commands: ['sh check.sh'], hard_rules_confirmed: true})

export const assessment = (given: Partial<Assessment> = {}): Assessment => ({...emptyAssessment(), ...given})

export const goodAssessment = (given: Partial<Assessment> = {}): Assessment => assessment({
  title: '限流', type: 'feature', size: 'S', risk: 'low', files: [{path: 'a.go', new: false}], allow: ['a.go'],
  criteria: [{id: 'C1', text: '返回 429', test: 'TestLimit', manual_check: ''}], evidence: [{path: 'a.go', line: 1, note: '入口'}], ...given,
})

/** Runs fn with a task worktree that has check.sh on the base. No test may leave a temporary worktree behind. */
export async function withTask(fn: (task: Task) => Promise<void>): Promise<void> {
  const repo = newRepo()
  put(repo, 'check.sh', checkScript, 'pkg/x.go', 'x\n', 'other/y.go', 'y\n')
  symlinkSync('../..', join(repo, 'out')) // already there, leads out of a worktree
  const base = commitAll(repo, 'check')
  const {wt, branch} = await newWorktree(repo, 7)
  await fn(newTask({
    ID: 7, Version: 1, Title: '限流', Request: '加限流', RepoPath: repo, BaseBranch: 'main', BaseCommit: base, Branch: branch, Worktree: wt,
  }))
  expect(readdirSync(join(repo, '.worktrees'))).toHaveLength(1)
  expect(gitRun(repo, 'worktree', 'list').split('\n')).toHaveLength(2)
}

export function assertClean(wt: string, head: string): void {
  expect(gitRun(wt, 'status', '--porcelain')).toBe('')
  expect(gitRun(wt, 'rev-parse', 'HEAD')).toBe(head)
}

/** An engine that gives its answers in order and records what it was asked. An Error among the answers is thrown. */
export function scripted(...answers: unknown[]): Engine & {reqs: RunRequest[]} {
  const reqs: RunRequest[] = []
  return {
    name: 'script', reqs,
    async run(_, req) {
      reqs.push(req)
      if (reqs.length > answers.length) throw new Error(`unexpected call ${reqs.length} as ${req.role}`)
      const a = answers[reqs.length - 1]
      const res = newResult({text: 'SECRET-REASONING', costUSD: 0.5, costKnown: true})
      if (a instanceof Error) throw failed(res, a)
      return {...res, json: structuredClone(a)}
    },
  }
}

/** What fn throws. */
export async function thrown(fn: () => unknown): Promise<Error> {
  try {
    await fn()
  } catch (e) {
    if (e instanceof Error) return e
    throw e
  }
  throw new Error('nothing was thrown')
}
