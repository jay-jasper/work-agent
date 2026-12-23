import {Database} from 'bun:sqlite'
import {expect, setDefaultTimeout, test} from 'bun:test'
import {readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {newBench} from './bench.ts'
import {gitRun, readFile, tempDir} from './git.ts'

// KILLS=300 bun test test/flow/kill.test.ts for a long run.
const kills = Number(process.env.KILLS ?? 15)
setDefaultTimeout(120_000 + kills * 10_000)

const TASKS = 4
const ISSUES = 5

test('nothing is lost or done twice when the workstation is killed at any time', async () => {
  let killed = 0
  for (let round = 1; killed < kills; round++) {
    const b = newBench()
    gitRun(b.repo, 'remote', 'add', 'origin', 'git@github.com:me/repo.git')
    b.store.close()
    const dir = tempDir()
    writeFileSync(join(dir, 'config.json'), JSON.stringify(b.cfg))
    const before = gitRun(b.repo, 'rev-parse', 'main')
    let ended = 0
    let said = ''
    for (let start = 1; ended === 0; start++) {
      const p = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'killed.ts'), dir], {stdout: 'pipe', stderr: 'pipe', env: {...process.env}})
      const all = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
      const last = killed >= kills || start > 12 // then another round, which begins with new tasks
      const timer = setTimeout(() => p.kill('SIGKILL'), last ? 60_000 : 250 + Math.random() * 900)
      const code = await p.exited
      clearTimeout(timer)
      const [out, err] = await all
      said = `exit ${code}\n${out}\n${err}`
      if (code === 0) ended = start
      else if (p.signalCode === 'SIGKILL' && !last) killed++
      else throw new Error(`it ended by itself or not at all\n${said.slice(-6000)}\n${readFile(dir, 'stuck')}`)
    }

    const why = `round ${round}, ${ended} starts\n${readFile(dir, 'stuck')}`
    for (const path of ['flow/flow.db', 'own.db']) {
      const db = new Database(join(dir, path))
      expect(db.query('PRAGMA integrity_check').all(), path).toEqual([{integrity_check: 'ok'}])
      db.close()
    }
    const db = new Database(join(dir, 'flow/flow.db'), {readonly: true})
    const done = db.query("SELECT id FROM flow_tasks WHERE state='DONE'").all()
    db.close()
    expect(done.length, why).toBe(TASKS)
    // Each is merged once, whole.
    expect(gitRun(b.repo, 'log', '--first-parent', '--format=%s', `${before}..main`).split('\n').length, why).toBe(TASKS)
    for (let n = 1; n <= TASKS; n++) expect(gitRun(b.repo, 'show', `main:pkg/f${n}.go`), why).toBe(`limit ${n}`)
    expect(gitRun(b.repo, 'fsck', '--no-dangling'), why).toBe('')
    expect(gitRun(b.repo, 'status', '--porcelain', '--untracked-files=no'), why).toBe('')
    expect(readdirSync(join(b.repo, '.worktrees')).filter(n => n.startsWith('job-')), why).toEqual([])
    const looked = readFile(dir, 'looked').split('\n').filter(Boolean)
    const own = new Database(join(dir, 'own.db'), {readonly: true})
    const told = own.query<{link: string}, []>("SELECT DISTINCT link FROM inbox_items WHERE kind='job'").all().map(i => i.link.split('/').at(-1)!)
    own.close()
    // What only reads is done again once, if it was cut off.
    for (let n = 1; n <= ISSUES; n++) {
      expect(told, why).toContain(String(n))
      expect(looked.filter(x => x === String(n)).length, why).toBeLessThanOrEqual(2)
    }
    console.error(`${why.trim()}, ${looked.length} looks`)
  }
})
