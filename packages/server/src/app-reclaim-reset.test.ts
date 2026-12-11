import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectedTask } from '@amagi/core'
import { execOk, exec as runCommand } from '@amagi/core/exec'
import { WorktreePool } from '@amagi/core/worktree-pool'
import { claim, h, operatorApp, setupApp, stubRunner, walk } from './app-test-fixture.ts'
import { FakeTracker } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('POST /api/repos/:repo/tasks/:id/reclaim', () => {
  let tracker: FakeTracker

  beforeEach(() => {
    tracker = new FakeTracker()
    setupApp(tracker)
  })

  const stuckTask = (id: string) => {
    claim(id)
    h.store.append(id, {
      type: 'worktree.created',
      path: `/tmp/wt/${id}`,
      branch: `amagi/${id}-x`,
    })
    walk(id, 'worktree_ready', 'implementing')
  }

  test('returns a stuck task with a recorded worktree to the queue and releases it', async () => {
    stuckTask('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('queued')
    expect(body.task.worktree).toBe('/tmp/wt/bd-1')
    expect(body.task.branch).toBe('amagi/bd-1-x')
    expect(tracker.released).toEqual(['bd-1'])
  })

  test('stops a live run before returning the task to the queue', async () => {
    stuckTask('bd-1')
    const stopped: string[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        status: { busySeats: 1, running: ['bd-1'] },
        stop: async (id) => {
          stopped.push(id)
          return { ok: true, taskId: id }
        },
      }),
    })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(stopped).toEqual(['bd-1'])
  })

  test('reclaims even when releasing the tracker claim fails', async () => {
    tracker.releaseError = new Error('bd down')
    stuckTask('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    expect((await res.json()) as { task: ProjectedTask }).toMatchObject({
      task: { state: 'queued' },
    })
  })

  test('404s on an unknown task', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks/nope/reclaim', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('restarts a task with no recorded worktree, letting the runner start fresh', async () => {
    const tracker = new FakeTracker()
    setupApp(tracker)
    claim('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('queued')
    expect(body.task.worktree).toBeNull()
    expect(tracker.released).toEqual(['bd-1'])
  })

  test('409s when the task reached a terminal state that cannot be retried', async () => {
    stuckTask('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'done' })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test.each(['needs_human', 'no_pr', 'cancelled'] as const)(
    'retries a %s task so its preserved worktree can be resumed',
    async (state) => {
      const tracker = new FakeTracker()
      setupApp(tracker)
      stuckTask('bd-1')
      h.store.append('bd-1', { type: 'task.state', from: 'implementing', to: state })
      const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task.state).toBe('queued')
      expect(body.task.worktree).toBe('/tmp/wt/bd-1')
      expect(tracker.released).toEqual(['bd-1'])
    },
  )
})
describe('POST /api/repos/:repo/tasks/:id/reset', () => {
  let tracker: FakeTracker

  beforeEach(() => {
    tracker = new FakeTracker()
    setupApp(tracker)
    // git runs in the repo root to drop the branch, so it has to exist.
    mkdirSync(h.ws.workspaces.get('repo1')?.root ?? '', { recursive: true })
  })

  const parked = (id: string, to: 'cancelled' | 'needs_human' | 'no_pr' | 'pr_open') => {
    claim(id)
    h.store.append(id, { type: 'worktree.created', path: `/tmp/wt/${id}`, branch: `amagi/${id}-x` })
    walk(id, 'worktree_ready', 'implementing')
    h.store.append(id, {
      type: 'agent.exited',
      role: 'implement',
      exitCode: 0,
      sessionId: 'sess-1',
    })
    if (to === 'pr_open') {
      h.store.append(id, { type: 'task.state', from: 'implementing', to: 'checks' })
      h.store.append(id, { type: 'task.state', from: 'checks', to: 'committed' })
      h.store.append(id, { type: 'task.state', from: 'committed', to: 'pr_open' })
    } else {
      h.store.append(id, { type: 'task.state', from: 'implementing', to })
    }
  }

  test.each(['cancelled', 'needs_human', 'no_pr'] as const)(
    'starts a %s task over as a fresh attempt with no worktree or session',
    async (state) => {
      parked('bd-1', state)
      const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task).toMatchObject({
        state: 'claimed',
        attempt: 2,
        worktree: null,
        branch: null,
        sessionId: null,
      })
      expect(tracker.released).toEqual(['bd-1'])
      expect(
        h.store.events({ taskId: 'bd-1', limit: 100 }).some((e) => e.type === 'task.reset'),
      ).toBe(true)
    },
  )

  test('reset removes an unrecorded pooled reservation after setup fails', async () => {
    const workspace = h.ws.workspaces.get('repo1')
    if (!workspace) throw new Error('missing workspace')
    workspace.config.repo.worktreeRoot = join(workspace.root, 'trees')
    await execOk(runCommand, ['git', 'init', '-q', '-b', 'main'], { cwd: workspace.root })
    await execOk(runCommand, ['git', 'config', 'user.name', 'Test'], { cwd: workspace.root })
    await execOk(runCommand, ['git', 'config', 'user.email', 'test@example.com'], {
      cwd: workspace.root,
    })
    await execOk(runCommand, ['git', 'add', '.amagi'], { cwd: workspace.root })
    await execOk(runCommand, ['git', 'commit', '-qm', 'initial'], { cwd: workspace.root })
    const pool = new WorktreePool({
      repoRoot: workspace.root,
      worktreeRoot: workspace.config.repo.worktreeRoot,
      baseBranch: 'main',
    })
    await pool.refill(1, 'true')
    await expect(
      pool.take(
        'bd-1',
        'work on bd-1',
        'main',
        'false',
        () => {},
        () => {},
      ),
    ).rejects.toThrow()
    const reserved = pool.reservation('bd-1', 'work on bd-1')
    expect(reserved).not.toBeNull()
    claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'needs_human' })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(pool.reservation('bd-1', 'work on bd-1')).toBeNull()
    expect(
      (
        await runCommand(['git', 'branch', '--list', reserved?.branch ?? 'missing'], {
          cwd: workspace.root,
        })
      ).stdout,
    ).toBe('')
    expect(await Bun.file(join(reserved?.path ?? '', '.git')).exists()).toBe(false)
    await pool.stop()
  })

  test('resolves the gate of a question left unanswered so the task is ready again', async () => {
    parked('bd-1', 'needs_human')
    h.store.append('bd-1', {
      type: 'question.asked',
      questionId: 'q1',
      question: 'which registry?',
      options: [],
      gateRef: 'gate-7',
    })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tracker.resolved).toEqual(['gate-7'])
  })

  test('reopens a tracker issue closed remotely so the runner can claim it again', async () => {
    parked('bd-1', 'needs_human')
    tracker.issue = {
      id: 'bd-1',
      title: 'x',
      description: '',
      status: 'closed',
      priority: 2,
      type: 'task',
      url: null,
    }
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tracker.statuses).toEqual([{ id: 'bd-1', status: 'open' }])
  })

  test('leaves an open tracker issue alone', async () => {
    parked('bd-1', 'needs_human')
    tracker.issue = {
      id: 'bd-1',
      title: 'x',
      description: '',
      status: 'open',
      priority: 2,
      type: 'task',
      url: null,
    }
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tracker.statuses).toEqual([])
  })

  test('starts over an in-flight task stuck before it got a worktree', async () => {
    claim('bd-1')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task).toMatchObject({
      state: 'claimed',
      attempt: 2,
    })
    expect(tracker.released).toEqual(['bd-1'])
  })

  test('409s on an in-flight task that has a worktree', async () => {
    claim('bd-1')
    h.store.append('bd-1', {
      type: 'worktree.created',
      path: '/tmp/wt/bd-1',
      branch: 'amagi/bd-1-x',
    })
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('409s on a task whose PR is open', async () => {
    parked('bd-1', 'pr_open')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(h.store.task('bd-1')?.attempt).toBe(1)
  })

  test('404s on an unknown task', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks/nope/reset', { method: 'POST' })
    expect(res.status).toBe(404)
  })
})
