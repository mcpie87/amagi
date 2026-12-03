import type { AgentEvent } from '../events.ts'
import type { SeatRequestPriority } from '../seat-lock.ts'

export type TrackerStatus = 'open' | 'in_progress' | 'blocked' | 'closed'

export type TrackerTask = {
  id: string
  title: string
  description: string
  acceptanceCriteria?: string | null
  status: TrackerStatus
  priority: number | null
  type: string | null
  url: string | null
  /** Creation timestamp (epoch ms); absent when the tracker does not report it. */
  createdAt?: number | null
  /** Free-form markdown notes on the issue; beads populates it, others leave it unset. */
  notes?: string
  /** Comment bodies on the issue, oldest first; beads populates it, others leave it unset. */
  comments?: string[]
  /** Labels the issue was filed with; beads populates it, others leave it unset. */
  labels?: string[]
  /** External ticket reference, when the tracker links this task to another system. */
  externalRef?: string | null
  /** Difficulty level assigned at creation (e.g. low/medium/high); absent when the tracker did not classify it. */
  difficulty?: string | null
  /** Paths, relative to the main checkout, copied into the task's attachments when a run starts. */
  attachments?: string[]
  workflowInputs?: Record<string, string>
}

/** Opaque handle to whatever the tracker uses to block an issue on a human. */
export type GateRef = {
  id: string
  /** Set when the tracker cannot block, only annotate, so the runner knows to poll elsewhere. */
  advisory: boolean
}

export type Question = {
  id: string
  text: string
  options: readonly string[]
}

/**
 * Which write operations a tracker can perform. The task board hides nothing;
 * an operation a tracker cannot do surfaces as an explicit 501 rather than a
 * silent no-op, so the control room knows exactly what a tracker supports.
 */
export type TrackerCapabilities = {
  /** Creating new issues. */
  create: boolean
  /** Editing issue fields: title, description, acceptance criteria, priority, labels. */
  edit: boolean
  /** Adding and removing dependencies between issues. */
  dependencies: boolean
}

export type CreateTrackerTask = {
  title: string
  description: string
  acceptanceCriteria: string | null
  priority: number | null
  labels: string[]
  /** Issue ids this task depends on (blocked by). */
  dependencies: string[]
  /** Parent issue id when the task is a child of a container (epic/milestone). */
  parent: string | null
  /** Difficulty level stamped at creation; trackers that cannot store it ignore it. */
  difficulty?: string | null
  workflowInputs?: Record<string, string>
}

export type UpdateTrackerTask = Partial<{
  title: string | undefined
  description: string | undefined
  acceptanceCriteria: string | null | undefined
  priority: number | null | undefined
  labels: string[] | undefined
  dependencies: { add: string[]; remove: string[] } | undefined
}>

export const CAPABILITY_WORDS: Record<keyof TrackerCapabilities, string> = {
  create: 'creating issues',
  edit: 'editing issues',
  dependencies: 'managing dependencies',
}

export class UnsupportedCapabilityError extends Error {
  constructor(
    readonly capability: keyof TrackerCapabilities,
    kind: string,
  ) {
    super(`${kind} tracker does not support ${CAPABILITY_WORDS[capability]}`)
    this.name = 'UnsupportedCapabilityError'
  }
}

export interface Tracker {
  readonly kind: string
  readonly capabilities: TrackerCapabilities

  /** Pass 0 for all ready tasks. */
  ready(limit?: number): Promise<TrackerTask[]>
  /** Atomically take the next ready task, or null when the queue is empty. */
  claim(id?: string): Promise<TrackerTask | null>
  get(id: string): Promise<TrackerTask | null>
  /** Create an issue, throwing UnsupportedCapabilityError when the tracker cannot. */
  createTask(input: CreateTrackerTask): Promise<TrackerTask>
  /** Update an issue, throwing UnsupportedCapabilityError when the tracker cannot. */
  updateTask(id: string, input: UpdateTrackerTask): Promise<TrackerTask>
  /** Set or replace metadata keys on an issue; trackers without metadata leave it undefined. */
  setMetadata?(id: string, metadata: Record<string, string>): Promise<void>

  /**
   * Refresh the claim lease. Returns false once the lease is gone, which is
   * the signal to stop working rather than race another worker.
   */
  heartbeat(id: string): Promise<boolean>
  /** Lease TTL the tracker grants, so the runner can pick a heartbeat cadence. */
  readonly leaseTtlMs: number

  comment(id: string, body: string): Promise<void>
  setStatus(id: string, status: TrackerStatus): Promise<void>
  release(id: string): Promise<void>
  /**
   * Reap expired native claims on issues `tracked` rejects, i.e. ones amagi
   * has no store task for. A tracked task's lease lapses on purpose once its
   * run parks it (pr_open, needs_human), and it must stay claimed there.
   */
  reclaimExpiredClaims?(tracked: (id: string) => boolean): Promise<void>
  close(id: string, reason?: string): Promise<void>

  /**
   * Ids of tasks the tracker currently considers open, for recovering a task
   * id from a branch/PR head ref when nothing else names it. Optional: only
   * the pre-trailer PR fallback needs it, and a test double need not implement
   * it just to satisfy the interface.
   */
  openIds?(limit?: number): Promise<string[]>

  openGate(taskId: string, question: Question): Promise<GateRef>
  gateResolved(ref: GateRef): Promise<boolean>
  resolveGate(ref: GateRef): Promise<void>
}

export type Permissions = 'read-only' | 'workspace-write' | 'bypass'

export type AgentStartOptions = {
  cwd: string
  prompt: string
  /** Credential seat to hold for this process; defaults to the harness kind, null skips the seat lock. */
  seat?: string | null
  systemPrompt?: string
  model?: string | undefined
  /** Reasoning effort, passed to the harness when the harness honors it. */
  effort?: string | undefined
  permissions?: Permissions
  allowedTools?: readonly string[]
  env?: Record<string, string>
  extraArgs?: readonly string[]
  /** Path to a JSON schema passed to harnesses that support constrained output. */
  outputSchema?: string
  /** Seat and process-cap wait limit in ms. Omitted or null waits until capacity frees or the launch is killed. */
  seatMaxWaitMs?: number | null
  /** Queue priority for this harness launch. Defaults to high. */
  seatPriority?: SeatRequestPriority
  /** Identifies watcher agents while they hold a shared credential seat. */
  seatActivity?: { repo: string; watcher: string }
}

export type AgentUsage = {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  costUsd: number | null
}

export type AgentOutcome = {
  exitCode: number
  ok: boolean
  sessionId: string | null
  summary: string | null
  usage: AgentUsage | null
  stderr: string
}

export interface AgentProcess {
  /** Zero while waiting for the seat, until the harness process starts. */
  readonly pid: number
  events(): AsyncIterable<AgentEvent>
  readonly done: Promise<AgentOutcome>
  kill(): Promise<void>
  /** The model the harness reports using, once known (null until then). */
  readonly model: string | null
  /** The reasoning effort in effect, or null when unknown. */
  readonly effort: string | null
  /** The session id once the harness reports it; unset where only the outcome carries it. */
  readonly sessionId?: string | null
}

export interface Harness {
  readonly kind: string
  start(opts: AgentStartOptions): AgentProcess
  /** Continues an existing session so a fix round keeps the original context. */
  resume(sessionId: string, opts: AgentStartOptions): AgentProcess
  /**
   * True when `resume` delivers `systemPrompt` in place of the one the session
   * started with. When unset or false the session keeps obeying its original
   * system prompt, so it must not be resumed into a different role (a
   * read-only check resumed as implement just answers the check again).
   */
  readonly replacesSystemPromptOnResume?: boolean
  /** Models the harness can run, listed the way the harness lists them. */
  listModels(): Promise<string[]>
  /** Reasoning-effort levels the harness can run (for `model`, when the harness scopes them), or [] when it cannot say. */
  listEfforts(model?: string): Promise<string[]>
}
