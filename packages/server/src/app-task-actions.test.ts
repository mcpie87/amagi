import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { BeadsIssue, ProjectedTask } from '@amagi/core'
import {
  claim,
  FakeIssueTracker,
  FakeMergePrDriver,
  h,
  issueApp,
  operatorApp,
  postJson,
  setupApp,
  stubRunner,
  walk,
} from './app-test-fixture.ts'
import { FakeTracker, testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('POST /api/repos/:repo/tasks/:id/filed-as-error', () => {
  const parkedError = (id: string, reason: string) => {
    claim(id)
    walk(id, 'worktree_ready', 'implementing')
    h.store.append(id, { type: 'task.state', from: 'implementing', to: 'needs_human', reason })
  }
  const file = (id: string) => postJson(`/api/repos/repo1/tasks/${id}/filed-as-error`)

  test('files the error as a human task, blocks the original on it and releases it', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', title: 'work on bd-1' })
    h.app = issueApp(tracker)
    parkedError('bd-1', 'agent failed: model quota exhausted')

    const res = await file('bd-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask; errorTask: BeadsIssue }

    expect(tracker.created).toHaveLength(1)
    expect(tracker.created[0]).toMatchObject({
      title: 'Error: work on bd-1',
      labels: ['human'],
    })
    expect(tracker.created[0]?.description).toContain('agent failed: model quota exhausted')
    expect(tracker.updated).toHaveLength(1)
    expect(tracker.updated[0]?.input).toEqual({
      dependencies: { add: [body.errorTask.id], remove: [] },
    })
    expect(tracker.released).toEqual(['bd-1'])
    expect(body.errorTask.labels).toEqual(['human'])
    const event = h.store.events({ taskId: 'bd-1' }).find((e) => e.type === 'retry.filed_as_error')
    expect(event).toMatchObject({
      type: 'retry.filed_as_error',
      errorTaskId: body.errorTask.id,
      reason: 'agent failed: model quota exhausted',
    })
  })

  test('404s on an unknown task', async () => {
    h.app = issueApp(new FakeIssueTracker())
    expect((await file('nope')).status).toBe(404)
  })

  test('409s when the task is not parked for human attention', async () => {
    h.app = issueApp(new FakeIssueTracker())
    claim('bd-1')
    const res = await file('bd-1')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain(
      'not waiting for human attention',
    )
  })

  test('409s when the task has no recorded error to carry', async () => {
    h.app = issueApp(new FakeIssueTracker())
    parkedError('bd-1', '  ')
    const res = await file('bd-1')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain('no recorded error')
  })

  test('501s on a tracker without create or dependency support', async () => {
    h.app = issueApp(new FakeTracker())
    parkedError('bd-1', 'agent failed')
    const res = await file('bd-1')
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('does not support')
  })

  test('filing the same failure twice creates one error bead and reuses it', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', title: 'work on bd-1' })
    h.app = issueApp(tracker)
    parkedError('bd-1', 'agent failed: model quota exhausted')

    const firstBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }
    const secondBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }

    expect(tracker.created).toHaveLength(1)
    expect(secondBody.errorTask.id).toBe(firstBody.errorTask.id)
  })

  test('a recurring failure after the prior error task was closed files a new bead', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', title: 'work on bd-1' })
    h.app = issueApp(tracker)
    parkedError('bd-1', 'agent failed: model quota exhausted')

    const firstBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }
    const prior = tracker.issues.get(firstBody.errorTask.id)
    if (prior !== undefined)
      tracker.issues.set(firstBody.errorTask.id, { ...prior, status: 'closed' })
    const secondBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }

    expect(tracker.created).toHaveLength(2)
    expect(secondBody.errorTask.id).not.toBe(firstBody.errorTask.id)
  })
})
describe('POST /api/repos/:repo/tasks/:id/retry', () => {
  let tracker: FakeTracker

  beforeEach(() => {
    tracker = new FakeTracker()
    setupApp(tracker)
  })

  const deferred = (id: string) => {
    claim(id)
    walk(id, 'worktree_ready', 'implementing')
    h.store.append(id, {
      type: 'retry.scheduled',
      attempt: 1,
      delayMs: 60_000,
      reason: 'transient harness failure',
      detail: 'rate limit exceeded',
    })
    h.store.append(id, { type: 'task.state', from: 'implementing', to: 'retrying' })
  }

  test('wakes a deferred retry on the runner and reports the task id', async () => {
    const retried: string[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        status: { running: ['bd-1'] },
        retryNow: async (id) => {
          retried.push(id)
          return { ok: true, taskId: id }
        },
      }),
    })
    deferred('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/retry', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ taskId: 'bd-1' })
    expect(retried).toEqual(['bd-1'])
  })

  test('409s when the task is not deferring a retry', async () => {
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/retry', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('404s on an unknown task', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks/nope/retry', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('is 501 without a runner service', async () => {
    deferred('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/retry', { method: 'POST' })
    expect(res.status).toBe(501)
  })
})
describe('POST /api/repos/:repo/tasks/:id/redo-pr', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1'], { forgeFor: () => new FakeMergePrDriver() })
    h.store = h.ws.store('repo1')
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('409s when the task has no open pull request', async () => {
    claim('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/redo-pr', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('409s on an open pull request whose worktree is gone', async () => {
    claim('bd-1')
    h.store.append('bd-1', { type: 'worktree.created', path: '/nonexistent/wt', branch: 'amagi/x' })
    h.store.append('bd-1', { type: 'pr.created', url: 'https://example.com/pull/7', number: 7 })
    for (const to of ['worktree_ready', 'checks', 'committed', 'pr_open'] as const) {
      h.store.append('bd-1', { type: 'task.state', from: null, to })
    }
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/redo-pr', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain('no worktree')
  })
})
describe('POST /api/repos/:repo/tasks/:id/recheck', () => {
  let tracker: FakeTracker
  let forge: FakeMergePrDriver

  beforeEach(() => {
    tracker = new FakeTracker()
    forge = new FakeMergePrDriver()
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => tracker, forgeFor: () => forge })
    h.store = h.ws.store('repo1')
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  const parked = (id: string, state: 'pr_open' | 'pr_flagged' = 'pr_open') => {
    claim(id)
    h.store.append(id, {
      type: 'pr.created',
      url: 'https://example.com/demo/pull/7',
      number: 7,
    })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      h.store.append(id, { type: 'task.state', from: null, to })
    }
    if (state === 'pr_flagged') {
      h.store.append(id, { type: 'task.state', from: 'pr_open', to: 'pr_flagged' })
    }
  }

  test('settles a merged pr as done and closes the tracker issue', async () => {
    parked('bd-1')
    forge.getPr = async () => 'merged'
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('done')
    expect(tracker.closed.map((c) => c.id)).toEqual(['bd-1'])
  })

  test('parks a closed, unmerged PR without closing the tracker issue', async () => {
    parked('bd-1')
    forge.getPr = async () => 'closed'
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      task: { state: 'needs_human', prUrl: null, prNumber: null, prMergeStatus: null },
    })
    expect(tracker.released).toEqual(['bd-1'])
    expect(tracker.closed).toEqual([])
    expect(tracker.statuses).toEqual([])
  })

  test('an open pr keeps the task parked and records merge status', async () => {
    parked('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('pr_open')
    expect(h.store.task('bd-1')?.prMergeStatus).toBe('mergeable')
  })

  test('rechecks a flagged task too', async () => {
    parked('bd-1', 'pr_flagged')
    forge.getPr = async () => 'merged'
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('done')
  })

  test('409s when the task is not parked on a pull request', async () => {
    claim('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('404s on an unknown task', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks/nope/recheck', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('501s when the repo has no forge driver', async () => {
    const noForge = testWorkspaces(['repo1'], { trackerFor: () => tracker, forgeFor: () => null })
    const noForgeApp = operatorApp({ workspaces: noForge.workspaces })
    const noForgeStore = noForge.store('repo1')
    noForgeStore.append('bd-1', { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
    noForgeStore.append('bd-1', {
      type: 'pr.created',
      url: 'https://example.com/demo/pull/7',
      number: 7,
    })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      noForgeStore.append('bd-1', { type: 'task.state', from: null, to })
    }
    const res = await noForgeApp.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(501)
    noForge.cleanup()
  })
})
