import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {chmodSync, copyFileSync, existsSync, readdirSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {connect, lockFree, spawnDaemon, stopDaemon} from '../../src/flow/client.ts'
import {KEEPER} from '../../src/flow/crash.ts'
import {readInfo} from '../../src/flow/daemon.ts'
import {DeskStore} from '../../src/flow/deskstore.ts'
import {upgrade, upgradePath, upgradeWait} from '../../src/flow/upgrade.ts'
import {addDays} from '../../src/flow/todos.ts'
import {messageOf} from './bench.ts'
import {never, put, readFile, tempDir} from './git.ts'
import {eventually} from './rig.ts'

setDefaultTimeout(90_000)

const CLI = join(import.meta.dir, '../../src/cli.ts')
const QUIET = join(import.meta.dir, 'quiet.ts')

/** Runs a script under KEEPER and returns how it ended, with what the script wrote to log. */
async function keep(script: string): Promise<{code: number; log: string[]; dir: string}> {
  const dir = tempDir()
  put(dir, 'p.sh', script)
  const p = Bun.spawn(['/bin/sh', '-c', KEEPER, 'work-agent', '/bin/sh', 'p.sh', 'one two'], {cwd: dir, stdout: 'ignore', stderr: 'ignore'})
  return {code: await p.exited, log: readFile(dir, 'log').split('\n').filter(Boolean), dir}
}

test('what is started again', async () => {
  const [crash, killed, failed, fine, stopped] = await Promise.all([
    keep('echo "$1 $WORK_AGENT_CRASHED" >> log; exit 70'), keep('echo "$WORK_AGENT_CRASHED" >> log; [ -f log2 ] && exit 0; touch log2; kill -9 $$'),
    keep('echo x >> log; exit 1'), keep('echo x >> log'), keep('echo x >> log; kill -15 $$'),
  ])
  expect(crash).toMatchObject({code: 70, log: ['one two ', 'one two 1 70', 'one two 2 70', 'one two 3 70']}) // then it gives up
  expect(killed).toMatchObject({code: 0, log: ['1 137']})
  expect([failed.log.length, failed.code, fine.log.length, fine.code, stopped.log.length, stopped.code]).toEqual([1, 1, 1, 0, 1, 143])
})

/** A program that is the workstation, or that breaks as a daemon. */
function program(dir: string, name: string, daemon = ''): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n# ${name}\n${daemon && `[ "$2" = daemon ] && { ${daemon}; }\n`}exec '${process.execPath}' --no-env-file --preload '${QUIET}' '${CLI}' "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

function place(): {home: string; config: string; db: string; dir: string; items: () => {Title: string; Body: string}[]} {
  let home = ''
  onTestFinished(async () => { await stopDaemon(home, true).catch(() => {}) }) // before the directory goes
  const dir = tempDir()
  home = join(dir, 'data', 'flow')
  const db = join(dir, 'own.db')
  put(dir, 'config.yaml', `dispatcher:\n  workspace_root: ${JSON.stringify(dir)}\nstorage:\n  db_path: ${JSON.stringify(db)}\n`)
  const items = () => {
    const s = new DeskStore(db)
    try {
      return s.listInbox(addDays(new Date(), -1)).filter(i => i.Kind === 'care')
    } finally {
      s.close()
    }
  }
  return {home, config: join(dir, 'config.yaml'), db, dir, items}
}
const answers = (home: string) => eventually('the daemon answers', () => connect(home).then(() => true, () => false))

test('a daemon that was killed comes back and says so', async () => {
  const p = place()
  await spawnDaemon(p.home, p.config, [program(p.dir, 'work-agent')])
  await answers(p.home)
  const {pid} = readInfo(p.home)
  expect(readFile(p.home, 'daemon.log')).not.toContain('told:')
  const left = Bun.spawn(['/bin/sh', '-c', 'sleep 60'], {detached: true}) // an agent that it had started
  writeFileSync(join(p.home, 'groups'), String(left.pid))
  // A second daemon, which finds that there is one, does not touch the list.
  expect(await Bun.spawn([join(p.dir, 'work-agent'), 'flow', 'daemon', '--config', p.config], {env: {...process.env, WORK_AGENT_FLOW_HOME: p.home}, stderr: 'ignore'}).exited).not.toBe(0)
  expect(readFile(p.home, 'groups')).toBe(String(left.pid))
  process.kill(pid, 'SIGKILL')
  await eventually('another one runs', async () => {
    try {
      return readInfo(p.home).pid !== pid && (await connect(p.home), true)
    } catch {
      return false
    }
  })
  await left.exited
  expect(left.signalCode).toBe('SIGKILL')
  await eventually('it is told', () => readFile(p.home, 'daemon.log').includes('told: 工作站出错退出过'))
  expect(p.items()).toEqual([expect.objectContaining({Title: '工作站出错退出过，已经自己重启', Body: expect.stringContaining('137')})])
})

test('so does one with an error that nothing caught', async () => {
  const p = place()
  await spawnDaemon(p.home, p.config, [program(p.dir, 'work-agent', '[ -f once ] || { touch once; export TEST_THROWS=1; }')])
  await eventually('it is told', () => readFile(p.home, 'daemon.log').includes('told: 工作站出错退出过'))
  await answers(p.home)
  expect(p.items()).toEqual([expect.objectContaining({Body: expect.stringContaining('nobody catches this')})])
  expect(existsSync(join(p.home, 'crash.txt'))).toBe(false)
})

test('another build takes the place of the program, or the old one comes back', async () => {
  const wait = upgradeWait.ms
  onTestFinished(() => { upgradeWait.ms = wait })
  const p = place()
  const own = program(p.dir, 'work-agent')
  const files = () => readdirSync(p.dir).filter(n => n.startsWith('work-agent')).sort()
  const o = {home: p.home, config: p.config, db: p.db, program: own}
  await spawnDaemon(p.home, p.config, [own])
  await answers(p.home)
  const {pid} = readInfo(p.home)

  put(p.dir, 'nothing', '#!/bin/sh\necho hello\n')
  expect(await messageOf(upgrade(never, {...o, file: join(p.dir, 'nothing')}))).toContain('不是 work-agent')
  copyFileSync(own, join(p.dir, 'same'))
  expect(await messageOf(upgrade(never, {...o, file: join(p.dir, 'same')}))).toContain('一模一样')
  expect([readInfo(p.home).pid, files()]).toEqual([pid, ['work-agent']]) // it was not even stopped

  const good = program(p.dir, 'new')
  expect(await upgrade(never, {...o, file: good})).toContain('换好了')
  expect([readFile(own), readFile(`${own}.old`), files()]).toEqual([expect.stringContaining('# new\n'), expect.stringContaining('# work-agent\n'), ['work-agent', 'work-agent.old']])
  expect(readInfo(p.home).pid).not.toBe(pid)
  expect(readdirSync(join(dirname(p.home), 'backups'))).toHaveLength(1)

  // Back and forth: the old one is the file, and the present one becomes the old one.
  await Bun.sleep(1100) // backups are named by the second
  await upgrade(never, {...o, file: `${own}.old`})
  expect([readFile(own), readFile(`${own}.old`)]).toEqual([expect.stringContaining('# work-agent\n'), expect.stringContaining('# new\n')])

  for (const [name, does] of [['ends', 'echo no good >&2; exit 1'], ['hangs', 'echo no good >&2; sleep 60; exit 1']] as const) {
    await Bun.sleep(1100)
    upgradeWait.ms = 3000 // long enough for the old one, and all that a bad one gets
    const said = await messageOf(upgrade(never, {...o, file: program(p.dir, name, does)}))
    expect(said).toContain('已经换回原来的')
    expect(said).toContain('no good')
    expect(readFile(own)).toContain('# work-agent\n')
    await connect(p.home)
  }
  await stopDaemon(p.home, true)
  expect([lockFree(p.home), existsSync(upgradePath(p.home))]).toEqual([true, false])
})
