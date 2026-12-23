import {expect, setDefaultTimeout, test} from 'bun:test'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {desktop} from '../../src/flow/daemon.ts'
import {script} from './fake.ts'
import {tempDir} from './git.ts'
import {captureLog, eventually, newRig, wantCode} from './rig.ts'

setDefaultTimeout(60_000)

test('what is ready on this computer', async () => {
  const r = await newRig()
  await r.c.open()
  const items = JSON.parse(wantCode('ready', await r.ask(await r.page(), 'GET', '/ui/ready'),
    200).body) as {Name: string; OK: boolean; Optional: boolean}[]
  const ok = Object.fromEntries(items.map(i => [i.Name, i.OK]))
  expect(ok).toMatchObject({git: true, 仓库: true, 提交用的名字和邮箱: true, 测试命令: true, 风险规则: true, '引擎 claude': true, 个人数据: true, Jira: false})
  expect(items.filter(i => !i.OK).every(i => i.Optional)).toBe(true)
})

test('the user has an engine checked, and learns what failed', async () => {
  const r = await newRig()
  const logged = captureLog()
  const told: string[] = []
  const before = desktop.notify
  desktop.notify = async what => { told.push(what) }
  try {
    const bin = join(tempDir(), 'claude')
    r.cfg.dispatcher.runners.claude = {bin}
    await r.c.open()
    const link = await r.page()
    const check = (Name: string) => r.ask(link, 'POST', '/ui/engines/check', {Name})
    wantCode('unknown engine', await check('nope'), 400, 'nope')

    script(bin, `[ "$1" = --version ] && { echo 1.0; exit; }\necho 'Not logged in' >&2; exit 1`)
    wantCode('check', await check('claude'), 200)
    wantCode('twice', await check('claude'), 400, '正在检查')
    await eventually('the check is done', () => told.length === 1)
    expect(told[0]).toMatch(/^引擎 claude：\d+ 项没通过$/)
    expect(logged.join('\n')).toContain(`${told[0]}\n- `)

    // The program changes during the check, so diagnose fails after its checks.
    logged.length = 0
    script(bin, `[ "$1" = --version ] && { cat "$0.version"; exit; }\necho 2.0 > "$0.version"; echo 'Not logged in' >&2; exit 1`)
    writeFileSync(`${bin}.version`, '1.0')
    wantCode('check', await check('claude'), 200)
    await eventually('the check is over', () => told.length === 2)
    expect(told[1]).toBe('引擎 claude：没检查完')
    const said = logged.join('\n')
    expect(said).toMatch(/没检查完\n(- .+\n)+检查期间 claude 的版本变了/)
  } finally {
    desktop.notify = before
  }
})
