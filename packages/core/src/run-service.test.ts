import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from './config.ts'
import type {
  CreateTrackerTask,
  GateRef,
  Question,
  Tracker,
  TrackerCapabilities,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from './drivers/types.ts'
import { exec, execOk } from './exec.ts'
import { NODE_PROTOCOL_VERSION } from './node-protocol.ts'
import { NODE_LEASE_TTL_MS, NodeRegistry } from './node-registry.ts'
import { type RunOptions, RunService, type RunServiceOptions } from './run-service.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import { TaskWorkflow } from './workflow.ts'
import { WORKFLOW_ROLE_NODES } from './workflow-schema.ts'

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

const BASE = TaskWorkflow.parse({
  plan: 'Propose the greeting implementation',
  planReview: 'Critique the proposed greeting plan',
  implement: 'Implement the approved greeting',
  review: 'Review the greeting changes',
  maxReviewRounds: 2,
  pullRequest: 'Draft a pull request for the greeting',
  profileGroup: 'default',
  roles: Object.fromEntries(WORKFLOW_ROLE_NODES.map((node) => [node, 'Implementer'])),
})
const OPTIONS: RunOptions = {
  workflow: { ...BASE, graph: { ...BASE.graph, routes: { clean: 'pullRequest' } } },
}

class FakeTracker implements Tracker {
  readonly kind = 'fake'
  readonly leaseTtlMs = 300_000
  readonly capabilities: TrackerCapabilities = { create: true, edit: true, dependencies: true }
  readonly released: string[] = []
  readonly claims: (string | undefined)[] = []

  constructor(readonly queue: TrackerTask[] = []) {}

  async ready(): Promise<TrackerTask[]> {
    return this.queue
  }
  async claim(id?: string): Promise<TrackerTask | null> {
    this.claims.push(id)
    const index = id === undefined ? 0 : this.queue.findIndex((task) => task.id === id)
    return index < 0 ? null : (this.queue.splice(index, 1)[0] ?? null)
  }
  async get(id: string): Promise<TrackerTask | null> {
    return { ...TASK, id }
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
  readonly comments: string[] = []
  async comment(id: string, body: string): Promise<void> {
    this.comments.push(`${id}: ${body}`)
  }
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
    profiles: [
      { profile_name: 'Default', harness: 'claude', model: 'selected-model', effort: 'low' },
    ],
    profile_groups: [{ group_name: 'default', roles: { Implementer: 'Default' } }],
    ...rest,
  })
}

let nodes: NodeRegistry
let service: RunService | undefined

const makeService = (tracker: Tracker, over: Partial<RunServiceOptions> = {}) => {
  service = new RunService({
    store,
    tracker,
    config: config(),
    repoRoot: repo,
    repoName: 'demo',
    repoKey: 'demo',
    nodes,
    seats: nodes.seats,
    ...over,
  })
  return service
}

/** Brings an execution node online that serves the repo with the Default profile ready. */
const nodeOnline = () => {
  nodes.register({ id: 'node-one', repos: ['demo'], workers: ['Default'] }, () => {})
  nodes.hello('node-one', {
    version: NODE_PROTOCOL_VERSION,
    repos: ['demo'],
    workers: [{ id: 'Default', kind: 'claude', ready: true }],
    repoSetup: { demo: null },
    slots: 1,
  })
}

const takeLease = () => {
  const result = nodes.poll('node-one', {})
  if (result.kind !== 'run') throw new Error(`expected a run, got ${result.kind}`)
  return result.lease.leaseId
}

const finish = (leaseId: string) => {
  nodes.cancel(leaseId)
  nodes.complete('node-one', { leaseId, status: 'stopped' })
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
  nodes = new NodeRegistry(':memory:')
  await execOk(exec, ['git', 'init', '-q', '-b', 'main', '.'], { cwd: repo })
  await execOk(exec, ['git', 'config', 'user.name', 'Test'], { cwd: repo })
  await execOk(exec, ['git', 'config', 'user.email', 'test@example.com'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# demo\n')
  await execOk(exec, ['git', 'add', '.'], { cwd: repo })
  await execOk(exec, ['git', 'commit', '-q', '-m', 'init'], { cwd: repo })
})

afterEach(async () => {
  await service?.dispose()
  service = undefined
  nodes.close()
  store.close()
  rmSync(repo, { recursive: true, force: true })
  rmSync(wtRoot, { recursive: true, force: true })
  rmSync(stateRoot, { recursive: true, force: true })
  if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousStateHome
})

describe('RunService', () => {
  test('rejects invalid launch options before reading or claiming the tracker', async () => {
    const tracker = new FakeTracker([TASK])
    const ready = spyOn(tracker, 'ready')
    const service = makeService(tracker)
    const invalidOptions: unknown[] = [
      undefined,
      { ...OPTIONS, harness: 'claude' },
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
    const base = TaskWorkflow.parse(OPTIONS.workflow)
    const customOnly = {
      ...base,
      graph: { positions: base.graph.positions, customOnly: true as const, routes: {} },
    }
    expect(await service.start(TASK.id, { workflow: customOnly })).toMatchObject({ ok: false })
    expect(ready).not.toHaveBeenCalled()
    expect(tracker.claims).toEqual([])
  })

  test('claims and queues a task until a qualified node takes it, and says why it waits', async () => {
    const tracker = new FakeTracker([TASK, TASK2])
    const service = makeService(tracker)
    const [first, second] = await Promise.all([
      service.start(TASK.id, OPTIONS),
      service.start(TASK.id, OPTIONS),
    ])
    expect(first).toEqual({ ok: true, taskId: TASK.id })
    expect(second).toEqual({ ok: false, status: 409, error: `Task ${TASK.id} is already running` })
    expect(tracker.claims).toEqual([TASK.id])
    expect(await service.status()).toMatchObject({
      running: [],
      queued: [{ taskId: TASK.id, title: TASK.title, waiting: 'No execution node is online' }],
    })

    nodeOnline()
    expect((await service.status()).queued).toMatchObject([
      { waiting: 'Waiting for a qualified node to poll' },
    ])
    const leaseId = takeLease()
    expect(await service.status()).toMatchObject({ running: [TASK.id], queued: [] })
    finish(leaseId)
    await Bun.sleep(0)
    expect((await service.status()).running).toEqual([])
  })

  test('stop takes a queued task off the queue and releases its claim', async () => {
    const tracker = new FakeTracker([TASK])
    const service = makeService(tracker)
    expect(await service.start(TASK.id, OPTIONS)).toEqual({ ok: true, taskId: TASK.id })
    expect(await service.stop(TASK.id)).toEqual({ ok: true, taskId: TASK.id })
    expect(tracker.released).toEqual([TASK.id])
    expect((await service.status()).queued).toEqual([])
    expect(await service.stop(TASK.id)).toEqual({
      ok: false,
      status: 404,
      error: `task ${TASK.id} is not running here`,
    })
  })

  test('releases a claim if its trigger is disabled before it is queued', async () => {
    const tracker = new FakeTracker([TASK])
    const claimed = Promise.withResolvers<void>()
    const finishClaim = Promise.withResolvers<TrackerTask>()
    spyOn(tracker, 'claim').mockImplementation(async () => {
      claimed.resolve()
      return finishClaim.promise
    })
    const service = makeService(tracker)
    let enabled = true
    const starting = service.start(TASK.id, OPTIONS, () => enabled)
    await claimed.promise
    enabled = false
    finishClaim.resolve(TASK)

    expect(await starting).toMatchObject({ ok: false })
    expect(tracker.released).toEqual([TASK.id])
    expect((await service.status()).queued).toEqual([])
  })

  test('forwards node tracker writes for the run task and its own proposals only', async () => {
    const tracker = new FakeTracker([TASK])
    const service = makeService(tracker)
    await service.start(TASK.id, OPTIONS)
    nodeOnline()
    const leaseId = takeLease()
    const call = (body: unknown) => nodes.tracker('node-one', { leaseId, call: body })

    await call({ op: 'comment', id: TASK.id, body: 'progress' })
    expect(tracker.comments).toEqual([`${TASK.id}: progress`])
    await expect(call({ op: 'comment', id: TASK2.id, body: 'stray' })).rejects.toMatchObject({
      status: 403,
    })
    const input = {
      title: 'Follow-up',
      description: 'Split out',
      acceptanceCriteria: null,
      priority: null,
      labels: [],
      dependencies: [],
    }
    await expect(
      call({ op: 'createTask', input: { ...input, parent: TASK2.id } }),
    ).rejects.toMatchObject({ status: 403 })
    expect(await call({ op: 'createTask', input: { ...input, parent: TASK.id } })).toMatchObject({
      result: { id: 'bd-new', title: 'Follow-up' },
    })
    expect(
      await call({ op: 'updateTask', id: 'bd-new', input: { description: 'Narrowed' } }),
    ).toMatchObject({ result: { id: 'bd-new' } })
    finish(leaseId)
  })

  test('relays an intervention on the reported step to the node at its next renewal', async () => {
    const service = makeService(new FakeTracker([TASK]))
    await service.start(TASK.id, OPTIONS)
    nodeOnline()
    const leaseId = takeLease()
    const stepId = crypto.randomUUID()
    const pause = { action: 'pause' as const, stepId }

    expect(service.intervene(TASK.id, pause)).toMatchObject({ ok: false, status: 409 })
    expect(
      nodes.poll('node-one', {
        leaseId,
        step: { id: stepId, phase: 'implement', state: 'running' },
      }),
    ).not.toHaveProperty('interventions')
    expect(service.intervene(TASK.id, pause)).toEqual({ ok: true, taskId: TASK.id })
    expect(service.intervene(TASK.id, pause)).toMatchObject({ ok: false, status: 409 })
    expect(nodes.poll('node-one', { leaseId, step: null })).toMatchObject({
      interventions: [pause],
    })
    finish(leaseId)
  })

  test('heartbeats a queued claim and drops the task from the queue once the claim is lost', async () => {
    const tracker = new FakeTracker([TASK])
    let alive = true
    const beats = spyOn(tracker, 'heartbeat').mockImplementation(async () => alive)
    const service = makeService(tracker, { leaseHeartbeatMs: 5 })
    await service.start(TASK.id, OPTIONS)
    await Bun.sleep(30)
    expect(beats).toHaveBeenCalledWith(TASK.id)
    expect((await service.status()).queued).toHaveLength(1)
    alive = false
    await Bun.sleep(30)
    expect((await service.status()).queued).toEqual([])
    expect(tracker.released).toEqual([])
  })

  test('runs issue actions for an issue workflow on the controller, within its steps', async () => {
    const tracker = new FakeTracker([TASK])
    const close = spyOn(tracker, 'close')
    const created: unknown[] = []
    const service = makeService(tracker, {
      forge: {
        listOpenPrs: async () => [],
        createPr: async (opts: { cwd: string }) => {
          created.push({ ...opts, topic: readFileSync(join(opts.cwd, 'topic.txt'), 'utf8') })
          return { number: 3, url: 'https://example.invalid/pr/3' }
        },
      } as unknown as RunServiceOptions['forge'],
    })
    const step = (kind: string, title: string, next?: string) => ({
      id: crypto.randomUUID(),
      kind,
      title,
      prompt: '',
      position: { x: 0, y: 0 },
      ...(next === undefined ? {} : { next }),
    })
    const closeStep = step('closeIssue', 'Close')
    const openStep = step('openMergeRequest', 'Open', closeStep.id)
    const workflow = TaskWorkflow.parse({
      ...BASE,
      inputs: ['BRANCH'],
      graph: { ...BASE.graph, routes: { start: openStep.id }, steps: [openStep, closeStep] },
    })
    expect(await service.start(TASK.id, { workflow })).toEqual({
      ok: false,
      status: 409,
      error: 'No online execution node has a ready worker for this repository',
    })
    nodeOnline()
    expect(await service.start(TASK.id, { workflow })).toEqual({
      ok: false,
      status: 409,
      error: 'Missing input BRANCH',
    })
    expect(tracker.released).toEqual([TASK.id])
    tracker.queue.push(TASK)
    expect(await service.start(TASK.id, { workflow, inputs: { BRANCH: 'topic' } })).toMatchObject({
      ok: true,
    })
    const leaseId = takeLease()
    const call = async (body: unknown) =>
      ((await nodes.tracker('node-one', { leaseId, call: body })) as { result: unknown }).result

    expect(await call({ op: 'closeIssue', id: TASK.id })).toEqual({
      error: 'Issue left unclosed because no merge request was opened',
    })
    // The node's work arrives as a patch against the lease base.
    writeFileSync(join(repo, 'topic.txt'), 'topic\n')
    await execOk(exec, ['git', 'add', '-N', 'topic.txt'], { cwd: repo })
    const patch = await execOk(exec, ['git', 'diff', '--binary', '--full-index'], { cwd: repo })
    const open = (branch: string) => call({ op: 'openMergeRequest', id: TASK.id, branch, patch })
    expect(await open('other')).toEqual({ error: 'BRANCH does not match the run' })
    expect(await open('topic')).toEqual({ number: 3, url: 'https://example.invalid/pr/3' })
    expect(created).toMatchObject([
      {
        branch: 'topic',
        base: 'main',
        title: TASK.title,
        labels: ['amagi', 'amagi/task'],
        topic: 'topic\n',
      },
    ])
    expect((created[0] as { cwd: string }).cwd.startsWith(wtRoot)).toBe(true)
    expect(await execOk(exec, ['git', 'log', '-1', '--format=%s', 'topic'], { cwd: repo })).toBe(
      `${TASK.title}\n`,
    )
    expect(await open('topic')).toEqual({
      error: 'This run already opened a merge request',
    })
    expect(await call({ op: 'closeIssue', id: TASK.id })).toBeNull()
    expect(close).toHaveBeenCalledWith(TASK.id, 'Workflow opened https://example.invalid/pr/3')
    finish(leaseId)
  })

  test('refuses issue actions a coding workflow does not have', async () => {
    const service = makeService(new FakeTracker([TASK]))
    await service.start(TASK.id, OPTIONS)
    nodeOnline()
    const leaseId = takeLease()
    await expect(
      nodes.tracker('node-one', { leaseId, call: { op: 'closeIssue', id: TASK.id } }),
    ).rejects.toMatchObject({ status: 403 })
    finish(leaseId)
  })

  test('remaps node-local workflow run and step seqs to the controller log', async () => {
    const service = makeService(new FakeTracker([TASK]))
    await service.start(TASK.id, OPTIONS)
    nodeOnline()
    const leaseId = takeLease()
    nodes.appendEvents('node-one', {
      leaseId,
      events: [
        { seq: 1, event: { type: 'workflow.started', name: 'ls' } },
        {
          seq: 2,
          event: { type: 'workflow.step.started', runSeq: 2, nodeId: 'ls', title: 'ls' },
        },
        { seq: 3, event: { type: 'workflow.step.finished', stepSeq: 3, outcome: 'Completed' } },
        { seq: 4, event: { type: 'workflow.finished', runSeq: 2, status: 'completed' } },
      ],
    })
    const events = store.events({ taskId: TASK.id, limit: 1_000 })
    const run = events.find((event) => event.type === 'workflow.started')
    const step = events.find((event) => event.type === 'workflow.step.started')
    expect(step).toMatchObject({ runSeq: run?.seq })
    expect(events.find((event) => event.type === 'workflow.step.finished')).toMatchObject({
      stepSeq: step?.seq,
    })
    expect(events.find((event) => event.type === 'workflow.finished')).toMatchObject({
      runSeq: run?.seq,
    })
    finish(leaseId)
  })

  test('stores snapshot uploads, requeues on expiry under the next epoch, and drops the snapshot when the run ends', async () => {
    let nowMs = Date.now()
    nodes.close()
    nodes = new NodeRegistry(':memory:', () => nowMs)
    const service = makeService(new FakeTracker([TASK]))
    await service.start(TASK.id, OPTIONS)
    nodeOnline()
    const first = nodes.poll('node-one', {})
    if (first.kind !== 'run') throw new Error(`expected a run, got ${first.kind}`)
    const lease1 = first.lease
    const snapshotDir = join(stateRoot, 'amagi-agent', 'runs', TASK.id, 'snapshot')
    const upload = (leaseId: string, name: string, offset: number, text: string, done: boolean) =>
      nodes.upload(
        'node-one',
        { leaseId, name, offset, data: Buffer.from(text).toString('base64'), done },
        new AbortController().signal,
      )
    expect(await upload(lease1.leaseId, 'wip.bundle', 0, 'bund', false)).toEqual({ url: null })
    await expect(upload(lease1.leaseId, 'wip.bundle', 99, 'le-x', true)).rejects.toMatchObject({
      status: 400,
    })
    expect(await upload(lease1.leaseId, 'wip.bundle', 4, 'le-one', true)).toEqual({ url: null })
    expect(readFileSync(join(snapshotDir, '0001.bundle'), 'utf8')).toBe('bundle-one')
    expect(await upload(lease1.leaseId, 'claude.sess-1.jsonl', 0, '{"session":1}', true)).toEqual({
      url: null,
    })
    nodes.appendEvents('node-one', {
      leaseId: lease1.leaseId,
      events: [
        {
          seq: 1,
          event: {
            type: 'task.claimed',
            title: TASK.title,
            tracker: 'fake',
            description: TASK.description,
            priority: TASK.priority,
            taskType: TASK.type,
            url: TASK.url,
          },
        },
        {
          seq: 2,
          event: {
            type: 'workflow.step.finished',
            stepSeq: 7,
            outcome: 'Completed',
            output: 'half the work is done',
          },
        },
      ],
    })

    nowMs += NODE_LEASE_TTL_MS + 1
    nodes.readLease(lease1.leaseId)
    expect(store.task(TASK.id)?.state).not.toBe('needs_human')
    expect((await service.status()).queued).toMatchObject([{ taskId: TASK.id }])

    await expect(upload(lease1.leaseId, 'wip.bundle', 0, 'late', true)).rejects.toMatchObject({
      status: 404,
    })
    expect(() =>
      nodes.appendEvents('node-one', {
        leaseId: lease1.leaseId,
        events: [{ seq: 3, event: { type: 'error', message: 'late', fatal: false } }],
      }),
    ).toThrow(expect.objectContaining({ status: 404 }))

    nodes.hello('node-one', {
      version: NODE_PROTOCOL_VERSION,
      repos: ['demo'],
      workers: [{ id: 'Default', kind: 'claude', ready: true }],
      repoSetup: { demo: null },
      slots: 1,
    })
    const second = nodes.poll('node-one', {})
    if (second.kind !== 'run') throw new Error(`expected a run, got ${second.kind}`)
    expect(second.lease.epoch).toBe(lease1.epoch + 1)
    const spec = nodes.spec('node-one', second.lease.leaseId)
    expect(spec.snapshot).toMatchObject({
      bundles: 1,
      sessions: ['claude.sess-1.jsonl'],
      handoff: expect.stringContaining('half the work is done'),
    })
    expect(nodes.snapshot('node-one', second.lease.leaseId, '0001.bundle').toString()).toBe(
      'bundle-one',
    )
    expect(nodes.snapshot('node-one', second.lease.leaseId, 'claude.sess-1.jsonl').toString()).toBe(
      '{"session":1}',
    )
    expect(await upload(second.lease.leaseId, 'wip.bundle', 0, 'bundle-two', true)).toEqual({
      url: null,
    })
    expect(readFileSync(join(snapshotDir, '0002.bundle'), 'utf8')).toBe('bundle-two')

    finish(second.lease.leaseId)
    expect(existsSync(snapshotDir)).toBe(false)
  })
})
