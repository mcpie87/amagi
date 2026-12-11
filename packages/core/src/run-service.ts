import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import * as z from 'zod'
import { type Config, HarnessKind, resolveGroupProfile, resolveProfileHarness } from './config.ts'
import { amagiLabels, makePrDriver, type PrDriver } from './drivers/pr.ts'
import type { Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { canTransition, type EventBody, isTerminal } from './events.ts'
import { exec as defaultExec, type Exec, execOk } from './exec.ts'
import {
  MAX_UPLOAD_BYTES,
  type NodeTrackerCall,
  nodeSnapshotFile,
  SNAPSHOT_BUNDLE,
  SNAPSHOT_SESSION,
} from './node-protocol.ts'
import { materializeNodeDelta, publishNodePullRequest } from './node-publish.ts'
import {
  type NodeAttemptHost,
  type NodeLease,
  NodeProtocolError,
  type NodeRegistry,
} from './node-registry.ts'
import { runStateDir } from './paths.ts'
import { Lease, type RunOnceResult, type WorkflowTask } from './runner.ts'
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

type Requirements = Exclude<Awaited<ReturnType<RunService['nodeRequirements']>>, string>
/** What a queued task is persisted with, so a restarted controller can host its claim. */
type QueuedPayload = {
  task: TrackerTask | WorkflowTask
  workflow?: TaskWorkflow
  workflowName?: string
  implement: Requirements['implement']
  worker: Requirements['worker']
  /** Profiles the workflow needs, kept so a lost lease can requeue with them. */
  profiles?: Requirements['profiles']
}

/** Where a task's latest snapshot (incremental bundles and session files) waits on the controller. */
const taskSnapshotDir = (taskId: string): string => join(runStateDir(taskId), 'snapshot')

function snapshotFiles(dir: string): { bundles: number; sessions: string[] } {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { bundles: 0, sessions: [] }
  }
  let bundles = 0
  for (const name of names) {
    const match = /^(\d{4})\.bundle$/.exec(name)
    if (match) bundles = Math.max(bundles, Number(match[1]))
  }
  const sessions = names
    .filter((name) => SNAPSHOT_SESSION.test(name))
    .sort((a, b) => statSync(join(dir, a)).mtimeMs - statSync(join(dir, b)).mtimeMs)
    .slice(-16)
  return { bundles, sessions }
}

/** The slice of RunService the HTTP layer depends on, so tests can stub it. */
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
  private readonly runs = new Map<
    string,
    {
      cancel(): void
      /** The step the node last reported, and interventions waiting for its next renewal. */
      step: WorkflowAgentStep | null
      interventions: WorkflowIntervention[]
      startedAt: number
      done: Promise<unknown>
      implement: Requirements['implement']
      nodeId: string
      worker: Requirements['worker']
    }
  >()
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
      {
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
    const kind = harness.kind
    const seat = harness.kind
    if (harness.model && readUsageHold(usageHoldKey(kind, harness.model, seat))) {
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
      implement: { ...harness, kind, seat },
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

  /**
   * The controller side of a claimed node run: the node runs the whole workflow, and the
   * controller records its events, relays answers, keeps the tracker claim and publishes.
   */
  private hostNodeRun(payload: QueuedPayload, lease: NodeLease): NodeAttemptHost {
    const { task, workflow, workflowName, implement, worker } = payload
    const { config, exec, repoRoot, store, tracker, forge } = this.opts
    const nodes = this.opts.nodes
    if (nodes === undefined) throw new Error('Node execution is unavailable')
    const { leaseId } = lease
    const nodeSeqs = new Set<number>()
    let claimSeq: number | null = null
    const done = Promise.withResolvers<void>()
    const claim = new Lease(
      'inputs' in task ? null : tracker,
      store,
      task.id,
      this.opts.leaseHeartbeatMs,
    )
    claim.start()
    const watch = setInterval(() => {
      if (claim.isLost || (claimSeq !== null && store.claimReplaced(task.id, claimSeq)))
        nodes.cancel(leaseId)
      // Reading the lease expires it once its node stopped renewing, which ends this run.
      else nodes.readLease(leaseId)
    }, 5_000)
    const unsubscribe = store.subscribe((event) => {
      if (event.taskId === task.id && event.type === 'question.answered')
        nodes.answerParked(leaseId)
    })
    const run = {
      cancel: () => void nodes.cancel(leaseId),
      step: null as WorkflowAgentStep | null,
      interventions: [] as WorkflowIntervention[],
      startedAt: Date.now(),
      done: done.promise,
      implement,
      nodeId: lease.nodeId,
      worker,
    }
    this.runs.set(task.id, run)
    // Proposals this run filed, which it may read and edit besides its own task.
    const proposals = new Set<string>()
    const own = (id: string) => {
      if (id !== task.id && !proposals.has(id))
        throw new NodeProtocolError(403, 'the run may only touch its task and its proposals')
    }
    const issueSteps = new Set(
      [...((workflow && issueWorkflowSteps(workflow.graph)?.values()) ?? [])].map(
        ({ kind }) => kind,
      ),
    )
    // Snapshots the node is sending, by file name, with the bytes received so far.
    const uploads = new Map<string, number>()
    const snapshotDir = taskSnapshotDir(task.id)
    /** The lost attempt's last agent results, as context for rerunning its step without its session. */
    const snapshotHandoff = (): string => {
      const summaries: string[] = []
      for (const event of store.events({ taskId: task.id, limit: 1_000_000 })) {
        if (
          event.type === 'agent.stream' &&
          event.event.kind === 'result' &&
          event.event.summary?.trim()
        )
          summaries.push(event.event.summary.trim())
        else if (event.type === 'workflow.step.finished' && event.output?.trim())
          summaries.push(event.output.trim())
      }
      return summaries.slice(-3).join('\n\n').slice(-60_000)
    }
    let mergeRequest: string | undefined
    const openedMergeRequest = () => mergeRequest ?? store.task(task.id)?.prUrl ?? undefined
    return {
      spec: () => ({
        task: { ...task },
        ...(workflow === undefined ? {} : { workflow: { ...workflow } }),
        ...(workflowName === undefined ? {} : { workflowName }),
        config: { ...config, harness: { ...config.harness, implement } },
        // shortcut: the whole log minus agent output travels on every fetch, page it if specs grow large.
        // Events recorded before demo recording was removed are dropped: the node spec schema no longer accepts them.
        events: store
          .events({ taskId: task.id, limit: 1_000_000, withoutAgentLog: true })
          .filter(({ seq }) => !nodeSeqs.has(seq))
          .filter(({ type }) => (type as string) !== 'demo.recorded')
          .map(({ seq: _, ts: __, taskId: ___, ...body }) => body as EventBody),
        tracker: { create: tracker.capabilities.create, edit: tracker.capabilities.edit },
        ...(() => {
          const { bundles, sessions } = snapshotFiles(snapshotDir)
          return bundles === 0
            ? {}
            : { snapshot: { bundles, sessions, handoff: snapshotHandoff() } }
        })(),
      }),
      heartbeat: (step) => {
        run.step = step
        return run.interventions.splice(0)
      },
      tracker: async (call: NodeTrackerCall, signal) => {
        if ('inputs' in task) throw new NodeProtocolError(409, 'the task has no tracker issue')
        switch (call.op) {
          case 'get':
            own(call.id)
            return tracker.get(call.id)
          case 'comment':
            own(call.id)
            return tracker.comment(call.id, call.body)
          case 'updateTask':
            own(call.id)
            return tracker.updateTask(call.id, call.input)
          case 'createTask': {
            own(call.input.parent)
            const created = await tracker.createTask(call.input)
            proposals.add(created.id)
            return created
          }
          case 'openMergeRequest':
          case 'closeIssue': {
            if (call.id !== task.id || !issueSteps.has(call.op))
              throw new NodeProtocolError(403, 'the workflow has no such step for this task')
            try {
              if (call.op === 'closeIssue') {
                if (issueSteps.has('openMergeRequest') && openedMergeRequest() === undefined)
                  throw new Error('Issue left unclosed because no merge request was opened')
                const url = openedMergeRequest()
                await tracker.close(task.id, url ? `Workflow opened ${url}` : 'Workflow completed')
                return null
              }
              if (openedMergeRequest() !== undefined)
                throw new Error('This run already opened a merge request')
              const pr = await this.openIssueMergeRequest(task, call, lease, signal)
              mergeRequest = pr.url
              return { url: pr.url, number: pr.number }
            } catch (error) {
              if (error instanceof NodeProtocolError) throw error
              return { error: errMsg(error) }
            }
          }
        }
      },
      events: (bodies) => {
        for (const body of bodies) {
          const { seq } = store.append(task.id, body)
          nodeSeqs.add(seq)
          if (claimSeq === null && (body.type === 'task.claimed' || body.type === 'task.created'))
            claimSeq = seq
        }
      },
      parked: () => {
        // The answer can land between the question reaching the controller and the park.
        if (store.openQuestions(task.id).length === 0) nodes.answerParked(leaseId)
      },
      publish: async (request, signal) => {
        const { branch } = request
        const worktree = await materializeNodeDelta({
          repoRoot,
          config,
          exec,
          pin: lease,
          delta: { baseCommit: lease.base, patch: request.patch },
          taskId: task.id,
          branch,
          signal,
          assertLive: () => signal.throwIfAborted(),
        })
        try {
          await execOk(worktree.exec, ['git', 'commit', '--quiet', '-F', '-'], {
            cwd: worktree.path,
            stdin: request.message,
          })
          return await publishNodePullRequest({
            forge: forge ?? makePrDriver(config.forge.kind, config.forge.remote, worktree.exec),
            opts: {
              cwd: worktree.path,
              branch,
              base: config.repo.baseBranch,
              remote: config.forge.remote,
              title: request.title,
              body: request.body,
              labels: request.labels,
            },
            exec: worktree.exec,
            assertLive: () => signal.throwIfAborted(),
          })
        } finally {
          await worktree.release()
        }
      },
      upload: async ({ name, offset, data, done }) => {
        const dir = snapshotDir
        const path = join(dir, name)
        const chunk = Buffer.from(data, 'base64')
        if (offset === 0) {
          mkdirSync(dir, { recursive: true })
          rmSync(path, { force: true })
          uploads.set(name, 0)
        }
        if (uploads.get(name) !== offset || offset + chunk.length > MAX_UPLOAD_BYTES)
          throw new NodeProtocolError(400, 'upload is out of order or over its size limit')
        appendFileSync(path, chunk)
        uploads.set(name, offset + chunk.length)
        if (!done) return { url: null }
        uploads.delete(name)
        if (name === SNAPSHOT_BUNDLE) {
          const next = snapshotFiles(snapshotDir).bundles + 1
          if (next > 9999) {
            rmSync(path, { force: true })
            throw new NodeProtocolError(400, 'snapshot bundle limit reached')
          }
          renameSync(path, join(snapshotDir, `${String(next).padStart(4, '0')}.bundle`))
        }
        return { url: null }
      },
      snapshot: (name) => {
        if (!nodeSnapshotFile.safeParse(name).success)
          throw new NodeProtocolError(400, 'invalid snapshot file name')
        const path = join(snapshotDir, name)
        if (!existsSync(path)) throw new NodeProtocolError(404, 'snapshot file not found')
        return readFileSync(path)
      },
      ended: (lost) => {
        clearInterval(watch)
        claim.stop()
        unsubscribe()
        const row = store.task(task.id)
        const cancelReason = nodes.readLease(leaseId)?.cancelReason ?? null
        // An expired lease with a snapshot requeues for any qualified node instead of parking
        // the task: the snapshot is only dropped when the run ends without requeueing.
        let requeued = false
        if (
          lost &&
          cancelReason === 'expired' &&
          row !== null &&
          !isTerminal(row.state) &&
          !row.state.startsWith('pr_') &&
          snapshotFiles(snapshotDir).bundles > 0
        ) {
          try {
            nodes.requeue(leaseId, payload.profiles ?? [], payload)
            requeued = true
          } catch (error) {
            console.warn(`requeue of ${task.id} after lease expiry failed: ${errMsg(error)}`)
          }
        }
        if (!requeued) rmSync(snapshotDir, { recursive: true, force: true })
        if (
          !requeued &&
          lost &&
          row !== null &&
          !isTerminal(row.state) &&
          !row.state.startsWith('pr_') &&
          canTransition(row.state, 'needs_human')
        ) {
          const reason = cancelReason ?? 'the run did not finish'
          const message = `Execution node ${lease.nodeId} lost its lease: ${reason}`
          store.append(task.id, { type: 'error', message, fatal: true })
          store.append(task.id, {
            type: 'task.state',
            from: row.state,
            to: 'needs_human',
            reason: message,
          })
        }
        const final = store.task(task.id)
        void (async () => {
          if (final?.state === 'cancelled') await this.release(payload)
          if (final !== null) await this.opts.onTaskFinished?.({ task: final, state: final.state })
        })()
          .catch((error: unknown) => {
            console.warn(`completion of node run ${task.id} failed: ${errMsg(error)}`)
          })
          .finally(() => {
            this.runs.delete(task.id)
            done.resolve()
          })
      },
    }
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
    try {
      const body = `${task.description}\n\n${tracker.kind === 'beads' ? 'Beads issue' : 'Tracker issue'}: ${task.id}`
      await execOk(worktree.exec, ['git', 'commit', '--quiet', '-F', '-'], {
        cwd: worktree.path,
        stdin: `${task.title}\n\n${body}`,
      })
      return await publishNodePullRequest({
        forge: forge ?? makePrDriver(config.forge.kind, config.forge.remote, worktree.exec),
        opts: {
          cwd: worktree.path,
          branch,
          base,
          remote: config.forge.remote,
          title: task.title,
          body,
          labels: amagiLabels(task.type),
        },
        exec: worktree.exec,
        assertLive,
      })
    } finally {
      await worktree.release()
    }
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
