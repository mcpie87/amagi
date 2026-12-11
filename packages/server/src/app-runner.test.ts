import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEvent,
  AgentOutcome,
  AgentProcess,
  AgentStartOptions,
  Harness,
  RunOptions,
} from '@amagi/core'
import { AsyncQueue, HARDCODED_EFFORTS, HARDCODED_MODELS, HarnessKind } from '@amagi/core'
import { TaskWorkflow } from '@amagi/core/workflow'
import { claim, h, operatorApp, postJson, setupApp, stubRunner } from './app-test-fixture.ts'
import { testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('POST /api/repos/:repo/tasks/:id/chat', () => {
  class FakeChatHarness implements Harness {
    readonly kind = 'fake'
    readonly calls: { resumeFrom: string | null; prompt: string; cwd: string }[] = []
    start(opts: AgentStartOptions): AgentProcess {
      return this.run(null, opts)
    }
    resume(sessionId: string, opts: AgentStartOptions): AgentProcess {
      return this.run(sessionId, opts)
    }
    async listModels(): Promise<string[]> {
      return []
    }
    async listEfforts(): Promise<string[]> {
      return []
    }
    private run(resumeFrom: string | null, opts: AgentStartOptions): AgentProcess {
      this.calls.push({ resumeFrom, prompt: opts.prompt, cwd: opts.cwd })
      const queue = new AsyncQueue<AgentEvent>()
      queue.push({ kind: 'text', text: 'the answer' })
      queue.close()
      const outcome: AgentOutcome = {
        exitCode: 0,
        ok: true,
        sessionId: 'sess-1',
        summary: 'the answer',
        usage: null,
        stderr: '',
      }
      return {
        pid: -1,
        events: () => queue,
        done: Promise.resolve(outcome),
        kill: async () => {},
        model: null,
        effort: null,
      }
    }
  }

  let harness: FakeChatHarness

  beforeEach(() => {
    harness = new FakeChatHarness()
    h.ws = testWorkspaces(['repo1'])
    h.store = h.ws.store('repo1')
    h.app = operatorApp({ workspaces: h.ws.workspaces, chatHarnessFor: () => harness })
  })

  const parked = (id: string) => {
    h.store.append(id, { type: 'task.claimed', title: 't', tracker: 'beads' })
    h.store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    h.store.append(id, { type: 'worktree.created', path: '/tmp/wt', branch: 'amagi/x' })
    h.store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    h.store.append(id, {
      type: 'agent.exited',
      role: 'implement',
      exitCode: 0,
      sessionId: 'sess-1',
    })
    h.store.append(id, {
      type: 'task.state',
      from: 'implementing',
      to: 'no_pr',
      reason: 'no changes',
    })
  }
  const chat = (id: string, message: string) =>
    postJson(`/api/repos/repo1/tasks/${id}/chat`, { message })

  test('accepts a message and resumes the recorded session on the worktree', async () => {
    parked('bd-1')
    const res = await chat('bd-1', 'why no pr?')
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ taskId: 'bd-1' })
    expect(harness.calls).toEqual([{ resumeFrom: 'sess-1', prompt: 'why no pr?', cwd: '/tmp/wt' }])
    const events = h.store.events({ taskId: 'bd-1' })
    expect(events.some((e) => e.type === 'chat.message' && e.text === 'why no pr?')).toBe(true)
  })

  test('rejects a missing or blank message', async () => {
    parked('bd-1')
    expect((await chat('bd-1', '')).status).toBe(400)
    expect((await chat('bd-1', '   ')).status).toBe(400)
    const empty = await postJson('/api/repos/repo1/tasks/bd-1/chat', {})
    expect(empty.status).toBe(400)
    expect(harness.calls).toHaveLength(0)
  })

  test('404s on an unknown task', async () => {
    const res = await chat('nope', 'hi')
    expect(res.status).toBe(404)
    expect(harness.calls).toHaveLength(0)
  })

  test('409s when the task is not a parked no_pr task', async () => {
    h.store.append('bd-1', { type: 'task.claimed', title: 't', tracker: 'beads' })
    const res = await chat('bd-1', 'hi')
    expect(res.status).toBe(409)
    expect(harness.calls).toHaveLength(0)
  })

  test('409s when the task has no summary to chat about', async () => {
    h.store.append('bd-1', { type: 'task.claimed', title: 't', tracker: 'beads' })
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    h.store.append('bd-1', { type: 'worktree.created', path: '/tmp/wt', branch: 'amagi/x' })
    h.store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    h.store.append('bd-1', {
      type: 'agent.exited',
      role: 'implement',
      exitCode: 0,
      sessionId: 'sess-1',
    })
    h.store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'no_pr' })
    const res = await chat('bd-1', 'hi')
    expect(res.status).toBe(409)
    expect(harness.calls).toHaveLength(0)
  })
})
describe('runner endpoints', () => {
  const manualRun = {
    taskId: 'bd-1',
    workflow: {
      plan: 'Propose the smallest change.',
      planReview: 'Check the plan for regressions.',
      implement: 'Implement the approved plan.',
      review: 'Review the patch.',
      maxReviewRounds: 2,
      pullRequest: 'Summarize what changed.',
    },
  } as const

  beforeEach(() => {
    setupApp()
  })

  test('GET /api/runner reports availability, capacity and per-task resources', async () => {
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        status: {
          available: false,
          busySeats: 1,
          running: ['bd-1'],
          startedAt: { 'bd-1': 1720000000000 },
          resources: { 'bd-1': { processes: 3, rssBytes: 1048576, cpuMs: 4200 } },
        },
      }),
    })
    const res = await h.app.request('/api/repos/repo1/runner')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      name: 'repo1',
      available: false,
      capacity: 1,
      busySeats: 1,
      totalSeats: 1,
      running: ['bd-1'],
      startedAt: { 'bd-1': 1720000000000 },
      resources: { 'bd-1': { processes: 3, rssBytes: 1048576, cpuMs: 4200 } },
      queued: [],
      tasks: {},
      autoQueue: false,
    })
  })

  test('runner endpoints are 501 without a runner service', async () => {
    expect((await h.app.request('/api/repos/repo1/runner')).status).toBe(501)
    expect((await postJson('/api/repos/repo1/runs', manualRun)).status).toBe(501)
    expect((await postJson('/api/repos/repo1/runs/bd-1/stop')).status).toBe(501)
  })

  test('POST /api/runs never starts without a complete, explicit manual launch', async () => {
    const launches: { taskId: string; opts: RunOptions }[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        start: async (taskId, opts) => {
          launches.push({ taskId, opts })
          return { ok: true, taskId }
        },
      }),
    })
    for (const body of [
      {},
      { ...manualRun, taskId: undefined },
      { ...manualRun, harness: 'codex' },
      { ...manualRun, workflow: undefined },
      { ...manualRun, workflow: { ...manualRun.workflow, planReview: ' ' } },
      {
        ...manualRun,
        workflow: {
          ...manualRun.workflow,
          graph: {
            ...TaskWorkflow.parse(manualRun.workflow).graph,
            routes: { approved: 'publish', clean: 'pullRequest', canRetry: 'fix' },
          },
        },
      },
      { ...manualRun, workerId: 'w-fast' },
    ]) {
      expect((await postJson('/api/repos/repo1/runs', body)).status).toBe(400)
    }
    expect(launches).toEqual([])

    const { taskId, workflow } = manualRun
    const res = await postJson('/api/repos/repo1/runs', manualRun)
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ taskId })
    expect(launches).toEqual([{ taskId, opts: { workflow: TaskWorkflow.parse(workflow) } }])
  })

  test('POST /api/runs resolves a saved workflow and rejects a stale or ambiguous selection', async () => {
    const savedState = process.env.XDG_STATE_HOME
    const state = mkdtempSync(join(tmpdir(), 'amagi-state-'))
    process.env.XDG_STATE_HOME = state
    try {
      const { workflow, taskId, ...options } = manualRun
      const workflowId = crypto.randomUUID()
      const name = 'Saved task workflow'
      mkdirSync(join(state, 'amagi'))
      const path = join(state, 'amagi', 'workflows.json')
      writeFileSync(path, JSON.stringify([{ id: workflowId, name, workflow }]))
      const launches: { taskId: string; opts: RunOptions }[] = []
      h.app = operatorApp({
        workspaces: h.ws.workspaces,
        runner: stubRunner({
          start: async (taskId, opts) => {
            launches.push({ taskId, opts })
            return { ok: true, taskId }
          },
        }),
      })
      const start = (selection: object) =>
        postJson('/api/repos/repo1/runs', { taskId, ...options, ...selection })
      expect((await start({ workflowId, workflow })).status).toBe(400)
      const accepted = await start({ workflowId })
      expect(accepted.status).toBe(201)
      expect(await accepted.json()).toEqual({ taskId })

      rmSync(path)
      const stale = await start({ workflowId })
      expect(stale.status).toBe(409)
      expect(await stale.json()).toMatchObject({
        error: expect.stringContaining('select another workflow'),
      })
      expect(launches).toEqual([
        {
          taskId,
          opts: { ...options, workflow: TaskWorkflow.parse(workflow), workflowName: name },
        },
      ])
    } finally {
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      rmSync(state, { recursive: true, force: true })
    }
  })

  test('GET /api/runner/options lists the harness choices', async () => {
    const res = await h.app.request('/api/repos/repo1/runner/options')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      harnesses: HarnessKind.options.map((kind) => ({ name: kind, kind })),
      models: HARDCODED_MODELS,
      efforts: HARDCODED_EFFORTS,
      default: null,
    })
  })

  test('POST /api/runs propagates a launch failure', async () => {
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        start: async () => ({ ok: false, status: 409, error: 'runner at capacity (1/1)' }),
      }),
    })
    const res = await postJson('/api/repos/repo1/runs', manualRun)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'runner at capacity (1/1)' })
  })

  test('POST /api/runs/:id/stop forwards to the runner and propagates failures', async () => {
    const stopped: string[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        stop: async (id) => {
          stopped.push(id)
          return id === 'bd-1'
            ? { ok: true, taskId: id }
            : { ok: false, status: 404, error: `task ${id} is not running here` }
        },
      }),
    })
    const ok = await postJson('/api/repos/repo1/runs/bd-1/stop')
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ taskId: 'bd-1' })
    expect(stopped).toEqual(['bd-1'])

    expect((await postJson('/api/repos/repo1/runs/bd-9/stop')).status).toBe(404)
  })

  test('workflow intervention accepts only operator pause or resume for the identified step', async () => {
    const calls: unknown[] = []
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({
        intervene: (taskId, request) => {
          calls.push({ taskId, request })
          return request.action === 'pause'
            ? { ok: true, taskId }
            : { ok: false, status: 409, error: 'step already changed' }
        },
      }),
    })
    const path = '/api/repos/repo1/runs/bd-1/intervention'
    const stepId = crypto.randomUUID()
    const pause = { action: 'pause', stepId }
    claim('bd-1')
    const unauthorized = await h.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Amagi-Token': h.store.token('bd-1') },
      body: JSON.stringify(pause),
    })
    expect(unauthorized.status).toBe(401)
    expect((await postJson(path, { action: 'pause' })).status).toBe(400)
    expect((await postJson(path, { action: 'resume', stepId, guidance: ' ' })).status).toBe(400)
    expect((await postJson(path, pause)).status).toBe(202)
    const resume = { action: 'resume', stepId, guidance: 'finish the existing edit' }
    expect((await postJson(path, resume)).status).toBe(409)
    expect(calls).toEqual([
      { taskId: 'bd-1', request: pause },
      { taskId: 'bd-1', request: resume },
    ])
  })
})
