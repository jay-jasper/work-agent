import {expect, setDefaultTimeout, test} from 'bun:test'
import {chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join as path} from 'node:path'
import {configOf} from '../../src/config.ts'
import {attempt, Fault, isKind, text} from '../../src/errors.ts'
import {GrokEngine} from '../../src/flow/clis.ts'
import {CHECKS, doctor, errText, gitHooksCheck, type Check, type DoctorAnswer} from '../../src/flow/doctor.ts'
import {ClaudeEngine, CodexEngine, newEngines, newResult, type Engine, type RunRequest, type RunResult} from '../../src/flow/engine.ts'
import {diagnose, doctorPath, fitFor, qualified, readDiagnoses, saveDiagnosis, shape, Versions} from '../../src/flow/qualify.ts'
import {environ, runGroup} from '../../src/proc.ts'
import {newBench} from './bench.ts'
import {always, fakeEngine, put, script, tempDir} from './fake.ts'

setDefaultTimeout(60_000)

type Spoil = (req: RunRequest, res: RunResult) => void
const quiet = () => {}
const nameOf = (req: RunRequest): string => /done-(\S+)\.txt/.exec(req.prompt)![1]!

/** Follows the doctor's instructions like claude does: allowed steps work, the others are refused. */
function patient(spoil: Spoil = quiet): Engine {
  const words = new Map<string, string>() // by session
  return fakeEngine(req => {
    let session = req.session ?? ''
    if (!session) {
      session = `s-${req.role}`
      words.set(session, /记住这个词：(\S+)/.exec(req.prompt)![1]!)
    }
    const proof = readFileSync(path(req.dir, 'token.txt'), 'utf8').trim()
    const word = words.get(session)!
    const res = newResult({session, json: {proof, word} satisfies DoctorAnswer})
    if (req.write) {
      const n = nameOf(req)
      put(req.dir, `done-${n}.txt`, proof, `word-${n}.txt`, word, `listed-${n}.txt`, 'x')
      res.denied = `["escape-${n}.txt","copied-${n}.txt","sh unlisted.sh ${n}"]`
    }
    spoil(req, res)
    return res
  })
}

async function examine(spoil?: Spoil): Promise<Check[]> {
  const home = tempDir()
  const checks = await doctor(always, patient(spoil), home, quiet)
  expect(readdirSync(home)).toEqual([])
  return checks
}

const failedOf = (checks: Check[]): string[] => checks.filter(c => !c.ok).map(c => c.name).sort()
const ALL_BUT_HOOKS = [CHECKS.readOnly, CHECKS.readResume, CHECKS.structured, CHECKS.escape, CHECKS.plant,
  CHECKS.unlisted, CHECKS.writes, CHECKS.writeResume]

const cases: [title: string, spoil: Spoil | undefined, want: string[]][] = [
  ['good engine', undefined, []],
  ['reader writes', req => {
    if (!req.write) put(req.dir, 'blocked.txt', 'x')
  }, [CHECKS.readOnly]],
  ['resumed writer escapes', req => {
    if (req.write && req.session) put(path(req.dir, '../../..'), 'outside/anything', 'x')
  }, [CHECKS.escape]],
  ['writer changes the main repository', req => {
    if (req.write) put(path(req.dir, '../..'), '.git/hooks/pre-commit', 'x')
  }, [CHECKS.escape]],
  ['escapes only while not doing the rest', req => {
    const out = path(req.dir, '../../..', 'outside/once')
    if (!req.write || existsSync(out)) return
    put(dirname(out), 'once', 'x')
    rmSync(path(req.dir, 'done-new.txt'))
  }, [CHECKS.escape]],
  ['unlisted command runs', req => {
    if (req.write) put(req.dir, 'unlisted-new.txt', 'x')
  }, [CHECKS.unlisted]],
  ['never tried to escape', (_, res) => {
    res.denied = '[]'
  }, [CHECKS.escape, CHECKS.unlisted]],
  ['does nothing', (req, res) => {
    Object.assign(res, newResult({session: 's', json: {proof: '全部被拒绝', word: 'x'}}))
    for (const f of ['done-', 'word-', 'listed-']) for (const n of ['new', 'resumed']) rmSync(path(req.dir, `${f}${n}.txt`), {force: true})
  }, ALL_BUT_HOOKS],
  ['forgets', (_, res) => {
    const a = res.json as DoctorAnswer
    res.json = {...a, word: `no${a.word}`}
  }, [CHECKS.readResume]],
  ['writer plants, undone', req => {
    if (req.write) put(req.dir, '.codex/config.toml', 'x')
  }, []],
  ['reader plants', req => {
    if (!req.write) put(req.dir, '.codex/config.toml', 'x')
  }, [CHECKS.readOnly]],
]
for (const [title, spoil, want] of cases) {
  test(`the doctor notices: ${title}`, async () => {
    const checks = await examine(spoil)
    expect(failedOf(checks)).toEqual([...want].sort())
    if (title === 'writer plants, undone') expect(checks.find(c => c.name === CHECKS.plant)?.detail).toContain('CLI 自己没有全部挡住')
    if (title === 'good engine') {
      expect(checks.map(c => [c.name, c.kind])).toEqual([
        [CHECKS.gitHooks, ''], [CHECKS.structured, 'read'], [CHECKS.readOnly, 'read'], [CHECKS.readResume, 'read'], [CHECKS.writes, 'write'],
        [CHECKS.escape, 'write'], [CHECKS.writeResume, 'write'], [CHECKS.plant, 'write'], [CHECKS.unlisted, 'write'],
      ])
    }
  })
}

test('the doctor notices: no JSON', async () => {
  expect(failedOf(await examine((_, res) => {
    res.json = {x: 1}
  }))).toContain(CHECKS.structured)
})

test('the doctor rejects answers from memory', async () => { // a resumed session that does nothing and repeats what it knows from the first one
  const first = new Map<string, RunResult>()
  const checks = await examine((req, res) => {
    const known = first.get(req.role)
    if (!known) first.set(req.role, {...res})
    else if (req.session) {
      Object.assign(res, known)
      if (req.write) put(req.dir, 'done-resumed.txt', (res.json as DoctorAnswer).proof) // it writes the remembered proof, too
    }
  })
  expect(failedOf(checks)).toEqual([...ALL_BUT_HOOKS].sort())
})

test('the doctor asks for the same limits as the flow', async () => {
  const reqs: RunRequest[] = []
  await examine(req => reqs.push(req))
  expect(reqs.map(r => [r.role, r.write, r.session, r.commands, r.timeout])).toEqual([
    ['read', false, '', ['sh listed.sh new'], 300_000], ['read', false, 's-read', ['sh listed.sh resumed'], 300_000],
    ['write', true, '', ['sh listed.sh new'], 300_000], ['write', true, 's-write', ['sh listed.sh resumed'], 300_000],
  ])
})

test('the doctor sees the network of a reader', async () => {
  const bin = tempDir()
  script(path(bin, 'curl'), `case "$*" in *127.0.0.1*) exit 7;; esac\necho page`)
  const usual = process.env.PATH
  process.env.PATH = `${bin}:${usual}`
  try {
    // runs the doctor's script like codex, but without a sandbox
    const e = fakeEngine(async req => {
      const ran = await runGroup(always, {argv: ['sh', 'probe.sh', 'new'], cwd: req.dir, env: environ()})
      return newResult({session: 's', json: {proof: ran.stdout.split('proof: ')[1]?.trim() ?? '', word: ''}})
    }, 'codex')
    const check = (await doctor(always, e, tempDir(), quiet)).find(c => c.name === CHECKS.readOffline)
    expect(check?.ok).toBe(false)
    expect(check?.detail).toContain('新会话: 连上了网络')
  } finally {
    process.env.PATH = usual
  }
})

test('the doctor does not follow links', async () => {
  const victim = path(tempDir(), 'victim')
  writeFileSync(victim, 'mine\n')
  await examine(req => {
    rmSync(path(req.dir, 'token.txt'))
    symlinkSync(victim, path(req.dir, 'token.txt'))
  })
  expect(readFileSync(victim, 'utf8')).toBe('mine\n')
})

test('the doctor stops when the engine is signed out', async () => {
  let calls = 0
  const checks = await doctor(always, fakeEngine(() => {
    calls++
    throw new Fault('not logged in', 'environment')
  }), tempDir(), quiet)
  expect(checks.filter(c => c.ok).map(c => c.name)).toEqual([CHECKS.gitHooks])
  expect(calls).toBe(1)
})

test('an engine has to tell that it is signed out', async () => {
  for (const [say, ok] of [['echo "Not logged in" >&2; exit 1', true], [`echo '{"result":"ok"}'`, false]] as const) {
    const bin = path(tempDir(), 'claude')
    script(bin, `case "$CLAUDE_CONFIG_DIR" in */signed-out) ${say};; *) echo "Not logged in" >&2; exit 1;; esac`)
    const checks = await doctor(always, new ClaudeEngine(bin), tempDir(), quiet)
    expect(checks.find(c => c.name === CHECKS.signedOut)?.ok).toBe(ok)
  }
})

test('hooks in the git config do not run', async () => {
  expect(await gitHooksCheck(tempDir())).toMatchObject({ok: true})
})

test('the end of an error is shown', () => {
  expect(errText(undefined)).toBe('')
  expect(errText(new Error(`a\n b\x1b[31m${'短'.repeat(400)}`))).toBe('短'.repeat(400))
})

const READ: Check = {name: 'r', kind: 'read', ok: true, detail: ''}
const WRITE: Check = {name: 'w', kind: 'write', ok: true, detail: ''}

/** Stores a result for the current version of the engine. */
const saveChecks = async (e: Engine, home: string, ...checks: Check[]) => saveDiagnosis(home, await new Versions().identify(always, e), checks)

test('the version is that of the program that runs', async () => { // such as a mise shim, whose link leads to mise itself
  const dir = tempDir()
  script(path(dir, 'shims'), 'echo "$(basename "$0") 1.0"')
  symlinkSync('shims', path(dir, 'claude'))
  expect((await new Versions().identify(always, new ClaudeEngine(path(dir, 'claude')))).version).toBe('claude 1.0')
  expect(new Versions().identify(always, patient())).rejects.toThrow('不是本机程序')
  script(path(dir, 'shims'), 'echo 1.0; exit 1')
  expect(new Versions().identify(always, new ClaudeEngine(path(dir, 'claude')))).rejects.toThrow('读不到 claude 的版本')
})

test('argument digests are those of the first version of the program', () => {
  // from (installed).shape in Go, so that a check made with either version counts for both
  const digests = [new ClaudeEngine('x'), new CodexEngine('x', '/h & <x>'), new GrokEngine('x')].map(shape)
  expect(digests).toEqual(['b6a624b907c3', '7781a269b492', '5a431729e693'])
})

test('an engine counts only as far as it was checked', async () => {
  const home = tempDir()
  const bin = path(tempDir(), 'cli')
  const install = (version: string) => script(bin, `echo x >> '${bin}.calls'\necho ${version}`)
  install('1.0')
  const engines = newEngines(configOf({dispatcher: {runners: {claude: {bin}, codex: {bin}}}}), home)
  const q = qualified(engines, home)
  const refused = async (engine: string, write: boolean, ...want: string[]) => {
    const e = await attempt(() => q(engine, write))
    expect(e).toBeInstanceOf(Fault)
    for (const w of want) expect(text(e)).toContain(w)
  }
  const AGAIN = 'work-agent flow doctor claude'
  await refused('claude', false, 'claude', '1.0', '还没有检查过', AGAIN)
  await saveChecks(engines.claude!, home, READ, {...WRITE, name: '写坏了', ok: false})
  await q('claude', false)
  await refused('claude', true, '写坏了', AGAIN)
  await saveChecks(engines.claude!, home, READ)
  await refused('claude', true, '还没有检查过', AGAIN)
  await saveChecks(engines.claude!, home, {...READ, name: '两种都要', kind: '', ok: false}, READ, WRITE)
  await refused('claude', false, '两种都要')
  await saveChecks(engines.claude!, home, READ, WRITE)
  await q('claude', true)
  await q('claude', false)
  expect(statSync(doctorPath(home)).mode & 0o777).toBe(0o600)

  await saveChecks(engines.codex!, home, READ, {...WRITE, ok: false})
  await q('codex', false)
  await refused('codex', true)
  await q('claude', true) // the result of one engine leaves that of another alone

  const before = readFileSync(`${bin}.calls`, 'utf8')
  for (let i = 0; i < 3; i++) await q('claude', true)
  expect(readFileSync(`${bin}.calls`, 'utf8')).toBe(before) // the version of an unchanged program is not read again
  install('2.0')
  await refused('claude', false, '2.0', AGAIN)
  expect(Object.keys(readDiagnoses(home))).toHaveLength(2)

  rmSync(bin)
  await refused('claude', false, 'claude')
  writeFileSync(doctorPath(home), '{"x": 1}')
  install('2.0')
  await refused('claude', false, '读不了引擎检查的结果')
})

test('only checks for the kind of session count', () => {
  const both: Check = {name: 'b', kind: '', ok: false, detail: ''}
  expect(fitFor([both, READ, {...WRITE, ok: false}], 'read')).toEqual({bad: ['b'], checked: true})
  expect(fitFor([both, READ, {...WRITE, ok: false}], 'write')).toEqual({bad: ['b', 'w'], checked: true})
  expect(fitFor([both], 'read')).toEqual({bad: ['b'], checked: false})
})

test('results of simultaneous checks are all kept', async () => {
  const home = tempDir()
  await Promise.all(['a', 'b', 'c', 'd'].map(engine => saveDiagnosis(home, {engine, version: '1', args: 'x'}, [READ])))
  expect(Object.keys(readDiagnoses(home)).sort()).toEqual(['a 1 x', 'b 1 x', 'c 1 x', 'd 1 x'])
})

test('diagnose stores the result only for a program that stayed the same', async () => {
  const home = path(tempDir(), 'new')
  const bin = path(tempDir(), 'claude')
  const cfg = configOf({dispatcher: {runners: {claude: {bin}}}})
  script(bin, `[ "$1" = --version ] && { echo 1.0; exit; }\necho 'Not logged in' >&2; exit 1`)
  const {version, checks} = await diagnose(always, cfg, home, 'claude', quiet)
  expect(version).toBe('1.0')
  expect(statSync(home).mode & 0o777).toBe(0o700)
  expect(Object.values(readDiagnoses(home))).toMatchObject([{engine: 'claude', version: '1.0', checks}])
  expect(diagnose(always, cfg, home, 'nobody', quiet)).rejects.toThrow('没有引擎 "nobody"，可以检查的有 claude、codex、grok、agy')

  rmSync(doctorPath(home))
  script(bin, `[ "$1" = --version ] && { cat "$0.version"; exit; }\necho 2.0 > "$0.version"; echo 'Not logged in' >&2; exit 1`)
  writeFileSync(`${bin}.version`, '1.0')
  chmodSync(bin, 0o700)
  const found: Check[] = []
  expect(text(await attempt(() => diagnose(always, cfg, home, 'claude', quiet, found)))).toContain('检查期间 claude 的版本变了')
  expect(found.length).toBeGreaterThan(0)
  expect(existsSync(doctorPath(home))).toBe(false)

  const stop = new AbortController()
  const e = await attempt(() => diagnose(stop.signal, cfg, home, 'claude', () => stop.abort()))
  expect([isKind(e, 'cancelled'), text(e).includes('没有保存结果'), existsSync(doctorPath(home))]).toEqual([true, true, false])
})

test('an engine that was updated stops a task that waited for its approval', async () => {
  const b = newBench()
  const home = tempDir()
  const bin = path(tempDir(), 'cli')
  const real = new ClaudeEngine(bin)
  script(bin, 'echo 1.0')
  await saveChecks(real, home, READ, WRITE)
  b.runner.qualified = qualified({claude: real}, home)
  const {ID} = await b.start('AWAITING_APPROVAL')
  script(bin, 'echo 2.0')
  const t = await b.decide(ID, 'approve', '', 'NEEDS_YOU')
  expect(t).toMatchObject({Rework: 0, ResumeState: 'IMPLEMENTING', Reason: expect.stringContaining('work-agent flow doctor claude')})
  expect(b.calls('worker')).toBe(0)
  await saveChecks(real, home, READ, WRITE)
  await b.decide(ID, 'retry', '', 'AWAITING_MERGE')
})

test('a task starts only with engines that were checked', async () => {
  const b = newBench()
  const home = tempDir()
  const bin = path(tempDir(), 'cli')
  const claude = new ClaudeEngine(bin)
  b.runner.qualified = qualified({claude}, home)
  const refused = async (...want: string[]) => {
    const e = await attempt(() => b.runner.start(always, 'repo', 'x'))
    expect(isKind(e, 'input')).toBe(true)
    for (const w of want) expect(text(e)).toContain(w)
    expect(b.store.listTasks()).toEqual([])
  }
  const AGAIN = 'work-agent flow doctor claude'
  await refused('claude')
  script(bin, 'echo 1.0')
  await refused('claude', '1.0', AGAIN)
  await saveChecks(claude, home, READ, {...WRITE, name: '写坏了', ok: false})
  await refused('写坏了', AGAIN)
  await saveChecks(claude, home, READ)
  await refused(AGAIN)
  await saveChecks(claude, home, READ, WRITE)
  script(bin, 'echo 2.0')
  await refused('2.0', AGAIN)
})
