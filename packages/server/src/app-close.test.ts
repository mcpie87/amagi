import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import type { PrDriver, PrInfo, ProjectedTask, PrState, PullRequest } from '@amagi/core'
import { prForgeRouter } from '@amagi/core'
import { claim, h, operatorApp, postJson, setupApp, stubRunner, walk } from './app-test-fixture.ts'
import { FakeTracker } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('POST /api/tasks/:id/stop', () => {
  beforeEach(() => {
    setupApp()
  })

  const running = (id: string) => {
    claim(id)
    walk(id, 'worktree_ready', 'implementing')
  }

  test('parks a running task in cancelled', async () => {
    running('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('cancelled')
    expect(h.store.task('bd-1')?.state).toBe('cancelled')
  })

  test('404s on an unknown task', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks/nope/stop', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('409s on an already terminal task', async () => {
    running('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'cancelled' })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST' })
    expect(res.status).toBe(409)
  })
})
describe('POST /api/repos/:repo/tasks/:id/close', () => {
  let tracker: FakeTracker

  beforeEach(() => {
    tracker = new FakeTracker()
    setupApp(tracker)
  })

  const parked = (id: string, state: 'needs_human' | 'no_pr') => {
    claim(id)
    walk(id, 'worktree_ready', 'implementing')
    h.store.append(id, { type: 'task.state', from: 'implementing', to: state, reason: 'parked' })
  }
  const close = (id: string, reason: string) =>
    postJson(`/api/repos/repo1/tasks/${id}/close`, { reason })

  test.each(['no_pr', 'needs_human'] as const)(
    'abandons a %s task recording the reason',
    async (state) => {
      parked('bd-1', state)
      const res = await close('bd-1', 'not needed')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task.state).toBe('abandoned')
      expect(body.task.statusReason).toBe('not needed')
      expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'not needed' }])
    },
  )

  test.each(['no_pr', 'needs_human'] as const)(
    'marks a %s task done with the reason and closes it on the tracker',
    async (state) => {
      parked('bd-1', state)
      const res = await postJson(`/api/repos/repo1/tasks/bd-1/close`, {
        reason: 'already implemented elsewhere',
        to: 'done',
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task.state).toBe('done')
      expect(body.task.statusReason).toBe('already implemented elsewhere')
      expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'already implemented elsewhere' }])
    },
  )

  test('rejects marking an in-flight task done', async () => {
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await postJson('/api/repos/repo1/tasks/bd-1/close', { reason: 'nope', to: 'done' })
    expect(res.status).toBe(409)
    expect(tracker.closed).toHaveLength(0)
  })

  test('instantly closes an in-flight task, stopping the worker and deleting the worktree', async () => {
    const stopped: string[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        status: { running: ['bd-1'], startedAt: { 'bd-1': 1720000000000 } },
        stop: async (id) => {
          stopped.push(id)
          // Mirror the real stop: a live run parks in cancelled before close.
          h.store.append(id, { type: 'task.state', from: 'implementing', to: 'cancelled' })
          return { ok: true, taskId: id }
        },
      }),
    })
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    h.store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    h.store.append('bd-1', {
      type: 'worktree.created',
      path: '/tmp/wt/bd-1',
      branch: 'amagi/bd-1-x',
    })
    // The fake workspace root does not exist; give git a valid cwd to run in.
    const root = h.ws.workspaces.get('repo1')?.root
    if (root) mkdirSync(root, { recursive: true })

    const res = await close('bd-1', 'kill it')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(stopped).toEqual(['bd-1'])
    expect(body.task.state).toBe('abandoned')
    // The recorded worktree is dropped from the projection.
    expect(body.task.worktree).toBeNull()
    expect(body.task.branch).toBeNull()
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'kill it' }])
  })

  test('closing an in-flight task does not require the runner service', async () => {
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await close('bd-1', 'kill it')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('abandoned')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'kill it' }])
  })

  test('abandons a deferred retry, stopping the backoff and retiring the task', async () => {
    const stopped: string[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        status: { running: ['bd-1'] },
        stop: async (id) => {
          stopped.push(id)
          // Mirror the real stop: a sleeping backoff parks in cancelled.
          h.store.append(id, { type: 'task.state', from: 'retrying', to: 'cancelled' })
          return { ok: true, taskId: id }
        },
      }),
    })
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    h.store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    h.store.append('bd-1', {
      type: 'retry.scheduled',
      attempt: 1,
      delayMs: 60_000,
      reason: 'transient harness failure',
      detail: 'rate limit exceeded',
    })
    h.store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'retrying' })

    const res = await close('bd-1', 'give up on it')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(stopped).toEqual(['bd-1'])
    expect(body.task.state).toBe('abandoned')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'give up on it' }])
  })

  test('404s on an unknown task', async () => {
    const res = await close('nope', 'x')
    expect(res.status).toBe(404)
  })

  test('409s when the task is already settled', async () => {
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'done' })
    const res = await close('bd-1', 'no longer wanted')
    expect(res.status).toBe(409)

    h.store.append('bd-2', {
      type: 'task.claimed',
      title: 'withdrawn',
      tracker: 'beads',
    })
    h.store.append('bd-2', { type: 'task.state', from: null, to: 'abandoned' })
    expect((await close('bd-2', 'already gone')).status).toBe(409)
  })

  test('rejects a missing or blank reason', async () => {
    parked('bd-1', 'needs_human')
    const missing = await postJson('/api/repos/repo1/tasks/bd-1/close', {})
    expect(missing.status).toBe(400)
    expect(tracker.closed).toHaveLength(0)

    const blank = await close('bd-1', '   ')
    expect(blank.status).toBe(400)
    expect(tracker.closed).toHaveLength(0)
  })

  test('a tracker failure still records the abandonment', async () => {
    tracker.close = async () => {
      throw new Error('bd down')
    }
    parked('bd-1', 'no_pr')
    const res = await close('bd-1', 'wont run')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('abandoned')
    expect(body.task.statusReason).toBe('wont run')
  })

  class FakeForge implements PrDriver {
    readonly closed: { number: number; reason: string }[] = []
    readonly deleted: string[] = []
    closeError: Error | null = null
    async createPr(): Promise<PullRequest> {
      throw new Error('unused')
    }
    async getPr(): Promise<PrState> {
      return 'open'
    }
    async getPrLabels(): Promise<string[]> {
      return []
    }
    async getMergeStatus() {
      return 'mergeable' as const
    }
    async listOpenPrs(): Promise<PrInfo[]> {
      return []
    }
    async postComment(): Promise<void> {}
    async closePr(_cwd: string, number: number, reason: string): Promise<void> {
      if (this.closeError !== null) throw this.closeError
      this.closed.push({ number, reason })
    }
    async deleteBranch(_cwd: string, _remote: string, branch: string): Promise<void> {
      this.deleted.push(branch)
    }
  }

  const withForge = (forge: FakeForge) => {
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('workspace missing')
    workspace.forge = forge
    workspace.prForge = prForgeRouter(workspace.root, workspace.config, forge)
  }

  const flagged = (id: string, number: number) => {
    claim(id)
    h.store.append(id, {
      type: 'worktree.created',
      path: `/nonexistent/${id}`,
      branch: `amagi/${id}`,
    })
    h.store.append(id, { type: 'pr.created', url: `https://github.com/x/y/pull/${number}`, number })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      h.store.append(id, { type: 'task.state', from: null, to })
    }
    h.store.append(id, {
      type: 'task.state',
      from: 'pr_open',
      to: 'pr_flagged',
      reason: 'this PR is pointless',
    })
  }

  test('closing a pr_flagged task closes its pull request on the forge', async () => {
    const forge = new FakeForge()
    withForge(forge)
    flagged('bd-1', 7)
    const res = await close('bd-1', 'agree, nothing to merge')
    expect(res.status).toBe(200)
    expect(forge.closed).toEqual([{ number: 7, reason: 'agree, nothing to merge' }])
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('abandoned')
    expect(body.task.statusReason).toBe('agree, nothing to merge')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'agree, nothing to merge' }])
    expect(forge.deleted).toEqual(['amagi/bd-1'])
  })

  test('closing a pr_open task does not touch the pull request', async () => {
    const forge = new FakeForge()
    withForge(forge)
    claim('bd-1')
    h.store.append('bd-1', { type: 'pr.created', url: 'https://github.com/x/y/pull/7', number: 7 })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      h.store.append('bd-1', { type: 'task.state', from: null, to })
    }

    const res = await close('bd-1', 'abandoning anyway')
    expect(res.status).toBe(200)
    expect(forge.closed).toEqual([])
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('abandoned')
  })

  test('refuses to close a pr_flagged task without a forge driver', async () => {
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('workspace missing')
    workspace.forge = null
    workspace.prForge = null
    flagged('bd-1', 7)
    const res = await close('bd-1', 'close it')
    expect(res.status).toBe(501)
    expect(tracker.closed).toHaveLength(0)
    expect(h.store.task('bd-1')?.state).toBe('pr_flagged')
  })

  test('a forge failure leaves the flagged task parked so the operator can retry', async () => {
    const forge = new FakeForge()
    forge.closeError = new Error('forge down')
    withForge(forge)
    flagged('bd-1', 7)
    const res = await close('bd-1', 'close it')
    expect(res.status).toBe(502)
    expect(h.store.task('bd-1')?.state).toBe('pr_flagged')
    expect(tracker.closed).toHaveLength(0)
  })
})
