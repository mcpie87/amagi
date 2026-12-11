import {
  type Config,
  type ProfileConfig,
  resolveGroupProfile,
  resolveProfileHarness,
} from './config.ts'
import type { AgentProcess, AgentStartOptions, Harness } from './drivers/types.ts'
import type { TaskState } from './events.ts'
import { makeHarness } from './factory.ts'
import { agentCommitMessage } from './prompt.ts'
import type { Store } from './store/store.ts'
import type { NodeTaskWorkspace } from './task-workspace.ts'
import type { TaskWorkflow } from './workflow.ts'
import type { WorkflowCustomStep, WorkflowRoleNode } from './workflow-schema.ts'

/** Lease liveness the agent retry loop checks; the runner's heartbeat Lease satisfies it. */
export type AgentLease = { readonly isLost: boolean }

/**
 * The session, summary, model and effort an agent run leaves behind. Every
 * agent phase produces one of these and later phases merge into it.
 */
export type AgentRun = {
  sessionId: string | null
  summary: string | null
  model: string | null
  effort: string | null
}

export type RunnerAgentOptions = Omit<AgentStartOptions, 'cwd' | 'env' | 'outputSchema'> & {
  workspace: NodeTaskWorkspace
  outputSchema?: object
  customStep?: true
  /** Execution profile the agent runs on, recorded on agent.started. */
  profile?: string
}

export type RunningAgent = Omit<AgentProcess, 'pid'> & { readonly pid?: number }

/** Built-in phase names mapped to the workflow node whose role picks their profile; an unmapped phase stops a workflow run. */
const PHASE_ROLE_NODES: Record<string, WorkflowRoleNode> = {
  plan: 'plan',
  'plan review': 'planReview',
  verify: 'implement',
  implement: 'implement',
  'implement retry': 'implement',
  'commit message': 'implement',
  'why no changes': 'implement',
  review: 'review',
  'fix review': 'fix',
  'pull request preparation': 'pullRequest',
  'PR failure recovery': 'implement',
}

/** Start options for a profile's harness; implement's extra args and tool list belong to its own kind. */
function profileStartOpts(
  opts: RunnerAgentOptions,
  cfg: Config['harness']['implement'],
  profile: string,
): RunnerAgentOptions {
  const { allowedTools: _, ...rest } = opts
  return {
    ...rest,
    profile,
    model: cfg.model,
    effort: cfg.effort,
    seat: cfg.seat ?? cfg.kind,
    extraArgs: cfg.extraArgs,
    ...(cfg.allowedTools === undefined ? {} : { allowedTools: cfg.allowedTools }),
  }
}

export type ActiveWorkflowAgent = {
  id: string
  phase: string
  process: RunningAgent
  exited: boolean
  stop: Promise<void> | null
  pauseRequested: boolean
  quiesced: boolean
  guidance: string | null
}

/**
 * Mutable supervision state shared between the runner orchestrator and the
 * agent functions in this module: the process and workflow step currently
 * running, the profile each session started on, and the context counters.
 */
export type AgentRunState = {
  /** Set once the store flips the task to `cancelled`; guards the unwind. */
  cancelled: boolean
  retryNowRequested: boolean
  currentProcess: RunningAgent | null
  workflowAgent: ActiveWorkflowAgent | null
  /** Profile each agent session started on, so a resume never crosses harnesses. */
  sessionProfiles: Map<string, ProfileConfig>
  /** Running peak input context of a single model request in the current task run. */
  peakContext: number
  /** Whether the soft context limit has been flagged for the current task run. */
  contextWarned: boolean
  /** Fresh-context restarts already spent on the current task run, across all phases. */
  contextRestarts: number
}

export type AgentRunDeps = {
  store: Store
  config: Config
  workflow: TaskWorkflow
  harness: Harness
  profileHarness?: ((cfg: Config['harness']['implement']) => Harness) | undefined
  workerName?: string | undefined
  nodeId: string
  checksSignal: AbortSignal
  state: AgentRunState
  assertWorkflowClaim: (taskId: string) => void
  workflowClaimActive: (taskId: string) => boolean
  transition: (taskId: string, to: TaskState, reason?: string) => void
}

export type ParkAndResumeDeps = AgentRunDeps & {
  assertParkLive: (taskId: string, lease: AgentLease | null, budget: TaskBudget) => void
}

export function isAgentCancelled(
  deps: Pick<AgentRunDeps, 'store' | 'state'>,
  taskId: string,
): boolean {
  return deps.state.cancelled || deps.store.task(taskId)?.state === 'cancelled'
}

export function throwIfCancelled(
  deps: Pick<AgentRunDeps, 'store' | 'state'>,
  taskId: string,
): void {
  if (isAgentCancelled(deps, taskId)) throw new RunCancelledError(taskId)
}

export function throwIfBudgetExhausted(taskId: string, budget: TaskBudget): void {
  const spent = budget.spentReason()
  if (spent !== null) throw new BudgetExhaustedError(taskId, spent)
}

export class LeaseLostError extends Error {
  constructor(taskId: string) {
    super(`task ${taskId}: claim lease was reclaimed, stopping before another worker collides`)
    this.name = 'LeaseLostError'
  }
}

/** Thrown inside the drive loop once the operator asks for a stop. */
export class RunCancelledError extends Error {
  constructor(taskId: string) {
    super(`task ${taskId}: run cancelled by operator`)
    this.name = 'RunCancelledError'
  }
}

/** Thrown once a task blows its wall-clock or cost budget; parked at needs_human. */
export class BudgetExhaustedError extends Error {
  constructor(taskId: string, reason: string) {
    super(`task ${taskId}: budget exhausted: ${reason}`)
    this.name = 'BudgetExhaustedError'
  }
}

function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const parts: string[] = []
  if (h > 0) parts.push(`${h}h`)
  if (m > 0) parts.push(`${m}m`)
  if (parts.length === 0) parts.push(`${s}s`)
  return parts.join(' ')
}

/**
 * Per-task wall-clock and cost ceiling, cumulative across every round and
 * reclaim. A value of 0 for a limit means unbounded. The cost budget is only
 * enforced once the harness actually reports cost (claude, opencode); a
 * harness without a dollar figure (codex) skips it rather than counting zero.
 */
export class TaskBudget {
  private pausedAt: number | null = null

  constructor(
    private startedAt: number,
    private readonly maxRunMs: number,
    private readonly maxCostUsd: number,
    private costUsd = 0,
    private costSeen = false,
  ) {}

  elapsedMs(): number {
    return (this.pausedAt ?? Date.now()) - this.startedAt
  }
  remainingMs(): number | undefined {
    return this.maxRunMs > 0 ? Math.max(1, this.maxRunMs - this.elapsedMs()) : undefined
  }

  pause(): void {
    this.pausedAt ??= Date.now()
  }

  resume(): void {
    if (this.pausedAt === null) return
    this.startedAt += Date.now() - this.pausedAt
    this.pausedAt = null
  }

  addCost(costUsd: number): void {
    this.costUsd += costUsd
    this.costSeen = true
  }

  /** The reason the budget is spent, or null while still within limits. */
  spentReason(): string | null {
    const elapsed = this.elapsedMs()
    if (this.maxRunMs > 0 && elapsed >= this.maxRunMs) {
      return `max run time of ${formatDuration(this.maxRunMs)} exceeded after ${formatDuration(elapsed)}`
    }
    if (this.maxCostUsd > 0 && this.costSeen && this.costUsd >= this.maxCostUsd) {
      return `max cost of $${this.maxCostUsd.toFixed(2)} exceeded after $${this.costUsd.toFixed(2)}`
    }
    return null
  }
}

/** How often the parked runner re-checks the store for an answer. */
export const PARK_POLL_MS = 100

/** Merge a newer run into the accumulated state, keeping the earlier value where the newer run is null. */
export function mergeAgentRuns(prev: AgentRun, next: AgentRun): AgentRun {
  return {
    sessionId: next.sessionId,
    summary: next.summary ?? prev.summary,
    model: next.model ?? prev.model,
    effort: next.effort ?? prev.effort,
  }
}

/**
 * Merge a fix round: its summary replaces the task summary only when it is a
 * full restatement carrying a commit message section, so a one-line fix note
 * never becomes the commit body.
 */
export function mergeFixRun(prev: AgentRun, next: AgentRun): AgentRun {
  const merged = mergeAgentRuns(prev, next)
  if (agentCommitMessage(next.summary) !== null) return merged
  return { ...merged, summary: prev.summary ?? merged.summary }
}

export function stopAgent(state: AgentRunState, proc: RunningAgent): Promise<void> {
  const step = state.workflowAgent
  if (step?.process !== proc) return proc.kill()
  step.stop ??= Promise.resolve().then(() => proc.kill())
  return step.stop
}

export function scopeImplementation(
  prompt: string,
  approvedPlan: string | null,
  workflow: TaskWorkflow,
  postApprovalNotes = '',
): string {
  if (approvedPlan === null) return prompt
  const notes =
    postApprovalNotes === '' ? '' : `\n\nContext from steps after approval:${postApprovalNotes}`
  return `${prompt}\n\nThe operator approved this scope:\n${approvedPlan}${notes}\n\nImplementation instructions:\n${workflow.implement}\n\nStay within the approved plan. Do not expand the scope to address the plan review or the post-approval context.`
}

/**
 * The one place an agent's profile is chosen. A custom step's pinned profile wins; otherwise
 * the workflow's profile group maps the role of the step or built-in phase. A resumed session
 * stays on the profile that started it, except a fix pass mapped elsewhere, which starts fresh.
 * Throws when the group or role is missing or unmapped: there is no fallback profile.
 */
export function agentProfile(
  deps: AgentRunDeps,
  phase: string,
  step: WorkflowCustomStep | undefined,
  resumeFrom: string | null,
  opts: RunnerAgentOptions,
  harness: Harness,
): {
  resumeFrom: string | null
  opts: RunnerAgentOptions
  harness: Harness
  profile?: ProfileConfig
} {
  const { config, workflow } = deps
  if (step === undefined && opts.customStep) return { resumeFrom, opts, harness }
  let profile: ProfileConfig | undefined
  if (step?.profile !== undefined) {
    profile = config.profiles.find(({ profile_name }) => profile_name === step.profile)
    if (profile === undefined) throw new Error(`unknown profile ${step.profile}`)
  } else {
    const node = PHASE_ROLE_NODES[phase]
    const role =
      step !== undefined ? step.role : node === undefined ? undefined : workflow.roles?.[node]
    if (workflow.profileGroup === undefined) throw new Error('the workflow has no profile group')
    if (role === undefined) throw new Error(`${phase} has no role`)
    profile = resolveGroupProfile(config, workflow.profileGroup, role)
  }
  // shortcut: session owners live in memory, so a resume after a server restart uses the phase's profile.
  const owner = resumeFrom === null ? undefined : deps.state.sessionProfiles.get(resumeFrom)
  if (owner !== undefined && owner.profile_name !== profile.profile_name) {
    if (phase === 'fix review') resumeFrom = null
    else profile = owner
  }
  const cfg = resolveProfileHarness(config, profile)
  if (cfg === undefined) throw new Error(`unknown profile ${profile.profile_name}`)
  return {
    resumeFrom,
    opts: profileStartOpts(opts, cfg, profile.profile_name),
    harness: (deps.profileHarness ?? makeHarness)(cfg),
    profile,
  }
}

export function contextLimits(config: Config): { warnTokens: number; maxTokens: number } {
  const overrides = config.loop.contextOverrides[config.harness.implement.kind] ?? {}
  return {
    warnTokens: overrides.warnTokens ?? config.loop.contextWarnTokens,
    maxTokens: overrides.maxTokens ?? config.loop.contextMaxTokens,
  }
}
