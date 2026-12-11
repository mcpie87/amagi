import {
  type Config,
  type ProfileConfig,
  resolveGroupProfile,
  resolveProfileHarness,
} from './config.ts'
import type { AgentProcess, AgentStartOptions, Harness } from './drivers/types.ts'
import type { AgentEvent, AgentRole, TaskState } from './events.ts'
import { makeHarness } from './factory.ts'
import { withAgentSections } from './pr-body.ts'
import { answerPrompt, withRestartHandoff } from './prompt.ts'
import { awaitAnswer } from './questions.ts'
import {
  backoffDelayMs,
  isMissingSession,
  isSessionLimit,
  isTransientFailure,
  isUsageLimit,
  usageLimitExpiry,
} from './retry.ts'
import type { Store } from './store/store.ts'
import type { NodeTaskWorkspace, WorkspaceAgentRequest } from './task-workspace.ts'
import {
  acquireUsageProbe,
  clearUsageHold,
  readUsageHold,
  recordUsageHold,
  usageHoldKey,
} from './usage-hold.ts'
import {
  type TaskWorkflow,
  WORKFLOW_PLAN_QUESTION_PREFIX,
  type WorkflowCustomStep,
  type WorkflowRoleNode,
} from './workflow.ts'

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
 * full restatement with agent sections, so a one-line fix note never becomes
 * the commit body or PR conclusion.
 */
export function mergeFixRun(prev: AgentRun, next: AgentRun): AgentRun {
  const merged = mergeAgentRuns(prev, next)
  if (withAgentSections('', next.summary) !== null) return merged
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

function observeContext(
  deps: AgentRunDeps,
  taskId: string,
  event: AgentEvent,
  role: AgentRole,
): boolean {
  if (event.kind !== 'context') return false
  const { store } = deps
  const { warnTokens, maxTokens } = contextLimits(deps.config)
  const context = event.tokens
  // The reviewer is its own session: its context must not raise the implementer's peak.
  if (role === 'review') return context >= maxTokens
  if (context <= deps.state.peakContext) return false
  deps.state.peakContext = context
  store.append(taskId, { type: 'run.context', contextTokens: context })
  if (!deps.state.contextWarned && context >= warnTokens) {
    deps.state.contextWarned = true
    store.append(taskId, { type: 'context.warn', contextTokens: context, limit: warnTokens })
  }
  if (context >= maxTokens) {
    store.append(taskId, { type: 'context.exceeded', contextTokens: context, limit: maxTokens })
    return true
  }
  return false
}

async function handoffSummary(
  store: Store,
  taskId: string,
  workspace: NodeTaskWorkspace,
): Promise<string> {
  const lines: string[] = []
  const events = store.recentEvents(taskId, 200)
  for (const event of events.slice().reverse()) {
    if (event.type !== 'agent.stream') continue
    if (event.event.kind === 'text' && event.event.text.trim() !== '') {
      lines.push(`Last reported by the agent: ${event.event.text.trim()}`)
      break
    }
    if (event.event.kind === 'result' && event.event.summary?.trim()) {
      lines.push(`Reported by the agent: ${event.event.summary.trim()}`)
      break
    }
  }
  const dirty = (await workspace.status()).trim()
  lines.push(
    dirty === ''
      ? 'No uncommitted changes in the worktree.'
      : `Files changed in the worktree:\n${dirty}`,
  )
  return lines.join('\n\n')
}

export async function runAgentProcess(
  deps: AgentRunDeps,
  taskId: string,
  resumeFrom: string | null,
  opts: RunnerAgentOptions,
  phase: string,
  budget: TaskBudget | null,
  role: AgentRole,
  harness: Harness,
): Promise<{
  sessionId: string | null
  ok: boolean
  detail: string | null
  summary: string | null
  model: string | null
  effort: string | null
  contextExceeded: boolean
}> {
  const { store, config } = deps
  const implement = config.harness.implement
  const workflowReadOnly = opts.permissions === 'read-only'
  const { workspace, profile, ...startOpts } = opts
  const spawn = {
    ...startOpts,
    model: startOpts.model ?? implement.model,
    effort: startOpts.effort ?? implement.effort,
    ...(workflowReadOnly ? { extraArgs: [] } : {}),
    ...(opts.seat !== undefined
      ? {}
      : role === 'review' || implement.seat === undefined
        ? {}
        : { seat: implement.seat }),
  }
  throwIfCancelled(deps, taskId)
  deps.assertWorkflowClaim(taskId)
  const permissions = spawn.permissions ?? implement.permissions
  if (permissions === 'bypass')
    throw new Error('Node execution does not support bypass permissions')
  const request: WorkspaceAgentRequest = {
    role,
    phase,
    permissions,
    prompt: spawn.prompt,
    model: spawn.model,
    effort: spawn.effort,
    ...(spawn.systemPrompt === undefined ? {} : { systemPrompt: spawn.systemPrompt }),
    ...(spawn.outputSchema === undefined ? {} : { outputSchema: spawn.outputSchema }),
    ...(profile === undefined ? {} : { profile }),
  }
  const signal = deps.checksSignal
  const proc: RunningAgent =
    resumeFrom === null
      ? await workspace.run(request, signal)
      : await workspace.resume(resumeFrom, request, signal)
  const harnessKind = harness.kind
  const seat = spawn.seat ?? harnessKind
  deps.state.currentProcess = proc
  const step: ActiveWorkflowAgent = {
    id: crypto.randomUUID(),
    phase,
    process: proc,
    exited: false,
    stop: null,
    pauseRequested: false,
    quiesced: false,
    guidance: null,
  }
  deps.state.workflowAgent = step
  let exited = false
  const markExited = () => {
    exited = true
    step.exited = true
  }
  void proc.done.then(markExited, markExited)
  let budgetSpent: string | null = null

  // The store is the shared interrupt channel: `amagi stop` or the API parks
  // the task in `cancelled`, and this poll kills the agent process so a hung
  // harness is stopped without reaching into the runner process.
  const cancelWatch = setInterval(() => {
    if (store.task(taskId)?.state === 'cancelled') deps.state.cancelled = true
    budgetSpent ??= budget?.spentReason() ?? null
    if (budgetSpent === null && !deps.state.cancelled && deps.workflowClaimActive(taskId)) {
      return
    }
    clearInterval(cancelWatch)
    void stopAgent(deps.state, proc).catch(() => undefined)
  }, 500)

  // The stream is persisted anyway, so a failure is mined from what the
  // agent actually said or did instead of a bare exit code.
  let lastText: string | null = null
  let lastToolError: string | null = null
  let resultSummary: string | null = null
  let errorMessage: string | null = null

  try {
    deps.assertWorkflowClaim(taskId)
    // The resolved model only exists once the harness reports it (claude's
    // init line), so the started event lands on the first stream event.
    const effort = proc.effort ?? spawn.effort ?? null
    let model = spawn.model ?? null
    let started = false
    let reportedSession: string | null = null
    let contextExceeded = false
    for await (const event of proc.events()) {
      if (!started && event.kind !== 'status') {
        started = true
        model = proc.model ?? spawn.model ?? null
        store.append(taskId, {
          type: 'agent.started',
          role,
          harness: harnessKind,
          seat,
          model,
          effort,
          ...(deps.workerName === undefined ? {} : { worker: deps.workerName }),
          ...(profile === undefined ? {} : { profile }),
          workspace: { nodeId: deps.nodeId, id: workspace.id },
          resumed: resumeFrom !== null,
        })
      }
      const sessionId = started ? (proc.sessionId ?? null) : null
      if (sessionId !== null && sessionId !== reportedSession) {
        reportedSession = sessionId
        store.append(taskId, { type: 'agent.session', role, sessionId })
      }
      if (event.kind === 'usage' && event.costUsd !== undefined) budget?.addCost(event.costUsd)
      switch (event.kind) {
        case 'text':
          lastText = event.text
          break
        case 'tool_result':
          if (!event.ok) lastToolError = event.output
          break
        case 'result':
          resultSummary = event.summary ?? resultSummary
          break
        case 'error':
          errorMessage = event.message
          break
      }
      if (event.kind !== 'context') {
        store.append(taskId, {
          type: 'agent.stream',
          role,
          event: event.kind === 'usage' ? { ...event, seat } : event,
        })
      }
      if (observeContext(deps, taskId, event, role)) {
        // Hard limit reached: stop the agent now rather than let it degrade.
        contextExceeded = true
        await stopAgent(deps.state, proc)
        break
      }
      const spent = budget?.spentReason() ?? null
      if (spent !== null) {
        budgetSpent = spent
        try {
          await stopAgent(deps.state, proc)
        } catch {
          // The budget stop stands even when the kill races the process's own exit.
        }
        break
      }
    }

    clearInterval(cancelWatch)

    const outcome = await proc.done
    const sessionId =
      outcome.sessionId ??
      (step.pauseRequested ? (proc.sessionId ?? reportedSession ?? resumeFrom) : null)
    store.append(taskId, {
      type: 'agent.exited',
      role,
      exitCode: outcome.exitCode,
      sessionId,
    })
    await step.stop
    if (budgetSpent !== null) throw new BudgetExhaustedError(taskId, budgetSpent)
    let detail: string | null = null
    if (!outcome.ok && !deps.state.cancelled && !contextExceeded && !step.pauseRequested) {
      detail =
        outcome.stderr.trim() ||
        resultSummary ||
        errorMessage ||
        lastToolError ||
        lastText ||
        `${phase} phase failed (exit ${outcome.exitCode}); see the task log in the dashboard for the full trace`
      store.append(taskId, { type: 'error', message: `agent failed: ${detail}`, fatal: false })
    }
    return {
      sessionId,
      ok: outcome.ok,
      detail,
      summary: outcome.summary,
      model,
      effort,
      contextExceeded,
    }
  } finally {
    // A throw out of the stream loop (a failed store append) must not leave
    // the agent editing the worktree and holding its seat.
    if (!exited) {
      try {
        await stopAgent(deps.state, proc)
      } catch {
        // The original error matters more than a kill racing the process's own exit.
      }
    }
    await proc.done.catch(() => undefined)
    if (deps.state.currentProcess === proc) deps.state.currentProcess = null
    clearInterval(cancelWatch)
  }
}

export async function runAgent(
  deps: AgentRunDeps,
  taskId: string,
  resumeFrom: string | null,
  opts: RunnerAgentOptions,
  phase: string,
  budget: TaskBudget | null,
  role: AgentRole = 'implement',
  harness?: Harness,
) {
  const { store } = deps
  let guided = false
  let profile: ProfileConfig | undefined
  harness ??= deps.harness
  ;({ resumeFrom, opts, harness, profile } = agentProfile(
    deps,
    phase,
    undefined,
    resumeFrom,
    opts,
    harness,
  ))
  try {
    for (;;) {
      const run = await runAgentProcess(
        deps,
        taskId,
        resumeFrom,
        opts,
        phase,
        budget,
        role,
        harness,
      )
      if (profile !== undefined && run.sessionId !== null)
        deps.state.sessionProfiles.set(run.sessionId, profile)
      deps.assertWorkflowClaim(taskId)
      const step = deps.state.workflowAgent
      if (step === null || !step.pauseRequested || run.ok || run.contextExceeded) {
        if (guided && resumeFrom !== null && isMissingSession(run.detail ?? '')) {
          resumeFrom = null
          continue
        }
        return { ...run, resumedFrom: resumeFrom, prompt: opts.prompt, guided }
      }

      if (budget !== null) throwIfBudgetExhausted(taskId, budget)
      budget?.pause()
      try {
        step.quiesced = true
        store.append(taskId, { type: 'workflow.intervention', phase, action: 'paused' })
        while (step.guidance === null) {
          await Bun.sleep(PARK_POLL_MS)
          deps.assertWorkflowClaim(taskId)
        }
        deps.assertWorkflowClaim(taskId)
        store.append(taskId, { type: 'workflow.intervention', phase, action: 'resumed' })
      } finally {
        budget?.resume()
      }
      resumeFrom = run.sessionId
      guided = true
      opts = {
        ...opts,
        prompt: `${opts.prompt}\n\nThe operator paused this step. Continue this same step using the preserved worktree and follow the original scope and output requirements.\n\nOperator guidance:\n${step.guidance}`,
      }
    }
  } finally {
    deps.state.workflowAgent = null
  }
}

export async function runAgentWithRetry(
  deps: AgentRunDeps,
  taskId: string,
  resumeFrom: string | null,
  opts: RunnerAgentOptions,
  phase: string,
  lease: AgentLease | null,
  budget: TaskBudget | null,
  role: AgentRole = 'implement',
  harness?: Harness,
): Promise<AgentRun & { stopped: boolean }> {
  const { store, config } = deps
  harness ??= deps.harness
  ;({ resumeFrom, opts, harness } = agentProfile(deps, phase, undefined, resumeFrom, opts, harness))
  let sessionId = resumeFrom
  let summary: string | null = null
  let model: string | null = null
  let effort: string | null = null
  let runOpts = opts
  let retryPrompt = opts.prompt
  const implement = config.harness.implement
  const harnessKind = implement.kind
  const holdKey = usageHoldKey(
    harnessKind,
    opts.model ?? implement.model ?? null,
    opts.seat ?? implement.seat,
  )
  const retryState =
    phase === 'fix review' ? 'fixing' : role === 'review' ? 'reviewing' : 'implementing'

  for (let attempt = 1; ; attempt++) {
    const waitingOnUsageHold = readUsageHold(holdKey) !== null
    const releaseProbe = await acquireUsageProbe(holdKey, () => isAgentCancelled(deps, taskId))
    if (waitingOnUsageHold && !isAgentCancelled(deps, taskId)) deps.transition(taskId, retryState)
    let run: Awaited<ReturnType<typeof runAgent>>
    try {
      if (lease?.isLost) throw new LeaseLostError(taskId)
      run = await runAgent(deps, taskId, sessionId, runOpts, phase, budget, role, harness)
    } catch (err) {
      releaseProbe?.()
      throw err
    }
    try {
      throwIfCancelled(deps, taskId)
    } catch (err) {
      releaseProbe?.()
      throw err
    }
    if (run.guided) {
      retryPrompt = run.prompt
      runOpts = { ...runOpts, prompt: retryPrompt }
    }
    sessionId = run.sessionId
    summary = run.summary
    model = run.model
    effort = run.effort
    if (run.contextExceeded) {
      // Checked before ok: a hard kill must stop the run even when the
      // process happens to report a clean exit.
      if (deps.state.contextRestarts >= config.loop.contextMaxRestarts) {
        releaseProbe?.()
        if (role !== 'review') {
          deps.transition(
            taskId,
            'needs_human',
            `context budget exceeded after ${deps.state.contextRestarts} restart${deps.state.contextRestarts === 1 ? '' : 's'}: peak ${deps.state.peakContext} input tokens (limit ${contextLimits(config).maxTokens})`,
          )
        }
        return { sessionId, stopped: true, summary, model, effort }
      }
      // Fresh-context restart: keep the worktree and claim, and hand the new
      // session a synthesized handoff of what the killed one did so the
      // work already in the worktree is not redone.
      deps.state.contextRestarts++
      const handoff = await handoffSummary(store, taskId, runOpts.workspace)
      store.append(taskId, {
        type: 'run.restarted',
        phase,
        restart: deps.state.contextRestarts,
        contextTokens: deps.state.peakContext,
        summary: handoff,
      })
      sessionId = null
      deps.state.peakContext = 0
      deps.state.contextWarned = false
      runOpts = { ...runOpts, prompt: withRestartHandoff(retryPrompt, handoff) }
      if (retryState !== 'fixing') deps.transition(taskId, retryState)
      releaseProbe?.()
      continue
    }
    if (run.ok) {
      clearUsageHold(holdKey)
      releaseProbe?.()
      return { sessionId, stopped: false, summary, model, effort }
    }
    if (lease?.isLost) {
      releaseProbe?.()
      throw new LeaseLostError(taskId)
    }
    // A reclaimed run resumes the interrupted session, which the harness may
    // have dropped since; the work is in the worktree, so start fresh on it.
    if (run.resumedFrom !== null && isMissingSession(run.detail ?? '')) {
      store.append(taskId, {
        type: 'retry.scheduled',
        attempt,
        delayMs: 0,
        reason: 'resumed session no longer exists; starting a fresh session',
        detail: run.detail ?? '',
      })
      sessionId = null
      releaseProbe?.()
      continue
    }

    const usageLimited = isUsageLimit(run.detail ?? '')
    if (
      !isTransientFailure(run.detail ?? '') ||
      (!usageLimited && attempt > config.loop.maxRetries)
    ) {
      releaseProbe?.()
      if (role !== 'review') deps.transition(taskId, 'needs_human', run.detail ?? 'agent failed')
      return { sessionId, stopped: true, summary, model, effort }
    }
    if (usageLimited) {
      const detail = run.detail ?? 'provider usage limit reached'
      const expiresAt = usageLimitExpiry(detail)
      const hold = recordUsageHold(
        holdKey,
        harnessKind,
        opts.model ?? implement.model ?? run.model,
        detail,
        expiresAt,
      )
      const reason = `${harnessKind}+${hold.model} usage limit hold until ${new Date(expiresAt).toLocaleString()}`
      store.append(taskId, {
        type: 'retry.scheduled',
        attempt,
        delayMs: Math.max(0, expiresAt - Date.now()),
        reason,
        detail,
      })
      deps.transition(taskId, 'retrying', reason)
      if (isSessionLimit(detail)) sessionId = null
      releaseProbe?.()
      throwIfCancelled(deps, taskId)
      continue
    }
    const delayMs = backoffDelayMs(config.loop.retryBaseMs, config.loop.retryMaxMs, attempt)
    store.append(taskId, {
      type: 'retry.scheduled',
      attempt,
      delayMs,
      reason: 'transient harness failure',
      detail: run.detail ?? '',
    })
    // A session that hit its own limit (turn/context window) is spent and
    // cannot be resumed; the retry starts a fresh session in the same worktree.
    if (isSessionLimit(run.detail ?? '')) sessionId = null
    releaseProbe?.()
    if (role !== 'review') deps.transition(taskId, 'retrying')
    // Polled so a stop interrupts the backoff instead of waiting it out,
    // and a retry-now request skips the wait for an immediate retry.
    deps.state.retryNowRequested = false
    const deadline = Date.now() + delayMs
    while (Date.now() < deadline) {
      throwIfCancelled(deps, taskId)
      if (deps.state.retryNowRequested) break
      await Bun.sleep(Math.min(100, deadline - Date.now()))
    }
    if (lease?.isLost) throw new LeaseLostError(taskId)
    if (role !== 'review') deps.transition(taskId, retryState)
  }
}

export async function parkAndResume(
  deps: ParkAndResumeDeps,
  taskId: string,
  sessionId: string | null,
  workspace: NodeTaskWorkspace,
  lease: AgentLease,
  budget: TaskBudget,
  approvedPlan: string | null = null,
): Promise<AgentRun | null> {
  const { store, config } = deps
  if (store.task(taskId)?.state !== 'awaiting_answer') {
    return { sessionId, summary: null, model: null, effort: null }
  }

  // An earlier run of this attempt can leave a question unanswered; the
  // newest one is the one that parked this run.
  const question = store
    .unansweredQuestions(taskId)
    .filter((item) => !item.id.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX))
    .at(-1)
  if (question === undefined) return { sessionId, summary: null, model: null, effort: null }
  store.append(taskId, { type: 'question.parked', questionId: question.id })

  const answer = await awaitAnswer(store, question.id, {
    timeoutMs: config.loop.questionParkTimeoutSec * 1000,
    assertLive: () => deps.assertParkLive(taskId, lease, budget),
    pollMs: PARK_POLL_MS,
  })
  if (answer === null) {
    deps.transition(taskId, 'needs_human', 'no answer within the parking window')
    return null
  }
  deps.transition(taskId, 'implementing')
  if (sessionId === null) {
    deps.transition(taskId, 'needs_human', 'the agent left no session to resume with the answer')
    return null
  }
  const resumed = await runAgentWithRetry(
    deps,
    taskId,
    sessionId,
    {
      workspace,
      prompt: scopeImplementation(
        answerPrompt(question.question, answer),
        approvedPlan,
        deps.workflow,
      ),
      permissions: config.harness.implement.permissions,
      extraArgs: config.harness.implement.extraArgs,
    },
    'implement',
    lease,
    budget,
  )
  if (resumed.stopped) return null
  return {
    sessionId: resumed.sessionId,
    summary: resumed.summary,
    model: resumed.model,
    effort: resumed.effort,
  }
}
