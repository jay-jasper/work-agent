import {expect, onTestFinished, test} from 'bun:test'
import {text} from '../../src/errors.ts'
import {Denied, GitLab, parseRemote} from '../../src/flow/gitlab.ts'
import {messageOf, refusal} from './bench.ts'
import {never} from './git.ts'

test('the project of a remote', () => {
  for (const [remote, host, path] of [
    ['https://git.example/group/sub/api.git', 'git.example', 'group/sub/api'],
    ['https://user:pw@git.example:8443/group/api', 'git.example:8443', 'group/api'],
    ['git@git.example:group/api.git', 'git.example', 'group/api'],
    ['ssh://git@git.example:2222/group/sub/api.git', 'git.example', 'group/sub/api'],
  ] as const) expect(parseRemote(remote), remote).toEqual({host, path})
  for (const remote of ['', '/srv/git/api.git', '../x', 'https://git.example/api', 'file:///x/y']) expect(parseRemote(remote), remote).toBeUndefined()
})

function serve(answer: (req: Request) => Response | Promise<Response>): string {
  const s = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: answer})
  onTestFinished(() => s.stop(true))
  return `http://127.0.0.1:${s.port}`
}

test('merge requests and comments', async () => {
  const leaked: (string | null)[] = []
  const elsewhere = serve(req => {
    leaked.push(req.headers.get('private-token'))
    return new Response('{}')
  })
  let said = ''
  const base = serve(async req => {
    if (req.headers.get('private-token') !== 't') return new Response('', {status: 401})
    const project = '/api/v4/projects/group%2Fapi/merge_requests'
    switch (`${req.method} ${new URL(req.url).pathname}`) {
      case `GET ${project}`:
        return new Response('[{"iid":7,"title":"a"},{"iid":8,"title":"b"}]')
      case `GET ${project}/7`:
        return new Response('{"iid":7,"title":"a","reviewers":[{"username":"me"}],"head_pipeline":{"status":"failed"}}')
      case `GET ${project}/8`:
        return new Response('{"iid":8,"title":"b","draft":true,"head_pipeline":null}')
      case 'GET /api/v4/user':
        return Response.redirect(elsewhere, 302)
      case `POST ${project}/7/notes`:
        said = await req.text()
        return new Response('', {status: 201})
      default:
        return new Response('', {status: 404})
    }
  })
  const c = new GitLab(base, 't')
  const all = await c.open(never, 'group/api')
  expect(all).toMatchObject([
    {iid: 7, head_pipeline: {status: 'failed'}, reviewers: [{username: 'me'}], draft: false},
    {iid: 8, draft: true, head_pipeline: null, reviewers: []},
  ])
  await c.comment(never, 'group/api', 7, '第 3 行\n有问题')
  expect(JSON.parse(said)).toEqual({body: '第 3 行\n有问题'})
  expect(await messageOf(c.me(never))).toContain('302')
  expect(leaked).toEqual([])
  expect(await refusal(new GitLab(base, 'bad').open(never, 'group/api'))).toBeInstanceOf(Denied)
})

test('the token is in no error', async () => {
  const echo = serve(req => new Response(`you sent ${req.headers.get('private-token')} ${'长'.repeat(1000)}`, {status: 500}))
  const failure = await messageOf(new GitLab(echo, 'secret-1').me(never))
  expect(failure).toContain('GitLab GET /user: 500')
  expect(failure).not.toContain('secret-1')
  expect(failure.length).toBeLessThan(400)
  const invalid = await refusal(new GitLab(echo, 'secret-1\nx').me(never)) as Error
  expect(text(invalid)).toContain('连不上 GitLab')
  expect(Bun.inspect(invalid)).not.toContain('secret-1')
  expect(Bun.inspect(new GitLab(echo, 'secret-1'))).not.toContain('secret-1')
  expect(await messageOf(new GitLab('http://127.0.0.1:1', 'secret-1').me(never))).toContain('连不上 GitLab')
})
