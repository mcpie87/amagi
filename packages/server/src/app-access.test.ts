import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectedQuestion, ProjectedTask } from '@amagi/core'
import { hc } from 'hono/client'
import { type AppType, createApp } from './app.ts'
import { claim, h, OPERATOR_SECRET, operatorApp, postJson, setupApp } from './app-test-fixture.ts'
import { testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('POST /api/repos/:repo/tasks/:id/git-requests', () => {
  let repo: string
  let wt: string
  const branch = 'amagi/bd-1-do-something'

  const git = (cwd: string, args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'amagi-git-request-repo-'))
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.name', 'Test'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    writeFileSync(join(repo, 'README.md'), '# demo\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])
    wt = mkdtempSync(join(tmpdir(), 'amagi-git-request-wt-'))
    git(repo, ['worktree', 'add', '-b', branch, wt, 'main'])

    setupApp()
    h.store.append('bd-1', { type: 'task.claimed', title: 'do something', tracker: 'beads' })
    h.store.append('bd-1', { type: 'worktree.created', path: wt, branch })
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    h.store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
  })

  afterEach(() => {
    h.ws.cleanup()
    rmSync(repo, { recursive: true, force: true })
    rmSync(wt, { recursive: true, force: true })
  })

  const request = (id: string, verb: unknown, token?: string) =>
    h.app.request(`/api/repos/repo1/tasks/${id}/git-requests`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { 'X-Amagi-Token': token }),
      },
      body: JSON.stringify({ verb }),
    })

  test('commits the worktree and returns the sha', async () => {
    writeFileSync(join(wt, 'hello.txt'), 'hi\n')
    const res = await request('bd-1', 'commit', h.store.token('bd-1'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { verb: string; sha: string }
    expect(body.verb).toBe('commit')
    expect(body.sha).toMatch(/^[0-9a-f]{40}$/)
    const created = h.store.events({ taskId: 'bd-1' }).find((e) => e.type === 'commit.created')
    expect(created?.type === 'commit.created' ? created.sha : null).toBe(body.sha)
    expect(git(wt, ['rev-parse', 'HEAD']).stdout.trim()).toBe(body.sha)
  })

  test('a checkpoint with changed check tooling keeps changes uncommitted and records the failure', async () => {
    writeFileSync(join(wt, 'tsconfig.json'), '{}\n')
    const before = git(wt, ['rev-parse', 'HEAD']).stdout
    const response = await request('bd-1', 'commit', h.store.token('bd-1'))
    expect(response.status).toBe(409)
    expect(git(wt, ['rev-parse', 'HEAD']).stdout).toBe(before)
    expect(git(wt, ['status', '--porcelain']).stdout).toContain('tsconfig.json')
    const event = h.store.events({ taskId: 'bd-1' }).find((e) => e.type === 'checks.finished')
    expect(event).toMatchObject({
      ok: false,
      results: [
        {
          command: 'amagi check-tooling guard',
          exitCode: 1,
          output: expect.stringContaining('tsconfig.json'),
        },
      ],
    })
  })

  test('rejects an unknown verb as a 400 before any git write', async () => {
    writeFileSync(join(wt, 'hello.txt'), 'hi\n')
    const res = await request('bd-1', 'rebase', h.store.token('bd-1'))
    expect(res.status).toBe(400)
    expect(git(wt, ['status', '--porcelain']).stdout.trim()).not.toBe('')
  })

  test('an outward-facing verb waits for the operator instead of running', async () => {
    const res = await request('bd-1', 'push', h.store.token('bd-1'))
    expect(res.status).toBe(202)
    const body = (await res.json()) as { requestId: string }
    const asked = h.store.events({ taskId: 'bd-1' }).find((e) => e.type === 'git.request')
    expect(asked?.type === 'git.request' ? asked.requestId : null).toBe(body.requestId)
  })

  test('a declined request is told back and cannot be decided again', async () => {
    const asked = await request('bd-1', 'pr', h.store.token('bd-1'))
    const { requestId } = (await asked.json()) as { requestId: string }
    const decide = () =>
      postJson(`/api/repos/repo1/tasks/bd-1/git-requests/${requestId}/decision`, { approve: false })
    const first = await decide()
    expect(first.status).toBe(200)
    expect(((await first.json()) as { result: string }).result).toBe('the operator declined pr')
    expect((await decide()).status).toBe(409)
  })

  test('a missing token is a 401', async () => {
    const res = await createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET }).request(
      '/api/repos/repo1/tasks/bd-1/git-requests',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verb: 'commit' }),
      },
    )
    expect(res.status).toBe(401)
  })

  test('an unknown task is a 404', async () => {
    const res = await request('nope', 'commit', 'x')
    expect(res.status).toBe(404)
  })

  test('a clean worktree fails with the git error', async () => {
    const res = await request('bd-1', 'commit', h.store.token('bd-1'))
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toContain('nothing to commit')
  })
})
test('unknown routes answer with the shared error shape', async () => {
  h.ws = testWorkspaces(['repo1'])
  h.app = operatorApp({ workspaces: h.ws.workspaces })
  const res = await h.app.request('/api/nope')
  expect(res.status).toBe(404)
  expect((await res.json()) as { error: string }).toHaveProperty('error')
})

/**
 * The dashboard consumes these routes through hono/client, so the response
 * types have to come out of the h.app with no hand written API types. This
 * fails at typecheck, not at runtime, if the route chain stops inferring.
 */
test('hono/client infers the h.store projections', async () => {
  setupApp()
  claim('bd-1')
  const client = hc<AppType>('http://localhost', { fetch: h.app.request })

  const tasks = await client.api.repos[':repo'].tasks.$get({ param: { repo: 'repo1' }, query: {} })
  if (tasks.status !== 200) throw new Error('expected 200')
  const rows: ProjectedTask[] = await tasks.json()
  expect(rows[0]?.id).toBe('bd-1')

  const detail = await client.api.repos[':repo'].tasks[':id'].$get({
    param: { repo: 'repo1', id: 'bd-1' },
  })
  if (detail.status !== 200) throw new Error('expected 200')
  const body: { task: ProjectedTask; questions: ProjectedQuestion[] } = await detail.json()
  expect(body.task.title).toBe('work on bd-1')
})
describe('operator access', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1'])
    h.store = h.ws.store('repo1')
    claim('bd-1')
  })

  const stop = (target: AppType, headers: Record<string, string> = {}) =>
    target.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST', headers })

  test('a foreign Host is refused, even for reads', async () => {
    const app = createApp({ workspaces: h.ws.workspaces })
    const res = await app.request('http://evil.example/api/repos/repo1/tasks/bd-1')
    expect(res.status).toBe(403)
    const posted = await app.request('http://evil.example/api/repos/repo1/tasks/bd-1/stop', {
      method: 'POST',
    })
    expect(posted.status).toBe(403)
  })

  test('loopback names pass whatever the port', async () => {
    const app = createApp({ workspaces: h.ws.workspaces })
    for (const host of ['localhost:7777', '127.0.0.1:5173', '[::1]:7777']) {
      const res = await app.request(`http://${host}/api/repos/repo1/tasks/bd-1`)
      expect(res.status).toBe(200)
    }
  })

  test('the configured bind host passes, other names do not', async () => {
    const app = createApp({ workspaces: h.ws.workspaces, host: 'amagi.lan' })
    expect((await app.request('http://amagi.lan:7777/api/repos/repo1/tasks/bd-1')).status).toBe(200)
    expect((await app.request('http://amagi.lan.evil/api/repos/repo1/tasks/bd-1')).status).toBe(403)
  })

  test('a mutating request without the secret is a 401', async () => {
    const app = createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET })
    expect((await stop(app)).status).toBe(401)
    expect(h.store.task('bd-1')?.state).not.toBe('stopped')
  })

  test('an agent token alone does not open an operator route', async () => {
    const app = createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET })
    expect((await stop(app, { 'X-Amagi-Token': h.store.token('bd-1') })).status).toBe(401)
  })

  test('reading and running workflows require an operator session', async () => {
    const app = createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET })
    expect((await app.request('/api/workflows')).status).toBe(401)
    expect(
      (await app.request('/api/workflows', { headers: { 'X-Amagi-Token': h.store.token('bd-1') } }))
        .status,
    ).toBe(401)
    const run = '/api/workflows/example/run'
    expect((await app.request(run, { method: 'POST' })).status).toBe(401)
    expect(
      (
        await app.request(run, {
          method: 'POST',
          headers: { 'X-Amagi-Token': h.store.token('bd-1') },
        })
      ).status,
    ).toBe(401)
  })

  test('the secret header or the dashboard cookie passes the gate', async () => {
    const app = createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET })
    const byHeader = await stop(app, { 'X-Amagi-Secret': OPERATOR_SECRET })
    expect(byHeader.status).not.toBe(401)
    const byCookie = await stop(app, {
      cookie: `amagi_session=${OPERATOR_SECRET}`,
      origin: 'http://localhost',
    })
    expect(byCookie.status).not.toBe(401)
    expect((await stop(app, { 'X-Amagi-Secret': 'wrong' })).status).toBe(401)
  })

  test('login is single-use, expires, and never exposes the secret', async () => {
    const app = createApp({
      workspaces: h.ws.workspaces,
      secret: OPERATOR_SECRET,
      loginToken: 'login',
    })
    expect((await app.request('/api/session')).status).toBe(404)
    expect((await app.request('/api/auth-status')).status).toBe(200)
    expect(await (await app.request('/api/auth-status')).json()).toEqual({ authenticated: false })
    expect((await app.request('/api/login?token=wrong')).status).toBe(401)
    const res = await app.request('/api/login?token=login')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const cookie = res.headers.get('set-cookie') ?? ''
    expect(cookie).toContain(`amagi_session=${OPERATOR_SECRET}`)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(await (await app.request('/api/auth-status', { headers: { cookie } })).json()).toEqual({
      authenticated: true,
    })
    expect((await app.request('/api/login?token=login')).status).toBe(401)
    const expired = createApp({
      workspaces: h.ws.workspaces,
      loginToken: 'login',
      loginExpiresAt: Date.now() - 1,
    })
    expect((await expired.request('/api/login?token=login')).status).toBe(401)
  })

  test('the ask route refuses a mutating call with neither token nor secret', async () => {
    const app = createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/questions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'which?', options: [] }),
    })
    expect(res.status).toBe(401)
    expect(h.store.openQuestions('bd-1')).toHaveLength(0)
  })
})

describe('operator session origin', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1'])
    h.store = h.ws.store('repo1')
    claim('bd-1')
  })

  const app = () => createApp({ workspaces: h.ws.workspaces, secret: OPERATOR_SECRET })
  const stop = (headers: Record<string, string>) =>
    app().request('http://localhost:7777/api/repos/repo1/tasks/bd-1/stop', {
      method: 'POST',
      headers,
    })
  const cookie = `amagi_session=${OPERATOR_SECRET}`

  test.each([
    [
      'a cookie from a same-site page on another port is refused',
      { cookie, origin: 'http://localhost:8080' },
      401,
    ],
    [
      'a cookie from a sibling hostname is refused',
      { cookie, origin: 'http://evil.localhost:7777' },
      401,
    ],
    ['a cookie without an Origin is refused', { cookie }, 401],
    [
      'a cookie from the dashboard own origin passes',
      { cookie, origin: 'http://localhost:7777' },
      200,
    ],
  ] as const)('%s', async (_name, headers, expected) => {
    const res = await stop(headers)
    if (expected === 200) expect(res.status).not.toBe(401)
    else expect(res.status).toBe(401)
  })

  test('the header path needs no Origin, as the CLI and TUI send none', async () => {
    const res = await stop({ 'X-Amagi-Secret': OPERATOR_SECRET, origin: 'http://localhost:8080' })
    expect(res.status).not.toBe(401)
  })
})
