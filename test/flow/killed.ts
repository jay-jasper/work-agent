// A workstation that kill.test.ts kills at any time and starts again. It does its tasks with an engine that often fails,
// decides like a user who agrees with everything, and ends when all is done.
import {appendFileSync, mkdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import type {Config} from '../../src/config.ts'
import {attempt, isKind, text} from '../../src/errors.ts'
import {firstBackup} from '../../src/flow/care.ts'
import {Daemon} from '../../src/flow/daemon.ts'
import {DeskStore} from '../../src/flow/deskstore.ts'
import {failed, newResult, sessionError, type RunRequest, type RunResult} from '../../src/flow/engine.ts'
import {github} from '../../src/flow/github.ts'
import {pauses} from '../../src/flow/hold.ts'
import {JOB, newJob, watching, type Job} from '../../src/flow/jobs.ts'
import {waiting} from '../../src/flow/quota.ts'
import {volume} from '../../src/flow/space.ts'
import {Store} from '../../src/flow/store.ts'
import {emptyAssessment, isWaiting} from '../../src/flow/types.ts'
import {sleep} from '../../src/sync.ts'
import './quiet.ts'

const TASKS = 4
const ISSUES = 5

const [dir = ''] = process.argv.slice(2)
const home = join(dir, 'flow')
const log = (file: string, line: string) => appendFileSync(join(dir, file), `${line}\n`)

firstBackup.after = Infinity
volume.free = () => 2 ** 40
Object.assign(pauses, {passing: Array(1000).fill(20), timeout: Array(1000).fill(20)})
Object.assign(waiting, {guess: 100, after: 20})
watching.every = 100

const answer = (json: unknown): RunResult => newResult({json, session: crypto.randomUUID(), costUSD: 0.01, costKnown: true})

/** The number of the task that a session is about. */
const about = (req: RunRequest): string => (/第 (\d+) 件/.exec(req.prompt) ?? /pkg\/f(\d+)/.exec(req.prompt))?.[1] ?? '0'

async function session(_: AbortSignal, req: RunRequest): Promise<RunResult> {
  const n = about(req)
  const file = `pkg/f${n}.go`
  const half = req.role === 'worker' && Math.random() < 0.3
  if (half) await Bun.write(join(req.dir, file), 'half\n')
  await sleep(Math.random() * 60)
  if (half || Math.random() < 0.05) {
    const said = Math.random() < 0.3 ? 'usage limit reached' : 'fetch failed'
    throw failed(newResult({session: crypto.randomUUID()}), sessionError('claude', 0, said, ''))
  }
  switch (req.role) {
    case 'evaluator':
      return answer({
        ...emptyAssessment(), title: `第 ${n} 件`, type: 'feature', size: 'M', risk: 'medium', files: [{path: file, new: true}], allow: [file],
        criteria: [{id: 'C1', text: '有限流', test: 'grep', manual_check: ''}], evidence: [{path: 'check.sh', line: 1, note: ''}],
      })
    case 'challenger':
      return answer({objections: []})
    case 'test_writer':
      await Bun.write(join(req.dir, `pkg/f${n}_test.go`), `grep -q limit ${file}\n`)
      return newResult({text: '写好了'})
    case 'test_judge':
      return answer({wrong: []})
    case 'test_checker':
      return answer({
        coverage: [{criterion: 'C1', file: `pkg/f${n}_test.go`, test: '整个文件'}], red: 'missing_feature', together: 'missing_feature', wrong: [], note: '',
      })
    case 'worker':
      await Bun.write(join(req.dir, file), `limit ${n}\n`)
      return answer({summary: '', decisions: [], needs_scope: [], blocked: ''})
    case 'reviewer':
      return answer({findings: [], criteria: [{id: 'C1', met: true, evidence: file}]})
    default:
      log('looked', /#(\d+) /.exec(req.prompt)![1]!)
      return answer({report: '看过了', again: {minutes: 0, about: ''}})
  }
}

let asked = 0
github.run = async (_s, _d, args) => {
  const issue = (number: number) => ({number, title: '崩了', url: `https://github.com/me/repo/issues/${number}`, body: '', state: 'OPEN', comments: []})
  // The first look only counts, and that one may be killed too.
  const seen = d.store.getDoc<Job>(JOB, job).Seen
  return JSON.stringify(args[1] === 'view' ? issue(Number(args[2])) : seen === undefined ? [] : Array.from({length: Math.min(ISSUES, ++asked)}, (_, i) => issue(i + 1)))
}

const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Config
mkdirSync(home, {recursive: true})
const store = new Store(join(home, 'flow.db'))
const desk = new DeskStore(join(dir, 'own.db'))
const end = new AbortController()
const d = new Daemon(end.signal, store, {claude: {name: 'claude', run: session}}, cfg, {path: '', hash: ''}, home, () => {}, {store: desk, flow: store})
const job = store.listDocs<Job>(JOB)[0]?.ID ??
  store.putDoc(JOB, 0, newJob({Title: '新问题', Repo: 'repo', Text: '看看', Kind: 'ask', Every: 'issue', On: true, Made: new Date().toISOString()}))
await d.runner.resume(d.signal)
console.log('up')

const request = (n: number): string => `第 ${n} 件：加限流`
const given = (n: number) => store.listTasks().filter(t => t.Request === request(n) && t.State !== 'CANCELLED')

async function agree(id: number): Promise<void> {
  const {task, digest} = await d.runner.shown(id)
  const action = ({AWAITING_APPROVAL: 'approve', AWAITING_MERGE: 'merge', NEEDS_YOU: 'retry'} as Record<string, string>)[task.State]
  if (!action) return
  if (action === 'retry') log('stuck', `${id} ${task.ResumeState}: ${task.Reason.replaceAll('\n', ' / ')}`)
  const no = await attempt(() => d.runner.decide(d.signal, {taskID: id, digest, action}))
  if (no !== undefined && !isKind(no, 'notWaiting')) throw no
}

for (;;) {
  for (let n = 1; n <= TASKS; n++) if (given(n).length === 0) await d.runner.start(d.signal, 'repo', request(n))
  await d.tick()
  for (const t of store.listTasks()) if (isWaiting(t.State) && !d.runner.working(t.ID)) await agree(t.ID)
  const j = store.getDoc<Job>(JOB, job)
  if (store.listTasks().every(t => ['DONE', 'CANCELLED'].includes(t.State)) && j.Seen === ISSUES && j.Later!.length === 0 && d.jobs.size === 0) break
  await sleep(20)
}
end.abort()
await d.work.wait().catch((e: unknown) => log('stuck', text(e)))
await d.runner.wait()
desk.close()
store.close()
console.log('done')
