import * as z from 'zod'
import {
  type Config,
  expandWorkers,
  HarnessKind,
  resolveHarnessKind,
  type WorkerConfig,
  workerSeat,
} from './config.ts'
import type { Diagnostic } from './diagnose.ts'
import type { PrDriver } from './drivers/pr.ts'
import type { Harness, Tracker, TrackerTask } from './drivers/types.ts'
import type { Exec } from './exec.ts'
import { makeHarness } from './factory.ts'
import { processTreeStats } from './process.ts'
import { Runner, type RunOnceResult } from './runner.ts'
import type { Store } from './store/store.ts'
import { readUsageHold, usageHoldKey } from './usage-hold.ts'
import {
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
  /** Activity of background workers (e.g. the mention watcher), when any. */
  workers?: WorkerActivity[]
}

export type FleetWorkerStatus = {
  id: string
  name: string
  roles: WorkerConfig['roles']
  kind: WorkerConfig['kind']
  model: string | null
  effort: string | null
  seat: string
  displaySlot: number
  enabled: boolean
  busy: boolean
  /** The task this worker itself is running, as opposed to another worker on its seat. */
  taskId: string | null
}

/** Lifecycle of a background worker: active = ticking, idle = waiting on the first tick, off = stopped. */
export type WorkerStatus = 'active' | 'idle' | 'off'

/** One background worker's latest tick, surfaced in the dashboard Workers section. */
export type WorkerActivity = {
  /** Repo key the worker is bound to. */
  repo: string
  name: string
  /** Epoch ms of the last completed tick; 0 before the first tick. */
  lastRunAt: number
  ok: boolean
  error: string | null
  /** Counters reported by the worker, rendered as label/value pairs in the dashboard. */
  counters: WorkerCounter[]
  /** Human summary of the last tick: phase, what was scanned and dispatched/found. */
  detail?: string | null
  /** Cumulative completed ticks since the watcher started. */
  runs: number
  /** Completed ticks that ended ok. */
  successes: number
  /** Completed ticks that failed. */
  failures: number
  /** Epoch ms of the next scheduled tick; 0 when the watcher is stopped. */
  nextRunAt: number
  /** Tick cadence in ms. */
  intervalMs: number
  status: WorkerStatus
  /** Recent run and event messages, newest entries last. */
  log?: WorkerLogEntry[]
}

export type WorkerLogEntry = {
  ts: number
  message: string
  level: 'info' | 'error'
}

/** One named counter a worker reports (e.g. scanned, responded, resolved). */
export type WorkerCounter = { label: string; value: number }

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

/** The slice of RunService the HTTP layer depends on, so tests can stub it. */
export interface RunServiceApi {
  status(): Promise<RunnerStatus>
  start(taskId: string, opts: RunOptions, canStart?: () => boolean): Promise<StartResult>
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
  exec?: Exec | undefined
  forge?: PrDriver | undefined
  /** Defaults to makeHarness; tests stub it to capture the resolved config. */
  makeHarness?: (cfg: Config['harness']['implement']) => Harness
  /** Failed non-advisory checks refuse a claim for the selected harness. */
  readiness?: (implement: Config['harness']['implement']) => Promise<Diagnostic[]>
  /** Called after each runner finishes, with its final projected task. */
  onTaskFinished?: (result: NonNullable<RunOnceResult>) => void | Promise<void>
  /**
   * Seat occupancy shared by every repo's RunService in one server, so seats
   * cap concurrency across repositories rather than per repo.
   * Maps seat to the `repo/task` holding it.
   */
  seats?: Map<string, string>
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
    }
  >()
  /** Serializes launches so two concurrent requests cannot claim the same task. */
  private launchQueue: Promise<void> = Promise.resolve()
  private readonly seats: Map<string, string>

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
          workerId: null,
          workerName: null,
          adHoc: true,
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
      fleet: expandWorkers(this.opts.config.worker, this.opts.config.seats).map((worker) => ({
        id: worker.id,
        name: worker.name,
        roles: worker.roles,
        kind: worker.kind,
        model: worker.model ?? null,
        effort: worker.effort ?? null,
        seat: workerSeat(worker),
        displaySlot: worker.displaySlot,
        enabled: worker.enabled,
        busy: this.seats.has(workerSeat(worker)),
        taskId: null,
      })),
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

  private seatSlots(seat: string): string[] {
    const count = this.opts.config.seats.find(({ name }) => name === seat)?.count ?? 1
    return count === 1
      ? [seat]
      : Array.from({ length: count }, (_, index) => `${seat}-${index + 1}`)
  }

  private async tryStart(
    taskId: string,
    opts: z.output<typeof RunSelection>,
    canStart?: () => boolean,
  ): Promise<StartResult> {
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
    task: TrackerTask,
    harness: Harness,
    implement: Config['harness']['implement'] & { seat: string },
    workflow: TaskWorkflow,
    holder: string,
    workflowName: string | undefined,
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
      // A server-side run has the ask and git-request channels to POST to.
      channel: true,
      exec,
      forge,
    })
    const done = runner
      .runClaimed(task)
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
      .finally(() => {
        this.runs.delete(task.id)
        if (this.seats.get(implement.seat) === holder) this.seats.delete(implement.seat)
      })
    this.runs.set(task.id, { runner, startedAt: Date.now(), done, implement })
  }
}
