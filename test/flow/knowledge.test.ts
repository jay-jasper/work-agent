import {expect, test} from 'bun:test'
import {existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {deletePage, getPage, listPages, locate, pagesDir, parsePage, savePage, searchPages, type Page} from '../../src/flow/knowledge.ts'
import {NEVER} from '../../src/flow/types.ts'
import {gitRun, tempDir} from './git.ts'

const page = (given: Partial<Page> = {}): Page => ({
  ID: '', Type: '故障', Title: '登录后跳回: 登录页 (偶发)', Body: '刷新令牌用了两次。[^1]', Repo: 'shop', Draft: true, Agent: true,
  At: new Date('2026-12-23T01:00:00Z'), Checked: NEVER, Sources: [{resource: 'repo://shop/a.go#L1-L2', quote: 'func a() {\n\treturn "x: 1"'}], ...given,
})
const file = (home: string, id: string) => join(pagesDir(home), `${id}.md`)

test('a page is a Markdown file with a history', async () => {
  const home = tempDir()
  expect(listPages(home)).toEqual([])
  const p = await savePage(home, page())
  expect(p.ID).toBe('登录后跳回-登录页-偶发')
  expect(getPage(home, p.ID)).toEqual(p)
  expect(statSync(file(home, p.ID)).mode & 0o777).toBe(0o600)
  expect(readFileSync(file(home, p.ID), 'utf8')).toContain('status: draft')
  expect((await savePage(home, page())).ID).toBe(`${p.ID}-2`)
  expect(searchPages(home, '令牌 SHOP').length).toBe(2)
  expect(searchPages(home, ' ')).toEqual([])

  // What the user changes in another editor is kept: in the file what we do not know, in the history the rest.
  writeFileSync(file(home, p.ID), readFileSync(file(home, p.ID), 'utf8').replace('title:', 'tags: [auth]\ntitle:').replace('用了两次', '手改的'))
  await savePage(home, {...getPage(home, p.ID), Body: '新的', Draft: false, Checked: new Date('2026-12-23T02:00:00Z')})
  expect(readFileSync(file(home, p.ID), 'utf8')).toMatch(/tags:[^]*status: stable[^]*human:me[^]*新的/)
  expect(gitRun(pagesDir(home), 'log', '--format=%s')).toContain('在别处改的')
  expect(gitRun(pagesDir(home), 'log', '-p', '--all')).toContain('手改的')
  expect(getPage(home, p.ID).Draft).toBe(false)

  await deletePage(home, p.ID)
  expect(existsSync(file(home, p.ID))).toBe(false)
  expect(gitRun(pagesDir(home), 'show', `HEAD~1:${p.ID}.md`)).toContain('新的')
  expect(readdirSync(pagesDir(home)).sort()).toEqual(['.git', `${p.ID}-2.md`])
})

test('files that others wrote', async () => {
  const at = new Date('2026-01-01T00:00:00Z')
  expect(parsePage('随手写', '# 标题\n正文', at)).toMatchObject({Title: '随手写', Type: '说明', Body: '# 标题\n正文', Draft: false, Agent: false, At: at})
  expect(parsePage('x', '---\ntitle: [\n---\n正文', at)).toMatchObject({Title: 'x', Body: '---\ntitle: [\n---\n正文'}) // nothing is lost
  expect(parsePage('x', '---\ntype: 7\nsources: no\nverified: {}\ngenerated: 1\n---\n正文', at)).toMatchObject({Type: '说明', Sources: [], Body: '正文'})
  // A check from before the last change does not count.
  const made = (checked: string) => parsePage('x', `---\ngenerated: {by: a/b, at: "2026-12-02T00:00:00Z"}\nverified: [{by: "human:me", at: "${checked}"}]\n---\nx`, at).Draft
  expect([made('2026-12-01T00:00:00Z'), made('2026-12-03T00:00:00Z')]).toEqual([true, false])

  const home = tempDir()
  await savePage(home, page({Title: '..'}))
  expect(listPages(home).map(p => p.ID)).toEqual(['没有标题'])
  writeFileSync(join(home, 'secret.md'), 'x')
  symlinkSync(join(home, 'secret.md'), file(home, 'link'))
  expect(listPages(home).length).toBe(1)
  for (const id of ['../secret', '', '.git', 'a/b', 'link']) expect(() => getPage(home, id), id).toThrow()
  expect(() => savePage(home, page({Title: ' '}))).toThrow('写一个标题')
  expect(() => savePage(home, page({Body: ' \n'}))).toThrow('还没写内容')
})

test('where a quote is', () => {
  const code = 'package a\n\nfunc  Max() int {\n\n\treturn 5000\n}\n'
  for (const [quote, want] of [
    ['func Max() int {\n  return 5000', [3, 5]], ['return 5000', [5, 5]], ['return 6000', undefined], ['}', undefined], ['', undefined],
  ] as const) expect(locate(code, quote), quote).toEqual(want as [number, number] | undefined)
})
