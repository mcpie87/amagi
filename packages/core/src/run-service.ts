import { createHash, randomUUID } from 'node:crypto'
import * as z from 'zod'
import { type Config, HarnessKind, resolveHarnessKind, resolveProfileHarness } from './config.ts'
import type { Diagnostic } from './diagnose.ts'
import type { PrDriver } from './drivers/pr.ts'
import type { Harness, Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { exec as defaultExec, type Exec } from './exec.ts'
import { makeHarness } from './factory.ts'
import { materializeNodeDelta, publishNodePullRequest } from './node-publish.ts'
import { type NodeLease, NodeProtocolError, type NodeRegistry } from './node-registry.ts'
import { processTreeStats } from './process.ts'
import { createRemoteTaskWorkspace, NodeExecutionLostError } from './remote-task-workspace.ts'
import { Runner, type RunnerDeps, type RunOnceResult, type WorkflowTask } from './runner.ts'
import type { Store } from './store/store.ts'
import { nodeWorkflowRejection } from './task-workspace.ts'
import { readUsageHold, usageHoldKey } from './usage-hold.ts'
import {
  expandWorkflowGraph,
  TaskWorkflow,
  usesIssueWorkflowFeatures,
  type WorkflowAgentStep,
  type WorkflowIntervention,
  workflowDemoStep,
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
  /** Kept for older status consumers. Task launches are manual. */
  autoQueue: boolean
  fleet?: FleetWorkerStatus[]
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

const RunSelection = z.object({
  harness: HarnessKind,
  model: z.string().trim().min(1),
  effort: z.string().trim().min(1).optional(),
  workflow: TaskWorkflow,
  workflowName: z.string().trim().min(1).optional(),
})

export type RunOptions = z.input<typeof RunSelection>
export type WorkflowLaunchOptions = {
  harness?: RunOptions['harness'] | undefined
  model?: string | undefined
  effort?: string | undefined
}

export type NodeAssignment = { nodeId: string; workerId: string }
type NodeLaunchOptions = {
  workflow: TaskWorkflow
  workflowName?: string
  assignment: NodeAssignment
}
type LiveNodeRun = {
  workspace: NonNullable<RunnerDeps['nodeWorkspace']>
  worker: { id: string; name: string }
  release(): Promise<void>
}

/** The slice of RunService the HTTP layer depends on, so tests can stub it. */
export interface RunServiceApi {
  status(): Promise<RunnerStatus>
  start(taskId: string, opts: RunOptions, canStart?: () => boolean): Promise<StartResult>
  startOnNode?(taskId: string, opts: NodeLaunchOptions): Promise<StartResult>
  nodeRejection?(
    assignment: NodeAssignment,
    workflow: TaskWorkflow,
    standalone?: boolean,
  ): Promise<string | null>
  startWorkflow?(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
    opts?: WorkflowLaunchOptions,
  ): StartResult
  startWorkflowOnNode?(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
    assignment: NodeAssignment,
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
  /** Defaults to makeHarness; tests stub it to capture the resolved config. */
  makeHarness?: (cfg: Config['harness']['implement']) => Harness
  /** Failed non-advisory checks refuse a claim for the selected harness. */
  readiness?: (implement: Config['harness']['implement']) => Promise<Diagnostic[]>
  /** Called after each runner finishes, with its final projected task. */
  onTaskFinished?: (result: NonNullable<RunOnceResult>) => void | Promise<void>
  /**
   * Seat occupancy shared across repositories and execution nodes.
   * Maps seats to their current holders.
   */
  seats?: Pick<Map<string, string>, 'get' | 'has' | 'set' | 'delete'>
}

/** Long-lived runner behind `amagi serve`. Only explicit starts can claim tasks. */
export class RunService implements RunServiceApi {
  private readonly runs = new Map<
    string,
    {
      runner: Runner
      startedAt: number
      done: Promise<RunOnceResult>
      implement: Config['harness']['implement'] & { seat: string }
      node?: LiveNodeRun
    }
  >()
  /** Serializes launches so two concurrent requests cannot claim the same task. */
  private launchQueue: Promise<void> = Promise.resolve()
  private readonly seats: NonNullable<RunServiceOptions['seats']>
  private disposing = false

  constructor(private readonly opts: RunServiceOptions) {
    this.seats = opts.seats ?? new Map()
  }

  async status(): Promise<RunnerStatus> {
    const running = [...this.runs.keys()]
    const selectableSeats = new Set<string>()
    const { implement } = this.opts.config.harness
    for (const kind of HarnessKind.options) {
      const seat = kind === implement.kind ? (implement.seat ?? kind) : kind
      for (const slot of this.seatSlots(seat)) selectableSeats.add(slot)
    }
    for (const run of this.runs.values()) selectableSeats.add(run.implement.seat)
    const totalSeats = selectableSeats.size
    let busySeats = 0
    for (const seat of selectableSeats) {
      if (this.seats.has(seat)) busySeats++
    }
    const capacity = totalSeats - busySeats
    const startedAt: Record<string, number> = {}
    const resources: Record<string, RunnerResource> = {}
    const tasks: Record<string, RunnerTask> = {}
    await Promise.all(
      running.map(async (id) => {
        const entry = this.runs.get(id)
        if (entry === undefined) return
        startedAt[id] = entry.startedAt
        const pid = entry.runner.currentPid()
        if (pid !== null && pid !== undefined && pid > 0) {
          resources[id] = await processTreeStats(pid)
        }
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
        const activeStep = entry.runner.currentWorkflowStep()
        tasks[id] = {
          title: task?.title ?? id,
          workerId: entry.node?.worker.id ?? null,
          workerName: entry.node?.worker.name ?? null,
          adHoc: entry.node === undefined,
          ...(entry.node === undefined ? {} : { nodeId: entry.node.workspace.nodeId }),
          seat: entry.implement.seat,
          waitingOnSeat,
          ...(waitingSeatEvent === undefined ? {} : { waitingSince: waitingSeatEvent.ts }),
          ...(latestAgentStart === undefined ? {} : { agentStartedAt: latestAgentStart.ts }),
          harness: entry.implement.kind,
          model: agent?.model ?? entry.implement.model ?? null,
          effort: agent?.effort ?? entry.implement.effort ?? null,
          ...(activeStep === null ? {} : { activeStep }),
        }
      }),
    )
    return {
      name: this.opts.repoName,
      available: capacity > 0,
      capacity,
      busySeats,
      totalSeats,
      running,
      startedAt,
      resources,
      tasks,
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
    if (workflowDemoStep(selection.data.workflow.graph)) {
      return Promise.resolve({
        ok: false,
        status: 409,
        error: 'Demo recordings must start from a task with a worktree',
      })
    }
    if (usesIssueWorkflowFeatures(selection.data.workflow)) {
      return Promise.resolve({
        ok: false,
        status: 409,
        error: 'Choose an issue workflow on the task',
      })
    }
    if (selection.data.workflow.graph.customOnly) {
      return Promise.resolve({
        ok: false,
        status: 409,
        error: 'Choose a workflow with a task runner pipeline',
      })
    }
    const result = this.launchQueue.then(() =>
      this.tryStart(taskId.trim(), selection.data, canStart),
    )
    this.launchQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  startOnNode(taskId: string, opts: NodeLaunchOptions): Promise<StartResult> {
    const result = this.launchQueue.then(() => this.tryStartOnNode(taskId, opts))
    this.launchQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async nodeRejection(
    assignment: NodeAssignment,
    workflow: TaskWorkflow,
    standalone = false,
  ): Promise<string | null> {
    const selection = await this.nodeSelection(assignment, workflow, standalone)
    return typeof selection === 'string' ? selection : null
  }

  private async nodeSelection(
    { nodeId, workerId }: NodeAssignment,
    workflow: TaskWorkflow,
    standalone = false,
  ) {
    const { nodes, repoKey, repoRoot, config } = this.opts
    if (!nodes || !repoKey || this.disposing) return 'Node execution is unavailable'
    if (!standalone && usesIssueWorkflowFeatures(workflow))
      return 'Node execution requires a tracker-backed coding workflow'
    const profile = config.profiles.find(({ profile_name }) => profile_name === workerId)
    if (profile === undefined) return 'Select a defined profile'
    const resolved = resolveProfileHarness(config, profile)
    if (resolved === undefined) return 'Select a defined profile'
    const harness = { ...resolved, permissions: 'workspace-write' as const, extraArgs: [] }
    const rejected = nodeWorkflowRejection(workflow, harness, standalone)
    if (rejected) return rejected
    const kind = harness.kind
    const node = nodes.readCapabilities(nodeId)
    if (!node || node.revoked) return 'Execution node is not enrolled or has been revoked'
    if (!node.allowedRepos.includes(repoKey) || !node.allowedWorkers.includes(workerId)) {
      return 'Execution node is not allowed to use this repository and profile'
    }
    if (!node.online) return 'Execution node is offline'
    if (node.draining) return 'Execution node is draining'
    if (!node.repos.includes(repoKey)) return 'The node has no usable mirror for this repository'
    const capability = node.workers.find(({ id }) => id === workerId)
    if (!capability?.ready)
      return capability?.reason ?? 'The node has not advertised a ready profile for this profile'
    if (capability.kind !== kind)
      return 'The node profile does not match the selected profile harness'
    if (nodes.listAssignments().filter((entry) => entry.nodeId === nodeId).length >= node.slots) {
      return 'All execution node slots are busy'
    }
    const seat = harness.kind
    if (harness.model && readUsageHold(usageHoldKey(kind, harness.model, seat))) {
      return `Seat ${seat} is on a usage limit hold`
    }
    const setup = config.repo.setupCmd ?? null
    const setupDigest = setup === null ? null : createHash('sha256').update(setup).digest('hex')
    if (node.repoSetup?.[repoKey] !== setupDigest)
      return 'The node setup command does not match the repository configuration'
    const run = this.opts.exec ?? defaultExec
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
    if (ref.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) {
      return 'The controller cannot resolve the repository base commit'
    }
    if (node.repoBases?.[repoKey] !== undefined && !node.repoBases[repoKey].includes(base))
      return 'The node mirror does not advertise the pinned base commit'
    return {
      nodes,
      repoKey,
      base,
      setupDigest,
      worker: { id: profile.profile_name, name: profile.profile_name },
      implement: { ...harness, kind, seat },
    }
  }

  private async tryStartOnNode(taskId: string, opts: NodeLaunchOptions): Promise<StartResult> {
    const reject = (error: string) => ({ ok: false, status: 409, error }) as const
    const { config, exec, repoRoot, store, tracker } = this.opts
    if (this.runs.has(taskId)) return reject(`Task ${taskId} is already running`)
    const previous = store.task(taskId)
    if (previous?.prNumber != null) return reject(`Task ${taskId} already has a pull request`)
    if (previous?.worktree != null)
      return reject('Reset the existing local attempt before selecting a node')
    const selected = await this.nodeSelection(opts.assignment, opts.workflow)
    if (typeof selected === 'string') return reject(selected)
    const { nodes, repoKey, base, setupDigest, worker, implement } = selected
    const ready = await tracker.ready(0)
    if (!ready.some(({ id }) => id === taskId)) return reject(`Task ${taskId} is not ready to run`)
    let pin: NodeLease | undefined
    let claimed: TrackerTask | null = null
    let started = false
    try {
      if (this.disposing) return reject('Node execution is unavailable')
      const { nodeId, workerId } = opts.assignment
      const workspaceId = randomUUID()
      const binding = nodes.queue({
        nodeId,
        repo: repoKey,
        taskId,
        attempt: previous?.attempt ?? 1,
        workerId,
        workerKind: implement.kind,
        setupDigest,
        seat: implement.seat,
        base,
        workspaceId,
      })
      pin = binding
      const remote = createRemoteTaskWorkspace(nodes, binding, {
        store,
        tracker,
        questionTimeoutMs: config.loop.questionTimeoutSec * 1000,
      })
      remote.assertLive()
      claimed = await tracker.claim(taskId)
      if (claimed === null) return reject('No ready task to claim')
      if (this.disposing) return reject('Node execution is unavailable')
      remote.assertLive()
      this.launch(
        claimed,
        makeHarness(implement),
        implement,
        opts.workflow,
        '',
        opts.workflowName,
        {
          worker,
          workspace: {
            nodeId,
            repoKey,
            baseCommit: base,
            executionNode: { nodeId, workspaceId, workerId, seat: binding.seatKey },
            backend: remote.backend,
            assertLive: remote.assertLive,
            materializeForPublish: (delta, input) =>
              materializeNodeDelta({
                ...input,
                repoRoot,
                config,
                exec,
                pin: binding,
                delta,
                assertLive: remote.assertLive,
              }),
            publish: (forge, opts, exec, assertLive) =>
              publishNodePullRequest({ forge, opts, exec, assertLive }),
          },
          async release() {
            await remote.close()
          },
        },
      )
      started = true
      return { ok: true, taskId: claimed.id }
    } catch (error) {
      if (error instanceof NodeProtocolError || error instanceof NodeExecutionLostError)
        return reject(errMsg(error))
      throw error
    } finally {
      if (!started) {
        if (pin) nodes.cancel(pin.leaseId)
        if (claimed) await tracker.release(claimed.id)
      }
    }
  }

  private standaloneWorkflowPlan(workflow: TaskWorkflow) {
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
    opts: WorkflowLaunchOptions = {},
  ): StartResult {
    const plan = this.standaloneWorkflowPlan(workflow)
    if (typeof plan === 'string') return { ok: false, status: 409, error: plan }
    const { graph, steps } = plan

    const implement = resolveHarnessKind(
      this.opts.config,
      opts.harness ?? this.opts.config.harness.implement.kind,
    )
    const baseSeat = implement.seat ?? implement.kind
    const seat = this.seatSlots(baseSeat).find((candidate) => !this.seats.has(candidate))
    if (seat === undefined) return { ok: false, status: 409, error: `seat ${baseSeat} is busy` }
    const selected = {
      ...implement,
      model: opts.model ?? implement.model,
      effort: opts.effort ?? implement.effort,
      seat,
    }
    const harness = (this.opts.makeHarness ?? makeHarness)(selected)
    const id = `task-${crypto.randomUUID()}`
    const title =
      inputs.TOPIC === undefined
        ? name
        : inputs.TOPIC.trim() || inputs.DESCRIPTION?.trim().split(/\s+/, 6).join(' ') || name
    const holder = `${this.opts.repoName}/${id}`
    this.seats.set(seat, holder)
    this.launch(
      { id, title, inputs, steps },
      harness,
      selected,
      graph === workflow.graph ? workflow : { ...workflow, graph },
      holder,
      name,
    )
    return { ok: true, taskId: id }
  }

  startWorkflowOnNode(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
    assignment: NodeAssignment,
  ): Promise<StartResult> {
    const result = this.launchQueue.then(() =>
      this.tryStartWorkflowOnNode(name, workflow, inputs, assignment),
    )
    this.launchQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async tryStartWorkflowOnNode(
    name: string,
    workflow: TaskWorkflow,
    inputs: Record<string, string>,
    assignment: NodeAssignment,
  ): Promise<StartResult> {
    const reject = (error: string) => ({ ok: false, status: 409, error }) as const
    const plan = this.standaloneWorkflowPlan(workflow)
    if (typeof plan === 'string') return reject(plan)
    const { graph, steps } = plan
    const selected = await this.nodeSelection(assignment, workflow, true)
    if (typeof selected === 'string') return reject(selected)
    const { nodes, repoKey, base, setupDigest, worker, implement } = selected
    const { config, exec, repoRoot, store, tracker } = this.opts
    const id = `task-${crypto.randomUUID()}`
    const title =
      inputs.TOPIC === undefined
        ? name
        : inputs.TOPIC.trim() || inputs.DESCRIPTION?.trim().split(/\s+/, 6).join(' ') || name
    let pin: NodeLease | undefined
    let started = false
    try {
      if (this.disposing) return reject('Node execution is unavailable')
      const { nodeId, workerId } = assignment
      const workspaceId = randomUUID()
      const binding = nodes.queue({
        nodeId,
        repo: repoKey,
        taskId: id,
        attempt: 1,
        workerId,
        workerKind: implement.kind,
        setupDigest,
        seat: implement.seat,
        base,
        workspaceId,
      })
      pin = binding
      const remote = createRemoteTaskWorkspace(nodes, binding, {
        store,
        tracker,
        questionTimeoutMs: config.loop.questionTimeoutSec * 1000,
      })
      remote.assertLive()
      if (this.disposing) return reject('Node execution is unavailable')
      this.launch(
        { id, title, inputs, steps },
        makeHarness(implement),
        implement,
        graph === workflow.graph ? workflow : { ...workflow, graph },
        '',
        name,
        {
          worker,
          workspace: {
            nodeId,
            repoKey,
            baseCommit: base,
            executionNode: { nodeId, workspaceId, workerId, seat: binding.seatKey },
            backend: remote.backend,
            assertLive: remote.assertLive,
            materializeForPublish: (delta, input) =>
              materializeNodeDelta({
                ...input,
                repoRoot,
                config,
                exec,
                pin: binding,
                delta,
                assertLive: remote.assertLive,
              }),
            publish: (forge, opts, exec, assertLive) =>
              publishNodePullRequest({ forge, opts, exec, assertLive }),
          },
          async release() {
            await remote.close()
          },
        },
      )
      started = true
      return { ok: true, taskId: id }
    } catch (error) {
      if (error instanceof NodeProtocolError || error instanceof NodeExecutionLostError)
        return reject(errMsg(error))
      throw error
    } finally {
      if (!started && pin) nodes.cancel(pin.leaseId)
    }
  }

  private seatSlots(seat: string): string[] {
    return [seat]
  }

  private async tryStart(
    taskId: string,
    opts: z.output<typeof RunSelection>,
    canStart?: () => boolean,
  ): Promise<StartResult> {
    if (this.disposing) return { ok: false, status: 409, error: 'Runner service is stopping' }
    if (
      this.opts.nodes
        ?.listAssignments()
        .some((entry) => entry.repo === this.opts.repoKey && entry.taskId === taskId)
    ) {
      return { ok: false, status: 409, error: 'The execution node has not released this task' }
    }
    const base = resolveHarnessKind(this.opts.config, opts.harness)
    const implement = { ...base, model: opts.model, effort: opts.effort ?? base.effort }
    const failed = ((await this.opts.readiness?.(implement)) ?? []).filter(
      (check) => !check.ok && check.advisory !== true,
    )
    if (failed.length > 0) {
      const checks = failed.map((check) =>
        check.detail === undefined ? check.name : `${check.name} (${check.detail})`,
      )
      const error = `repository is not ready: ${checks.join('; ')}`
      return { ok: false, status: 409, error }
    }
    if (this.runs.has(taskId)) {
      return { ok: false, status: 409, error: `task ${taskId} is already running` }
    }
    if (this.opts.store.task(taskId)?.prNumber != null) {
      return { ok: false, status: 409, error: `task ${taskId} already has a pull request` }
    }
    const baseSeat = implement.seat ?? implement.kind
    const seat = this.seatSlots(baseSeat).find((candidate) => !this.seats.has(candidate))
    if (seat === undefined) {
      return { ok: false, status: 409, error: `seat ${baseSeat} is busy` }
    }
    const activeHold = readUsageHold(usageHoldKey(implement.kind, opts.model, seat))
    if (activeHold) {
      const expiry = new Date(activeHold.expiresAt).toLocaleString()
      const error = `${activeHold.harness}+${activeHold.model} usage limit hold until ${expiry}`
      return { ok: false, status: 409, error }
    }
    // Hold the seat across tracker awaits so another repository cannot take it.
    const holder = `${this.opts.repoName}/${taskId}`
    this.seats.set(seat, holder)
    try {
      const ready = await this.opts.tracker.ready(0)
      if (!ready.some((task) => task.id === taskId)) {
        return { ok: false, status: 409, error: `task ${taskId} is not ready to run` }
      }
      const selected = { ...implement, seat }
      const harness = (this.opts.makeHarness ?? makeHarness)(selected)
      const disabled = {
        ok: false,
        status: 409,
        error: 'Workflow trigger is no longer active',
      } as const
      if (canStart?.() === false) return disabled
      const task = await this.opts.tracker.claim(taskId)
      if (task === null) return { ok: false, status: 409, error: 'no ready task to claim' }
      if (canStart?.() === false) {
        await this.opts.tracker.release(task.id)
        return disabled
      }
      this.launch(task, harness, selected, opts.workflow, holder, opts.workflowName)
      return { ok: true, taskId: task.id }
    } finally {
      if (!this.runs.has(taskId) && this.seats.get(seat) === holder) this.seats.delete(seat)
    }
  }

  async stop(taskId: string): Promise<StopResult> {
    const entry = this.runs.get(taskId)
    if (entry === undefined) {
      return { ok: false, status: 404, error: `task ${taskId} is not running here` }
    }
    entry.runner.cancel()
    await entry.done
    return { ok: true, taskId }
  }

  async dispose(): Promise<void> {
    this.disposing = true
    await this.launchQueue
    const runs = [...this.runs.values()]
    for (const { runner } of runs) runner.cancel()
    await Promise.all(runs.map(({ done }) => done))
  }

  intervene(taskId: string, request: WorkflowIntervention): InterventionResult {
    const entry = this.runs.get(taskId)
    if (entry === undefined) {
      return { ok: false, status: 404, error: `task ${taskId} is not running here` }
    }
    if (!entry.runner.intervene(taskId, request)) {
      return {
        ok: false,
        status: 409,
        error: 'the workflow step changed or is not ready for this action',
      }
    }
    return { ok: true, taskId }
  }

  async retryNow(taskId: string): Promise<StopResult> {
    const entry = this.runs.get(taskId)
    if (entry === undefined) {
      return { ok: false, status: 404, error: `task ${taskId} is not running here` }
    }
    entry.runner.retryNow()
    return { ok: true, taskId }
  }

  private launch(
    task: TrackerTask | WorkflowTask,
    harness: Harness,
    implement: Config['harness']['implement'] & { seat: string },
    workflow: TaskWorkflow,
    holder: string,
    workflowName: string | undefined,
    node?: LiveNodeRun,
  ): void {
    const { store, tracker, config, repoRoot, repoName, exec, forge } = this.opts
    const runner = new Runner({
      store,
      tracker,
      harness,
      config: {
        ...config,
        review: { ...config.review },
        harness: { ...config.harness, implement },
      },
      workflow,
      workflowName,
      repoRoot,
      repoName,
      ...(node === undefined
        ? {}
        : { nodeWorkspace: node.workspace, workerName: node.worker.name }),
      // A server-side run has the ask and git-request channels to POST to.
      channel: node === undefined,
      ...(node === undefined
        ? {
            holdDiscussionSeat: (held: boolean) => {
              const owner = this.seats.get(implement.seat)
              if (!held) {
                if (owner === holder) this.seats.delete(implement.seat)
              } else {
                if (owner !== undefined && owner !== holder) return false
                this.seats.set(implement.seat, holder)
              }
              return true
            },
          }
        : {}),
      exec,
      forge,
    })
    const done = ('inputs' in task ? runner.runWorkflowTask(task) : runner.runClaimed(task))
      .then(async (result) => {
        try {
          if (result !== null) await this.opts.onTaskFinished?.(result)
        } catch (err) {
          console.warn(`completion notification failed for ${task.id}: ${String(err)}`)
        }
        return result
      })
      // An unhandled rejection exits Bun, taking every repo's runs with it.
      .catch((err) => {
        console.error(`run for ${task.id} failed: ${String(err)}`)
        return null
      })
      .finally(async () => {
        try {
          await node?.release()
        } catch (error) {
          store.append(task.id, {
            type: 'error',
            fatal: false,
            message: `Node cleanup: ${errMsg(error)}`,
          })
        } finally {
          this.runs.delete(task.id)
          if (node === undefined && this.seats.get(implement.seat) === holder)
            this.seats.delete(implement.seat)
        }
      })
    this.runs.set(task.id, {
      runner,
      startedAt: Date.now(),
      done,
      implement,
      ...(node === undefined ? {} : { node }),
    })
  }
}
