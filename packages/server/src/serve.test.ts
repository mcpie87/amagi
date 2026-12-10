import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ProjectedTask, RunServiceApi } from '@amagi/core'
import { makePrDriver, saveRegistry } from '@amagi/core'
import { portInUse, serve } from './serve.ts'
import { type TestWorkspaces, testWorkspaces } from './test-util.ts'

let ws: TestWorkspaces
let server: ReturnType<typeof serve> | null = null

/** Registers a repo named `broken` whose config fails schema validation. */
function addBrokenRepo(): void {
  const repos = ws.workspaces.list()
  const dir = dirname(repos[0]?.path ?? '')
  mkdirSync(join(dir, 'broken', '.amagi'), { recursive: true })
  writeFileSync(join(dir, 'broken', '.amagi', 'config.toml'), '[repo]\nbaseBranch = 123\n')
  saveRegistry(
    [
      ...repos,
      {
        key: 'broken',
        name: 'broken',
        path: join(dir, 'broken'),
        workers: true,
        watchers: false,
        gitIdentity: null,
      },
    ],
    join(dir, 'registry.json'),
  )
}

afterEach(async () => {
  await server?.stop(true)
  server = null
  ws.cleanup()
})

test('serves the API over a real socket', async () => {
  ws = testWorkspaces(['repo1'])
  ws.store('repo1').append('bd-1', {
    type: 'task.claimed',
    title: 'boot the server',
    tracker: 'beads',
  })

  server = serve({ workspaces: ws.workspaces, host: '127.0.0.1', port: 0 })
  const res = await fetch(`http://127.0.0.1:${server.port}/api/repos/repo1/tasks`)

  expect(res.status).toBe(200)
  expect(((await res.json()) as ProjectedTask[])[0]?.id).toBe('bd-1')
})

test('serves dashboard assets with SPA fallback', async () => {
  ws = testWorkspaces(['repo1'])
  const dir = `${import.meta.dir}/../../dashboard/dist`
  server = serve({ workspaces: ws.workspaces, host: '127.0.0.1', port: 0, staticDir: dir })

  const index = await fetch(`http://127.0.0.1:${server.port}/`)
  expect(index.status).toBe(200)

  const deep = await fetch(`http://127.0.0.1:${server.port}/tasks/am-1`)
  expect(deep.status).toBe(200)

  const api = await fetch(`http://127.0.0.1:${server.port}/api/health`)
  expect(api.status).toBe(200)
})

test('refuses a foreign Host on the socket, static assets included', async () => {
  ws = testWorkspaces(['repo1'])
  const dir = `${import.meta.dir}/../../dashboard/dist`
  server = serve({ workspaces: ws.workspaces, host: '127.0.0.1', port: 0, staticDir: dir })

  const base = `http://127.0.0.1:${server.port}`
  const evil = { host: 'evil.example' }
  expect((await fetch(`${base}/`, { headers: evil })).status).toBe(403)
  expect((await fetch(`${base}/api/health`, { headers: evil })).status).toBe(403)
  expect((await fetch(`${base}/api/health`)).status).toBe(200)
})

test('portInUse tracks whether the port is bound', async () => {
  ws = testWorkspaces(['repo1'])
  const bound = serve({ workspaces: ws.workspaces, host: '127.0.0.1', port: 0 })
  const port = bound.port ?? 0
  expect(port).toBeGreaterThan(0)
  expect(portInUse('127.0.0.1', port)).toBe(true)

  await bound.stop(true)
  expect(portInUse('127.0.0.1', port)).toBe(false)
})

test('runner supervisor skips and reports a repo whose config cannot load', () => {
  ws = testWorkspaces(['healthy'])
  ws.workspaces.updateParticipation('healthy', { workers: true, watchers: false })
  addBrokenRepo()
  const created: string[] = []
  const alerts: string[] = []

  server = serve({
    workspaces: ws.workspaces,
    host: '127.0.0.1',
    port: 0,
    runnerFactory: (workspace) => {
      created.push(workspace.key)
      return {} as RunServiceApi
    },
    onRunnerUnavailable: (repo, detail) => alerts.push(`${repo}: ${detail}`),
  })

  expect(created).toEqual(['healthy'])
  expect(alerts).toEqual([expect.stringContaining('broken: ')])
})

test('merged PRs close tasks even when optional watchers are disabled', async () => {
  ws = testWorkspaces(['repo1'], {
    forgeFor: () => ({ ...makePrDriver('github', 'origin'), getPr: async () => 'merged' }),
  })
  ws.workspaces.updateParticipation('repo1', { workers: false, watchers: false })
  const workspace = ws.workspaces.get('repo1')
  if (workspace === null) throw new Error('test workspace missing')
  const closed: string[] = []
  workspace.tracker.close = async (id) => {
    closed.push(id)
  }
  const store = ws.store('repo1')
  store.append('bd-1', { type: 'task.claimed', title: 'completed workflow', tracker: 'beads' })
  store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
  store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'checks' })
  store.append('bd-1', { type: 'task.state', from: 'checks', to: 'committed' })
  store.append('bd-1', { type: 'pr.created', url: 'https://github.com/x/y/pull/42', number: 42 })
  store.append('bd-1', { type: 'task.state', from: 'committed', to: 'pr_open' })

  const { promise, resolve } = Promise.withResolvers<void>()
  const unsubscribe = store.subscribe((event) => {
    if (event.type === 'task.state' && event.to === 'done') resolve()
  })
  server = serve({
    workspaces: ws.workspaces,
    host: '127.0.0.1',
    port: 0,
    prPollIntervalMs: 10,
  })
  await promise
  unsubscribe()
  expect(closed).toEqual(['bd-1'])
})

test('reports an unavailable runner once per distinct reason, not on every retry', async () => {
  ws = testWorkspaces(['repo1'])
  const alerts: [string, string][] = []
  let reason = 'checks missing'
  server = serve({
    workspaces: ws.workspaces,
    host: '127.0.0.1',
    port: 0,
    runnerFactory: () => {
      throw new Error(reason)
    },
    onRunnerUnavailable: (repo, detail) => alerts.push([repo, detail]),
  })
  await Bun.sleep(2200)
  expect(alerts).toEqual([['repo1', 'checks missing']])
  reason = 'forge unreachable'
  await Bun.sleep(1100)
  expect(alerts).toEqual([
    ['repo1', 'checks missing'],
    ['repo1', 'forge unreachable'],
  ])
})

test('startup releases tasks a previous server left mid-run for a manual restart', async () => {
  ws = testWorkspaces(['repo1'])
  ws.workspaces.updateParticipation('repo1', { workers: true, watchers: false })
  const workspace = ws.workspaces.get('repo1')
  if (workspace === null) throw new Error('test workspace missing')
  const released: string[] = []
  workspace.tracker.release = async (id) => {
    released.push(id)
  }
  const store = ws.store('repo1')
  store.append('bd-1', { type: 'task.claimed', title: 'orphaned run', tracker: 'beads' })
  store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
  store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })

  server = serve({
    workspaces: ws.workspaces,
    host: '127.0.0.1',
    port: 0,
    runnerFactory: () => ({}) as RunServiceApi,
  })
  await Bun.sleep(20)

  expect(released).toEqual(['bd-1'])
  expect(store.task('bd-1')?.state).not.toBe('implementing')
})
