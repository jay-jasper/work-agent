import {expect, test} from 'bun:test'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {cleanPath, detectTestCommand, dirOf, ensureExclude, fromBytes, git, gitEnv, matchAny, parseTestCommand, pathIn, pathMatch, toBytes} from '../../src/flow/repo.ts'
import {gitRun, newRepo, put, readFile, tempDir} from './git.ts'

test('scope patterns', () => {
  const allow = ['internal/pkg/limits/**', 'docs/']
  const deny = ['derive_test.go', '*_gen.go', 'go.mod']
  for (const [f, want] of [
    ['internal/pkg/limits/derive.go', true], ['docs/设计.md', true], ['internal/pkg/limits/derive_test.go', false],
    ['internal/pkg/limits/x_gen.go', false],
    ['internal/pkg/limitsx/derive.go', false], ['go.mod', false],
  ] as const) expect([f, matchAny(allow, f) && !matchAny(deny, f)]).toEqual([f, want])
  expect(['./pkg/x.go', '**/x.go', 'pkg', 'pkg/*.go', 'pkg/**'].filter(p => !matchAny([p], 'pkg/x.go'))).toEqual([])
  expect(['pkg/*', '[', 'PKG', ''].filter(p => matchAny([p], 'pkg/sub/x.go'))).toEqual([])
})

// The cases of path.Match in Go.
test('patterns match as in Go', () => {
  for (const [p, name, want] of [
    ['abc', 'abc', true], ['*', 'abc', true], ['*c', 'abc', true], ['a*', 'a', true], ['a*', 'abc', true], ['a*', 'ab/c', false],
    ['a*/b', 'abc/b', true],
    ['a*/b', 'a/c/b', false], ['a*b*c*d*e*/f', 'axbxcxdxe/f', true], ['a*b*c*d*e*/f', 'axbxcxdxexxx/f', true],
    ['a*b*c*d*e*/f', 'axbxcxdxe/xxx/f', false],
    ['a*b*c*d*e*/f', 'axbxcxdxexxx/fff', false], ['a*b?c*x', 'abxbbxdbxebxczzx', true], ['a*b?c*x', 'abxbbxdbxebxczzy', false],
    ['ab[c]', 'abc', true],
    ['ab[b-d]', 'abc', true], ['ab[e-g]', 'abc', false], ['ab[^c]', 'abc', false], ['ab[^b-d]', 'abc', false], ['ab[^e-g]', 'abc', true],
    ['a\\*b', 'a*b', true], ['a\\*b', 'ab', false], ['a?b', 'a☺b', true], ['a[^a]b', 'a☺b', true], ['a???b', 'a☺b', false],
    ['a[^a][^a][^a]b', 'a☺b', false],
    ['[a-ζ]*', 'α', true], ['*[a-ζ]', 'A', false], ['a?b', 'a/b', false], ['a*b', 'a/b', false], ['[\\]a]', ']', true],
    ['[\\-]', '-', true], ['[x\\-]', 'x', true],
    ['[x\\-]', '-', true], ['[x\\-]', 'z', false], ['[\\-x]', 'x', true], ['[\\-x]', '-', true], ['[\\-x]', 'a', false], ['*x', 'xxx', true],
    ['[]a]', ']', null], ['[-]', '-', null], ['[x-]', 'x', null], ['[x-]', '-', null], ['[x-]', 'z', null], ['[-x]', 'x', null], ['[-x]', '-', null],
    ['[-x]', 'a', null], ['\\', 'a', null], ['[a-b-c]', 'a', null], ['[', 'a', null], ['[^', 'a', null], ['[^bc', 'a', null],
    ['a[', 'a', null], ['a[', 'ab', null],
    ['a[', 'x', null], ['a/b[', 'x', null],
  ] as const) {
    let got: boolean | null
    try {
      got = pathMatch(p, name)
    } catch {
      got = null
    }
    expect([p, name, got]).toEqual([p, name, want])
  }
  expect(pathMatch(`${'*a'.repeat(40)}b`, 'a'.repeat(5000))).toBe(false) // quickly
})

test('test commands run without a shell', () => {
  expect(parseTestCommand(' go  vet ./... ')).toEqual(['go', 'vet', './...'])
  for (const bad of ['go test ./...; rm -rf /', 'go test $(id)', 'npm test && curl x', 'go test ./... && rm -rf /', '', '  ', 'a\nb',
    "a 'b'", 'a > b', 'a \\b'])
    expect(() => parseTestCommand(bad)).toThrow('test command')
})

test('test commands are found by the files', () => {
  const dir = tempDir()
  expect(detectTestCommand(dir)).toBe('')
  for (const [file, want] of [['package.json', 'npm test'], ['pyproject.toml', 'pytest'], ['pytest.ini', 'pytest'],
    ['go.mod', 'go test -v ./...']] as const) {
    put(dir, file, '')
    expect(detectTestCommand(dir)).toBe(want)
  }
})

test('.worktrees is excluded once', async () => {
  const repo = newRepo()
  const exclude = join(repo, '.git', 'info', 'exclude')
  const original = '  # mentions .worktrees only in a comment\nfoo'
  writeFileSync(exclude, original)
  const linked = join(tempDir(), 'linked')
  gitRun(repo, 'worktree', 'add', '-q', '-b', 'linked', linked)
  for (const dir of [linked, repo, repo]) await ensureExclude(dir) // a linked worktree has a .git file, and repeating adds nothing
  await Promise.all([ensureExclude(repo), ensureExclude(repo)])
  expect(readFile(exclude)).toBe(`${original}\n.worktrees/\n`)
  await expect(ensureExclude(tempDir())).rejects.toThrow('info/exclude')
})

test('git gets no repository and no prompt from the environment', () => {
  process.env.GIT_DIR = '/x'
  try {
    const env = gitEnv()
    expect([env.GIT_DIR, env.GIT_TERMINAL_PROMPT, env.GIT_OPTIONAL_LOCKS, env.PATH]).toEqual([undefined, '0', '0', process.env.PATH])
  } finally {
    delete process.env.GIT_DIR
  }
})

test('bytes that are not UTF-8 survive', async () => {
  for (const b of [[0xff], [0x61, 0xe8, 0xae, 0xbe, 0xfe, 0xe8, 0xae], [0xed, 0xb3, 0xbf], [0xf0, 0x9f, 0x98, 0x80, 0xc0, 0x80, 0x0a],
    [0xef, 0xbb, 0xbf, 0x61]]) {
    const s = fromBytes(Buffer.from(b))
    expect([...toBytes(s)]).toEqual(b)
  }
  expect(fromBytes(Buffer.from('a设😀'))).toBe('a设😀')
  // Also on the way into git and out of it.
  const name = fromBytes(Buffer.from([0x61, 0x27, 0xff, 0x20, 0xe8, 0xae, 0xbe]))
  expect(await git(newRepo(), 'rev-parse', '--sq-quote', name)).toBe(` 'a'\\''${name.slice(2)}'\n`)
})

test('a failed git command tells why', async () => {
  const e = await git(newRepo(), 'cat-file', 'blob', 'HEAD:nope').catch(x => x)
  expect(e).toMatchObject({code: 128, stdout: ''})
  expect(e.message).toStartWith('git cat-file: exit status 128: fatal: ')
  await expect(git(join(tempDir(), 'none'), 'status')).rejects.toThrow('git status: ')
})

test('paths are cleaned without touching their bytes', () => {
  for (const [p, want] of [['', '.'], ['a//b/./c/', 'a/b/c'], ['a/../..', '..'], ['../a', '../a'], ['/../a', '/a'], ['/', '/'], ['a/..', '.']] as const)
    expect(cleanPath(p)).toBe(want)
  expect([dirOf('a'), dirOf('a/b'), dirOf('/a'), dirOf('a/b/c')]).toEqual(['.', 'a', '/', 'a/b'])
  const odd = fromBytes(Buffer.from([0x64, 0x2f, 0xff]))
  expect(pathIn('/r', odd)).toEqual(Buffer.concat([Buffer.from('/r/d/'), Buffer.from([0xff])]))
  expect(toBytes(dirOf(`${odd}/x`))).toEqual(Buffer.from([0x64, 0x2f, 0xff]))
})
