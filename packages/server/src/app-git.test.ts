import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PrInfo, ProjectedTask } from '@amagi/core'
import { claim, FakeMergePrDriver, h, operatorApp, setupApp } from './app-test-fixture.ts'
import { testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('GET /api/repos/:repo/git', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1'])
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('workspace missing')
    mkdirSync(workspace.root, { recursive: true })
    const git = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: workspace.root })
      if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    }
    git(['init', '-q'])
    git(['config', 'user.name', 'Test'])
    git(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(workspace.root, 'note.txt'), 'first version\n')
    git(['add', 'note.txt'])
    git(['commit', '-q', '-m', 'first change', '-m', 'First body'])
    writeFileSync(join(workspace.root, 'note.txt'), 'second version\n')
    git(['commit', '-qam', 'second change'])
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('lists repo commits and returns commit details with a first-parent file diff', async () => {
    const log = await h.app.request('/api/repos/repo1/git/log')
    expect(log.status).toBe(200)
    const { commits } = (await log.json()) as {
      commits: { hash: string; title: string; timestamp: number }[]
    }
    expect(commits.map((commit) => commit.title)).toEqual(['second change', 'first change'])

    const detail = await h.app.request(`/api/repos/repo1/git/commits/${commits[0]?.hash}`)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      hash: commits[0]?.hash,
      title: 'second change',
      message: '',
      patch: expect.stringContaining('+second version'),
    })

    const root = await h.app.request(`/api/repos/repo1/git/commits/${commits[1]?.hash}`)
    expect(root.status).toBe(200)
    expect(await root.json()).toMatchObject({
      hash: commits[1]?.hash,
      title: 'first change',
      message: 'First body',
      patch: expect.stringContaining('note.txt'),
    })
  })

  test('rejects malformed commit references', async () => {
    const response = await h.app.request('/api/repos/repo1/git/commits/not-a-hash')
    expect(response.status).toBe(400)
  })
})
describe('GET /api/repos/:repo/tasks', () => {
  beforeEach(() => {
    setupApp()
  })

  test('returns the h.store projection newest first', async () => {
    claim('bd-1')
    claim('bd-2')
    const res = await h.app.request('/api/repos/repo1/tasks')
    expect(res.status).toBe(200)
    const body = (await res.json()) as ProjectedTask[]
    expect(body.map((t) => t.id)).toEqual(['bd-2', 'bd-1'])
    expect(body[0]?.state).toBe('claimed')
  })

  test('filters by repeated and comma separated state', async () => {
    claim('bd-1')
    claim('bd-2')
    h.store.append('bd-2', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })

    const repeated = await h.app.request(
      '/api/repos/repo1/tasks?state=claimed&state=worktree_ready',
    )
    expect(((await repeated.json()) as ProjectedTask[]).map((t) => t.id).sort()).toEqual([
      'bd-1',
      'bd-2',
    ])

    const csv = await h.app.request('/api/repos/repo1/tasks?state=worktree_ready')
    expect(((await csv.json()) as ProjectedTask[]).map((t) => t.id)).toEqual(['bd-2'])
  })

  test('rejects an unknown state with a 400 and a readable error', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks?state=nonsense')
    expect(res.status).toBe(400)
    expect((await res.json()) as { error: string }).toHaveProperty('error')
  })

  test('rejects a limit outside the allowed range', async () => {
    expect((await h.app.request('/api/repos/repo1/tasks?limit=0')).status).toBe(400)
    expect((await h.app.request('/api/repos/repo1/tasks?limit=abc')).status).toBe(400)
  })

  test('404s for an unknown repo', async () => {
    expect((await h.app.request('/api/repos/nope/tasks')).status).toBe(404)
  })
})
describe('GET /api/repos/:repo/mergeable-prs', () => {
  let forge: FakeMergePrDriver
  beforeEach(() => {
    forge = new FakeMergePrDriver()
    h.ws = testWorkspaces(['repo1'], { forgeFor: () => forge })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('returns only the PRs the forge reports as mergeable', async () => {
    forge.open = [
      {
        number: 1,
        title: 'Ready',
        body: '',
        url: 'https://github.com/owner/repo/pull/1',
        headRefName: 'amagi/am-1',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 2,
        title: 'Conflicted',
        body: '',
        url: 'https://github.com/owner/repo/pull/2',
        headRefName: 'amagi/am-2',
        baseRefName: 'main',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 3,
        title: 'Unknown',
        body: '',
        url: 'https://github.com/owner/repo/pull/3',
        headRefName: 'amagi/am-3',
        baseRefName: 'main',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 4,
        title: 'Clean via status',
        body: '',
        url: 'https://github.com/owner/repo/pull/4',
        headRefName: 'amagi/am-4',
        baseRefName: 'main',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
    ]
    const res = await h.app.request('/api/repos/repo1/mergeable-prs')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { prs: PrInfo[] }
    expect(body.prs.map((p) => p.number)).toEqual([1, 4])
  })

  test.each([false, true])(
    'includes attached GitLab PRs when selected forge fails: %s',
    async (failSelected) => {
      const workspace = h.ws.workspaces.get('repo1')
      if (workspace === null) throw new Error('workspace missing')
      const gitlab = new FakeMergePrDriver()
      const ready: PrInfo = {
        number: 7,
        title: 'Ready',
        body: '',
        url: 'https://github.com/owner/repo/pull/7',
        headRefName: 'amagi/am-1-ready',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      }
      forge.open = [ready]
      const url = 'https://gitlab.com/owner/repo/-/merge_requests/7'
      gitlab.open = [{ ...ready, url }]
      workspace.prForge = (prUrl) =>
        prUrl === null
          ? { key: '', config: workspace.config, driver: forge }
          : { key: 'gitlab:gitlab', config: workspace.config, driver: gitlab }
      for (const id of ['am-1', 'am-2']) {
        workspace.store.append(id, { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
        for (const to of [
          'worktree_ready',
          'implementing',
          'checks',
          'committed',
          'pr_open',
          'pr_merge_conflict',
        ] as const) {
          workspace.store.append(id, { type: 'task.state', from: null, to })
        }
        workspace.store.append(id, { type: 'pr.created', url, number: 7 })
      }
      if (failSelected)
        forge.listOpenPrs = async () => {
          throw new Error('selected forge unavailable')
        }
      const res = await h.app.request('/api/repos/repo1/mergeable-prs')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { prs: PrInfo[] }
      expect(body.prs.map((p) => p.url)).toEqual(failSelected ? [url] : [ready.url, url])
    },
  )

  test('404s for an unknown repo', async () => {
    expect((await h.app.request('/api/repos/nope/mergeable-prs')).status).toBe(404)
  })

  test('501s when the repo has no forge driver', async () => {
    const noForge = testWorkspaces(['repo1'], { forgeFor: () => null })
    const noForgeApp = operatorApp({ workspaces: noForge.workspaces })
    const res = await noForgeApp.request('/api/repos/repo1/mergeable-prs')
    expect(res.status).toBe(501)
    noForge.cleanup()
  })
})
describe('GET /api/repos/:repo/open-prs', () => {
  test('returns every open PR from the forge', async () => {
    const forge = new FakeMergePrDriver()
    forge.open = [
      {
        number: 1,
        title: 'Mergeable',
        body: '',
        url: 'https://github.com/owner/repo/pull/1',
        headRefName: 'feature/one',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 2,
        title: 'Conflicted',
        body: '',
        url: 'https://github.com/owner/repo/pull/2',
        headRefName: 'feature/two',
        baseRefName: 'main',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
    ]
    h.ws = testWorkspaces(['repo1'], { forgeFor: () => forge })
    h.app = operatorApp({ workspaces: h.ws.workspaces })

    const res = await h.app.request('/api/repos/repo1/open-prs')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { prs: PrInfo[] }
    expect(body.prs.map((pr) => pr.number)).toEqual([1, 2])
  })
})
