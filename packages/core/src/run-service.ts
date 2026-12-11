import { createHash, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import * as z from 'zod'
import { type Config, HarnessKind, resolveGroupProfile, resolveProfileHarness } from './config.ts'
import { amagiLabels, makePrDriver, type PrDriver } from './drivers/pr.ts'
import type { Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { exec as defaultExec, type Exec } from './exec.ts'
import { materializeNodeDelta } from './node-publish.ts'
import type { NodeAttemptHost } from './node-registry.ts'
import { type NodeLease, NodeProtocolError, type NodeRegistry } from './node-registry.ts'
import {
  commitAndPublish,
  createNodeAttemptHost,
  type NodeRunEntry,
  taskSnapshotDir,
} from './run-node-host.ts'
import type { RunOnceResult, WorkflowTask } from './runner.ts'
import type { Store } from './store/store.ts'
import { nodeWorkflowRejection } from './task-workspace.ts'
import { readUsageHold, usageHoldKey } from './usage-hold.ts'
import {
  expandWorkflowGraph,
  incompleteWorkflow,
  issueWorkflowSteps,
  TaskWorkflow,
  type WorkflowAgentStep,
  type WorkflowIntervention,
} from './workflow.ts'

/** Summed over the agent's whole process tree (see process.ts). */
export type RunnerResource = {
  processes: number
  rssBytes: number
  cpuMs: number
}

/** A running task's identity, so the dashboard can show it from the polled
 *  channel like rss/cpu instead of relying on the SSE projection. */
export type RunnerTask = {
  nodeId?: string
  title: string
  workerId?: string | null
  workerName?: string | null
  seat?: string
  /** True until a harness emits agent.started after blocking on its seat. */
  waitingOnSeat?: boolean
  /** Latest wait event and agent start timestamps for seat queue timing. */
  waitingSince?: number
  agentStartedAt?: number
  /** True when a run does not belong to a configured worker. */
  adHoc?: boolean
  /** The configured implement harness for the run. */
  harness: string
  model: string | null
  effort: string | null
  activeStep?: WorkflowAgentStep
}

export type RunnerStatus = {
  /** Repo name the runner is bound to, so several runners can be told apart. */
  name: string
  available: boolean
  capacity: number
  busySeats: number
  totalSeats: number
  running: string[]
  /** Epoch ms at launch per running task, keyed by task id, for live elapsed-time display. */
  startedAt: Record<string, number>
  /** Resource usage per running task, keyed by task id; absent when no agent is live. */
  resources: Record<string, RunnerResource>
  /** Title and live agent per running task, keyed by task id. */
  tasks: Record<string, RunnerTask>
  /** Tasks waiting for an execution node, oldest first. */
  queued: QueuedRun[]
  /** Kept for older status consumers. Task launches are manual. */
  autoQueue: boolean
  fleet?: FleetWorkerStatus[]
}

export type QueuedRun = {
  taskId: string
  title: string
  queuedAt: number
  /** Why no execution node has taken the task yet. */
  waiting: string
}

export type FleetWorkerStatus = {
  id: string
  name: string
  roles: ('implement' | 'review')[]
  kind: z.infer<typeof HarnessKind>
  model: string | null
  effort: string | null
  seat: string
  displaySlot: number
  enabled: boolean
  busy: boolean
  /** The task this worker itself is running, as opposed to another worker on its seat. */
  taskId: string | null
}

export type StartResult = { ok: true; taskId: string } | { ok: false; status: 409; error: string }
export type StopResult = { ok: true; taskId: string } | { ok: false; status: 404; error: string }
export type InterventionResult =
  | { ok: true; taskId: string }
  | { ok: false; status: 404 | 409; error: string }

/** Why automatic dispatch is not claiming a ready task, as of its latest pass. */
export type ClaimSkip = { state: 'not-ready' | 'waiting' | 'gated'; reason: string }
/** A ready-queue entry, with why the dispatcher skipped it when it has a reason. */
export type ReadyTask = TrackerTask & { claimSkip?: ClaimSkip }

const RunSelection = z.strictObject({
  workflow: TaskWorkflow,
  workflowName: z.string().trim().min(1).optional(),
  /** Workflow input values; without them the tracker issue's own inputs apply. */
  inputs: z.record(z.string(), z.string()).optional(),
})

export type RunOptions = z.input<typeof RunSelection>

export type Requirements = Exclude<Awaited<ReturnType<RunService['nodeRequirements']>>, string>
/** What a queued task is persisted with, so a restarted controller can host its claim. */
export type QueuedPayload = {
  task: TrackerTask | WorkflowTask
  workflow?: TaskWorkflow
  workflowName?: string
  implement: Requirements['implement']
  worker: Requirements['worker']
  /** Profiles the workflow needs, kept so a lost lease can requeue with them. */
  profiles?: Requirements['profiles']
}

export interface RunServiceApi {
  status(): Promise<RunnerStatus>
  /** Claims the task and queues it for the first execution node qualified to take it. */
  start(taskId: string, opts: RunOptions, canStart?: () => boolean): Promise<StartResult>
  /** Queues a standalone workflow task for the first qualified execution node. */
  startWorkflow?(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
  ): Promise<StartResult>
  stop(taskId: string): Promise<StopResult>
  intervene?(taskId: string, request: WorkflowIntervention): InterventionResult
  /**
   * Skip the backoff of a task currently deferring an automatic retry and
   * start the next attempt immediately. 404 when the task runs elsewhere.
   */
  retryNow(taskId: string): Promise<StopResult>
  /** Why automatic dispatch left this ready task unclaimed; null when it has no reason on record. */
  claimSkip?(taskId: string): ClaimSkip | null
  /** Releases resources owned by a runner at server shutdown. */
  dispose?(): void | Promise<void>
}

export type RunServiceOptions = {
  store: Store
  tracker: Tracker
  config: Config
  repoRoot: string
  repoName: string
  repoKey?: string
  nodes?: NodeRegistry
  exec?: Exec | undefined
  forge?: PrDriver | undefined
  /** Called after each runner finishes, with its final projected task. */
  onTaskFinished?: (result: NonNullable<RunOnceResult>) => void | Promise<void>
  /**
   * Seat occupancy shared across repositories and execution nodes.
   * Maps seats to their current holders.
   */
  seats?: Pick<Map<string, string>, 'get' | 'has' | 'set' | 'delete'>
  /** Tracker claim heartbeat period; defaults to a third of the tracker's lease TTL. */
  leaseHeartbeatMs?: number
}

/**
 * Long-lived controller side of a repository's runs behind `amagi serve`. It never runs a task
 * itself: every start claims and queues it, and an execution node runs it.
 */
export class RunService implements RunServiceApi {
  private readonly runs = new Map<string, NodeRunEntry>()
  /** Serializes launches so two concurrent requests cannot claim the same task. */
  private launchQueue: Promise<void> = Promise.resolve()
  private readonly seats: NonNullable<RunServiceOptions['seats']>
  private readonly unclaim: () => void
  private disposing = false

  constructor(private readonly opts: RunServiceOptions) {
    this.seats = opts.seats ?? new Map()
    const { nodes, repoKey, tracker } = opts
    if (nodes === undefined || repoKey === undefined) {
      this.unclaim = () => {}
      return
    }
    const unclaim = nodes.claimQueued(repoKey, (lease, payload) =>
      this.hostNodeRun(payload as QueuedPayload, lease),
    )
    // A queued task holds its tracker claim like a running one; a lost claim leaves the queue.
    const heartbeat = setInterval(
      () => {
        for (const { taskId, payload } of this.queuedRuns()) {
          const queued = payload as QueuedPayload
          if ('inputs' in queued.task) continue
          tracker.heartbeat(taskId).then(
            (alive) => {
              if (!alive) nodes.dequeue(repoKey, taskId)
            },
            (err: unknown) =>
              console.warn(`queued claim heartbeat failed for ${taskId}: ${errMsg(err)}`),
          )
        }
      },
      opts.leaseHeartbeatMs ?? Math.max(30_000, Math.floor(tracker.leaseTtlMs / 3)),
    )
    this.unclaim = () => {
      clearInterval(heartbeat)
      unclaim()
    }
  }

  private queuedRuns() {
    const { nodes, repoKey } = this.opts
    return nodes === undefined || repoKey === undefined ? [] : nodes.queuedTasks(repoKey)
  }

  async status(): Promise<RunnerStatus> {
    const running = [...this.runs.keys()]
    const selectableSeats = new Set<string>()
    const { implement } = this.opts.config.harness
    for (const kind of HarnessKind.options)
      selectableSeats.add(kind === implement.kind ? (implement.seat ?? kind) : kind)
    for (const run of this.runs.values()) selectableSeats.add(run.implement.seat)
    const totalSeats = selectableSeats.size
    let busySeats = 0
    for (const seat of selectableSeats) {
      if (this.seats.has(seat)) busySeats++
    }
    const capacity = totalSeats - busySeats
    const startedAt: Record<string, number> = {}
    const tasks: Record<string, RunnerTask> = {}
    for (const id of running) {
      const entry = this.runs.get(id)
      if (entry === undefined) continue
      startedAt[id] = entry.startedAt
      const task = this.opts.store.task(id)
      const agent = this.opts.store.currentAgent(id)
      const latestEvents = this.opts.store.recentEvents(id, 100)
      const waitingSeatEvent = [...latestEvents]
        .reverse()
        .find(
          (event) =>
            event.type === 'agent.stream' &&
            event.event.kind === 'status' &&
            event.event.message.startsWith('waiting for seat '),
        )
      const latestAgentStart = [...latestEvents]
        .reverse()
        .find((event) => event.type === 'agent.started')
      const waitingOnSeat =
        waitingSeatEvent !== undefined &&
        (latestAgentStart === undefined || waitingSeatEvent.seq > latestAgentStart.seq)
      const activeStep = entry.step
      tasks[id] = {
        title: task?.title ?? id,
        workerId: entry.worker.id,
        workerName: entry.worker.name,
        nodeId: entry.nodeId,
        seat: entry.implement.seat,
        waitingOnSeat,
        ...(waitingSeatEvent === undefined ? {} : { waitingSince: waitingSeatEvent.ts }),
        ...(latestAgentStart === undefined ? {} : { agentStartedAt: latestAgentStart.ts }),
        harness: entry.implement.kind,
        model: agent?.model ?? entry.implement.model ?? null,
        effort: agent?.effort ?? entry.implement.effort ?? null,
        ...(activeStep === null ? {} : { activeStep }),
      }
    }
    const queued = this.queuedRuns().map(({ taskId, queuedAt, payload, waiting }) => ({
      taskId,
      title: (payload as QueuedPayload).task.title,
      queuedAt,
      waiting,
    }))
    return {
      name: this.opts.repoName,
      available: capacity > 0,
      capacity,
      busySeats,
      totalSeats,
      running,
      startedAt,
      resources: {},
      tasks,
      queued,
      autoQueue: false,
      fleet: [],
    }
  }

  start(taskId: string, opts: RunOptions, canStart?: () => boolean): Promise<StartResult> {
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      return Promise.resolve({ ok: false, status: 409, error: 'task id is required' })
    }
    const selection = RunSelection.safeParse(opts)
    if (!selection.success) {
      const issue = selection.error.issues[0]
      const detail = issue === undefined ? '' : ` (${issue.path.join('.')}: ${issue.message})`
      return Promise.resolve({ ok: false, status: 409, error: `invalid run options${detail}` })
    }
    if (selection.data.workflow.graph.customOnly) {
      return Promise.resolve({
        ok: false,
        status: 409,
        error: 'Choose a workflow with a task runner pipeline',
      })
    }
    const incomplete = incompleteWorkflow(selection.data.workflow)
    if (incomplete !== null)
      return Promise.resolve({ ok: false, status: 409, error: incomplete.reason })
    return this.serialize(() => this.tryStart(taskId.trim(), selection.data, canStart))
  }

  private serialize(launch: () => Promise<StartResult>): Promise<StartResult> {
    const result = this.launchQueue.then(launch)
    this.launchQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /**
   * What a node needs to take the workflow: a ready profile for every role it maps and every
   * step pin, the first being the run's Worker (any ready one for an agentless workflow), plus
   * the repository at the controller's base.
   */
  private async nodeRequirements(workflow: TaskWorkflow | undefined, standalone = false) {
    const { nodes, repoKey, repoRoot, config } = this.opts
    if (!nodes || !repoKey || this.disposing) return 'Node execution is unavailable'
    let names: string[] = []
    if (workflow !== undefined) {
      const incomplete = incompleteWorkflow(workflow)
      if (incomplete !== null) return incomplete.reason
      const { graph, profileGroup, roles } = workflow
      const group = (role: string | undefined) =>
        role === undefined || profileGroup === undefined
          ? []
          : [resolveGroupProfile(config, profileGroup, role).profile_name]
      try {
        names = [
          ...new Set([
            ...(graph.customOnly || issueWorkflowSteps(graph) !== undefined
              ? []
              : [roles?.implement, ...Object.values(roles ?? {})].flatMap(group)),
            ...(graph.steps ?? [])
              .flatMap((step) => [step, ...(step.block?.steps ?? [])])
              .filter(({ kind }) => kind === 'agent')
              .flatMap((step) => (step.profile === undefined ? group(step.role) : [step.profile])),
          ]),
        ]
      } catch (error) {
        return errMsg(error)
      }
    }
    const profiles: { id: string; kind: Config['harness']['implement']['kind'] }[] = []
    for (const id of names) {
      const kind = resolveProfileHarness(config, id)?.kind
      if (kind === undefined) return `Unknown profile ${id}`
      profiles.push({ id, kind })
    }
    // shortcut: an agentless issue workflow still holds a worker seat it never uses, give leases an optional worker if seats run short.
    const primary = names[0] ?? this.idleWorker(nodes, repoKey)
    const resolved = primary === undefined ? undefined : resolveProfileHarness(config, primary)
    if (primary === undefined || resolved === undefined)
      return 'No online execution node has a ready worker for this repository'
    const harness = { ...resolved, permissions: 'workspace-write' as const, extraArgs: [] }
    const rejected =
      workflow === undefined ? null : nodeWorkflowRejection(workflow, harness, standalone)
    if (rejected) return rejected
    const seat = harness.kind
    if (harness.model && readUsageHold(usageHoldKey(seat, harness.model, seat))) {
      return `Seat ${seat} is on a usage limit hold`
    }
    const setup = config.repo.setupCmd ?? null
    const setupDigest = setup === null ? null : createHash('sha256').update(setup).digest('hex')
    const run = this.opts.exec ?? defaultExec
    const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
    const baseBranch = config.repo.baseBranch
    let ref = await run(
      [
        'git',
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/remotes/${config.forge.remote}/${baseBranch}^{commit}`,
      ],
      { cwd: repoRoot },
    )
    if (ref.exitCode !== 0) {
      ref = await run(
        ['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch}^{commit}`],
        { cwd: repoRoot },
      )
    }
    const base = ref.stdout.trim()
    if (ref.exitCode !== 0 || !commit.test(base)) {
      return 'The controller cannot resolve the repository base commit'
    }
    return {
      nodes,
      repoKey,
      base,
      setupDigest,
      profiles,
      worker: { id: primary, name: primary },
      implement: { ...harness, seat },
    }
  }

  /** Queues a node run; a node claiming it calls `hostNodeRun` with the same payload. */
  private queueNodeRun(
    requirements: Requirements,
    task: TrackerTask | WorkflowTask,
    attempt: number,
    workflow: TaskWorkflow | undefined,
    workflowName: string | undefined,
  ): void {
    const { nodes, repoKey, base, setupDigest, profiles, worker, implement } = requirements
    const payload: QueuedPayload = {
      task,
      ...(workflow === undefined ? {} : { workflow }),
      ...(workflowName === undefined ? {} : { workflowName }),
      implement,
      worker,
      profiles,
    }
    nodes.enqueue(
      {
        repo: repoKey,
        taskId: task.id,
        attempt,
        workerId: worker.id,
        workerKind: implement.kind,
        profiles,
        setupDigest,
        seat: implement.seat,
        base,
        workspaceId: randomUUID(),
      },
      payload,
    )
  }

  /** Undoes a start whose task leaves the queue unclaimed or ends cancelled. */
  private release({ task }: QueuedPayload): Promise<void> {
    return 'inputs' in task ? Promise.resolve() : this.opts.tracker.release(task.id)
  }

  private hostNodeRun(payload: QueuedPayload, lease: NodeLease): NodeAttemptHost {
    const { config, exec, repoRoot, store, tracker, forge, nodes } = this.opts
    if (nodes === undefined) throw new Error('Node execution is unavailable')
    return createNodeAttemptHost(
      {
        store,
        tracker,
        config,
        exec: exec ?? defaultExec,
        repoRoot,
        forge,
        nodes,
        runs: this.runs,
        leaseHeartbeatMs: this.opts.leaseHeartbeatMs,
        release: (queued) => this.release(queued),
        openIssueMergeRequest: (task, call, leaseArg, signal) =>
          this.openIssueMergeRequest(task, call, leaseArg, signal),
        onTaskFinished: this.opts.onTaskFinished,
      },
      payload,
      lease,
    )
  }

  /** Publishes the node's patch as the issue's merge request, committed under the controller identity. */
  private async openIssueMergeRequest(
    task: TrackerTask,
    { branch, patch }: { branch: string; patch: string },
    lease: NodeLease,
    signal: AbortSignal,
  ) {
    const { config, exec, repoRoot, tracker, forge } = this.opts
    const { baseBranch: base } = config.repo
    if (branch !== task.workflowInputs?.BRANCH) throw new Error('BRANCH does not match the run')
    if (branch === base || branch.startsWith('-'))
      throw new Error('BRANCH must name a topic branch')
    const assertLive = () => signal.throwIfAborted()
    const worktree = await materializeNodeDelta({
      repoRoot,
      config,
      exec,
      pin: lease,
      delta: { baseCommit: lease.base, patch },
      taskId: task.id,
      branch,
      anyBranch: true,
      signal,
      assertLive,
    })
    const body = `${task.description}\n\n${tracker.kind === 'beads' ? 'Beads issue' : 'Tracker issue'}: ${task.id}`
    return commitAndPublish(
      worktree,
      `${task.title}\n\n${body}`,
      {
        cwd: worktree.path,
        branch,
        base,
        remote: config.forge.remote,
        title: task.title,
        body,
        labels: amagiLabels(task.type),
      },
      forge ?? makePrDriver(config.forge.kind, config.forge.remote, worktree.exec),
      assertLive,
    )
  }

  /** A configured profile some online node serving the repository has ready. */
  private idleWorker(nodes: NodeRegistry, repoKey: string): string | undefined {
    const ready = new Set(
      nodes
        .listCapabilities()
        .filter((node) => node.online && !node.revoked && node.repos.includes(repoKey))
        .flatMap(({ workers }) => workers.filter((worker) => worker.ready).map(({ id }) => id)),
    )
    return this.opts.config.profiles.find(({ profile_name }) => ready.has(profile_name))
      ?.profile_name
  }

  private async tryStart(
    taskId: string,
    opts: z.output<typeof RunSelection>,
    canStart?: () => boolean,
  ): Promise<StartResult> {
    const reject = (error: string) => ({ ok: false, status: 409, error }) as const
    const { store, tracker } = this.opts
    if (this.runs.has(taskId) || this.queuedRuns().some((entry) => entry.taskId === taskId))
      return reject(`Task ${taskId} is already running`)
    const previous = store.task(taskId)
    if (previous?.prNumber != null) return reject(`Task ${taskId} already has a pull request`)
    const requirements = await this.nodeRequirements(opts.workflow)
    if (typeof requirements === 'string') return reject(requirements)
    const ready = await tracker.ready(0)
    if (!ready.some(({ id }) => id === taskId)) return reject(`Task ${taskId} is not ready to run`)
    const disabled = 'Workflow trigger is no longer active'
    if (canStart?.() === false) return reject(disabled)
    if (this.disposing) return reject('Node execution is unavailable')
    const claimed = await tracker.claim(taskId)
    if (claimed === null) return reject('No ready task to claim')
    if (canStart?.() === false) {
      await tracker.release(claimed.id)
      return reject(disabled)
    }
    const values = { ...claimed.workflowInputs, ...opts.inputs }
    const env: Record<string, string> = {}
    for (const name of opts.workflow.inputs ?? []) {
      const value = values[name]
      if (value === undefined || value.length > 8192 || value.includes('\0')) {
        await tracker.release(claimed.id)
        return reject(value === undefined ? `Missing input ${name}` : `Invalid input ${name}`)
      }
      env[name] = value
    }
    const graph =
      issueWorkflowSteps(opts.workflow.graph) === undefined
        ? opts.workflow.graph
        : expandWorkflowGraph(opts.workflow.graph)
    try {
      this.queueNodeRun(
        requirements,
        opts.workflow.inputs === undefined ? claimed : { ...claimed, workflowInputs: env },
        previous?.attempt ?? 1,
        graph === opts.workflow.graph ? opts.workflow : { ...opts.workflow, graph },
        opts.workflowName,
      )
    } catch (error) {
      await tracker.release(claimed.id)
      if (error instanceof NodeProtocolError) return reject(errMsg(error))
      throw error
    }
    return { ok: true, taskId: claimed.id }
  }

  private standaloneWorkflowPlan(workflow: TaskWorkflow) {
    const incomplete = incompleteWorkflow(workflow)
    if (incomplete !== null) return incomplete.reason
    const graph = expandWorkflowGraph(workflow.graph)
    const start = graph.routes.start
    if (!graph.customOnly || start === undefined) {
      return 'Connect Start to a standalone workflow step'
    }
    const steps = new Map<string, WorkflowTask['steps'][number]>()
    const visit = (id: string): string | undefined => {
      if (steps.has(id)) return
      const step = graph.steps?.find((item) => item.id === id)
      if (step === undefined) return `Unknown workflow step ${id}`
      if (step.kind !== 'agent' && step.kind !== 'human' && step.kind !== 'terminal') {
        return `${step.title} needs an existing task or tracker issue`
      }
      steps.set(id, { id, title: step.title, kind: step.kind })
      return (
        (step.next === undefined ? undefined : visit(step.next)) ??
        (step.failed === undefined ? undefined : visit(step.failed))
      )
    }
    const error = visit(start)
    if (error !== undefined) return error
    return { graph, steps: [...steps.values()] }
  }

  startWorkflow(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
  ): Promise<StartResult> {
    return this.serialize(() => this.tryStartWorkflow(name, workflow, inputs))
  }

  private async tryStartWorkflow(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
  ): Promise<StartResult> {
    const reject = (error: string) => ({ ok: false, status: 409, error }) as const
    const plan = this.standaloneWorkflowPlan(workflow)
    if (typeof plan === 'string') return reject(plan)
    const { graph, steps } = plan
    const requirements = await this.nodeRequirements(workflow, true)
    if (typeof requirements === 'string') return reject(requirements)
    const id = `task-${crypto.randomUUID()}`
    const title =
      inputs.TOPIC === undefined
        ? name
        : inputs.TOPIC.trim() || inputs.DESCRIPTION?.trim().split(/\s+/, 6).join(' ') || name
    try {
      this.queueNodeRun(
        requirements,
        { id, title, inputs, steps },
        1,
        graph === workflow.graph ? workflow : { ...workflow, graph },
        name,
      )
    } catch (error) {
      if (error instanceof NodeProtocolError) return reject(errMsg(error))
      throw error
    }
    return { ok: true, taskId: id }
  }

  async stop(taskId: string): Promise<StopResult> {
    const queued = this.queuedRuns().find((entry) => entry.taskId === taskId)
    if (queued !== undefined && this.opts.nodes?.dequeue(this.opts.repoKey ?? '', taskId)) {
      rmSync(taskSnapshotDir(taskId), { recursive: true, force: true })
      await this.release(queued.payload as QueuedPayload)
      return { ok: true, taskId }
    }
    const entry = this.runs.get(taskId)
    if (entry === undefined) {
      return { ok: false, status: 404, error: `task ${taskId} is not running here` }
    }
    entry.cancel()
    await entry.done
    return { ok: true, taskId }
  }

  /** Cancels live node runs. Queued tasks stay queued for the next controller. */
  async dispose(): Promise<void> {
    this.disposing = true
    this.unclaim()
    await this.launchQueue
    const runs = [...this.runs.values()]
    for (const run of runs) run.cancel()
    await Promise.all(runs.map(({ done }) => done))
  }

  intervene(taskId: string, request: WorkflowIntervention): InterventionResult {
    const entry = this.runs.get(taskId)
    if (entry === undefined) {
      return { ok: false, status: 404, error: `task ${taskId} is not running here` }
    }
    const step = entry.step
    const fits =
      step !== null &&
      step.id === request.stepId &&
      ('message' in request
        ? step.state === 'waitingForReply' ||
          (step.state === 'waitingForOpening' && request.action === 'reply')
        : request.action === 'pause'
          ? step.state === 'running'
          : step.state === 'paused')
    if (!fits) {
      return {
        ok: false,
        status: 409,
        error: 'the workflow step changed or is not ready for this action',
      }
    }
    entry.interventions.push(request)
    // The node applies it at its next renewal; until it reports a new step, do not accept another.
    entry.step = null
    return { ok: true, taskId }
  }

  async retryNow(taskId: string): Promise<StopResult> {
    return { ok: false, status: 404, error: `task ${taskId} is not running here` }
  }
}
