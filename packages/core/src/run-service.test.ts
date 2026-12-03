import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AsyncQueue } from './async-queue.ts'
import { Config } from './config.ts'
import type { CreatePrOptions, PrComment, PrDriver, PrState, PullRequest } from './drivers/pr.ts'
import type {
  AgentOutcome,
  AgentProcess,
  AgentStartOptions,
  CreateTrackerTask,
  GateRef,
  Harness,
  Question,
  Tracker,
  TrackerCapabilities,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from './drivers/types.ts'
import type { AgentEvent } from './events.ts'
import { exec, execOk } from './exec.ts'
import type { PrInfo } from './pr-check.ts'
import { type RunOptions, RunService, type RunServiceOptions } from './run-service.ts'
import { Runner, type RunOnceResult } from './runner.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import { recordUsageHold, usageHoldKey } from './usage-hold.ts'
import { TaskWorkflow, workflowDemoStep } from './workflow.ts'

const TASK: TrackerTask = {
  id: 'bd-a1b2',
  title: 'Add a greeting file',
  description: 'Write hello.txt',
  status: 'open',
  priority: 1,
  type: 'task',
  url: null,
}

const TASK2: TrackerTask = { ...TASK, id: 'bd-c3d4', title: 'Add a second file' }
const TASK3: TrackerTask = { ...TASK, id: 'bd-e5f6', title: 'Add a third file' }

const OPTIONS: RunOptions = {
  harness: 'claude',
  model: 'selected-model',
  effort: 'low',
  workflow: {
    plan: 'Propose the greeting implementation',
    planReview: 'Critique the proposed greeting plan',
    implement: 'Implement the approved greeting',
    review: 'Review the greeting changes',
    maxReviewRounds: 2,
    demo: 'Demonstrate the greeting behavior',
    pullRequest: 'Draft a pull request for the greeting',
  },
}

class FakeTracker implements Tracker {
  readonly kind = 'fake'
  readonly leaseTtlMs = 300_000
  readonly capabilities: TrackerCapabilities = { create: true, edit: true, dependencies: true }
  readonly released: string[] = []
  readonly claims: (string | undefined)[] = []

  constructor(private queue: TrackerTask[] = []) {}

  async ready(): Promise<TrackerTask[]> {
    return this.queue
  }
  async claim(id?: string): Promise<TrackerTask | null> {
    this.claims.push(id)
    const index = id === undefined ? 0 : this.queue.findIndex((task) => task.id === id)
    return index < 0 ? null : (this.queue.splice(index, 1)[0] ?? null)
  }
  async get(): Promise<TrackerTask | null> {
    return null
  }
  async createTask(input: CreateTrackerTask): Promise<TrackerTask> {
    return {
      id: 'bd-new',
      title: input.title,
      description: input.description,
      status: 'open',
      priority: input.priority,
      type: null,
      url: null,
    }
  }
  async updateTask(id: string, input: UpdateTrackerTask): Promise<TrackerTask> {
    return {
      id,
      title: input.title ?? 'updated',
      description: '',
      status: 'open',
      priority: null,
      type: null,
      url: null,
    }
  }
  async heartbeat(): Promise<boolean> {
    return true
  }
  async comment(): Promise<void> {}
  async setStatus(_id: string, _s: TrackerStatus): Promise<void> {}
  async release(id: string): Promise<void> {
    this.released.push(id)
  }
  async close(): Promise<void> {}
  async openGate(_id: string, _q: Question): Promise<GateRef> {
    return { id: 'gate', advisory: false }
  }
  async gateResolved(): Promise<boolean> {
    return true
  }
  async resolveGate(): Promise<void> {}
}

class FakeHarness implements Harness {
  readonly kind = 'fake'

  readonly starts: AgentStartOptions[] = []

  constructor(private readonly effect?: (opts: AgentStartOptions) => void) {}

  start(opts: AgentStartOptions): AgentProcess {
    this.starts.push(opts)
    this.effect?.(opts)
    const summary = opts.outputSchema === undefined ? 'done' : '{"findings":[]}'
    const queue = new AsyncQueue<AgentEvent>()
    queue.push({ kind: 'text', text: summary })
    queue.close()
    const outcome: AgentOutcome = {
      exitCode: 0,
      ok: true,
      sessionId: 'sess-1',
      summary,
      usage: null,
      stderr: '',
    }
    return {
      pid: -1,
      events: () => queue,
      done: Promise.resolve(outcome),
      kill: async () => {},
      model: opts.model ?? null,
      effort: opts.effort ?? null,
    }
  }
  resume(_sessionId: string, opts: AgentStartOptions): AgentProcess {
    return this.start(opts)
  }
  async listModels(): Promise<string[]> {
    return []
  }
  async listEfforts(): Promise<string[]> {
    return []
  }
}

class BlockingHarness implements Harness {
  readonly kind = 'fake'
  starts = 0

  start(opts: AgentStartOptions): AgentProcess {
    this.starts++
    let resolveDone!: (o: AgentOutcome) => void
    const done = new Promise<AgentOutcome>((resolve) => {
      resolveDone = resolve
    })
    const queue = new AsyncQueue<AgentEvent>()
    return {
      pid: 12345,
      events: () => queue,
      done,
      kill: async () => {
        queue.close()
        resolveDone({
          exitCode: 130,
          ok: false,
          sessionId: null,
          summary: null,
          usage: null,
          stderr: 'killed',
        })
      },
      model: null,
      effort: opts.effort ?? null,
    }
  }
  resume(): AgentProcess {
    throw new Error('no resume in run-service tests')
  }
  async listModels(): Promise<string[]> {
    return []
  }
  async listEfforts(): Promise<string[]> {
    return []
  }
}

/** Emits one stream event so the runner records agent.started, then stays alive. */
class ModelHarness implements Harness {
  readonly kind = 'fake'

  start(): AgentProcess {
    const queue = new AsyncQueue<AgentEvent>()
    queue.push({ kind: 'text', text: 'working' })
    let resolveDone!: (o: AgentOutcome) => void
    const done = new Promise<AgentOutcome>((resolve) => {
      resolveDone = resolve
    })
    return {
      pid: 12346,
      events: () => queue,
      done,
      kill: async () => {
        queue.close()
        resolveDone({
          exitCode: 130,
          ok: false,
          sessionId: null,
          summary: null,
          usage: null,
          stderr: 'killed',
        })
      },
      model: 'fake-model',
      effort: 'high',
    }
  }
  resume(): AgentProcess {
    throw new Error('no resume in run-service tests')
  }
  async listModels(): Promise<string[]> {
    return []
  }
  async listEfforts(): Promise<string[]> {
    return []
  }
}

class FakePr implements PrDriver {
  async createPr(opts: CreatePrOptions): Promise<PullRequest> {
    return { url: `https://example.com/pull/${opts.branch}`, number: 1 }
  }
  async getPr(_cwd: string, _number: number): Promise<PrState> {
    return 'open'
  }
  async getPrLabels(_cwd: string, _number: number): Promise<string[]> {
    return []
  }
  async listOpenPrs(_cwd: string): Promise<PrInfo[]> {
    return []
  }
  async getMergeStatus(_cwd: string, _number: number) {
    return 'mergeable' as const
  }
  async getPrDiff(_cwd: string, _number: number): Promise<string> {
    return ''
  }
  async getPrChanges() {
    return { baseSha: null, headSha: null, changedFiles: [], fileCount: 0 }
  }
  async listComments(_cwd: string, _number: number): Promise<PrComment[]> {
    return []
  }
  async postComment(_cwd: string, _number: number, _body: string): Promise<void> {}
  async getPrBody(): Promise<string> {
    return ''
  }
  async updatePr(): Promise<void> {}
  async closePr(): Promise<void> {}
  async addLabel(): Promise<void> {}
  async removeLabel(): Promise<void> {}
  async deleteBranch(): Promise<void> {}
}

let repo: string
let wtRoot: string
let store: Store
let stateRoot: string
let previousStateHome: string | undefined

const config = (over: Record<string, unknown> = {}) => {
  const { worker = [{ id: 'worker-1', name: 'Worker 1', kind: 'claude' }], ...rest } = over
  return Config.parse({
    repo: { baseBranch: 'main', worktreeRoot: wtRoot },
    worker: (worker as Record<string, unknown>[]).map((w) => ({ enabled: true, ...w })),
    ...rest,
  })
}

const makeService = (
  tracker: Tracker,
  harness: Harness,
  cfg = config(),
  over: Partial<RunServiceOptions> = {},
) =>
  new RunService({
    store,
    tracker,
    makeHarness: () => harness,
    config: cfg,
    repoRoot: repo,
    repoName: 'demo',
    forge: new FakePr(),
    ...over,
  })

const waitFor = async (fn: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> => {
  const started = Date.now()
  while (!(await fn())) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

beforeEach(async () => {
  delete process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
  repo = mkdtempSync(join(tmpdir(), 'amagi-runservice-repo-'))
  wtRoot = mkdtempSync(join(tmpdir(), 'amagi-runservice-wt-'))
  stateRoot = mkdtempSync(join(tmpdir(), 'amagi-runservice-state-'))
  previousStateHome = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateRoot
  store = new Store(openDatabase(':memory:'))
  await execOk(exec, ['git', 'init', '-q', '-b', 'main', '.'], { cwd: repo })
  await execOk(exec, ['git', 'config', 'user.name', 'Test'], { cwd: repo })
  await execOk(exec, ['git', 'config', 'user.email', 'test@example.com'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# demo\n')
  await execOk(exec, ['git', 'add', '.'], { cwd: repo })
  await execOk(exec, ['git', 'commit', '-q', '-m', 'init'], { cwd: repo })
})

afterEach(() => {
  store.close()
  rmSync(repo, { recursive: true, force: true })
  rmSync(wtRoot, { recursive: true, force: true })
  rmSync(stateRoot, { recursive: true, force: true })
  if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousStateHome
})

describe('RunService', () => {
  test('leaves ready work unclaimed until explicitly started', async () => {
    const tracker = new FakeTracker([TASK, TASK2])
    const ready = spyOn(tracker, 'ready')
    const harness = new BlockingHarness()
    const timer = spyOn(globalThis, 'setTimeout')
    const service = makeService(tracker, harness, config({ loop: { autoQueue: true } }))
    const scheduled = timer.mock.calls.length
    timer.mockRestore()

    expect(scheduled).toBe(0)
    expect(await service.status()).toMatchObject({ running: [], autoQueue: false })
    expect(ready).not.toHaveBeenCalled()
    expect(tracker.claims).toEqual([])
    expect(harness.starts).toBe(0)
    expect(store.task(TASK.id)).toBeNull()

    expect(await service.start(TASK2.id, OPTIONS)).toEqual({ ok: true, taskId: TASK2.id })
    await service.stop(TASK2.id)
    expect(tracker.claims).toEqual([TASK2.id])
    expect(await tracker.ready()).toEqual([TASK])
  })

  test('rejects invalid launch options before reading or claiming the tracker', async () => {
    const tracker = new FakeTracker([TASK])
    const ready = spyOn(tracker, 'ready')
    const service = makeService(tracker, new FakeHarness())
    const invalidOptions: unknown[] = [
      undefined,
      { ...OPTIONS, harness: 'unknown' },
      { ...OPTIONS, model: ' ' },
      { ...OPTIONS, effort: ' ' },
      { ...OPTIONS, workflow: undefined },
      { ...OPTIONS, workflow: { ...OPTIONS.workflow, maxReviewRounds: 0 } },
    ]

    expect(await service.start(' ', OPTIONS)).toMatchObject({ ok: false, status: 409 })
    for (const options of invalidOptions) {
      expect(await service.start(TASK.id, options as RunOptions)).toMatchObject({
        ok: false,
        status: 409,
        error: expect.stringContaining('invalid run options'),
      })
    }
    expect(ready).not.toHaveBeenCalled()
    expect(tracker.claims).toEqual([])
    expect(store.task(TASK.id)).toBeNull()
  })

  test('does not claim a task for a saved graph without the task runner pipeline', async () => {
    const tracker = new FakeTracker([TASK])
    const service = makeService(tracker, new FakeHarness())
    const base = TaskWorkflow.parse(OPTIONS.workflow)
    const workflow = {
      ...base,
      graph: { positions: base.graph.positions, customOnly: true as const, routes: {} },
    }

    expect(await service.start(TASK.id, { ...OPTIONS, workflow })).toMatchObject({
      ok: false,
      status: 409,
    })
    expect(tracker.claims).toEqual([])
  })

  test('accepts a demo workflow only as a standalone Start action, never for a coding run', async () => {
    const tracker = new FakeTracker([TASK])
    const ready = spyOn(tracker, 'ready')
    const service = makeService(tracker, new FakeHarness())
    const base = TaskWorkflow.parse(OPTIONS.workflow)
    const step = {
      id: '497f7909-6740-4b30-874d-8355e109ba75',
      kind: 'recordDemo' as const,
      title: 'Make a demo',
      prompt: 'Run the CLI and capture its output',
      position: { x: 200, y: 58 },
    }
    const graph = { ...base.graph, routes: { start: step.id }, steps: [step] }
    const workflow = TaskWorkflow.parse({ ...base, graph })
    expect(workflowDemoStep(workflow.graph)).toEqual(step)
    for (const invalid of [
      { ...workflow, inputs: ['MESSAGE'] },
      { ...workflow, graph: { ...graph, routes: {} } },
      { ...workflow, graph: { ...graph, routes: { ...graph.routes, approved: step.id } } },
      { ...workflow, graph: { ...graph, steps: [{ ...step, next: 'plan' }] } },
      { ...workflow, graph: { ...graph, steps: [{ ...step, failed: 'parkChecks' }] } },
      { ...workflow, graph: { ...graph, steps: [{ ...step, connectionNames: { next: 'Done' } }] } },
      {
        ...workflow,
        graph: { ...graph, steps: [step, { ...step, id: crypto.randomUUID(), kind: 'agent' }] },
      },
    ]) {
      expect(TaskWorkflow.safeParse(invalid).success).toBe(false)
    }
    expect(await service.start(TASK.id, { ...OPTIONS, workflow })).toEqual({
      ok: false,
      status: 409,
      error: 'Demo recordings must start from a task with a worktree',
    })
    expect(ready).not.toHaveBeenCalled()
    expect(tracker.claims).toEqual([])
  })

  test('does not claim while repository readiness checks fail', async () => {
    const tracker = new FakeTracker([TASK])
    const service = makeService(tracker, new FakeHarness(), config(), {
      readiness: async (resolved) => {
        expect(resolved).toMatchObject({ kind: 'codex', model: OPTIONS.model })
        return [
          { name: 'git root', ok: true },
          { name: 'forge github token', ok: false, detail: 'no token' },
        ]
      },
    })

    expect(await service.start(TASK.id, { ...OPTIONS, harness: 'codex' })).toEqual({
      ok: false,
      status: 409,
      error: 'repository is not ready: forge github token (no token)',
    })
    expect(tracker.claims).toEqual([])
    expect(store.task(TASK.id)).toBeNull()
  })

  test('claims despite a failed advisory readiness check', async () => {
    const tracker = new FakeTracker([TASK])
    const service = makeService(tracker, new BlockingHarness(), config(), {
      readiness: async () => [
        { name: 'harness opencode', ok: false, detail: 'not on PATH', advisory: true },
      ],
    })

    expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })
    expect(tracker.claims).toEqual([TASK.id])
    await service.stop(TASK.id)
  })

  test('checks the usage hold for the explicitly selected model', async () => {
    const tracker = new FakeTracker([TASK])
    const harness = new BlockingHarness()
    const service = makeService(
      tracker,
      harness,
      config({ harness: { implement: { kind: 'claude', model: 'repo-default' } } }),
    )
    const key = usageHoldKey('claude', OPTIONS.model)
    recordUsageHold(key, 'claude', OPTIONS.model, 'usage limit reached', Date.now() + 60_000)

    expect(await service.start(TASK.id, OPTIONS)).toMatchObject({
      ok: false,
      status: 409,
      error: expect.stringContaining('claude+selected-model usage limit hold'),
    })
    expect(tracker.claims).toEqual([])
    expect(harness.starts).toBe(0)
    expect(store.task(TASK.id)).toBeNull()
    expect(await service.start(TASK.id, { ...OPTIONS, model: 'another-model' })).toEqual({
      ok: true,
      taskId: TASK.id,
    })
    await service.stop(TASK.id)
  })

  test('uses the selected harness without an implement worker and reports the active run', async () => {
    const tracker = new FakeTracker([TASK])
    const harness = new BlockingHarness()
    const service = makeService(tracker, harness, config({ worker: [] }))
    const selected = { ...OPTIONS, harness: 'codex' } as const
    expect(await service.status()).toMatchObject({ available: true, busySeats: 0, fleet: [] })

    expect(await service.start(TASK.id, selected)).toEqual({ ok: true, taskId: TASK.id })
    await waitFor(() => harness.starts === 1)
    expect(await service.status()).toMatchObject({
      name: 'demo',
      busySeats: 1,
      running: [TASK.id],
      startedAt: { [TASK.id]: expect.any(Number) },
      tasks: {
        [TASK.id]: {
          title: TASK.title,
          workerId: null,
          workerName: null,
          adHoc: true,
          seat: 'codex',
          waitingOnSeat: false,
          harness: 'codex',
          model: OPTIONS.model,
          effort: OPTIONS.effort,
        },
      },
    })
    await service.stop(TASK.id)
  })

  test('status carries the live model and effort when reported by the harness', async () => {
    const service = makeService(new FakeTracker([TASK]), new ModelHarness())
    expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })
    await waitFor(() => store.currentAgent(TASK.id)?.model === 'fake-model')
    expect((await service.status()).tasks[TASK.id]).toMatchObject({
      agentStartedAt: expect.any(Number),
      model: 'fake-model',
      effort: 'high',
    })
    await service.stop(TASK.id)
  })

  test('uses counted credential seats without assigning fleet workers', async () => {
    const harness = new BlockingHarness()
    const service = makeService(
      new FakeTracker([TASK, TASK2, TASK3]),
      harness,
      config({
        harness: { implement: { kind: 'claude', seat: 'subscription' } },
        seats: [{ name: 'subscription', count: 2 }],
        worker: [{ id: 'legacy', name: 'Legacy', kind: 'claude', seat: 'subscription', count: 2 }],
      }),
    )

    expect((await service.status()).fleet?.map(({ id, seat }) => [id, seat])).toEqual([
      ['legacy-1', 'subscription-1'],
      ['legacy-2', 'subscription-2'],
    ])
    expect((await service.start(TASK.id, OPTIONS)).ok).toBe(true)
    expect((await service.start(TASK2.id, OPTIONS)).ok).toBe(true)
    expect(await service.start(TASK3.id, OPTIONS)).toEqual({
      ok: false,
      status: 409,
      error: 'seat subscription is busy',
    })
    await waitFor(() => harness.starts === 2)
    expect(await service.status()).toMatchObject({
      capacity: 3,
      busySeats: 2,
      totalSeats: 5,
      tasks: {
        [TASK.id]: { seat: 'subscription-1' },
        [TASK2.id]: { seat: 'subscription-2' },
      },
    })
    expect((await service.status()).fleet?.map(({ busy, taskId }) => [busy, taskId])).toEqual([
      [true, null],
      [true, null],
    ])
    await service.stop(TASK.id)
    await service.stop(TASK2.id)
  })

  test('holds seats across tracker awaits and shares them across repositories', async () => {
    const seats = new Map<string, string>()
    const readReady = Promise.withResolvers<TrackerTask[]>()
    const tracker = new FakeTracker([TASK])
    spyOn(tracker, 'ready').mockReturnValue(readReady.promise)
    const first = makeService(tracker, new BlockingHarness(), config(), { seats })
    const second = makeService(new FakeTracker([TASK2]), new BlockingHarness(), config(), {
      seats,
      repoName: 'other',
    })

    const pending = first.start(TASK.id, OPTIONS)
    await waitFor(() => seats.has('claude'))
    const conflict = await second.start(TASK2.id, OPTIONS)
    readReady.resolve([TASK])
    expect(conflict).toEqual({ ok: false, status: 409, error: 'seat claude is busy' })
    expect((await pending).ok).toBe(true)
    expect(await second.status()).toMatchObject({ busySeats: 1 })
    await first.stop(TASK.id)
    expect((await second.start(TASK2.id, OPTIONS)).ok).toBe(true)
    await second.stop(TASK2.id)
  })

  test('uses the live worktree root on the next explicit launch', async () => {
    const cfg = config({ repo: { baseBranch: 'main', worktreeRoot: wtRoot } })
    const harness = new BlockingHarness()
    const service = makeService(new FakeTracker([TASK]), harness, cfg)
    const newRoot = join(wtRoot, 'new-root')
    cfg.repo.worktreeRoot = newRoot

    expect((await service.start(TASK.id, OPTIONS)).ok).toBe(true)
    await waitFor(() => harness.starts === 1)
    expect(store.task(TASK.id)?.worktree).toStartWith(newRoot)
    await service.stop(TASK.id)
  })

  test('waits for operator approval, then completes the selected workflow and notifies', async () => {
    const tracker = new FakeTracker([TASK])
    const harness = new FakeHarness((opts) => {
      if (opts.prompt.includes(OPTIONS.workflow.implement)) {
        writeFileSync(join(opts.cwd, 'hello.txt'), 'hi\n')
      }
    })
    let finished: NonNullable<RunOnceResult> | undefined
    const service = makeService(tracker, harness, config(), {
      onTaskFinished: (result) => {
        finished = result
      },
    })
    expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })

    await waitFor(() => store.task(TASK.id)?.state === 'awaiting_answer')
    const approval = store.openQuestions(TASK.id)[0]
    if (approval === undefined) throw new Error('no plan approval question')
    expect(approval.options).toEqual(['Approve', 'Reject'])
    expect(harness.starts).toHaveLength(2)
    expect(harness.starts.every((start) => start.permissions === 'read-only')).toBe(true)
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: approval.id,
      answer: 'Approve',
      via: 'web',
    })

    await waitFor(async () => (await service.status()).running.length === 0, 5_000)
    for (const prompt of [
      OPTIONS.workflow.plan,
      OPTIONS.workflow.planReview,
      OPTIONS.workflow.implement,
      OPTIONS.workflow.review,
      OPTIONS.workflow.demo,
      OPTIONS.workflow.pullRequest,
    ]) {
      expect(harness.starts.some((start) => start.prompt.includes(prompt))).toBe(true)
    }
    expect(harness.starts.every((start) => start.model === OPTIONS.model)).toBe(true)
    expect(harness.starts.every((start) => start.effort === OPTIONS.effort)).toBe(true)
    expect(finished?.state).toBe('pr_open')
    expect(finished?.task.prUrl).toContain('https://example.com/pull/')
  })

  test('builds the selected harness with the configured bin and explicit model and effort', async () => {
    const cfg = config({
      harness: {
        implement: {
          kind: 'opencode',
          bin: ['wrapper', 'opencode'],
          model: 'repo-default',
          effort: 'high',
          permissions: 'bypass',
        },
      },
    })
    const makeHarness = spyOn({ build: () => new BlockingHarness() }, 'build')
    const service = makeService(new FakeTracker([TASK]), new BlockingHarness(), cfg, {
      makeHarness,
    })

    expect(await service.start(TASK.id, { ...OPTIONS, harness: 'opencode' })).toEqual({
      ok: true,
      taskId: TASK.id,
    })
    expect(makeHarness).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'opencode',
        bin: ['wrapper', 'opencode'],
        model: OPTIONS.model,
        effort: OPTIONS.effort,
        permissions: 'bypass',
      }),
    )
    await service.stop(TASK.id)
  })

  test('frees the seat when the runner rejects', async () => {
    const run = spyOn(Runner.prototype, 'runClaimed').mockRejectedValue(new Error('lease lost'))
    try {
      const service = makeService(new FakeTracker([TASK]), new BlockingHarness())
      expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })
      await waitFor(async () => (await service.status()).running.length === 0)
      expect((await service.status()).busySeats).toBe(0)
    } finally {
      run.mockRestore()
    }
  })

  test('does not claim a task the tracker does not see as ready', async () => {
    const tracker = new FakeTracker([])
    const service = makeService(tracker, new FakeHarness())
    expect(await service.start(TASK.id, OPTIONS)).toEqual({
      ok: false,
      status: 409,
      error: `task ${TASK.id} is not ready to run`,
    })
    expect(tracker.claims).toEqual([])
  })

  test('frees the seat when the atomic claim fails or returns no task', async () => {
    const tracker = new FakeTracker([TASK])
    const claim = spyOn(tracker, 'claim')
    const service = makeService(tracker, new BlockingHarness())

    claim.mockRejectedValue(new Error('tracker unavailable'))
    await expect(service.start(TASK.id, OPTIONS)).rejects.toThrow('tracker unavailable')
    expect((await service.status()).busySeats).toBe(0)

    claim.mockResolvedValue(null)
    expect(await service.start(TASK.id, OPTIONS)).toEqual({
      ok: false,
      status: 409,
      error: 'no ready task to claim',
    })
    expect(claim).toHaveBeenLastCalledWith(TASK.id)
    expect((await service.status()).busySeats).toBe(0)
    claim.mockRestore()

    expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })
    await service.stop(TASK.id)
  })

  test('releases a coding claim if its trigger is disabled before launch', async () => {
    const tracker = new FakeTracker([TASK])
    const claimed = Promise.withResolvers<void>()
    const finishClaim = Promise.withResolvers<TrackerTask>()
    spyOn(tracker, 'claim').mockImplementation(async () => {
      claimed.resolve()
      return finishClaim.promise
    })
    const service = makeService(tracker, new BlockingHarness())
    let enabled = true
    const starting = service.start(TASK.id, OPTIONS, () => enabled)

    await claimed.promise
    enabled = false
    finishClaim.resolve(TASK)

    expect(await starting).toMatchObject({ ok: false })
    expect(tracker.released).toEqual([TASK.id])
    expect((await service.status()).running).toEqual([])
  })

  test('concurrent starts of the same task cannot double-claim', async () => {
    const tracker = new FakeTracker([TASK])
    const service = makeService(tracker, new BlockingHarness())
    const [first, second] = await Promise.all([
      service.start(TASK.id, OPTIONS),
      service.start(TASK.id, { ...OPTIONS, harness: 'codex' }),
    ])
    expect(first).toEqual({ ok: true, taskId: TASK.id })
    expect(second).toEqual({ ok: false, status: 409, error: `task ${TASK.id} is already running` })
    expect(tracker.claims).toEqual([TASK.id])
    await service.stop(TASK.id)
  })

  test('stop of a task not running here is a 404', async () => {
    const service = makeService(new FakeTracker([TASK]), new FakeHarness())
    const res = await service.stop('bd-x')
    expect(res).toEqual({ ok: false, status: 404, error: 'task bd-x is not running here' })
  })

  test('stop kills the run, releases the lease, and preserves the worktree', async () => {
    const tracker = new FakeTracker([TASK])
    const harness = new BlockingHarness()
    const service = makeService(tracker, harness)
    expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })

    await waitFor(() => harness.starts === 1)
    const stopped = await service.stop(TASK.id)
    expect(stopped).toEqual({ ok: true, taskId: TASK.id })

    expect(store.task(TASK.id)?.state).toBe('cancelled')
    expect(tracker.released).toEqual([TASK.id])
    expect(store.task(TASK.id)?.worktree).not.toBeNull()
    expect(store.task(TASK.id)?.branch).not.toBeNull()
    await waitFor(async () => (await service.status()).running.length === 0)
  })
})
