import {expect, onTestFinished, setDefaultTimeout, test} from 'bun:test'
import {readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {github} from '../../src/flow/github.ts'
import type {Job} from '../../src/flow/jobs.ts'
import {gitRun} from '../flow/git.ts'
import {newRig, secrets} from '../flow/rig.ts'
import {chrome, openTab} from './browser.ts'

setDefaultTimeout(90_000)

const UI = join(import.meta.dir, '../../src/ui')

test('the scripts of the page share one scope, so no name may be there twice', () => {
  const html = readFileSync(join(UI, 'index.html'), 'utf8')
  const names = [...html.matchAll(/<script [^>]*src="\/?([\w.]+)"/g)].map(m => m[1]!)
  expect([...names].sort()).toEqual(readdirSync(UI).filter(n => n.endsWith('.js')).sort())
  const all = names.map(n => readFileSync(join(UI, n), 'utf8')).join('\n')
  expect(() => new Function(all)).not.toThrow()
  expect(() => new Function(`${all}\nconst poll = 1`)).toThrow() // it would be noticed
})

test('there is a browser where the tests have to run', () => {
  if (process.env.CI) expect(chrome).toBeDefined()
})

test.skipIf(!chrome)('every page opens without an error', async () => {
  const r = await newRig()
  await r.c.open()
  const tab = await openTab(await r.page())
  await tab.until(`document.querySelector('main#today:not([hidden])') && S`)
  const pages = await tab.js<string[]>(`[...new Set([...document.querySelectorAll('[data-go]')].filter(x => x.getClientRects().length).map(x => x.dataset.go))]`)
  expect(pages).toEqual(expect.arrayContaining(['today', 'inbox', 'todos', 'agent', 'settings', 'automation']))
  for (const page of pages) {
    await tab.click(`[data-go="${page}"]`)
    await tab.until(`document.querySelector('main#${page}:not([hidden])')?.innerText.trim()`)
  }
  await tab.click('[data-go=settings]')
  await tab.until(`document.querySelectorAll('#slist [data-part]').length > 9`)
  const parts = await tab.js<string[]>(`[...document.querySelectorAll('#slist [data-part]')].map(x => x.dataset.part)`)
  expect(parts).toContain('repo/repo')
  for (const part of parts) {
    await tab.click(`#slist [data-part="${part}"]`)
    await tab.until(`document.querySelector('#sfile')?.dataset.part === ${JSON.stringify(part)} && document.querySelector('#sfile h2')`)
  }
  expect(tab.errors).toEqual([])
})

test.skipIf(!chrome)('the buttons for another version ask twice and reach their route', async () => {
  const r = await newRig()
  await r.c.open()
  const tab = await openTab(await r.page())
  await tab.until(`document.querySelector('main#today:not([hidden])') && S`)
  await tab.click('[data-go=settings]')
  await tab.click('#slist [data-part=data]')
  await tab.until(`document.querySelector('#bpass')`)
  // From its sources the program has no versions.
  await tab.js(`window.posted = [], api = async (...x) => { posted.push(x) }, care.Upgrade = {Program: 'x', Source: 'x', Built: new Date().toISOString(), Old: new Date().toISOString(), Commit: '', Doing: ''}, put($('#sfile'), dataPart())`)
  await tab.click('[data-w=upgrade][data-old]')
  expect(await tab.js(`posted.length`)).toBe(0)
  await tab.click('[data-w=upgrade][data-old]')
  await tab.until(`posted.length`)
  expect(await tab.js<unknown[][]>(`posted`)).toContainEqual(['POST', '/ui/upgrade', {Back: true}])
})

test.skipIf(!chrome)('a task from the dialog to the merge, and back', async () => {
  const r = await newRig()
  await r.c.open()
  const tab = await openTab(await r.page())
  await tab.until(`document.querySelector('main#today:not([hidden])') && S`)
  const before = r.base('pkg/x.go')
  const hand = async (words: string, more = '') => {
    await tab.js(`write('agent'), document.querySelector('#where').value = 'repo', document.querySelector('#what').value = ${JSON.stringify(words)}${more}`)
    await tab.click('#csend')
    await tab.until(`!document.querySelector('#compose').open`)
  }
  await hand('加限流')
  await tab.click('[data-act=approve]')
  await tab.until(`cur?.Task.State === 'AWAITING_MERGE'`)

  await hand('后面这件', `, document.querySelector('#after').value = '1', document.querySelector('#urgent').checked = true`)
  await tab.until(`document.querySelector('#file .note')?.innerText.includes('等 1 号任务')`)
  await tab.click('[data-do=urgent]')
  await tab.until(`cur?.Urgent === false`)

  await tab.click('#queue [data-id="1"]')
  await tab.click('[data-act=merge]')
  await tab.until(`cur?.Task.ID === 1 && cur.Task.State === 'DONE'`)
  expect(r.base('pkg/x.go')).not.toBe(before)
  await tab.click('[data-do=undo]')
  await tab.click('[data-do=undo]') // it asks once more
  await tab.until(`cur?.Undo?.State === 'done' && document.querySelector('#file').innerText.includes('撤销了')`)
  expect([r.base('pkg/x.go'), gitRun(r.repo, 'log', '-1', '--format=%s')]).toEqual([before, expect.stringContaining('Revert')])
  expect(tab.errors).toEqual([])
})

test.skipIf(!chrome)('an engine without quota, its stand-in and a job for new issues', async () => {
  const usual = github.run
  onTestFinished(() => { github.run = usual })
  github.run = async () => '[]'
  const r = await newRig()
  gitRun(r.repo, 'remote', 'add', 'origin', 'https://github.com/me/repo.git')
  r.store.setPref('limit/claude', {Until: Date.now() + 3_600_000, Guess: false})
  await r.c.open()
  const tab = await openTab(await r.page())
  await tab.until(`document.querySelector('main#today:not([hidden])') && S`)
  await tab.click('[data-go=settings]')
  await tab.click('#slist [data-part=limits]')
  await tab.until(`document.querySelector('#sfile [data-w=tryengine]') && document.querySelector('#slist').innerText.includes('Claude Code 用完了')`)
  await tab.click('#sfile [data-w=tryengine]')
  await tab.until(`!document.querySelector('#sfile [data-w=tryengine]')`)
  expect(r.store.pref('limit/claude')).toBeNull()

  await tab.click('#slist [data-part=work]')
  await tab.until(`document.querySelector('#sfile [name=s-claude]')`)
  expect(await tab.js(`[...document.querySelector('#sfile [name=s-claude]').options].map(o => o.value)`)).toEqual(['']) // there is no other here

  await tab.click('[data-go=automation]')
  await tab.click('[data-w=auto][data-kind=job][data-item="0"]')
  await tab.until(`document.querySelector('[data-send=job]')`)
  const seen = (selector: string) => tab.js<boolean>(`document.querySelector('[data-send=job] ${selector}').getClientRects().length > 0`)
  expect(await Promise.all(['[name=At]', '[name=Kind]', '.issues'].map(seen))).toEqual([true, true, false])
  await tab.js(`(f => { f.Title.value = '新问题'; f.Repo.value = 'repo'; f.Text.value = '看看'; f.Kind.value = 'task'; f.Every.value = 'issue'; f.Every.dispatchEvent(new Event('change', {bubbles: true})) })(document.querySelector('[data-send=job]').elements)`)
  expect(await Promise.all(['[name=At]', '[name=Kind]', '.issues'].map(seen))).toEqual([false, false, true])
  await tab.click('[data-send=job] .go')
  await tab.until(`document.querySelector('#alist').innerText.includes('有新 issue 时')`)
  const [job] = r.store.listDocs<Job>('job')
  expect(job!.Value).toMatchObject({Kind: 'ask', Every: 'issue', At: ''})
  r.store.putDoc('job', job!.ID, {...job!.Value, Problem: 'gh 没登录', Seen: 7, Ended: new Date().toISOString(), OK: true, Result: '**看过了**', Later: [
    {At: 0, Why: '', Note: '', Before: '', Round: 0, Issue: {Number: 8, Title: '登录后白屏', URL: ''}},
    {At: Date.now() + 7_200_000, Why: '修复合进来没有', Note: '', Before: '', Round: 1, Issue: {Number: 7, Title: '导出很慢', URL: ''}},
  ]})
  await tab.js(`PAGES.automation()`)
  await tab.until(`['登录后白屏', '马上看', '修复合进来没有', 'gh 没登录', '看过了'].every(x => document.querySelector('#afile').innerText.includes(x))`)
  expect(await tab.js(`document.querySelector('[data-w=runjob]') === null`)).toBe(true)
  expect(tab.errors).toEqual([])
})

test.skipIf(!chrome)('one begins without repositories and servers, and adds them', async () => {
  const r = await newRig()
  onTestFinished(() => secrets.clear())
  gitRun(r.repo, 'remote', 'add', 'origin', 'git@gitlab.example.com:team/repo.git')
  r.cfg.dispatcher.repos = undefined // as somebody has it who just installed this
  await r.c.open()
  const tab = await openTab(await r.page())
  await tab.until(`document.querySelector('main#today:not([hidden])') && S`)
  await tab.js(`write('agent')`)
  expect(await tab.js(`[...document.querySelector('#where').options].some(o => o.value === 'repo')`)).toBe(false)
  await tab.js(`document.querySelector('#compose').close()`)
  await tab.click('[data-go=settings]')
  await tab.click('#slist [data-part=repos]')
  await tab.until(`document.querySelector('#sfile').innerText.includes('还没有，在下面加一个')`)
  await tab.js(`document.querySelector('#sfile [data-send=find]').elements.In.value = ${JSON.stringify(r.repo)}`)
  await tab.click('#sfile [data-send=find] .go')
  await tab.click('#found [data-send=addrepos] .go')
  await tab.until(`document.querySelector('#slist [data-part="repo/repo"]')`)

  // Its server is not there by itself either.
  await tab.click('#slist [data-part=sources]')
  await tab.until(`document.querySelector('#sfile [data-server]')`)
  const servers = `[...document.querySelectorAll('#sfile [data-server] [data-c=host]')].map(x => x.value)`
  expect(await tab.js(servers)).toEqual([''])
  const fill = (what: string, value: string) =>
    tab.js(`(x => { x.value = '${value}'; x.dispatchEvent(new Event('input', {bubbles: true})) })(document.querySelector('#sfile [data-server] [data-c=${what}]'))`)
  await fill('token', 'glpat-x')
  await tab.click('#sfile .decide .go')
  await tab.until(`document.querySelector('#sfile .wrong').innerText.includes('先填代码平台的地址')`)
  await fill('host', 'https://GitLab.example.com/')
  await tab.click('#sfile .decide .go')
  await tab.until(`${servers}.join() === 'gitlab.example.com,'`)
  await tab.until(`document.querySelector('#sfile [data-server] [data-c=token]').placeholder.includes('已经存了')`)
  expect([...secrets.values()]).toContain('glpat-x')
  expect(await tab.js(`document.querySelector('#slist [data-part=sources]').innerText`)).toContain('GitLab')
  expect(tab.errors.filter(e => !/ERR_CONNECTION_REFUSED/.test(e))).toEqual([]) // while the daemon starts again
})
