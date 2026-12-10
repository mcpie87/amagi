import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import * as z from 'zod'
import { snapshotDeclaredAttachments } from './attachments.ts'
import { stageAndCommit } from './commit.ts'
import {
  activeReviewerConfig,
  type Config,
  type ProfileConfig,
  resolveGroupProfile,
  resolveProfileHarness,
  reviewerHarnessConfig,
} from './config.ts'
import { type ClaimWorker, claimEligible } from './difficulty.ts'
import { isForgeAuthError } from './drivers/forge-api.ts'
import { sandboxProjectCommand } from './drivers/harness/sandbox.ts'
import {
  amagiLabels,
  type CreatePrOptions,
  makePrDriver,
  type PrDriver,
  type PullRequest,
} from './drivers/pr.ts'
import { PROPOSED_LABEL } from './drivers/tracker/beads.ts'
import type {
  AgentProcess,
  AgentStartOptions,
  Harness,
  Tracker,
  TrackerTask,
} from './drivers/types.ts'
import { errMsg } from './errors.ts'
import {
  type AgentEvent,
  type AgentRole,
  currentAttemptEvents,
  type EventBody,
  type ExecutionNode,
  Finding,
  FindingReply,
  findingSeverityAtOrAbove,
  isTerminal,
  type Finding as ReviewFinding,
  type ReviewStopReason,
  type StoredEvent,
  SuggestedPriority,
  type TaskState,
} from './events.ts'
import { exec as defaultExec, type Exec } from './exec.ts'
import { harnessStartOpts, makeHarness } from './factory.ts'
import { headReflogEntriesSince } from './git-bypass.ts'
import { rejectedGitLogPath, runStateDir } from './paths.ts'
import {
  changesSinceBase,
  diffBase,
  formatPrBody,
  type PrBodyMeta,
  withAgentSections,
  withDemoSection,
} from './pr-body.ts'
import { withPrWriteLock } from './pr-write-lock.ts'
import {
  agentCommitMessage,
  answerPrompt,
  attachmentsBlock,
  commitSummary,
  demoPrompt,
  demoSystemPrompt,
  implementAfterVerifyPrompt,
  implementPrompt,
  implementSystemPrompt,
  type PromptContext,
  prFailurePrompt,
  prFailureSystemPrompt,
  prTitle,
  reclaimPrompt,
  rewriteFinalMessagePrompt,
  ticketRef,
  verifyViabilityPrompt,
  verifyViabilitySystemPrompt,
  WHOLE_TASK_FINAL_MESSAGE,
  whyNoChangesPrompt,
  withRestartHandoff,
} from './prompt.ts'
import { NodeExecutionLostError } from './remote-task-workspace.ts'
import {
  backoffDelayMs,
  isMissingSession,
  isSessionLimit,
  isTransientFailure,
  isUsageLimit,
  usageLimitExpiry,
} from './retry.ts'
import { reviewPrompt } from './review-pack.ts'
import { acquireSeat, SeatAcquireAbortedError } from './seat-lock.ts'
import { startServices } from './services.ts'
import type { ProjectedTask, Store } from './store/store.ts'
import {
  LocalTaskWorkspace,
  MAX_WORKSPACE_DELTA_BYTES,
  type NodeTaskWorkspace,
  nodeWorkflowRejection,
  nodeWorkspaceAttachments,
  type PreparedLocalTaskWorkspace,
  prepareLocalTaskWorkspace,
  TASK_SCRATCH_DIR,
  type TaskWorkspace,
  type TaskWorkspaceBackend,
  type WorkspaceAgentRequest,
  type WorkspaceDelta,
} from './task-workspace.ts'
import {
  acquireUsageProbe,
  clearUsageHold,
  readUsageHold,
  recordUsageHold,
  usageHoldKey,
} from './usage-hold.ts'
import { parseVerdict, type Verdict, withVerdictLine } from './verdict.ts'
import {
  expandWorkflowGraph,
  isWorkflowPark,
  type TaskWorkflow,
  WORKFLOW_HUMAN_QUESTION_PREFIX,
  WORKFLOW_PLAN_QUESTION_PREFIX,
  type WorkflowAgentStep,
  type WorkflowCustomRoute,
  type WorkflowCustomStep,
  type WorkflowIntervention,
  type WorkflowNode,
  type WorkflowRoleNode,
  type WorkflowRoute,
  workflowNodeKinds,
  workflowRouteDefault,
  workflowRouteTarget,
} from './workflow.ts'
import { managedCodexWorkflow, WorkflowCodexSandbox } from './workflow-codex-sandbox.ts'
import { WorkflowSandbox } from './workflow-sandbox.ts'
import {
  prepareWorktreeCommand,
  removeWorktreeCommand,
  startNetworkSandboxCommand,
  stopSandboxCommand,
} from './workflow-sandbox-atoms.ts'
import { branchName, type WorktreeSpec } from './worktree.ts'
import type { WorktreePool } from './worktree-pool.ts'

export type RunnerDeps = {
  store: Store
  tracker: Tracker
  harness: Harness
  config: Config
  repoRoot: string
  repoName: string
  exec?: Exec | undefined
  /** Overridable so tests do not need gh installed. Defaults to the configured forge driver. */
  forge?: PrDriver | undefined
  /** Override the configured reviewer harness in tests. */
  reviewerHarness?: Harness | undefined
  /** Builds the harness for a workflow profile; overridable so tests need no harness binaries. */
  profileHarness?: ((cfg: Config['harness']['implement']) => Harness) | undefined
  /** Resolved reviewer worker profile, when the fleet assigns one. */
  reviewerConfig?: Config['harness']['implement'] | undefined
  /** Lease heartbeat cadence override for tests; defaults to a third of the tracker TTL. */
  leaseHeartbeatMs?: number
  /**
   * True when a server channel exists (amagi serve), so the agent is told
   * about ask and git-request. A standalone amagi run has no server to POST
   * to, so its agent is not told about either.
   */
  channel?: boolean
  /** Fleet worker this runner belongs to, recorded on agent.started for the scorecard. */
  workerName?: string | undefined
  /** Fleet worker `runOnce` claims for, so its difficulty levels gate the claim. */
  worker?: ClaimWorker | undefined
  worktreePool?: WorktreePool | undefined
  nodeWorkspace?: {
    nodeId: string
    baseCommit: string
    backend: TaskWorkspaceBackend
    /** Assignment identity recorded on `task.claimed`, so the dashboard names the seat. */
    executionNode?: ExecutionNode
    /** Repository key the node is assigned to, for launch-side rejection messages. */
    repoKey?: string
    /**
     * Throws `NodeExecutionLostError` when the lease to the node is no longer
     * live. The runner calls it before every await or outward action.
     */
    assertLive?: () => void
    /**
     * Validate and import this attempt's delta into a fresh controller-owned
     * publish worktree. `exec` and `release` are optional: without them the
     * runner uses its own exec and leaves cleanup to the caller.
     */
    materializeForPublish(
      delta: WorkspaceDelta,
      input: { taskId: string; branch: string; signal: AbortSignal },
    ): Promise<WorktreeSpec & { exec?: Exec; release?: () => Promise<void> }>
    /**
     * Push the prepared publish worktree and open the MR, reconciling an
     * uncertain result by branch so a retried boundary cannot open two MRs.
     */
    publish?: (
      forge: PrDriver,
      opts: CreatePrOptions,
      exec: Exec,
      assertLive: () => void,
    ) => Promise<PullRequest>
  }
  workflow?: TaskWorkflow
  workflowName?: string | undefined
  holdDiscussionSeat?: (held: boolean) => boolean
  approvePlan?: (proposal: string, signal: AbortSignal) => Promise<boolean>
}

export type WorkflowTask = {
  id: string
  title: string
  inputs: Record<string, string>
  steps: Pick<WorkflowCustomStep, 'id' | 'title' | 'kind'>[]
}

export type RunOnceResult = {
  task: ProjectedTask
  state: TaskState
} | null

/**
 * The session, summary, model and effort an agent run leaves behind. Every
 * agent phase produces one of these and later phases merge into it.
 */
type AgentRun = {
  sessionId: string | null
  summary: string | null
  model: string | null
  effort: string | null
}

type RunnerAgentOptions = Omit<AgentStartOptions, 'cwd' | 'env' | 'outputSchema'> & {
  workspace: TaskWorkspace
  outputSchema?: object
  customStep?: true
  oneShotSandbox?: true
  /** Execution profile the agent runs on, recorded on agent.started. */
  profile?: string
}

type RunningAgent = Omit<AgentProcess, 'pid'> & { readonly pid?: number }

/** Built-in phase names mapped to the workflow node whose role picks their profile; unmapped phases keep the repository harness. */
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
  demo: 'demo',
  'pull request preparation': 'pullRequest',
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

type ActiveWorkflowAgent = {
  id: string
  phase: string
  process: RunningAgent
  exited: boolean
  oneShotSandbox?: true
  stop: Promise<void> | null
  pauseRequested: boolean
  quiesced: boolean
  guidance: string | null
}

type DiscussionRequest = Extract<WorkflowIntervention, { action: 'reply' | 'finishDiscussion' }>
type ActiveDiscussion = {
  id: string
  phase: string
  stepSeq: number
  waiting: false | 'waitingForOpening' | 'waitingForReply'
  request: DiscussionRequest | null
}

/** Merge a newer run into the accumulated state, keeping the earlier value where the newer run is null. */
function mergeAgentRuns(prev: AgentRun, next: AgentRun): AgentRun {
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
function mergeFixRun(prev: AgentRun, next: AgentRun): AgentRun {
  const merged = mergeAgentRuns(prev, next)
  if (withAgentSections('', next.summary) !== null) return merged
  return { ...merged, summary: prev.summary ?? merged.summary }
}

/** How often the parked runner re-checks the store for an answer. */
const PARK_POLL_MS = 100

/**
 * Worker heartbeat cadence into the store, well under the default 1h stall
 * threshold so a live runner never looks stalled. Kept separate from the
 * tracker lease cadence: forge/github grant a 6h lease, which would make the
 * lease tick far too slow to serve as the stall watcher's activity signal.
 */
const WORKER_HEARTBEAT_MS = 60_000

class LeaseLostError extends Error {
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
class BudgetExhaustedError extends Error {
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

/** Total usage cost and whether any usage event carried a dollar figure, from the persisted log. */
function taskCost(events: StoredEvent[]): { costUsd: number; costSeen: boolean } {
  let costUsd = 0
  let costSeen = false
  for (const e of events) {
    if (e.type === 'agent.stream' && e.event.kind === 'usage' && e.event.costUsd !== undefined) {
      costUsd += e.event.costUsd
      costSeen = true
    }
  }
  return { costUsd, costSeen }
}

function reviewTokens(events: StoredEvent[]): number {
  return events.reduce((total, event) => {
    if (event.type !== 'agent.stream') return total
    if (event.event.kind !== 'usage') return total
    return total + event.event.inputTokens + event.event.outputTokens
  }, 0)
}

/**
 * The reviewer's output schema, enforced by harnesses with constrained output.
 * OpenAI strict mode (codex) rejects an array root and any property missing
 * from `required`, so the list is wrapped and optional fields become nullable.
 */
const ReviewOutput = z.object({
  findings: z.array(
    Finding.extend({
      covers: z.string().min(1).nullable(),
      suggestedPriority: SuggestedPriority.nullable(),
    }),
  ),
})

/** Accepts the `{ findings }` wrapper with its nulls, or a bare findings array. */
function parseFindings(raw: unknown): ReviewFinding[] {
  if (Array.isArray(raw)) return z.array(Finding).parse(raw)
  return ReviewOutput.parse(raw).findings.map(({ covers, suggestedPriority, ...finding }) => ({
    ...finding,
    ...(covers === null ? {} : { covers }),
    ...(suggestedPriority === null ? {} : { suggestedPriority }),
  }))
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** Best-effort JSON extraction of the viability decision; anything else is a null. */
function parseViabilityDecision(
  reply: string,
): { viable: boolean; reason: string; verdict: Verdict | null } | null {
  const text = reply
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1))
    if (typeof parsed !== 'object' || parsed === null) return null
    const viable = (parsed as { viable?: unknown }).viable
    if (typeof viable !== 'boolean') return null
    const reason = (parsed as { reason?: unknown }).reason
    const verdict = (parsed as { verdict?: unknown }).verdict
    return {
      viable,
      reason: typeof reason === 'string' ? reason : '',
      verdict: typeof verdict === 'string' ? parseVerdict(`Verdict: ${verdict}`) : null,
    }
  } catch {
    return null
  }
}

/**
 * Per-task wall-clock and cost ceiling, cumulative across every round and
 * reclaim. A value of 0 for a limit means unbounded. The cost budget is only
 * enforced once the harness actually reports cost (claude, opencode); a
 * harness without a dollar figure (codex) skips it rather than counting zero.
 */
class TaskBudget {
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

export type ReviewRoundOptions = {
  task: TrackerTask
  cwd: string
  round: number
  finalPass?: boolean
  previousSnapshot?: string
  previousFindings?: readonly ReviewFinding[]
  replies?: readonly FindingReply[]
  reviewerSession?: string | null
  approvedPlan?: string
}

export type ReviewRoundResult = {
  ok: boolean
  findings: ReviewFinding[]
  reviewerSession: string | null
  snapshot: string
  reason: string | null
}

type ReviewPrSummary = {
  run: AgentRun
  findings: ReviewFinding[]
  followUps: {
    id: string
    title: string
    path: string
    line: number
    evidence: string
    failureScenario: string
    covers?: string
    proposalId?: string
    proposalUrl?: string | null
  }[]
  proposalCreationSupported: boolean
  history: string
}

/**
 * Keeps the tracker claim alive for as long as the task is in flight. bd hands
 * out a short lease and reverts the issue to ready once it lapses, so a long
 * agent run without this silently loses the task to `bd reclaim`.
 */
export class Lease {
  private timer: ReturnType<typeof setInterval> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lost = false

  constructor(
    private readonly tracker: Tracker | null,
    private readonly store: Store,
    private readonly taskId: string,
    private readonly heartbeatMs?: number,
  ) {}

  start(): void {
    const tracker = this.tracker
    if (tracker !== null) {
      const period = this.heartbeatMs ?? Math.max(30_000, Math.floor(tracker.leaseTtlMs / 3))
      this.timer = setInterval(() => {
        tracker.heartbeat(this.taskId).then(
          (alive) => {
            if (!alive) this.lost = true
          },
          (err) => console.warn(`lease heartbeat failed for ${this.taskId}: ${String(err)}`),
        )
      }, period)
    }
    this.heartbeatTimer = setInterval(() => {
      this.store.heartbeat(this.taskId)
    }, WORKER_HEARTBEAT_MS)
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  get isLost(): boolean {
    return this.lost
  }
}

const workflowTitles: Record<WorkflowNode, string> = {
  start: 'Start',
  plan: 'Draft plan',
  planReview: 'Review plan',
  approval: 'Approve plan?',
  implement: 'Implement',
  checks: 'Worktree safety',
  review: 'Review code',
  fix: 'Fix findings',
  demo: 'Record demo',
  pullRequest: 'Prepare PR',
  publish: 'Publish PR',
  parkPlan: 'Park plan',
  parkChecks: 'Park worktree',
  parkReview: 'Park review',
}
type WorkflowRunStatus = Extract<EventBody, { type: 'workflow.finished' }>['status']

export class Runner {
  private readonly exec: Exec
  /** Set once the store flips the task to `cancelled`; guards the unwind. */
  private cancelled = false
  private retryNowRequested = false
  private readonly checksAbort = new AbortController()
  private currentProcess: RunningAgent | null = null
  private workflowAgent: ActiveWorkflowAgent | null = null
  /** Profile each agent session started on, so a resume never crosses harnesses. */
  /** Profile each group-run session started on; null means the repository harness. */
  private readonly sessionProfiles = new Map<string, ProfileConfig | null>()
  private discussion: ActiveDiscussion | null = null
  private workflowLease: Lease | null = null
  private workflowRunSeq: number | null = null
  private workflowStepSeq: number | null = null
  private workflowCompleted = false
  private workflowFailed = false
  /** Running peak input context of a single model request in the current task run. */
  private peakContext = 0
  /** Whether the soft context limit has been flagged for the current task run. */
  private contextWarned = false
  /** Fresh-context restarts already spent on the current task run, across all phases. */
  private contextRestarts = 0
  private claimSeq: number | null = null

  constructor(private readonly deps: RunnerDeps) {
    this.exec = deps.exec ?? defaultExec
    const workflow = deps.workflow
    if (workflow !== undefined) {
      const graph = expandWorkflowGraph(workflow.graph)
      if (graph !== workflow.graph) this.deps = { ...deps, workflow: { ...workflow, graph } }
    }
  }

  private localWorkspace(cwd: string): LocalTaskWorkspace {
    return new LocalTaskWorkspace(cwd, {
      exec: this.exec,
      repoRoot: this.deps.repoRoot,
      config: this.deps.config,
    })
  }

  /** Run one schema-checked review round. The review session is kept separate from the implementer session. */
  async review(
    options: ReviewRoundOptions,
    budget: TaskBudget | null = null,
  ): Promise<ReviewRoundResult> {
    if (this.deps.nodeWorkspace !== undefined)
      throw new Error('Standalone review requires a local workspace')
    const { cwd, ...round } = options
    return this.reviewWorkspace(this.localWorkspace(cwd), round, budget)
  }

  private async reviewWorkspace(
    workspace: TaskWorkspace,
    options: Omit<ReviewRoundOptions, 'cwd'>,
    budget: TaskBudget | null = null,
  ): Promise<ReviewRoundResult> {
    const { store, config } = this.deps
    const { task, round } = options
    if (!Number.isInteger(round) || round < 1) throw new Error('review round must be positive')
    const finalPass = options.finalPass ?? false
    const { diff, changedFiles } = await workspace.reviewChanges(options.previousSnapshot)
    const openIssues = await this.deps.tracker.ready(200)
    const workflow = this.deps.workflow
    const reviewerConfig =
      workflow === undefined
        ? (this.deps.reviewerConfig ??
          activeReviewerConfig(config) ??
          reviewerHarnessConfig(config))
        : config.harness.implement
    const harness =
      workflow === undefined
        ? (this.deps.reviewerHarness ?? makeHarness(reviewerConfig))
        : this.deps.harness
    const instructions = [
      `Task: ${task.id} ${task.title}`,
      `Description:\n${task.description}`,
      `Acceptance criteria:\n${task.acceptanceCriteria ?? '(none provided)'}`,
      options.approvedPlan === undefined ? '' : `Approved scope:\n${options.approvedPlan}`,
      workflow === undefined ? '' : `Code review instructions:\n${workflow.review}`,
      finalPass
        ? 'This is the final review pass. Start a fresh reviewer session.'
        : `Review round ${round}.`,
      options.previousSnapshot
        ? `Review only this delta since snapshot ${options.previousSnapshot}. Prior findings and implementer replies follow.`
        : 'Review the complete change against the base branch.',
      options.previousFindings?.length
        ? `Prior findings:\n${JSON.stringify(options.previousFindings, null, 2)}`
        : '',
      options.replies?.length
        ? `Implementer replies:\n${JSON.stringify(options.replies, null, 2)}`
        : '',
      `Open issue ids and titles for covers:\n${openIssues.map((issue) => `${issue.id}: ${issue.title}`).join('\n') || '(none)'}`,
      `Change under review:\n${diff || '(no diff)'}`,
      attachmentsBlock(await workspace.attachments())
        .join('\n')
        .trim(),
      'Return only a JSON object {"findings": [...]} holding the findings array. The runner stores your final response with the review record. Do not modify repository files, use git-request, create commits, or contact the tracker or forge.',
    ]
      .filter(Boolean)
      .join('\n\n')
    const prompt = reviewPrompt({
      repoRoot: this.deps.repoRoot,
      changedFiles,
      roundInstructions: instructions,
    })
    const previousReviewerSession = finalPass
      ? null
      : (options.reviewerSession ??
        (workflow === undefined ? this.latestReviewerSession(task.id) : null))
    store.append(task.id, {
      type: 'review.started',
      round,
      finalPass,
      reviewerSession: previousReviewerSession,
    })

    let reviewerSession = previousReviewerSession
    let reason: string | null = null
    let findings: ReviewFinding[] | null = null
    const runOpts = {
      workspace,
      prompt,
      permissions: 'read-only' as const,
      seatMaxWaitMs: null,
      extraArgs: reviewerConfig.extraArgs,
      ...(reviewerConfig.seat === undefined ? {} : { seat: reviewerConfig.seat }),
      ...(reviewerConfig.model === undefined ? {} : { model: reviewerConfig.model }),
      ...(reviewerConfig.effort === undefined ? {} : { effort: reviewerConfig.effort }),
      outputSchema: z.toJSONSchema(ReviewOutput),
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = await this.runAgentWithRetry(
        task.id,
        reviewerSession,
        {
          ...runOpts,
          prompt:
            attempt === 0
              ? prompt
              : `${prompt}\n\nThe previous output was invalid: ${reason}. Correct it and return only a schema-valid findings JSON object.`,
        },
        'review',
        null,
        budget,
        'review',
        harness,
      )
      reviewerSession = run.sessionId
      if (run.stopped) {
        reason = run.summary ?? 'reviewer agent failed'
        break
      }
      try {
        const parsed: unknown = JSON.parse(run.summary ?? '')
        findings = parseFindings(parsed)
        reason = null
        break
      } catch (error) {
        reason = `reviewer output was not valid findings JSON: ${errMsg(error)}`
      }
    }

    const snapshot = await workspace.snapshot()
    if (findings === null) {
      const failure = reason ?? 'reviewer did not produce findings JSON'
      store.append(task.id, { type: 'review.failed', round, reason: failure, snapshot })
      store.append(task.id, {
        type: 'error',
        message: `review round ${round} failed: ${failure}`,
        fatal: false,
      })
      return { ok: false, findings: [], reviewerSession, snapshot, reason: failure }
    }
    store.append(task.id, {
      type: 'review.finished',
      round,
      findings,
      blockingIds: findings
        .filter(
          (finding) =>
            finding.scope === 'in-scope' &&
            findingSeverityAtOrAbove(finding.severity, config.review.threshold),
        )
        .map((finding) => finding.id),
      snapshot,
    })
    return { ok: true, findings, reviewerSession, snapshot, reason: null }
  }

  private latestReviewerSession(taskId: string): string | null {
    return (
      this.deps.store
        .events({ taskId, limit: 1_000_000, withoutAgentLog: true })
        .filter(
          (event): event is Extract<StoredEvent, { type: 'agent.exited' }> =>
            event.type === 'agent.exited' && event.role === 'review' && event.sessionId !== null,
        )
        .at(-1)?.sessionId ?? null
    )
  }

  /**
   * Ask the run to stop: kill the owned agent or check process and unwind through the
   * next phase boundary into the cancelled state, keeping the worktree.
   */
  cancel(): void {
    this.cancelled = true
    if (this.currentProcess !== null) {
      void this.stopAgent(this.currentProcess).catch(() => undefined)
    }
    this.checksAbort.abort()
  }

  currentWorkflowStep(): WorkflowAgentStep | null {
    if (this.cancelled) return null
    const discussion = this.discussion
    if (discussion !== null) {
      return {
        id: discussion.id,
        phase: discussion.phase,
        stepSeq: discussion.stepSeq,
        state: discussion.waiting || 'discussing',
      }
    }
    const step = this.workflowAgent
    if (step === null || step.oneShotSandbox || step.guidance !== null) return null
    if (!step.pauseRequested && (step.exited || step.stop !== null)) return null
    return {
      id: step.id,
      phase: step.phase,
      state: step.quiesced ? 'paused' : step.pauseRequested ? 'pausing' : 'running',
    }
  }

  intervene(taskId: string, request: WorkflowIntervention): boolean {
    if (this.isCancelled(taskId) || !this.workflowClaimActive(taskId)) return false
    const discussion = this.discussion
    if ('message' in request) {
      if (!discussion?.waiting || discussion.id !== request.stepId) return false
      if (discussion.waiting === 'waitingForOpening' && request.action !== 'reply') return false
      discussion.waiting = false
      discussion.request = request
      return true
    }
    if (discussion !== null) return false
    const step = this.workflowAgent
    if (step === null || step.oneShotSandbox || step.id !== request.stepId) return false
    if (request.action === 'pause') {
      if (step.exited || step.stop !== null) return false
      step.pauseRequested = true
      void this.stopAgent(step.process).catch(() => undefined)
    } else {
      if (!step.quiesced || step.guidance !== null) return false
      step.guidance = request.guidance
    }
    return true
  }

  private stopAgent(proc: RunningAgent): Promise<void> {
    const step = this.workflowAgent
    if (step?.process !== proc) return proc.kill()
    step.stop ??= Promise.resolve().then(() => proc.kill())
    return step.stop
  }

  private workflowClaimActive(taskId: string): boolean {
    const { store } = this.deps
    const task = store.task(taskId)
    return (
      task !== null &&
      !isTerminal(task.state) &&
      !this.workflowLease?.isLost &&
      (this.claimSeq === null || !store.claimReplaced(taskId, this.claimSeq))
    )
  }

  private assertWorkflowClaim(taskId: string): void {
    this.throwIfCancelled(taskId)
    if (!this.workflowClaimActive(taskId)) throw new LeaseLostError(taskId)
    this.deps.nodeWorkspace?.assertLive?.()
  }

  /**
   * Wake a task sleeping out its retry backoff so the next attempt starts
   * immediately instead of waiting out the full delay. No-op while the agent
   * is live or the task is not deferring a retry.
   */
  retryNow(): void {
    this.retryNowRequested = true
  }

  /** The pid of the live agent process, or null between agent phases. */
  currentPid(): number | null {
    const pid = this.currentProcess?.pid
    return pid !== undefined && pid > 0 ? pid : null
  }

  private throwIfCancelled(taskId: string): void {
    if (this.isCancelled(taskId)) throw new RunCancelledError(taskId)
  }

  private throwIfBudgetExhausted(taskId: string, budget: TaskBudget): void {
    const spent = budget.spentReason()
    if (spent !== null) throw new BudgetExhaustedError(taskId, spent)
  }

  /**
   * Claims the next ready task (or the given one, for `amagi continue`) and
   * drives it as far as the current milestone goes.
   */
  async runOnce(taskId?: string): Promise<RunOnceResult> {
    this.assertWorkspaceSupported(false)
    const { store, tracker, config } = this.deps
    const task =
      taskId === undefined
        ? await claimEligible(tracker, config, this.deps.worker ?? null, (skipped, reason) => {
            store.append(null, {
              type: 'claim.rejected',
              title: skipped.title,
              difficulty: skipped.difficulty ?? null,
              reason,
            })
          })
        : await tracker.claim(taskId)
    if (task === null) return null
    return this.runClaimed(task)
  }

  /**
   * Drives a task the caller already claimed (the runner service claims first
   * so it can answer a launch request with the exact task id).
   */
  async runClaimed(task: TrackerTask): Promise<RunOnceResult> {
    return this.runTask(task)
  }

  async runWorkflowTask(task: WorkflowTask): Promise<RunOnceResult> {
    return this.runTask(task)
  }

  private async runTask(task: TrackerTask | WorkflowTask): Promise<RunOnceResult> {
    const { store } = this.deps
    const executionNode = this.deps.nodeWorkspace?.executionNode
    const standalone = 'inputs' in task
    this.assertWorkspaceSupported(standalone)
    this.peakContext = 0
    this.contextWarned = false
    this.contextRestarts = 0
    const claimEvent = store.append(
      task.id,
      standalone
        ? {
            type: 'task.created',
            title: task.title,
            ...(executionNode === undefined ? {} : { executionNode }),
          }
        : {
            type: 'task.claimed',
            title: task.title,
            tracker: this.deps.tracker.kind,
            description: task.description,
            priority: task.priority,
            taskType: task.type,
            url: task.url,
            ...(task.difficulty == null ? {} : { difficulty: task.difficulty }),
            ...(executionNode === undefined ? {} : { executionNode }),
          },
    )
    this.claimSeq = claimEvent.seq
    if (this.deps.workflow !== undefined) {
      this.workflowRunSeq = store.append(task.id, {
        type: 'workflow.started',
        name: this.deps.workflowName ?? null,
        ...(standalone ? { steps: task.steps } : {}),
      }).seq
      this.workflowCompleted = false
      this.workflowFailed = false
      this.startWorkflowStep(task.id, 'start')
    }
    const { warnTokens, maxTokens } = this.contextLimits()
    store.append(task.id, {
      type: 'run.limits',
      contextWarnTokens: warnTokens,
      contextMaxTokens: maxTokens,
      maxRunMs: this.deps.config.loop.maxRunMinutes * 60_000,
      maxCostUsd: this.deps.config.loop.maxCostUsd,
    })

    let workflowStatus: WorkflowRunStatus | undefined
    try {
      if (this.deps.workflow !== undefined) {
        for (const question of store.unansweredQuestions(task.id)) {
          if (
            question.id.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX) &&
            question.resolvedAt === null
          ) {
            store.append(task.id, { type: 'question.timedout', questionId: question.id })
          }
        }
      }
      await this.drive(task)
    } catch (err) {
      if (err instanceof RunCancelledError) {
        workflowStatus = 'cancelled'
        await this.finishCancelled(task.id, standalone)
      } else if (
        this.deps.nodeWorkspace !== undefined &&
        (err instanceof NodeExecutionLostError || err instanceof LeaseLostError)
      ) {
        workflowStatus = 'interrupted'
        if (
          !store.claimReplaced(task.id, claimEvent.seq) &&
          store.task(task.id)?.prNumber == null
        ) {
          const message = errMsg(err)
          store.append(task.id, { type: 'error', message, fatal: true })
          this.transition(task.id, 'needs_human', message)
        }
      } else if (err instanceof LeaseLostError) {
        workflowStatus = 'interrupted'
        // A reclaim outside this process (for example, `bd reclaim`) has no
        // event to clear the stale active state. Queue it only if no replacement
        // runner has claimed the task since this run started.
        store.recordLeaseLoss(task.id, claimEvent.seq, errMsg(err))
      } else {
        const message = errMsg(err)
        workflowStatus = 'failed'
        store.append(task.id, { type: 'error', message, fatal: true })
        this.transition(task.id, 'needs_human', message)
      }
    } finally {
      // Best effort: surface the shim's rejected git attempts next to the
      // run's own commit/pr events, so a rule-fighting agent is visible
      // without a chat session to discover it.
      if (this.deps.nodeWorkspace === undefined) await this.drainGitBlocked(task.id)
      if (this.workflowRunSeq !== null) {
        const row = store.task(task.id)
        const status =
          workflowStatus ??
          (row?.state === 'cancelled'
            ? 'cancelled'
            : this.workflowFailed
              ? 'failed'
              : this.workflowCompleted
                ? 'completed'
                : 'parked')
        this.finishWorkflowStep(task.id, status, row?.statusReason ?? undefined)
        store.append(task.id, { type: 'workflow.finished', runSeq: this.workflowRunSeq, status })
        this.workflowRunSeq = null
      }
    }

    const row = store.task(task.id)
    if (row === null) throw new Error(`task ${task.id} vanished from the store mid-run`)
    return { task: row, state: row.state }
  }

  /**
   * Graceful stop tail: park the task in the explicit cancelled terminal state
   * and hand the tracker lease back, but leave the recorded worktree and
   * branch untouched so the existing reclaim path can resume the work later.
   */
  private async finishCancelled(taskId: string, standalone: boolean): Promise<void> {
    const { store, tracker } = this.deps
    const current = store.task(taskId)
    if (current !== null && !isTerminal(current.state)) {
      store.append(taskId, {
        type: 'task.state',
        from: current.state,
        to: 'cancelled',
        reason: 'operator stopped the run',
      })
    }
    if (standalone) return
    try {
      await tracker.release(taskId)
    } catch (err) {
      console.warn(`release ${taskId}: ${errMsg(err)}`)
    }
  }

  private transition(taskId: string, to: TaskState, reason?: string): void {
    if (this.claimSeq !== null && this.deps.store.claimReplaced(taskId, this.claimSeq)) {
      throw new LeaseLostError(taskId)
    }
    const from = this.deps.store.task(taskId)?.state ?? null
    if (from === to) return
    // An external actor (the doom guard) may have parked the task in a
    // terminal state mid-run; once parked, further in-run transitions are
    // no-ops so the runner unwinds cleanly instead of throwing an illegal
    // transition.
    if (from !== null && isTerminal(from)) return
    this.deps.store.append(taskId, {
      type: 'task.state',
      from,
      to,
      reason,
    })
  }

  private startWorkflowStep(taskId: string, node: WorkflowNode | WorkflowCustomStep): void {
    if (this.workflowRunSeq === null) return
    const builtIn = typeof node === 'string'
    this.workflowStepSeq = this.deps.store.append(taskId, {
      type: 'workflow.step.started',
      runSeq: this.workflowRunSeq,
      nodeId: builtIn ? node : node.id,
      title: builtIn
        ? (this.deps.workflow?.graph.titles?.[node] ?? workflowTitles[node])
        : node.title,
      kind: builtIn ? workflowNodeKinds[node] : node.kind,
    }).seq
  }

  private finishWorkflowStep(taskId: string, outcome: string, message?: string): void {
    const stepSeq = this.workflowStepSeq
    if (stepSeq === null) return
    this.workflowStepSeq = null
    this.deps.store.append(taskId, { type: 'workflow.step.finished', stepSeq, outcome, message })
  }

  private parkWorkflow(taskId: string, target: string, reason: string): boolean {
    if (!isWorkflowPark(target)) return false
    this.startWorkflowStep(taskId, target)
    const title = this.deps.workflow?.graph.titles?.[target] ?? workflowTitles[target]
    this.transition(taskId, 'needs_human', `${reason} (${title})`)
    this.finishWorkflowStep(taskId, 'Parked', reason)
    return true
  }

  private parkOnOutcome(taskId: string, route: WorkflowRoute, reason: string): boolean {
    const graph = this.deps.workflow?.graph
    return (
      graph !== undefined && this.parkWorkflow(taskId, workflowRouteTarget(graph, route), reason)
    )
  }

  private async reviewAndFix(
    task: TrackerTask,
    workspace: TaskWorkspace,
    initialRun: AgentRun,
    lease: Lease,
    budget: TaskBudget,
    approvedPlan: string | null,
  ): Promise<ReviewPrSummary | null> {
    const { config, store, workflow } = this.deps
    const maxRounds = workflow?.maxReviewRounds ?? config.review.maxRounds
    let run = initialRun
    let snapshot: string | undefined
    let priorFindings: ReviewFinding[] = []
    let priorReplies: FindingReply[] = []
    let reviewerSession: string | null = null
    let previousBlocking: string[] | null = null
    let finalPassUsed = false
    let finalPassPending = false
    let round = 0
    let tokenCount = 0
    const reviewStartSeq = store.events({ taskId: task.id, limit: 1_000_000 }).at(-1)?.seq ?? 0
    let latestFindings: ReviewFinding[] = []
    const fixedIds = new Set<string>()
    const withdrawnIds = new Set<string>()
    let unresolvedIds: string[] = []
    let failure: string | null = null
    let stopReason: ReviewStopReason | null = null

    while (stopReason === null) {
      this.throwIfCancelled(task.id)
      if (budget.spentReason() !== null) {
        stopReason = 'cost'
        break
      }
      round++
      this.startWorkflowStep(task.id, 'review')
      this.transition(task.id, 'reviewing')
      const finalPass = finalPassPending
      finalPassPending = false
      let result: ReviewRoundResult
      try {
        result = await this.reviewWorkspace(
          workspace,
          {
            task,
            round,
            ...(finalPass ? { finalPass: true } : {}),
            ...(!finalPass && snapshot !== undefined ? { previousSnapshot: snapshot } : {}),
            ...(!finalPass && snapshot !== undefined ? { previousFindings: priorFindings } : {}),
            ...(!finalPass && priorReplies.length > 0 ? { replies: priorReplies } : {}),
            ...(reviewerSession === null ? {} : { reviewerSession }),
            ...(approvedPlan === null ? {} : { approvedPlan }),
          },
          budget,
        )
      } catch (error) {
        if (budget.spentReason() !== null) {
          stopReason = 'cost'
          break
        }
        throw error
      }
      reviewerSession = result.reviewerSession
      snapshot = result.snapshot
      tokenCount = reviewTokens(
        store
          .events({ taskId: task.id, limit: 1_000_000 })
          .filter((event) => event.seq > reviewStartSeq),
      )
      if (!result.ok) {
        failure = result.reason ?? 'reviewer failed to produce valid findings'
        unresolvedIds = [`review-failed-round-${round}`]
        stopReason =
          budget.spentReason() !== null
            ? 'cost'
            : config.review.maxTokens > 0 && tokenCount > config.review.maxTokens
              ? 'tokens'
              : 'rounds'
        break
      }

      const findings = result.findings
      const blocking = findings.filter(
        (finding) =>
          finding.scope === 'in-scope' &&
          findingSeverityAtOrAbove(finding.severity, config.review.threshold),
      )
      latestFindings = findings
      for (const prior of priorFindings) {
        if (!findings.some((finding) => finding.id === prior.id)) withdrawnIds.add(prior.id)
      }
      unresolvedIds = blocking.map((finding) => finding.id)
      const currentBlocking = [...unresolvedIds].sort()
      if (config.review.maxTokens > 0 && tokenCount > config.review.maxTokens) {
        stopReason = 'tokens'
        break
      }
      if (budget.spentReason() !== null) {
        stopReason = 'cost'
        break
      }
      if (blocking.length === 0) {
        // A clean round with no room left for the confirmation pass still ends acceptable.
        if (config.review.finalPass && !finalPassUsed && round < maxRounds) {
          finalPassUsed = true
          finalPassPending = true
          this.finishWorkflowStep(task.id, 'Confirmation pending')
          continue
        }
        stopReason = 'acceptable'
        break
      }

      if (previousBlocking !== null && sameStrings(currentBlocking, previousBlocking)) {
        stopReason = 'no-progress'
        break
      }
      if (round >= maxRounds) {
        stopReason = 'rounds'
        break
      }
      if (workflow && isWorkflowPark(workflowRouteTarget(workflow.graph, 'canRetry'))) {
        stopReason = 'workflow'
        failure = 'the workflow parks retryable findings'
        break
      }
      previousBlocking = currentBlocking
      priorFindings = findings
      const optional = findings.filter(
        (finding) =>
          finding.scope === 'in-scope' &&
          !findingSeverityAtOrAbove(finding.severity, config.review.threshold),
      )
      const schema = z.toJSONSchema(z.array(FindingReply))
      const replyFile = await workspace.reviewReplies(round, schema)
      const prompt = this.scopeImplementation(
        [
          'Fix the blocking review findings below. Resume this implementer session and preserve the existing work.',
          `Blocking findings, each must be answered as fixed or wont-fix with a reason:\n${JSON.stringify(blocking, null, 2)}`,
          `Below-threshold in-scope findings are optional; consider these while fixing:\n${JSON.stringify(optional, null, 2)}`,
          `Write only a JSON array of FindingReply objects to ${replyFile.agentPath}\nRequired schema: ${JSON.stringify(schema)}`,
          'Every blocking finding id must appear exactly once. Do not omit a finding. A wont-fix reply needs a specific reason.',
          `${TASK_SCRATCH_DIR}/ is runner scratch: write only that reply file there and touch nothing else in it.`,
          WHOLE_TASK_FINAL_MESSAGE.join('\n'),
        ].join('\n\n'),
        approvedPlan,
      )
      this.finishWorkflowStep(task.id, 'Can retry', `${blocking.length} blocking findings`)
      this.startWorkflowStep(task.id, 'fix')
      this.transition(task.id, 'fixing')
      let replies: FindingReply[]
      try {
        // A fix killed by the budget can leave edits that have not been checked.
        const fix = await this.runAgentWithRetry(
          task.id,
          run.sessionId,
          {
            workspace,
            prompt,
            permissions: config.harness.implement.permissions,
            extraArgs: config.harness.implement.extraArgs,
          },
          'fix review',
          lease,
          budget,
        )
        if (fix.stopped) return null
        run = mergeFixRun(run, fix)
        const resumed = await this.parkAndResume(
          task.id,
          run.sessionId,
          workspace,
          lease,
          budget,
          approvedPlan,
        )
        if (resumed === null) return null
        run = mergeFixRun(run, resumed)
        try {
          replies = z.array(FindingReply).parse(JSON.parse(await replyFile.read()))
          const replyIds = replies.map((reply) => reply.id)
          if (
            new Set(replyIds).size !== replyIds.length ||
            blocking.some((finding) => !replyIds.includes(finding.id)) ||
            replies.some((reply) => !blocking.some((finding) => finding.id === reply.id))
          ) {
            throw new Error('replies must cover every blocking finding exactly once')
          }
        } catch (error) {
          failure = `implementer replies were invalid: ${errMsg(error)}`
          unresolvedIds = blocking.map((finding) => finding.id)
          stopReason = 'rounds'
          break
        }
      } finally {
        await replyFile.remove()
      }
      store.append(task.id, { type: 'review.fixed', round, replies })
      this.finishWorkflowStep(task.id, 'Fixed')
      priorReplies = replies
      for (const reply of replies) if (reply.outcome === 'fixed') fixedIds.add(reply.id)
      const notes = await this.runCustomWorkflowSteps(
        task.id,
        workspace,
        'fixed',
        `Task ${task.id}: ${task.title}\n${task.description}\n\nApproved scope:\n${approvedPlan ?? ''}`,
        budget,
        'Review fix finished',
      )
      if (notes === null || !(await this.verifyWorktree(task.id, workspace, budget))) return null
      const sinceReview = store
        .events({ taskId: task.id, limit: 1_000_000 })
        .filter((event) => event.seq > reviewStartSeq)
      tokenCount = reviewTokens(sinceReview)
      if (config.review.maxTokens > 0 && tokenCount > config.review.maxTokens) {
        stopReason = 'tokens'
        break
      }
      if (budget.spentReason() !== null) {
        stopReason = 'cost'
        break
      }
    }

    const finalEvents = store
      .events({ taskId: task.id, limit: 1_000_000 })
      .filter((event) => event.seq > reviewStartSeq)
    tokenCount = reviewTokens(finalEvents)
    store.append(task.id, {
      type: 'review.stopped',
      reason: stopReason ?? 'rounds',
      unresolvedIds,
      findings: latestFindings,
    })
    if (stopReason !== 'acceptable') {
      const reason = [
        `review ended unresolved (${stopReason ?? 'rounds'})${unresolvedIds.length > 0 ? `: ${unresolvedIds.join(', ')}` : ''}`,
        failure,
      ]
        .filter(Boolean)
        .join('; ')
      const outcome = stopReason === 'workflow' ? 'canRetry' : 'reviewBlocked'
      this.finishWorkflowStep(task.id, stopReason === 'workflow' ? 'Can retry' : 'Blocked', reason)
      if (!this.parkOnOutcome(task.id, outcome, reason)) {
        this.transition(task.id, 'needs_human', reason)
      }
      return null
    }
    this.finishWorkflowStep(task.id, 'No blockers')
    this.transition(task.id, 'checks')
    const minorFindings = latestFindings.filter(
      (finding) =>
        finding.scope === 'in-scope' &&
        !findingSeverityAtOrAbove(finding.severity, config.review.threshold),
    )
    const history = [
      `Review rounds: ${round}.`,
      fixedIds.size > 0 ? `Fixed: ${[...fixedIds].join(', ')}.` : 'Fixed: none.',
      withdrawnIds.size > 0 ? `Withdrawn disputes: ${[...withdrawnIds].join(', ')}.` : '',
      minorFindings.length > 0
        ? `Remaining minors/nits: ${minorFindings.map((finding) => `${finding.id} ${finding.title}`).join('; ')}.`
        : 'Remaining minors/nits: none.',
    ]
      .filter(Boolean)
      .join('\n')
    return {
      run,
      findings: latestFindings,
      followUps: [
        ...new Map(
          latestFindings
            .filter((finding) => finding.scope === 'follow-up')
            .map((finding) => [finding.id, finding] as const),
        ).values(),
      ].map((finding) => ({
        id: finding.id,
        title: finding.title,
        path: finding.path,
        line: finding.line,
        evidence: finding.evidence,
        failureScenario: finding.failureScenario,
        ...(finding.covers === undefined ? {} : { covers: finding.covers }),
      })),
      proposalCreationSupported: this.deps.tracker.capabilities.create,
      history,
    }
  }

  /** Whether the operator interrupted the run via the store's `cancelled` state. */
  private isCancelled(taskId: string): boolean {
    return this.cancelled || this.deps.store.task(taskId)?.state === 'cancelled'
  }

  private assertWorkspaceSupported(standalone: boolean): void {
    const { nodeWorkspace, workflow, config } = this.deps
    if (nodeWorkspace === undefined) return
    const reason = nodeWorkflowRejection(workflow, config.harness.implement, standalone)
    if (reason !== null) throw new Error(reason)
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(nodeWorkspace.baseCommit)) {
      throw new Error('Node execution requires a pinned base commit')
    }
  }

  private async drive(task: TrackerTask | WorkflowTask): Promise<void> {
    const { store, config } = this.deps
    const standalone = 'inputs' in task
    const graph = this.deps.workflow?.graph
    const managed =
      graph !== undefined && managedCodexWorkflow(graph, standalone, this.deps.harness.kind)
    const target = graph === undefined ? 'plan' : workflowRouteTarget(graph, 'start')
    if (isWorkflowPark(target)) {
      this.finishWorkflowStep(task.id, 'Started')
      this.parkWorkflow(task.id, target, 'Workflow started')
      return
    }

    const prior = taskCost(
      currentAttemptEvents(store.events({ taskId: task.id, limit: 1_000_000 }), task.id),
    )
    const budget = new TaskBudget(
      store.task(task.id)?.createdAt ?? Date.now(),
      config.loop.maxRunMinutes * 60_000,
      config.loop.maxCostUsd,
      prior.costUsd,
      prior.costSeen,
    )

    if (this.deps.nodeWorkspace !== undefined) {
      return standalone
        ? this.driveNodeWorkflowTask(task, budget)
        : this.driveNodeWorkspace(task, budget)
    }
    if (standalone && !graph?.createWorktree) {
      this.finishWorkflowStep(task.id, 'Started')
      return this.driveWorkflowTask(task, this.deps.repoRoot, budget, managed)
    }

    let prepared: PreparedLocalTaskWorkspace
    const worktreeLease = await acquireSeat(`amagi-worktree:${this.deps.repoRoot}:${task.id}`, {
      signal: this.checksAbort.signal,
    }).catch((err: unknown) => {
      if (err instanceof SeatAcquireAbortedError) throw new RunCancelledError(task.id)
      throw err
    })
    try {
      if (this.claimSeq !== null && store.claimReplaced(task.id, this.claimSeq)) {
        throw new LeaseLostError(task.id)
      }
      // A reclaimed task already has its worktree and branch recorded in the
      // store; reuse them instead of creating a fresh worktree.
      const recorded = store.task(task.id)
      const recordedWorktree =
        recorded !== null && recorded.worktree !== null && recorded.branch !== null
          ? { path: recorded.worktree, branch: recorded.branch }
          : null
      prepared = await prepareLocalTaskWorkspace({
        exec: this.exec,
        config,
        repoRoot: this.deps.repoRoot,
        repoName: this.deps.repoName,
        taskId: task.id,
        title: standalone ? (this.deps.workflowName ?? task.title) : task.title,
        standalone,
        recorded: recordedWorktree,
        pool: this.deps.worktreePool,
        onSetupStarted: (command) => store.append(task.id, { type: 'setup.started', command }),
        onSetupFinished: (report) => store.append(task.id, { type: 'setup.finished', ...report }),
        record: ({ path, branch }) =>
          store.append(task.id, { type: 'worktree.created', path, branch }),
      })
      this.transition(task.id, 'worktree_ready')
    } finally {
      worktreeLease.release()
    }
    this.throwIfCancelled(task.id)

    const { workspace, branch, resumed } = prepared
    if (!standalone) await workspace.attach(task.id, task.attachments ?? [])
    this.finishWorkflowStep(task.id, 'Ready')
    if (standalone) return this.driveWorkflowTask(task, workspace.cwd, budget)
    return this.withTrackerLease(task.id, (lease) =>
      this.implementAndReview(task, workspace, branch, lease, budget, resumed),
    )
  }

  private async driveNodeWorkflowTask(task: WorkflowTask, budget: TaskBudget): Promise<void> {
    const { config, nodeWorkspace, store, repoName } = this.deps
    if (nodeWorkspace === undefined) throw new Error('No node workspace is bound to this run')
    const branch = branchName(task.id, this.deps.workflowName ?? task.title)
    const signal = this.checksAbort.signal
    this.throwIfCancelled(task.id)
    const lease = new Lease(null, store, task.id)
    this.workflowLease = lease
    lease.start()
    try {
      this.assertWorkflowClaim(task.id)
      const workspace = await nodeWorkspace.backend
        .prepare({
          repo: nodeWorkspace.repoKey ?? repoName,
          taskId: task.id,
          branch,
          baseCommit: nodeWorkspace.baseCommit,
          setupCommand: config.repo.setupCmd ?? null,
          signal,
          onSetupStarted: (command) => store.append(task.id, { type: 'setup.started', command }),
          onSetupFinished: (report) => store.append(task.id, { type: 'setup.finished', ...report }),
        })
        .catch((error: unknown) => {
          this.throwIfCancelled(task.id)
          throw error
        })
      try {
        this.assertWorkflowClaim(task.id)
        this.transition(task.id, 'worktree_ready')
        this.finishWorkflowStep(task.id, 'Ready')
        this.transition(task.id, 'implementing')
        const context = Object.keys(task.inputs).length
          ? `Workflow inputs:\n${JSON.stringify(task.inputs, null, 2)}`
          : ''
        await this.runCustomWorkflowSteps(
          task.id,
          workspace,
          'start',
          context,
          budget,
          undefined,
          task.inputs,
        )
        this.workflowCompleted = true
        this.transition(task.id, 'done')
      } catch (error) {
        this.throwIfCancelled(task.id)
        throw error
      } finally {
        await workspace.release().catch((error: unknown) => {
          store.append(task.id, {
            type: 'error',
            message: `Node workspace cleanup: ${errMsg(error)}`,
            fatal: false,
          })
        })
      }
    } finally {
      lease.stop()
      this.workflowLease = null
    }
  }

  private async driveNodeWorkspace(task: TrackerTask, budget: TaskBudget): Promise<void> {
    const { config, nodeWorkspace, store, repoName, repoRoot } = this.deps
    if (nodeWorkspace === undefined) throw new Error('No node workspace is bound to this run')
    const branch = branchName(task.id, task.title)
    const signal = this.checksAbort.signal
    return this.withTrackerLease(task.id, async (lease) => {
      this.assertWorkflowClaim(task.id)
      const workspace = await nodeWorkspace.backend
        .prepare({
          repo: nodeWorkspace.repoKey ?? repoName,
          taskId: task.id,
          branch,
          baseCommit: nodeWorkspace.baseCommit,
          setupCommand: config.repo.setupCmd ?? null,
          signal,
          onSetupStarted: (command) => store.append(task.id, { type: 'setup.started', command }),
          onSetupFinished: (report) => store.append(task.id, { type: 'setup.finished', ...report }),
        })
        .catch((error: unknown) => {
          this.throwIfCancelled(task.id)
          throw error
        })
      try {
        this.assertWorkflowClaim(task.id)
        snapshotDeclaredAttachments(repoRoot, task.id, task.attachments ?? [])
        await workspace.attach(nodeWorkspaceAttachments(repoRoot, task.id))
        this.assertWorkflowClaim(task.id)
        this.transition(task.id, 'worktree_ready')
        this.finishWorkflowStep(task.id, 'Ready')
        await this.implementAndReview(task, workspace, branch, lease, budget)
      } catch (error) {
        this.throwIfCancelled(task.id)
        throw error
      } finally {
        await workspace.release().catch((error: unknown) => {
          store.append(task.id, {
            type: 'error',
            message: `Node workspace cleanup: ${errMsg(error)}`,
            fatal: false,
          })
        })
      }
    })
  }

  private async withTrackerLease(
    taskId: string,
    run: (lease: Lease) => Promise<void>,
  ): Promise<void> {
    const { store, tracker, leaseHeartbeatMs } = this.deps
    const lease = new Lease(tracker, store, taskId, leaseHeartbeatMs)
    if (this.deps.workflow !== undefined) this.workflowLease = lease
    lease.start()
    try {
      await run(lease)
    } finally {
      lease.stop()
      this.workflowLease = null
    }
  }

  private async driveWorkflowTask(
    task: WorkflowTask,
    cwd: string,
    budget: TaskBudget,
    useManagedSandbox = false,
  ) {
    this.throwIfCancelled(task.id)
    const lease = new Lease(null, this.deps.store, task.id)
    this.workflowLease = lease
    lease.start()
    let managed: WorkflowCodexSandbox | undefined
    try {
      const { store, config, repoRoot } = this.deps
      if (useManagedSandbox) {
        managed = new WorkflowCodexSandbox(
          this.exec,
          repoRoot,
          config.repo.worktreeRoot,
          task.inputs,
          (text) => store.append(task.id, { type: 'checks.output', text }),
          (path, created) => {
            store.append(
              task.id,
              created
                ? { type: 'worktree.created', path, branch: null }
                : { type: 'worktree.removed', path },
            )
          },
        )
      }
      this.transition(task.id, 'implementing')
      const context =
        managed === undefined && Object.keys(task.inputs).length
          ? `Workflow inputs:\n${JSON.stringify(task.inputs, null, 2)}`
          : ''
      await this.runCustomWorkflowSteps(
        task.id,
        this.localWorkspace(cwd),
        'start',
        context,
        budget,
        undefined,
        task.inputs,
        managed,
      )
      if (managed !== undefined) {
        await managed.remove()
        this.throwIfCancelled(task.id)
      }
      this.workflowCompleted = true
      this.transition(task.id, 'done')
    } catch (error) {
      try {
        await managed?.remove()
      } catch (cleanupError) {
        this.deps.store.append(task.id, {
          type: 'error',
          message: `Workflow sandbox cleanup failed: ${errMsg(cleanupError)}`,
          fatal: true,
        })
      }
      throw error
    } finally {
      lease.stop()
      this.workflowLease = null
    }
  }

  private async workflowSummary(
    taskId: string,
    workspace: TaskWorkspace,
    prompt: string,
    nodeId: 'plan' | 'planReview' | 'pullRequest',
    phase: string,
    budget: TaskBudget,
  ): Promise<string> {
    this.startWorkflowStep(taskId, nodeId)
    this.throwIfBudgetExhausted(taskId, budget)
    const run = await this.runAgent(
      taskId,
      null,
      {
        workspace,
        prompt,
        permissions: 'read-only',
        systemPrompt:
          'Inspect the task worktree without modifying files. Do not write to git or contact the tracker or forge. Return your work in the final response.',
      },
      phase,
      budget,
      'verify',
    )
    this.throwIfCancelled(taskId)
    this.throwIfBudgetExhausted(taskId, budget)
    if (!run.ok || run.contextExceeded) {
      throw new Error(`${phase} failed: ${run.detail ?? 'agent stopped'}`)
    }
    const summary = run.summary?.trim()
    if (!summary) throw new Error(`${phase} produced no summary`)
    this.finishWorkflowStep(taskId, 'Completed')
    return summary
  }

  private async runCustomWorkflowSteps(
    taskId: string,
    workspace: TaskWorkspace,
    route: WorkflowCustomRoute,
    context: string,
    budget: TaskBudget,
    reason = 'Workflow step finished',
    standaloneInputs?: Record<string, string>,
    managed?: WorkflowCodexSandbox,
  ): Promise<string | null> {
    const graph = this.deps.workflow?.graph
    if (graph === undefined) return ''
    const to = workflowRouteDefault(route)
    let target = workflowRouteTarget(graph, route)
    if (this.parkWorkflow(taskId, target, reason)) return null
    if (target === to) return ''
    await using sandbox = new WorkflowSandbox(this.exec)
    let notes = ''
    let managedFailure: string | undefined
    while (target !== to) {
      const step = graph.steps?.find((item) => item.id === target)
      if (step === undefined) throw new Error(`Unknown workflow step ${target}`)
      if (step.sandboxImage === undefined) {
        const closing = sandbox.close()
        if (closing) await closing
      }
      if (
        standaloneInputs === undefined &&
        step.next === undefined &&
        (route !== 'start' || step.kind !== 'terminal')
      )
        throw new Error(`Connect the completed outcome of ${step.title}`)
      this.startWorkflowStep(taskId, step)
      target = step.next ?? to
      const fail = (reason: string): boolean => {
        this.finishWorkflowStep(taskId, 'Failed', reason)
        if (managed !== undefined) managedFailure ??= reason
        const destination = step.continueOnFailure ? step.next : step.failed
        if (destination === undefined) throw new Error(managedFailure ?? reason)
        target = destination
        if (this.parkWorkflow(taskId, target, reason)) return true
        this.deps.store.append(taskId, { type: 'error', message: reason, fatal: false })
        return false
      }
      this.throwIfBudgetExhausted(taskId, budget)
      this.assertWorkflowClaim(taskId)
      if (step.kind === 'human') {
        const { store, config } = this.deps
        const questionId = `${WORKFLOW_HUMAN_QUESTION_PREFIX}${crypto.randomUUID()}`
        const initialState = store.task(taskId)?.state
        const canPark = initialState === 'implementing'
        if (canPark) this.transition(taskId, 'awaiting_answer')
        store.append(taskId, {
          type: 'question.asked',
          questionId,
          question: [step.title, step.prompt, `${context}${notes}`.trim()]
            .filter(Boolean)
            .join('\n\n'),
          options: [],
          gateRef: null,
        })
        store.append(taskId, { type: 'question.parked', questionId })
        const deadline = Date.now() + config.loop.questionParkTimeoutSec * 1000
        try {
          while (Date.now() < deadline) {
            this.throwIfCancelled(taskId)
            this.throwIfBudgetExhausted(taskId, budget)
            this.assertWorkflowClaim(taskId)
            const answer = store.question(questionId)?.answer
            if (answer !== null && answer !== undefined) {
              if (canPark) this.transition(taskId, 'implementing')
              notes += `\n\n### ${step.title}\n\n${answer}`
              break
            }
            await Bun.sleep(PARK_POLL_MS)
          }
          if (store.question(questionId)?.answer == null) {
            if (store.question(questionId)?.resolvedAt === null) {
              store.append(taskId, { type: 'question.timedout', questionId })
            }
            if (fail(`${step.title} timed out waiting for an answer`)) return null
            if (canPark) this.transition(taskId, 'implementing')
            continue
          }
        } finally {
          if (store.question(questionId)?.resolvedAt === null) {
            store.append(taskId, { type: 'question.timedout', questionId })
          }
        }
        this.finishWorkflowStep(taskId, 'Answered')
        if (this.parkWorkflow(taskId, target, `${step.title} answered`)) return null
        continue
      }
      if (managed !== undefined && step.kind === 'terminal') {
        try {
          switch (step.command) {
            case prepareWorktreeCommand:
              await managed.prepare()
              break
            case startNetworkSandboxCommand:
              await managed.start()
              break
            case stopSandboxCommand:
              await managed.stop()
              break
            case removeWorktreeCommand:
              await managed.remove()
              break
            default:
              throw new Error('Unsupported managed sandbox command')
          }
        } catch (error) {
          this.assertWorkflowClaim(taskId)
          if (fail(`${step.title} failed: ${errMsg(error)}`)) return null
          continue
        }
        this.finishWorkflowStep(taskId, 'Completed')
        this.assertWorkflowClaim(taskId)
        continue
      }
      if (step.kind === 'terminal') {
        const log = (text: string) =>
          this.deps.store.append(taskId, { type: 'checks.output', text })
        if (!step.command) throw new Error(`${step.title} needs a terminal command`)
        log(`$ ${step.command}\n`)
        if (workspace.kind === 'local') {
          const [unsafe] = await workspace.check()
          if (unsafe) throw new Error(unsafe.output)
        }
        this.throwIfCancelled(taskId)
        this.assertWorkflowClaim(taskId)
        const leaseAbort = new AbortController()
        const leaseCheck = setInterval(() => {
          if (this.isCancelled(taskId) || !this.workflowClaimActive(taskId)) leaseAbort.abort()
        }, PARK_POLL_MS)
        let output = ''
        let exitCode = 0
        let streamed = false
        let logged = 0
        try {
          if (workspace.kind === 'node') {
            if (workspace.terminal === undefined)
              throw new Error('Node workspace does not support terminal steps')
            const result = await workspace.terminal(
              step.command,
              standaloneInputs,
              AbortSignal.any([this.checksAbort.signal, leaseAbort.signal]),
            )
            if (result.output) log(result.output.slice(-8000))
            output = result.output.trim()
            exitCode = result.exitCode
          } else {
            const { cwd } = workspace
            const environment =
              step.sandboxImage === undefined
                ? await sandboxProjectCommand(step.command, cwd)
                : { image: step.sandboxImage }
            const servicesLog = 'servicesLog' in environment ? environment.servicesLog : ''
            if (servicesLog) log(servicesLog)
            const timeoutMs = budget.remainingMs()
            const options = {
              cwd,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
              signal: AbortSignal.any([this.checksAbort.signal, leaseAbort.signal]),
              onOutput: (text: string) => {
                const remaining = 64 * 1024 - logged
                logged += text.length
                streamed = true
                if (remaining < 0) return
                if (remaining > 0) log(text.slice(0, remaining))
                if (text.length > remaining) log('\n[Step output truncated]\n')
              },
            }
            const result =
              'image' in environment
                ? await sandbox.run(environment.image, step.command, {
                    ...options,
                    ...(standaloneInputs && { env: standaloneInputs }),
                  })
                : await this.exec(environment.command, {
                    ...options,
                    env:
                      standaloneInputs === undefined
                        ? environment.env
                        : { ...environment.env, ...standaloneInputs },
                  })
            if (!streamed && (result.stdout || result.stderr)) {
              log(`${result.stdout}${result.stderr}`.slice(-8000))
            }
            output = `${servicesLog}${result.stdout}${result.stderr}`.trim()
            exitCode = result.exitCode
          }
        } finally {
          clearInterval(leaseCheck)
        }
        this.throwIfCancelled(taskId)
        this.assertWorkflowClaim(taskId)
        if (exitCode !== 0) {
          const reason = `${step.title} failed: command exited ${exitCode}${output ? `\n${output}` : ''}`
          if (fail(reason)) return null
          continue
        }
        this.finishWorkflowStep(taskId, 'Completed')
        if (step.next === undefined && standaloneInputs === undefined) {
          this.workflowCompleted = true
          this.transition(
            taskId,
            'needs_human',
            `${step.title} completed${output ? `\n${output}` : ''}`,
          )
          return null
        }
        notes += `\n\n### ${step.title}${output ? `\n\n${output}` : ''}`
        if (this.parkWorkflow(taskId, target, `${step.title} completed`)) return null
        continue
      }
      const readOnly =
        step.discussion === undefined
          ? route !== 'implemented' && route !== 'fixed'
          : step.discussion === 'read-only'
      let opts: RunnerAgentOptions = {
        workspace: managed === undefined ? workspace : this.localWorkspace(managed.cwd()),
        prompt:
          standaloneInputs === undefined
            ? `${context}${notes}\n\nInstructions for ${step.title}:\n${step.prompt ?? ''}`
            : managed === undefined
              ? [step.prompt, `${context}${notes}`.trim()].filter(Boolean).join('\n\n')
              : (step.prompt ?? ''),
        permissions: readOnly ? 'read-only' : 'workspace-write',
        systemPrompt: [
          readOnly
            ? 'Inspect the task worktree without modifying files.'
            : step.discussion === undefined
              ? 'Make any requested edits within the approved scope. Leave them uncommitted for the runner to check and review.'
              : 'Make requested edits in the worktree and leave them uncommitted.',
          'Do not write to git or contact the tracker or forge.',
          step.discussion === undefined
            ? 'Return your findings in the final response.'
            : 'Discuss the topic with the operator. Read available evidence before asking. Ask one question at a time and end your turn so the operator can reply. Only the operator can finish this step.',
        ].join(' '),
        customStep: true,
        ...(managed !== undefined && { oneShotSandbox: true }),
      }
      const group = this.deps.workflow?.profileGroup
      let stepHarness: Config['harness']['implement'] | undefined
      let stepProfile = step.profile
      try {
        if (stepProfile === undefined && group !== undefined && workspace.kind === 'local')
          stepProfile = resolveGroupProfile(this.deps.config, group, step.role)?.profile_name
        stepHarness =
          stepProfile === undefined
            ? undefined
            : resolveProfileHarness(this.deps.config, stepProfile)
        if (stepProfile !== undefined && stepHarness === undefined)
          throw new Error(`unknown profile ${stepProfile}`)
      } catch (error) {
        if (fail(`${step.title} failed: ${errMsg(error)}`)) return null
        continue
      }
      const stepHarnessDriver =
        stepHarness === undefined
          ? undefined
          : (this.deps.profileHarness ?? makeHarness)(stepHarness)
      if (stepHarness !== undefined && stepProfile !== undefined)
        opts = profileStartOpts(opts, stepHarness, stepProfile)
      const run =
        step.discussion === undefined
          ? await this.runAgent(
              taskId,
              null,
              opts,
              step.title,
              budget,
              readOnly ? 'verify' : 'implement',
              managed?.harness() ?? stepHarnessDriver,
            )
          : await this.runDiscussion(taskId, opts, step.title, budget, stepHarnessDriver)
      this.throwIfCancelled(taskId)
      this.throwIfBudgetExhausted(taskId, budget)
      if (!run.ok || run.contextExceeded) {
        if (fail(`${step.title} failed: ${run.detail ?? 'agent stopped'}`)) return null
        continue
      }
      const summary = run.summary?.trim()
      if (summary) notes += `\n\n### ${step.title}\n\n${summary}`
      this.finishWorkflowStep(taskId, 'Completed')
      if (this.parkWorkflow(taskId, target, `${step.title} completed`)) return null
    }
    if (managedFailure !== undefined) throw new Error(managedFailure)
    return notes
  }

  private async runDiscussion(
    taskId: string,
    opts: RunnerAgentOptions,
    phase: string,
    budget: TaskBudget,
    harnessOverride?: Harness,
  ) {
    const { store, channel, holdDiscussionSeat } = this.deps
    const stepSeq = this.workflowStepSeq
    if ((!channel && this.deps.nodeWorkspace === undefined) || stepSeq === null)
      throw new Error('Discussion requires a dashboard workflow run')
    const discussion: ActiveDiscussion = {
      id: crypto.randomUUID(),
      phase,
      stepSeq,
      waiting: false,
      request: null,
    }
    this.discussion = discussion
    let sessionId: string | null = null
    try {
      for (;;) {
        this.assertWorkflowClaim(taskId)
        this.throwIfBudgetExhausted(taskId, budget)
        const opening = sessionId === null
        const canPark = store.task(taskId)?.state === 'implementing'
        if (canPark) this.transition(taskId, 'awaiting_answer')
        holdDiscussionSeat?.(false)
        discussion.waiting = opening ? 'waitingForOpening' : 'waitingForReply'
        budget.pause()
        let request: DiscussionRequest
        try {
          while (discussion.request === null) {
            await Bun.sleep(PARK_POLL_MS)
            this.assertWorkflowClaim(taskId)
          }
          request = discussion.request
          discussion.request = null
          while (holdDiscussionSeat?.(true) === false) {
            await Bun.sleep(PARK_POLL_MS)
            this.assertWorkflowClaim(taskId)
          }
        } finally {
          budget.resume()
        }
        if (canPark) this.transition(taskId, 'implementing')
        const finished = request.action === 'finishDiscussion'
        store.append(taskId, {
          type: 'workflow.discussion.message',
          stepSeq,
          author: finished ? 'summary' : 'operator',
          text: request.message,
        })
        if (finished)
          return { ok: true, contextExceeded: false, detail: null, summary: request.message }
        const prompt = opening
          ? [opts.prompt, `Operator opening message:\n${request.message}`]
              .filter(Boolean)
              .join('\n\n')
          : request.message
        const run = await this.runAgent(
          taskId,
          sessionId,
          { ...opts, prompt },
          phase,
          budget,
          'verify',
          harnessOverride,
        )
        this.throwIfBudgetExhausted(taskId, budget)
        if (!run.ok || run.contextExceeded) return run
        const text = run.summary?.trim()
        sessionId = run.sessionId ?? sessionId
        if (!text || sessionId === null) {
          return {
            ...run,
            ok: false,
            detail: !text
              ? 'Agent returned no discussion reply'
              : 'Agent returned no session to resume',
          }
        }
        store.append(taskId, {
          type: 'workflow.discussion.message',
          stepSeq,
          author: 'agent',
          text,
        })
        discussion.id = crypto.randomUUID()
      }
    } finally {
      this.discussion = null
    }
  }

  private async approveWorkflowPlan(
    workspace: TaskWorkspace,
    ctx: PromptContext,
    workflow: TaskWorkflow,
    lease: Lease,
    budget: TaskBudget,
  ): Promise<{ scope: string; notes: string } | null> {
    const { store, config, approvePlan } = this.deps
    const { task } = ctx
    let taskContext = [
      `Task ${task.id}: ${task.title}`,
      task.description,
      task.acceptanceCriteria ? `Acceptance criteria:\n${task.acceptanceCriteria}` : '',
      task.notes ? `Issue notes:\n${task.notes}` : '',
      task.comments?.length ? `Issue comments:\n${task.comments.join('\n')}` : '',
      attachmentsBlock(ctx.attachments).join('\n').trim(),
    ]
      .filter(Boolean)
      .join('\n\n')
    this.transition(task.id, 'implementing', 'preparing a plan for operator approval')
    const startNotes = await this.runCustomWorkflowSteps(
      task.id,
      workspace,
      'start',
      taskContext,
      budget,
    )
    if (startNotes === null) return null
    taskContext += startNotes
    const plan = await this.workflowSummary(
      task.id,
      workspace,
      `${taskContext}\n\nPlanning instructions:\n${workflow.plan}\n\nReturn the proposed plan.`,
      'plan',
      'plan',
      budget,
    )
    if (lease.isLost) throw new LeaseLostError(task.id)
    if (this.parkOnOutcome(task.id, 'planned', 'Plan drafted')) return null
    const review = await this.workflowSummary(
      task.id,
      workspace,
      `${taskContext}\n\nProposed plan:\n${plan}\n\nPlan review instructions:\n${workflow.planReview}\n\nReturn the plan review.`,
      'planReview',
      'plan review',
      budget,
    )
    if (lease.isLost) throw new LeaseLostError(task.id)
    const proposal = `Proposed plan:\n${plan}\n\nPlan review:\n${review}`
    const notes = await this.runCustomWorkflowSteps(
      task.id,
      workspace,
      'planReviewed',
      `${taskContext}\n\n${proposal}`,
      budget,
    )
    if (notes === null) return null
    const approvalProposal = proposal + notes
    const questionId = `${WORKFLOW_PLAN_QUESTION_PREFIX}${crypto.randomUUID()}`
    const localApproval = approvePlan === undefined ? null : new AbortController()
    let localAnswer: 'Approve' | 'Reject' | null = null
    const deadline = Date.now() + config.loop.questionParkTimeoutSec * 1000
    this.startWorkflowStep(task.id, 'approval')
    try {
      this.transition(task.id, 'awaiting_answer')
      store.append(task.id, {
        type: 'question.asked',
        questionId,
        question: `Approve this plan?\n\n${approvalProposal}`,
        options: ['Approve', 'Reject'],
        gateRef: null,
      })
      store.append(task.id, { type: 'question.parked', questionId })
      if (approvePlan !== undefined && localApproval !== null) {
        void approvePlan(approvalProposal, localApproval.signal).then(
          (approved) => {
            localAnswer = approved === true ? 'Approve' : 'Reject'
          },
          () => {
            localAnswer = 'Reject'
          },
        )
      }
      while (Date.now() < deadline) {
        this.throwIfCancelled(task.id)
        this.deps.nodeWorkspace?.assertLive?.()
        this.throwIfBudgetExhausted(task.id, budget)
        if (
          lease.isLost ||
          (this.claimSeq !== null && store.claimReplaced(task.id, this.claimSeq))
        ) {
          throw new LeaseLostError(task.id)
        }
        if (store.task(task.id)?.state !== 'awaiting_answer') {
          throw new Error('plan approval is no longer active')
        }
        const question = store.question(questionId)
        if (
          question === null ||
          (question.resolvedAt !== null && (approvePlan !== undefined || question.answer === null))
        ) {
          break
        }
        const answer = approvePlan === undefined ? question.answer : localAnswer
        if (answer !== null) {
          if (approvePlan !== undefined) {
            store.append(task.id, { type: 'question.answered', questionId, answer, via: 'cli' })
          }
          if (answer === 'Approve') {
            this.finishWorkflowStep(task.id, 'Approved')
            if (this.parkOnOutcome(task.id, 'approved', 'Operator approved the plan')) return null
            this.transition(task.id, 'implementing', 'operator approved the plan')
            const approvedNotes = await this.runCustomWorkflowSteps(
              task.id,
              workspace,
              'approved',
              approvalProposal,
              budget,
            )
            return approvedNotes === null ? null : { scope: approvalProposal, notes: approvedNotes }
          }
          this.finishWorkflowStep(task.id, 'Rejected')
          await this.runCustomWorkflowSteps(
            task.id,
            workspace,
            'rejected',
            approvalProposal,
            budget,
            'operator did not approve the plan',
          )
          return null
        }
        await Bun.sleep(PARK_POLL_MS)
      }
      this.throwIfCancelled(task.id)
      if (store.question(questionId)?.resolvedAt === null) {
        store.append(task.id, { type: 'question.timedout', questionId })
      }
      this.finishWorkflowStep(task.id, 'Timed out')
      await this.runCustomWorkflowSteps(
        task.id,
        workspace,
        'rejected',
        approvalProposal,
        budget,
        'no plan approval within the parking window',
      )
      return null
    } finally {
      localApproval?.abort()
      if (store.question(questionId)?.resolvedAt === null) {
        store.append(task.id, { type: 'question.timedout', questionId })
      }
    }
  }

  private scopeImplementation(
    prompt: string,
    approvedPlan: string | null,
    postApprovalNotes = '',
  ): string {
    const { workflow } = this.deps
    if (workflow === undefined || approvedPlan === null) return prompt
    const notes =
      postApprovalNotes === '' ? '' : `\n\nContext from steps after approval:${postApprovalNotes}`
    return `${prompt}\n\nThe operator approved this scope:\n${approvedPlan}${notes}\n\nImplementation instructions:\n${workflow.implement}\n\nStay within the approved plan. Do not expand the scope to address the plan review or the post-approval context.`
  }

  private async implementAndReview(
    task: TrackerTask,
    workspace: TaskWorkspace,
    branch: string,
    lease: Lease,
    budget: TaskBudget,
    resume = false,
  ): Promise<void> {
    const { config, workflow } = this.deps
    // The claimed task is a lite ready row without notes or comments; re-read the
    // full issue so the agent sees the tracker context (and never needs bd inside
    // the worktree, where it has no database). Best effort, like the PR-body re-read.
    let currentTask = task
    try {
      currentTask = (await this.deps.tracker.get(task.id)) ?? task
    } catch {
      currentTask = task
    }
    const promptCtx = {
      task: currentTask,
      worktree: workspace.kind === 'local' ? workspace.cwd : 'the current working directory',
      branch,
      // These shims authorize controller-local worktree effects.
      ...(this.deps.channel && workspace.kind === 'local'
        ? { askCommand: 'amagi ask "<question>"', gitRequestCommand: 'amagi git-request commit' }
        : {}),
      baseBranch: this.deps.nodeWorkspace?.baseCommit ?? config.repo.baseBranch,
      attachments: await workspace.attachments(),
    }

    this.throwIfCancelled(task.id)
    this.throwIfBudgetExhausted(task.id, budget)
    // A reclaimed workflow gets a new approval even when its old worktree and edits survive.
    const approval =
      workflow === undefined
        ? null
        : await this.approveWorkflowPlan(workspace, promptCtx, workflow, lease, budget)
    if (workflow !== undefined && approval === null) return
    const approvedPlan = approval?.scope ?? null
    const recoverImplementation = workflow === undefined && resume
    const recoveredRun = recoverImplementation ? this.recoverableImplementRun(task.id) : null
    let current: AgentRun
    if (recoveredRun !== null) {
      current = recoveredRun
      this.transition(
        task.id,
        'checks',
        'resumed completed implementation; inspecting preserved work',
      )
    } else {
      this.startWorkflowStep(task.id, 'implement')
      const implemented = await this.implement(
        task,
        workspace,
        branch,
        promptCtx,
        lease,
        budget,
        recoverImplementation,
        approvedPlan,
        approval?.notes,
      )
      if (implemented === null) return
      this.finishWorkflowStep(task.id, 'Completed')
      current = implemented
    }

    if (approvedPlan !== null) {
      const notes = await this.runCustomWorkflowSteps(
        task.id,
        workspace,
        'implemented',
        `Task ${currentTask.id}: ${currentTask.title}\n${currentTask.description}\n\nApproved scope:\n${approvedPlan}`,
        budget,
      )
      if (notes === null) return
    }

    if (!(await this.verifyWorktree(task.id, workspace, budget))) return

    let reviewSummary: ReviewPrSummary | null = null
    if (
      workflow !== undefined ||
      (this.deps.reviewerConfig ?? activeReviewerConfig(config)) !== undefined
    ) {
      reviewSummary = await this.reviewAndFix(
        currentTask,
        workspace,
        current,
        lease,
        budget,
        approvedPlan,
      )
      if (reviewSummary === null) return
      current = reviewSummary.run
      if (this.parkOnOutcome(task.id, 'clean', 'Code review passed')) return
    } else {
      this.deps.store.append(task.id, {
        type: 'review.skipped',
        reason: 'review.enabled is off for this repository',
      })
    }

    // Legacy runs ask again for a missing commit message. An explicit workflow
    // must not resume a write-capable session after its final review.
    if (
      workflow === undefined &&
      agentCommitMessage(current.summary) === null &&
      current.sessionId !== null &&
      (await workspace.status()).trim() !== ''
    ) {
      this.transition(task.id, 'implementing', 'final message has no commit message')
      const rewritten = await this.runAgentWithRetry(
        task.id,
        current.sessionId,
        {
          workspace,
          prompt: rewriteFinalMessagePrompt(
            promptCtx,
            'Your final message has no `### Commit message` section.',
          ),
          ...harnessStartOpts(config.harness.implement),
        },
        'commit message',
        lease,
        budget,
      )
      if (rewritten.stopped) return
      if (agentCommitMessage(rewritten.summary) !== null) {
        current = { ...current, sessionId: rewritten.sessionId, summary: rewritten.summary }
      }
      this.transition(task.id, 'checks', 'final message rewritten')
    }

    this.throwIfCancelled(task.id)
    if (workflow !== undefined) this.assertWorkflowClaim(task.id)
    const publishWorkspace: {
      workspace: LocalTaskWorkspace
      exec?: Exec
      release?: () => Promise<void>
    } | null =
      workspace.kind === 'local'
        ? { workspace }
        : await this.materializeNodeChanges(task.id, branch, workspace)
    try {
      if (workflow !== undefined) this.assertWorkflowClaim(task.id)
      const committed =
        publishWorkspace !== null &&
        (await this.commit(
          task,
          publishWorkspace.workspace,
          this.deps.nodeWorkspace?.baseCommit ?? config.repo.baseBranch,
          {
            summary: commitSummary(current.summary),
            authored: agentCommitMessage(current.summary),
            model: current.model,
            effort: current.effort,
          },
          publishWorkspace.exec,
        ))
      if (!committed) {
        let reason = current.summary?.trim() !== '' ? current.summary : null
        const viabilityEchoReason =
          'the implementation agent returned a viability check instead of making changes; inspect the task log before retrying'
        const repeatedViability = reason !== null && parseViabilityDecision(reason) !== null
        // The verdict is what the operator acts on for a task with no PR, so a
        // summary that skipped it sends the agent back to classify the outcome.
        if (
          workflow === undefined &&
          !repeatedViability &&
          parseVerdict(reason) === null &&
          current.sessionId !== null
        ) {
          this.transition(task.id, 'implementing')
          const why = await this.runAgentWithRetry(
            task.id,
            current.sessionId,
            {
              workspace,
              prompt: whyNoChangesPrompt(currentTask),
              permissions: config.harness.implement.permissions,
              extraArgs: config.harness.implement.extraArgs,
            },
            'why no changes',
            lease,
            budget,
          )
          if (why.stopped) return
          if (why.summary?.trim()) reason = why.summary
        }
        if (reason !== null && parseViabilityDecision(reason) !== null) reason = viabilityEchoReason
        // No changes AND no agent-written explanation: never read as "already done".
        this.transition(
          task.id,
          'no_pr',
          withVerdictLine(
            reason ??
              'the agent produced no changes and wrote no summary explaining why; treat ' +
                'this as unverified rather than done; investigate before closing, it will ' +
                'not be closed automatically',
          ),
        )
        return
      }
      if (publishWorkspace === null) throw new Error('No controller worktree for publication')
      this.transition(task.id, 'committed')
      if (reviewSummary !== null) await this.fileFollowUps(task, reviewSummary)
      await this.openPullRequest(
        task,
        publishWorkspace.workspace.cwd,
        workspace,
        branch,
        current.sessionId,
        budget,
        current.model,
        current.effort,
        current.summary,
        reviewSummary,
        publishWorkspace.exec,
      )
      if (workspace.kind === 'local') this.throwIfCancelled(task.id)
    } finally {
      await publishWorkspace?.release?.().catch((error: unknown) => {
        this.deps.store.append(task.id, {
          type: 'error',
          fatal: false,
          message: `Publish worktree cleanup: ${errMsg(error)}`,
        })
      })
    }
  }

  private async materializeNodeChanges(
    taskId: string,
    branch: string,
    workspace: NodeTaskWorkspace,
  ): Promise<{ workspace: LocalTaskWorkspace; exec?: Exec; release?: () => Promise<void> } | null> {
    const { nodeWorkspace } = this.deps
    if (nodeWorkspace === undefined) throw new Error('No node workspace is bound to this run')
    const signal = this.checksAbort.signal
    const delta = await workspace.exportDelta(MAX_WORKSPACE_DELTA_BYTES, signal)
    this.assertWorkflowClaim(taskId)
    if (delta.baseCommit !== nodeWorkspace.baseCommit)
      throw new Error('Node delta base does not match the pinned commit')
    if (Buffer.byteLength(delta.patch) > MAX_WORKSPACE_DELTA_BYTES)
      throw new Error('Node delta exceeds the workspace export limit')
    if (delta.patch === '') return null
    const worktree = await nodeWorkspace.materializeForPublish(delta, { taskId, branch, signal })
    if (worktree.branch !== branch) {
      await worktree.release?.()
      throw new Error('Publish worktree has the wrong branch')
    }
    return { ...worktree, workspace: this.localWorkspace(worktree.path) }
  }

  /**
   * Runs verify and the implement agent, including the empty-diff retry.
   * Returns null when the run must end.
   */
  private async implement(
    task: TrackerTask,
    workspace: TaskWorkspace,
    branch: string,
    promptCtx: PromptContext,
    lease: Lease,
    budget: TaskBudget,
    resume: boolean,
    approvedPlan: string | null,
    postApprovalNotes?: string,
  ): Promise<AgentRun | null> {
    const { config } = this.deps
    this.transition(task.id, 'implementing')
    // A fresh run first verifies the task is still viable against the current
    // repository, so a task already satisfied on the base branch is stopped
    // before the implement agent writes anything or a no-op PR is opened. A
    // resumed run skips the check: its worktree already holds in-progress work,
    // and it continues the interrupted implement session when there is one, so
    // the agent keeps its context instead of rebuilding it from the worktree.
    // Implement resumes the check's session so its exploration is not redone,
    // but only on a harness that swaps the system prompt on resume: elsewhere
    // the resumed session stays a read-only checker and never implements.
    let resumeFrom: string | null = null
    if (resume) {
      resumeFrom = this.interruptedImplementSession(task.id)
    } else if (approvedPlan === null) {
      const verified = await this.verifyViability(task, workspace, branch, budget)
      if (verified === null) return null
      if (this.deps.harness.replacesSystemPromptOnResume === true) {
        resumeFrom = verified.sessionId
      }
    }
    const first = await this.runAgentWithRetry(
      task.id,
      resumeFrom,
      {
        workspace,
        prompt: resume
          ? reclaimPrompt(promptCtx)
          : resumeFrom !== null
            ? implementAfterVerifyPrompt(promptCtx)
            : this.scopeImplementation(implementPrompt(promptCtx), approvedPlan, postApprovalNotes),
        systemPrompt: implementSystemPrompt(promptCtx),
        ...harnessStartOpts(config.harness.implement),
      },
      'implement',
      lease,
      budget,
    )
    if (first.stopped) return null
    if (approvedPlan !== null && !first.summary?.trim()) {
      this.transition(task.id, 'needs_human', 'implementation produced no summary')
      return null
    }
    let current: AgentRun = {
      sessionId: first.sessionId,
      summary: first.summary,
      model: first.model,
      effort: first.effort,
    }

    if (lease.isLost) throw new LeaseLostError(task.id)

    const parked = await this.parkAndResume(
      task.id,
      current.sessionId,
      workspace,
      lease,
      budget,
      approvedPlan,
    )
    if (parked === null) return null
    current = mergeAgentRuns(current, parked)

    if (
      workspace.kind === 'local' &&
      approvedPlan === null &&
      current.summary !== null &&
      parseViabilityDecision(current.summary) !== null
    ) {
      const status = await workspace.status()
      const commits = await workspace.ahead()
      if (status.trim() === '' && commits === 0) {
        const retry = await this.runAgentWithRetry(
          task.id,
          null,
          {
            workspace,
            prompt: implementPrompt(promptCtx),
            systemPrompt: implementSystemPrompt(promptCtx),
            ...harnessStartOpts(config.harness.implement),
          },
          'implement retry',
          lease,
          budget,
        )
        if (retry.stopped) return null
        current = {
          sessionId: retry.sessionId,
          summary: retry.summary,
          model: retry.model,
          effort: retry.effort,
        }
        if (lease.isLost) throw new LeaseLostError(task.id)
        const resumed = await this.parkAndResume(
          task.id,
          current.sessionId,
          workspace,
          lease,
          budget,
        )
        if (resumed === null) return null
        current = mergeAgentRuns(current, resumed)
      }
    }
    return current
  }

  /**
   * Reuse completed implementation when checks were interrupted or passed.
   * Failed checks, a newer implement run, or a reset invalidate that work.
   */
  private recoverableImplementRun(taskId: string): AgentRun | null {
    let run = null as AgentRun | null
    let exitedSuccessfully = false
    let readyForChecks = false
    for (const event of this.deps.store.events({ taskId, limit: 1_000_000 })) {
      if (
        event.type === 'task.reset' ||
        (event.type === 'agent.started' && event.role === 'verify')
      ) {
        run = null
        exitedSuccessfully = false
        readyForChecks = false
      } else if (event.type === 'agent.started' && event.role === 'implement') {
        run = {
          sessionId: run?.sessionId ?? null,
          summary: run?.summary ?? null,
          model: event.model,
          effort: event.effort,
        }
        exitedSuccessfully = false
        readyForChecks = false
      } else if (event.type === 'agent.exited' && event.role === 'implement' && run !== null) {
        if (event.sessionId !== null) run.sessionId = event.sessionId
        exitedSuccessfully = event.exitCode === 0
      } else if (
        event.type === 'agent.stream' &&
        event.role === 'implement' &&
        event.event.kind === 'result' &&
        event.event.summary?.trim() &&
        run !== null
      ) {
        run.summary = event.event.summary
      } else if (
        event.type === 'task.state' &&
        event.to === 'checks' &&
        (event.from === 'implementing' || event.from === 'fixing')
      ) {
        readyForChecks = exitedSuccessfully && run !== null
      } else if (event.type === 'checks.finished') {
        readyForChecks = event.ok && run !== null
      }
    }
    return readyForChecks ? run : null
  }

  /**
   * The implement session an interrupted attempt left behind, so a reclaimed
   * run resumes it with its context instead of starting cold. Only a session
   * that was cut off (no exit recorded: the server died under it) or that
   * exited cleanly qualifies. A failed, cancelled or context-killed session, a
   * task parked in a terminal state since, or a reset starts fresh.
   */
  private interruptedImplementSession(taskId: string): string | null {
    let session: string | null = null
    for (const event of this.deps.store.events({ taskId, limit: 1_000_000 })) {
      if (
        event.type === 'task.reset' ||
        event.type === 'run.restarted' ||
        (event.type === 'task.state' && isTerminal(event.to)) ||
        (event.type === 'agent.started' &&
          (event.role === 'verify' || (event.role === 'implement' && !event.resumed)))
      ) {
        session = null
      } else if (event.type === 'agent.session' && event.role === 'implement') {
        session = event.sessionId
      } else if (event.type === 'agent.exited' && event.role === 'implement') {
        session = event.exitCode === 0 ? (event.sessionId ?? session) : null
      }
    }
    return session
  }

  /**
   * Pre-implement viability check: a read-only agent pass decides whether the
   * task is still needed in the current repository. Returns false when the
   * task is not viable, in which case it is reported inside the task (a
   * tracker comment) and parked in `no_pr` before any code is written. Any
   * failure to check defaults to viable: a broken check must never kill a
   * task, only a clear not-viable verdict does. A viable verdict carries the
   * check's session for implement to resume; a failed check carries none.
   */
  private async verifyViability(
    task: TrackerTask,
    workspace: TaskWorkspace,
    branch: string,
    budget: TaskBudget,
  ): Promise<{ sessionId: string | null } | null> {
    const { store, config } = this.deps
    const run = await this.runAgent(
      task.id,
      null,
      {
        workspace,
        prompt: verifyViabilityPrompt({
          task,
          worktree: workspace.kind === 'local' ? workspace.cwd : 'the current working directory',
          branch,
          askCommand: null,
          attachments: await workspace.attachments(),
        }),
        systemPrompt: verifyViabilitySystemPrompt(),
        ...harnessStartOpts(config.harness.implement),
      },
      'verify',
      budget,
      'verify',
    )
    if (!run.ok) {
      // A cancel mid-check must stop the run, not fall through to implement.
      this.throwIfCancelled(task.id)
      return { sessionId: null }
    }
    const decision = run.summary === null ? null : parseViabilityDecision(run.summary)
    if (decision === null || decision.viable) return { sessionId: run.sessionId }

    const reason =
      decision.reason.trim() !== ''
        ? decision.reason
        : 'the task is not viable against the current repository'
    const verdict = decision.verdict ?? 'close-task'
    try {
      await this.deps.tracker.comment(
        task.id,
        `amagi: task ${task.id} skipped as no longer viable - ${reason}\n\nVerdict: ${verdict}`,
      )
    } catch (err) {
      store.append(task.id, {
        type: 'error',
        message: `viability comment ${task.id} failed: ${err instanceof Error ? err.message : String(err)}`,
        fatal: false,
      })
    }
    this.transition(task.id, 'no_pr', withVerdictLine(reason, verdict))
    return null
  }

  private async fileFollowUps(task: TrackerTask, review: ReviewPrSummary): Promise<void> {
    if (!this.deps.tracker.capabilities.create) return
    for (const followUp of review.followUps) {
      if (followUp.covers !== undefined) continue
      const finding = review.findings.find((entry) => entry.id === followUp.id)
      if (finding === undefined) continue
      const suggested = finding.suggestedPriority
      const priority =
        typeof suggested === 'number'
          ? suggested
          : typeof suggested === 'string'
            ? (suggested.match(/^(?:P)?([0-4])$/i)?.[1] ?? null)
            : null
      const description = [
        `Finding: ${finding.path}:${finding.line}`,
        '',
        `Evidence: ${finding.evidence}`,
        '',
        `Failure scenario: ${finding.failureScenario}`,
        '',
        'Why this is outside the source task: this is a follow-up finding outside the scope of the implemented task.',
        '',
        `Source task: ${task.id}`,
        'Source PR: added when the pull request is opened.',
      ].join('\n')
      try {
        const created = await this.deps.tracker.createTask({
          title: finding.title,
          description,
          acceptanceCriteria: null,
          priority: priority === null ? null : Number(priority),
          labels: [PROPOSED_LABEL],
          dependencies: [],
          parent: task.id,
        })
        followUp.proposalId = created.id
        followUp.proposalUrl = created.url
        this.deps.store.append(task.id, {
          type: 'review.proposal-filed',
          findingId: finding.id,
          issueId: created.id,
          title: created.title,
          url: created.url,
        })
      } catch (error) {
        this.deps.store.append(task.id, {
          type: 'error',
          message: `filing follow-up finding ${finding.id} failed: ${errMsg(error)}`,
          fatal: false,
        })
      }
    }
  }

  private async updateProposalPrLinks(
    taskId: string,
    review: ReviewPrSummary | null | undefined,
    prUrl: string,
  ): Promise<void> {
    if (review === null || review === undefined || !this.deps.tracker.capabilities.edit) return
    for (const followUp of review.followUps) {
      if (followUp.proposalId === undefined) continue
      const finding = review.findings.find((entry) => entry.id === followUp.id)
      if (finding === undefined) continue
      try {
        const proposal = await this.deps.tracker.get(followUp.proposalId)
        if (proposal === null) continue
        const description = proposal.description.replace(
          'Source PR: added when the pull request is opened.',
          `Source PR: ${prUrl}`,
        )
        await this.deps.tracker.updateTask(followUp.proposalId, { description })
      } catch (error) {
        this.deps.store.append(taskId, {
          type: 'error',
          message: `adding source PR ${prUrl} to proposal ${followUp.proposalId} failed: ${errMsg(error)}`,
          fatal: false,
        })
      }
    }
  }

  /** Pushes the worktree branch and opens a pull request, with one recovery attempt on failure. */
  private async openPullRequest(
    task: TrackerTask,
    cwd: string,
    workspace: TaskWorkspace,
    branch: string,
    sessionId: string | null,
    budget: TaskBudget,
    model: string | null,
    effort: string | null,
    fallbackSummary?: string | null,
    reviewSummary?: ReviewPrSummary | null,
    publishExec = this.exec,
  ): Promise<void> {
    const { store, config } = this.deps
    const { nodeWorkspace } = this.deps
    const forge =
      this.deps.forge ?? makePrDriver(config.forge.kind, config.forge.remote, publishExec)
    const changes = await changesSinceBase(
      publishExec,
      cwd,
      config.forge.remote,
      nodeWorkspace?.baseCommit ?? config.repo.baseBranch,
    )
    if (changes.length === 0) {
      // The worktree was dirty and a commit was made, yet the three-dot diff
      // against the base is empty: the agent re-applied change already on the
      // base. Nothing to push, so no PR. Distinct from the 'produced no
      // changes' reason: that agent did nothing, this one duplicated existing
      // work.
      this.transition(
        task.id,
        'no_pr',
        withVerdictLine(
          `the agent committed, but the diff against ${config.repo.baseBranch} is empty; ` +
            `the work is probably already on ${config.repo.baseBranch}`,
          'close-task',
        ),
      )
      return
    }
    // The agent may have appended a how-to-use section to the task description
    // while implementing; re-read it so the PR body is not built from the stale
    // claim. Best effort: a failed re-read falls back to the claimed task.
    let current = task
    try {
      current = (await this.deps.tracker.get(task.id)) ?? task
    } catch {
      current = task
    }
    let summary = fallbackSummary
    const sections = withAgentSections(current.description, fallbackSummary)
    if (sections !== null) {
      summary = sections.summary
      current = { ...current, description: sections.description }
      if (this.deps.tracker.capabilities.edit) {
        try {
          await this.deps.tracker.updateTask(task.id, { description: sections.description })
        } catch (err) {
          store.append(task.id, {
            type: 'error',
            message: `writing the PR sections into ${task.id} failed: ${errMsg(err)}`,
            fatal: false,
          })
        }
      }
    }
    this.throwIfCancelled(task.id)
    const { workflow } = this.deps
    const record =
      workflow === undefined
        ? forge.uploadFile !== undefined
        : workflowRouteTarget(workflow.graph, 'clean') === 'demo'
    if (record) this.startWorkflowStep(task.id, 'demo')
    const demo = record ? await this.recordDemo(current, cwd, budget, forge, workflow?.demo) : null
    if (record) this.finishWorkflowStep(task.id, 'Completed')
    if (record && this.parkOnOutcome(task.id, 'demoDone', 'Demo step finished')) return
    const opts: CreatePrOptions = {
      cwd,
      branch,
      base: config.repo.baseBranch,
      remote: config.forge.remote,
      title: prTitle(current),
      body: formatPrBody(
        current,
        changes,
        {
          harness: this.implementHarnessKind(),
          // Fall back to the configured implement model/effort when the run
          // reports none (fix/resume rounds do not carry one), mirroring the
          // comment footer so the PR body always carries the same provenance.
          model: model ?? config.harness.implement.model ?? null,
          effort: effort ?? config.harness.implement.effort ?? null,
        },
        summary,
        reviewSummary === undefined || reviewSummary === null
          ? undefined
          : {
              followUps: reviewSummary.followUps,
              proposalCreationSupported: reviewSummary.proposalCreationSupported,
              history: reviewSummary.history,
            },
        demo?.clips,
      ),
      labels: amagiLabels(current.type),
    }
    if (workflow !== undefined) {
      if (demo?.summary) opts.body += `\n\n### Demo notes\n\n${demo.summary}`
      const notes = await this.workflowSummary(
        task.id,
        workspace,
        [
          `Pull request preparation instructions:\n${workflow.pullRequest}`,
          `Draft for ${opts.title}:\n${opts.body}`,
          'Return only additional Markdown for the pull request body. The runner will publish it.',
        ].join('\n\n'),
        'pullRequest',
        'pull request preparation',
        budget,
      )
      opts.body += `\n\n### Pull request notes\n\n${notes}`
      const customNotes = await this.runCustomWorkflowSteps(
        task.id,
        workspace,
        'prPrepared',
        `Draft for ${opts.title}:\n${opts.body}`,
        budget,
      )
      if (customNotes === null) return
      opts.body += customNotes
    }
    this.throwIfCancelled(task.id)
    if (workflow !== undefined) this.assertWorkflowClaim(task.id)
    this.startWorkflowStep(task.id, 'publish')
    try {
      const pr =
        nodeWorkspace?.publish === undefined
          ? await forge.createPr(opts)
          : await nodeWorkspace.publish(forge, opts, publishExec, () =>
              this.assertWorkflowClaim(task.id),
            )
      store.append(task.id, { type: 'pr.created', url: pr.url, number: pr.number })
      this.transition(task.id, 'pr_open')
      this.workflowCompleted = true
      this.finishWorkflowStep(task.id, 'Published', pr.url)
      await this.updateProposalPrLinks(task.id, reviewSummary, pr.url)
    } catch (err) {
      if (err instanceof NodeExecutionLostError || err instanceof LeaseLostError) throw err
      this.throwIfCancelled(task.id)
      const message = errMsg(err)
      const hint = isForgeAuthError(err)
        ? ` (forge needs a token: set it in the repository settings, or GH_TOKEN, GITLAB_TOKEN or FORGEJO_TOKEN in the amagi process environment)`
        : ''
      store.append(task.id, {
        type: 'error',
        message: `pull request: ${message}${hint}`,
        fatal: false,
      })
      if (workflow !== undefined) {
        this.workflowFailed = true
        this.finishWorkflowStep(task.id, 'Failed', `${message}${hint}`)
        this.transition(task.id, 'needs_human', `${message}${hint}`)
        return
      }
      let reason: string | null = null
      try {
        const recovery = await this.runAgent(
          task.id,
          sessionId,
          {
            workspace,
            prompt: prFailurePrompt(current, branch, `${message}${hint}`),
            systemPrompt: prFailureSystemPrompt(),
            ...harnessStartOpts(config.harness.implement),
          },
          'PR failure recovery',
          budget,
        )
        this.throwIfCancelled(task.id)
        reason = recovery.summary?.trim() || null
      } catch {
        this.throwIfCancelled(task.id)
      }

      try {
        const pr = await forge.createPr(opts)
        store.append(task.id, { type: 'pr.created', url: pr.url, number: pr.number })
        this.transition(task.id, 'pr_open')
        await this.updateProposalPrLinks(task.id, reviewSummary, pr.url)
      } catch (retryErr) {
        this.throwIfCancelled(task.id)
        const retryMessage = errMsg(retryErr)
        const retryHint = isForgeAuthError(retryErr)
          ? ` (forge needs a token: set it in the repository settings, or GH_TOKEN, GITLAB_TOKEN or FORGEJO_TOKEN in the amagi process environment)`
          : ''
        store.append(task.id, {
          type: 'error',
          message: `pull request retry: ${retryMessage}${retryHint}`,
          fatal: false,
        })
        this.transition(task.id, 'needs_human', reason ?? `${retryMessage}${retryHint}`)
      }
    }
  }

  /**
   * An agent records the task's acceptance as videos and they are uploaded for
   * the PR body. Advisory: every failure is logged and only drops clips, it
   * never holds the PR back. Whatever the agent leaves in the worktree is
   * discarded, so a later fix commit cannot pick it up.
   */
  private async recordDemo(
    task: TrackerTask,
    cwd: string,
    budget: TaskBudget,
    forge: PrDriver,
    instructions?: string,
  ): Promise<{ clips: { name: string; url: string }[]; summary: string | null }> {
    const { store, config } = this.deps
    const outputDir = join(runStateDir(task.id), 'demo')
    rmSync(outputDir, { recursive: true, force: true })
    mkdirSync(outputDir, { recursive: true })
    const report = (message: string): void => {
      store.append(task.id, { type: 'error', message: `demo: ${message}`, fatal: false })
    }
    let summary: string | null = null
    try {
      const services = await startServices(cwd, this.exec)
        .then((started) => started.forwards)
        .catch(() => [])
      const run = await this.runAgent(
        task.id,
        null,
        {
          workspace: this.localWorkspace(cwd),
          prompt:
            instructions === undefined
              ? demoPrompt({ task, outputDir, services })
              : [
                  `Task ${task.id}: ${task.title}\n${task.description}`,
                  `Acceptance criteria:\n${task.acceptanceCriteria ?? '(none provided)'}`,
                  `Demo instructions:\n${instructions}`,
                  `Save requested videos as .webm or .mp4 in ${outputDir}.`,
                  `Running services (container port to host port): ${services.map(({ port, hostPort }) => `${port} -> ${hostPort}`).join(', ') || 'none'}.`,
                ].join('\n\n'),
          systemPrompt:
            instructions === undefined
              ? demoSystemPrompt()
              : 'Demonstrate the committed change as instructed and report what you showed or the steps to reproduce it. Do not fake a result, modify tracked files, commit, push, or contact the tracker or forge. Stop any processes you start.',
          ...harnessStartOpts(config.harness.implement),
        },
        'demo',
        budget,
      )
      if (instructions !== undefined && (!run.ok || run.contextExceeded)) {
        throw new Error(`demo failed: ${run.detail ?? 'agent stopped'}`)
      }
      summary = run.summary?.trim() || null
    } catch (err) {
      this.throwIfCancelled(task.id)
      if (instructions !== undefined) throw err
      report(errMsg(err))
      return { clips: [], summary: null }
    } finally {
      // The commit left the worktree clean, so anything here is the demo agent's.
      await this.exec(['git', 'checkout', '--', '.'], { cwd }).catch(() => undefined)
      await this.exec(['git', 'clean', '-fd'], { cwd }).catch(() => undefined)
    }
    this.throwIfCancelled(task.id)
    const files = readdirSync(outputDir)
      .filter((name) => /\.(webm|mp4)$/i.test(name))
      .sort()
    if (files.length === 0) {
      if (instructions !== undefined && summary === null) {
        throw new Error('demo produced neither a summary nor a video')
      }
      if (instructions === undefined) report(`no video recorded${summary ? `: ${summary}` : ''}`)
      return { clips: [], summary }
    }
    const clips: { name: string; url: string | null }[] = []
    for (const name of files) {
      let url: string | null = null
      if (forge.uploadFile !== undefined) {
        try {
          url = await forge.uploadFile(cwd, join(outputDir, name))
        } catch (err) {
          report(`uploading ${name}: ${errMsg(err)}`)
        }
      }
      clips.push({ name, url })
    }
    store.append(task.id, { type: 'demo.recorded', clips })
    if (forge.uploadFile === undefined) {
      report(`${config.forge.kind} has no upload API; the videos stay in ${outputDir}`)
    }
    return {
      clips: clips.flatMap(({ name, url }) => (url === null ? [] : [{ name, url }])),
      summary,
    }
  }

  /**
   * Records a demo for a task outside a run, from the dashboard. The worktree
   * must be clean: recordDemo discards whatever the demo agent leaves behind,
   * which must not take the operator's uncommitted work with it. An open PR
   * gets the uploaded videos in its description.
   */
  async recordDemoNow(taskId: string, instructions?: string): Promise<void> {
    if (this.deps.nodeWorkspace !== undefined)
      throw new Error('Demo recording requires a local workspace')
    const { store, tracker, config, repoRoot } = this.deps
    const forge = this.deps.forge ?? makePrDriver(config.forge.kind, config.forge.remote, this.exec)
    const stored = store.task(taskId)
    const cwd = stored?.worktree
    if (!stored || !cwd || !existsSync(cwd)) throw new Error(`task ${taskId} has no worktree`)
    if ((await this.exec(['git', 'status', '--porcelain'], { cwd })).stdout.trim() !== '') {
      throw new Error(`worktree ${cwd} has uncommitted changes; commit them before recording`)
    }
    const issue = await tracker.get(taskId)
    if (issue === null) throw new Error(`unknown task ${taskId}`)
    const budget = new TaskBudget(
      Date.now(),
      config.loop.maxRunMinutes * 60_000,
      config.loop.maxCostUsd,
    )
    const { clips, summary } = await this.recordDemo(issue, cwd, budget, forge, instructions)
    if (instructions !== undefined && clips.length === 0 && summary !== null) {
      store.append(taskId, {
        type: 'agent.stream',
        role: 'implement',
        event: { kind: 'text', text: `Demo notes:\n${summary}` },
      })
    }
    const { prNumber, branch } = stored
    if (clips.length === 0 || prNumber === null || branch === null) return
    await withPrWriteLock(repoRoot, config.forge.remote, branch, async () => {
      const body = await forge.getPrBody(cwd, prNumber)
      await forge.updatePr(cwd, prNumber, {
        title: prTitle(issue),
        body: withDemoSection(body, clips),
      })
    })
  }

  /**
   * When the agent stopped because a question went unanswered, park and poll
   * the store until a human answers, then resume the recorded session with the
   * answer. Never answered within the window: escalate to needs_human.
   * Returns null to stop the whole run. The summary is the resumed run's
   * summary, or null when no agent ran (no question was parked). The server and
   * the runner share one SQLite file but not one process, so this polls rather
   * than subscribes.
   */
  private async parkAndResume(
    taskId: string,
    sessionId: string | null,
    workspace: TaskWorkspace,
    lease: Lease,
    budget: TaskBudget,
    approvedPlan: string | null = null,
  ): Promise<AgentRun | null> {
    const { store, config } = this.deps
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

    const deadline = Date.now() + config.loop.questionParkTimeoutSec * 1000
    while (Date.now() < deadline) {
      this.throwIfCancelled(taskId)
      this.deps.nodeWorkspace?.assertLive?.()
      this.throwIfBudgetExhausted(taskId, budget)
      if (lease.isLost) throw new LeaseLostError(taskId)
      if (this.isCancelled(taskId)) return null
      const q = store.question(question.id)
      if (q !== null && q.answer !== null) {
        this.transition(taskId, 'implementing')
        if (sessionId === null) {
          this.transition(
            taskId,
            'needs_human',
            'the agent left no session to resume with the answer',
          )
          return null
        }
        const resumed = await this.runAgentWithRetry(
          taskId,
          sessionId,
          {
            workspace,
            prompt: this.scopeImplementation(
              answerPrompt(question.question, q.answer),
              approvedPlan,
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
      await new Promise((resolve) => setTimeout(resolve, PARK_POLL_MS))
    }

    this.transition(taskId, 'needs_human', 'no answer within the parking window')
    return null
  }

  private async runAgent(
    taskId: string,
    resumeFrom: string | null,
    opts: RunnerAgentOptions,
    phase: string,
    budget: TaskBudget | null,
    role: AgentRole = 'implement',
    harness: Harness = this.deps.harness,
  ) {
    const { store, workflow } = this.deps
    let guided = false
    let profile: ProfileConfig | null | undefined
    ;({ resumeFrom, opts, harness, profile } = this.groupProfile(phase, resumeFrom, opts, harness))
    try {
      for (;;) {
        const run = await this.runAgentProcess(
          taskId,
          resumeFrom,
          opts,
          phase,
          budget,
          role,
          harness,
        )
        if (profile !== undefined && run.sessionId !== null)
          this.sessionProfiles.set(run.sessionId, profile)
        if (workflow !== undefined) this.assertWorkflowClaim(taskId)
        const step = this.workflowAgent
        if (step === null || !step.pauseRequested || run.ok || run.contextExceeded) {
          if (guided && resumeFrom !== null && isMissingSession(run.detail ?? '')) {
            resumeFrom = null
            continue
          }
          return { ...run, resumedFrom: resumeFrom, prompt: opts.prompt, guided }
        }

        if (budget !== null) this.throwIfBudgetExhausted(taskId, budget)
        budget?.pause()
        try {
          step.quiesced = true
          store.append(taskId, { type: 'workflow.intervention', phase, action: 'paused' })
          while (step.guidance === null) {
            await Bun.sleep(PARK_POLL_MS)
            this.assertWorkflowClaim(taskId)
          }
          this.assertWorkflowClaim(taskId)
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
      this.workflowAgent = null
    }
  }

  /**
   * Moves a built-in phase onto the profile its role maps to in the workflow's
   * profile group. A resumed session stays on the profile that started it, except
   * a fix pass mapped elsewhere, which starts fresh. Node runs keep their Worker.
   */
  private groupProfile(
    phase: string,
    resumeFrom: string | null,
    opts: RunnerAgentOptions,
    harness: Harness,
  ): {
    resumeFrom: string | null
    opts: RunnerAgentOptions
    harness: Harness
    /** Unset when no group applies; null when the phase has no role and keeps the repository harness. */
    profile?: ProfileConfig | null
  } {
    const { config, workflow } = this.deps
    const group = workflow?.profileGroup
    if (group === undefined || opts.customStep || opts.workspace.kind !== 'local')
      return { resumeFrom, opts, harness }
    const node = PHASE_ROLE_NODES[phase]
    let profile =
      resolveGroupProfile(
        config,
        group,
        node === undefined ? undefined : workflow?.roles?.[node],
      ) ?? null
    // shortcut: session owners live in memory, so a resume after a server restart uses the phase's profile.
    const owner = resumeFrom === null ? undefined : this.sessionProfiles.get(resumeFrom)
    if (owner !== undefined && owner?.profile_name !== profile?.profile_name) {
      if (phase === 'fix review') resumeFrom = null
      else profile = owner
    }
    if (profile === null) return { resumeFrom, opts, harness, profile }
    const cfg = resolveProfileHarness(config, profile)
    if (cfg === undefined) throw new Error(`unknown profile ${profile.profile_name}`)
    return {
      resumeFrom,
      opts: profileStartOpts(opts, cfg, profile.profile_name),
      harness: (this.deps.profileHarness ?? makeHarness)(cfg),
      profile,
    }
  }

  private async runAgentProcess(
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
    const { store, config, workflow } = this.deps
    const implement = config.harness.implement
    const workflowReadOnly = workflow !== undefined && opts.permissions === 'read-only'
    const { workspace, customStep, oneShotSandbox, profile, ...startOpts } = opts
    const local = workspace.kind === 'local' ? workspace : null
    const before =
      local !== null && customStep && workflowReadOnly && !oneShotSandbox
        ? await local.fingerprint()
        : null
    const spawn = {
      ...startOpts,
      ...(workflow === undefined
        ? {}
        : {
            model: startOpts.model ?? implement.model,
            effort: startOpts.effort ?? implement.effort,
          }),
      ...(workflowReadOnly ? { extraArgs: [] } : {}),
      ...(opts.seat !== undefined
        ? {}
        : role === 'review' || implement.seat === undefined
          ? {}
          : { seat: implement.seat }),
    }
    const reflogBefore = oneShotSandbox || local === null ? null : await local.reflog()
    if (local !== null && customStep && !oneShotSandbox && reflogBefore === null) {
      throw new Error(`${phase} cannot verify the worktree HEAD before starting`)
    }
    this.throwIfCancelled(taskId)
    if (workflow !== undefined) this.assertWorkflowClaim(taskId)
    const seqBefore = local === null ? 0 : (store.recentEvents(taskId, 1)[0]?.seq ?? 0)
    let proc: RunningAgent
    let location: Pick<Extract<EventBody, { type: 'agent.started' }>, 'cwd' | 'workspace'>
    if (workspace.kind === 'local') {
      const token =
        workflowReadOnly || customStep || (workflow !== undefined && phase === 'demo')
          ? ''
          : store.token(taskId)
      proc = workspace.startAgent(harness, resumeFrom, spawn, taskId, token)
      location = { cwd: workspace.cwd }
    } else {
      const node = this.deps.nodeWorkspace
      if (node === undefined) throw new Error('No node workspace is bound to this run')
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
      }
      const signal = this.checksAbort.signal
      proc =
        resumeFrom === null
          ? await workspace.run(request, signal)
          : await workspace.resume(resumeFrom, request, signal)
      location = { workspace: { nodeId: node.nodeId, id: workspace.id } }
    }
    const harnessKind = workspace.kind === 'local' ? harness.kind : implement.kind
    const seat = spawn.seat ?? harnessKind
    const localPid = () => (local === null ? 0 : (proc.pid ?? 0))
    this.currentProcess = proc
    const step: ActiveWorkflowAgent | null =
      workflow === undefined
        ? null
        : {
            id: crypto.randomUUID(),
            phase,
            process: proc,
            exited: false,
            ...(oneShotSandbox && { oneShotSandbox }),
            stop: null,
            pauseRequested: false,
            quiesced: false,
            guidance: null,
          }
    this.workflowAgent = step
    let exited = false
    const markExited = () => {
      exited = true
      if (step !== null) step.exited = true
    }
    void proc.done.then(markExited, markExited)
    let budgetPausedForSeat = false
    let budgetSpent: string | null = null

    // The store is the shared interrupt channel: `amagi stop` or the API parks
    // the task in `cancelled`, and this poll kills the agent process so a hung
    // harness is stopped without reaching into the runner process.
    const cancelWatch = setInterval(() => {
      if (budgetPausedForSeat && localPid() > 0) {
        budget?.resume()
        budgetPausedForSeat = false
      }
      if (store.task(taskId)?.state === 'cancelled') this.cancelled = true
      if (oneShotSandbox || local === null) budgetSpent ??= budget?.spentReason() ?? null
      if (
        budgetSpent === null &&
        !this.cancelled &&
        (step === null || this.workflowClaimActive(taskId))
      ) {
        return
      }
      clearInterval(cancelWatch)
      void this.stopAgent(proc).catch(() => undefined)
    }, 500)

    // The stream is persisted anyway, so a failure is mined from what the
    // agent actually said or did instead of a bare exit code.
    let lastText: string | null = null
    let lastToolError: string | null = null
    let resultSummary: string | null = null
    let errorMessage: string | null = null

    try {
      if (local === null) this.assertWorkflowClaim(taskId)
      // The resolved model only exists once the harness reports it (claude's
      // init line), so the started event lands on the first stream event.
      const effort = proc.effort ?? (workflow === undefined ? null : (spawn.effort ?? null))
      let model = spawn.model ?? null
      let started = false
      let reportedSession: string | null = null
      let contextExceeded = false
      for await (const event of proc.events()) {
        if (
          local !== null &&
          event.kind === 'status' &&
          event.message.startsWith('waiting for seat ')
        ) {
          budget?.pause()
          budgetPausedForSeat = budget !== null
        }
        if (budgetPausedForSeat && localPid() > 0) {
          budget?.resume()
          budgetPausedForSeat = false
        }
        if (!started && event.kind !== 'status') {
          started = true
          model = proc.model ?? spawn.model ?? null
          const pid = localPid()
          store.append(taskId, {
            type: 'agent.started',
            role,
            harness: harnessKind,
            seat,
            model,
            effort,
            ...(this.deps.workerName === undefined ? {} : { worker: this.deps.workerName }),
            ...(profile === undefined ? {} : { profile }),
            ...location,
            resumed: resumeFrom !== null,
            ...(pid > 0 ? { pid } : {}),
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
        if (this.observeContext(taskId, event, role)) {
          // Hard limit reached: stop the agent now rather than let it degrade.
          contextExceeded = true
          await this.stopAgent(proc)
          break
        }
        const spent = budget?.spentReason() ?? null
        if (spent !== null) {
          budgetSpent = spent
          try {
            await this.stopAgent(proc)
          } catch {
            // The budget stop stands even when the kill races the process's own exit.
          }
          break
        }
      }

      clearInterval(cancelWatch)
      if (budgetPausedForSeat) budget?.resume()

      const outcome = await proc.done
      const sessionId =
        outcome.sessionId ??
        (step?.pauseRequested ? (proc.sessionId ?? reportedSession ?? resumeFrom) : null)
      store.append(taskId, {
        type: 'agent.exited',
        role,
        exitCode: outcome.exitCode,
        sessionId,
      })
      await step?.stop
      if (budgetSpent !== null) throw new BudgetExhaustedError(taskId, budgetSpent)
      if (local !== null && before !== null && !sameStrings(before, await local.fingerprint())) {
        throw new Error(`${phase} modified the worktree during a read-only step`)
      }
      if (local !== null && customStep && reflogBefore !== null) {
        const reflogAfter = await local.reflog()
        if (reflogAfter === null || !sameStrings(reflogBefore, reflogAfter)) {
          throw new Error(`${phase} changed the worktree HEAD outside the runner's commit path`)
        }
      }

      let detail: string | null = null
      if (!outcome.ok && !this.cancelled && !contextExceeded && !step?.pauseRequested) {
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
      if (budgetPausedForSeat) budget?.resume()
      // A throw out of the stream loop (a failed store append) must not leave
      // the agent editing the worktree and holding its seat.
      if (!exited) {
        try {
          await this.stopAgent(proc)
        } catch {
          // The original error matters more than a kill racing the process's own exit.
        }
      }
      if (step !== null) await proc.done.catch(() => undefined)
      if (this.currentProcess === proc) this.currentProcess = null
      clearInterval(cancelWatch)
      if (local !== null && reflogBefore !== null) {
        await this.recordGitBypass(taskId, local, reflogBefore, seqBefore)
      }
    }
  }

  /**
   * Records `git.bypassed` when the worktree's HEAD reflog grew during an agent
   * run by entries the runner did not make. Commits recorded as `commit.created`
   * since `sinceSeq` are the sanctioned `git-request` ones.
   */
  private async recordGitBypass(
    taskId: string,
    workspace: LocalTaskWorkspace,
    before: string[],
    sinceSeq: number,
  ): Promise<void> {
    try {
      const after = await workspace.reflog()
      if (after === null) return
      const { store } = this.deps
      const sanctioned = new Set(
        store
          .events({ taskId, sinceSeq, limit: 1_000_000 })
          .flatMap((e) => (e.type === 'commit.created' ? [e.sha] : [])),
      )
      const entries = headReflogEntriesSince(before, after).filter(
        (line) => !sanctioned.has(line.split(' ', 1)[0] ?? ''),
      )
      if (entries.length > 0) store.append(taskId, { type: 'git.bypassed', entries })
    } catch {
      // Best effort: the bypass check never fails the run.
    }
  }

  /**
   * Effective context budget for the active harness: per-harness overrides win
   * over the loop defaults, since context windows differ between harnesses.
   */
  private contextLimits(): { warnTokens: number; maxTokens: number } {
    const { config } = this.deps
    const overrides = config.loop.contextOverrides[this.implementHarnessKind()] ?? {}
    return {
      warnTokens: overrides.warnTokens ?? config.loop.contextWarnTokens,
      maxTokens: overrides.maxTokens ?? config.loop.contextMaxTokens,
    }
  }

  /**
   * Folds a streamed context event into the run's peak context and enforces the
   * budget. Returns true when the hard limit was crossed, signalling the
   * caller to kill the agent.
   */
  private observeContext(taskId: string, event: AgentEvent, role: AgentRole): boolean {
    if (event.kind !== 'context') return false
    const { store } = this.deps
    const { warnTokens, maxTokens } = this.contextLimits()
    const context = event.tokens
    // The reviewer is its own session: its context must not raise the implementer's peak.
    if (role === 'review') return context >= maxTokens
    if (context <= this.peakContext) return false
    this.peakContext = context
    store.append(taskId, { type: 'run.context', contextTokens: context })
    if (!this.contextWarned && context >= warnTokens) {
      this.contextWarned = true
      store.append(taskId, { type: 'context.warn', contextTokens: context, limit: warnTokens })
    }
    if (context >= maxTokens) {
      store.append(taskId, { type: 'context.exceeded', contextTokens: context, limit: maxTokens })
      return true
    }
    return false
  }

  /**
   * Synthesizes a short handoff of what a killed session did, for the fresh
   * session replacing it: the last thing the agent reported (text or result
   * summary) plus the files its work left in the worktree. The new session
   * reads this instead of the dead session's context, so it can pick up the
   * work without redoing it.
   */
  private async handoffSummary(taskId: string, workspace: TaskWorkspace): Promise<string> {
    const lines: string[] = []
    const events = this.deps.store.recentEvents(taskId, 200)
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
    const dirty = (
      await (workspace.kind === 'local' ? workspace.status(false) : workspace.status())
    ).trim()
    lines.push(
      dirty === ''
        ? 'No uncommitted changes in the worktree.'
        : `Files changed in the worktree:\n${dirty}`,
    )
    return lines.join('\n\n')
  }

  /**
   * Runs the agent, retrying transient failures (quota, rate limit, overloaded
   * model, flaky network) with an exponential backoff until the budget is
   * spent. The task sits in `retrying` between attempts so a crashed run is
   * visibly parked rather than silently committed. `stopped` means the run
   * must end: either the failure was operator-actionable, or retries ran out.
   */
  private async runAgentWithRetry(
    taskId: string,
    resumeFrom: string | null,
    opts: RunnerAgentOptions,
    phase: string,
    lease: Lease | null,
    budget: TaskBudget | null,
    role: AgentRole = 'implement',
    harness: Harness = this.deps.harness,
  ): Promise<AgentRun & { stopped: boolean }> {
    const { store, config } = this.deps
    ;({ resumeFrom, opts, harness } = this.groupProfile(phase, resumeFrom, opts, harness))
    let sessionId = resumeFrom
    let summary: string | null = null
    let model: string | null = null
    let effort: string | null = null
    let runOpts = opts
    let retryPrompt = opts.prompt
    const implement = config.harness.implement
    const harnessKind = opts.workspace.kind === 'local' ? harness.kind : implement.kind
    const holdKey = usageHoldKey(
      harnessKind,
      opts.model ?? implement.model ?? null,
      opts.seat ?? implement.seat,
    )
    const retryState =
      phase === 'fix review' ? 'fixing' : role === 'review' ? 'reviewing' : 'implementing'

    for (let attempt = 1; ; attempt++) {
      const waitingOnUsageHold = readUsageHold(holdKey) !== null
      const releaseProbe = await acquireUsageProbe(holdKey, () => this.isCancelled(taskId))
      if (waitingOnUsageHold && !this.isCancelled(taskId)) this.transition(taskId, retryState)
      let run: Awaited<ReturnType<Runner['runAgent']>>
      try {
        if (lease?.isLost) throw new LeaseLostError(taskId)
        run = await this.runAgent(taskId, sessionId, runOpts, phase, budget, role, harness)
      } catch (err) {
        releaseProbe?.()
        throw err
      }
      try {
        this.throwIfCancelled(taskId)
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
        if (this.contextRestarts >= config.loop.contextMaxRestarts) {
          releaseProbe?.()
          if (role !== 'review') {
            this.transition(
              taskId,
              'needs_human',
              `context budget exceeded after ${this.contextRestarts} restart${this.contextRestarts === 1 ? '' : 's'}: peak ${this.peakContext} input tokens (limit ${this.contextLimits().maxTokens})`,
            )
          }
          return { sessionId, stopped: true, summary, model, effort }
        }
        // Fresh-context restart: keep the worktree and claim, and hand the new
        // session a synthesized handoff of what the killed one did so the
        // work already in the worktree is not redone.
        this.contextRestarts++
        const handoff = await this.handoffSummary(taskId, runOpts.workspace)
        store.append(taskId, {
          type: 'run.restarted',
          phase,
          restart: this.contextRestarts,
          contextTokens: this.peakContext,
          summary: handoff,
        })
        sessionId = null
        this.peakContext = 0
        this.contextWarned = false
        runOpts = { ...runOpts, prompt: withRestartHandoff(retryPrompt, handoff) }
        if (retryState !== 'fixing') this.transition(taskId, retryState)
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
        if (role !== 'review') this.transition(taskId, 'needs_human', run.detail ?? 'agent failed')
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
        this.transition(taskId, 'retrying', reason)
        if (isSessionLimit(detail)) sessionId = null
        releaseProbe?.()
        this.throwIfCancelled(taskId)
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
      if (role !== 'review') this.transition(taskId, 'retrying')
      // Polled so a stop interrupts the backoff instead of waiting it out,
      // and a retry-now request skips the wait for an immediate retry.
      this.retryNowRequested = false
      const deadline = Date.now() + delayMs
      while (Date.now() < deadline) {
        this.throwIfCancelled(taskId)
        this.deps.nodeWorkspace?.assertLive?.()
        if (this.retryNowRequested) break
        await Bun.sleep(Math.min(100, deadline - Date.now()))
      }
      if (lease?.isLost) throw new LeaseLostError(taskId)
      if (role !== 'review') this.transition(taskId, retryState)
    }
  }

  private async verifyWorktree(
    taskId: string,
    workspace: TaskWorkspace,
    budget: TaskBudget,
  ): Promise<boolean> {
    this.throwIfCancelled(taskId)
    this.startWorkflowStep(taskId, 'checks')
    this.transition(taskId, 'checks')
    const results = await workspace.check(this.checksAbort.signal)
    this.throwIfCancelled(taskId)
    this.throwIfBudgetExhausted(taskId, budget)
    const failure = results.find(({ exitCode }) => exitCode !== 0)
    const ok = failure === undefined
    this.deps.store.append(taskId, { type: 'checks.finished', ok, results })
    this.finishWorkflowStep(taskId, ok ? 'Passed' : 'Failed', failure?.output)
    if (ok) return !this.parkOnOutcome(taskId, 'checksPassed', 'Worktree safety passed')
    const reason = `Worktree safety failed: ${failure.output}`
    if (!this.parkOnOutcome(taskId, 'checksFailed', reason))
      this.transition(taskId, 'needs_human', reason)
    return false
  }

  /** Returns false when the agent changed nothing, which is a failure worth surfacing. */
  private async commit(
    task: TrackerTask,
    workspace: LocalTaskWorkspace,
    base: string,
    run: { summary: string; authored: string | null; model: string | null; effort: string | null },
    publishExec?: Exec,
  ): Promise<boolean> {
    const { cwd } = workspace
    const runGit = publishExec ?? this.exec
    workspace.removeScratch()
    await stageAndCommit(
      runGit,
      task,
      cwd,
      run.summary,
      this.commitMeta(run.model, run.effort),
      run.authored,
      publishExec === undefined,
    )

    // A clean worktree may still hold the agent's own commit from the session;
    // HEAD ahead of the base is work worth a PR, not the no_changes case.
    const ref = await diffBase(runGit, cwd, this.deps.config.forge.remote, base)
    const ahead = await runGit(['git', 'rev-list', '--count', `${ref}..HEAD`], { cwd })
    if (ahead.exitCode !== 0 || Number(ahead.stdout.trim()) === 0) return false

    const sha = (await runGit(['git', 'rev-parse', 'HEAD'], { cwd })).stdout.trim()
    const subject = (await runGit(['git', 'log', '-1', '--format=%s'], { cwd })).stdout.trim()
    this.deps.store.append(task.id, {
      type: 'commit.created',
      sha,
      subject: subject === '' ? `[${ticketRef(task)}] ${task.title}` : subject,
    })
    return true
  }

  private implementHarnessKind(): string {
    const { config, harness, nodeWorkspace } = this.deps
    return nodeWorkspace === undefined ? harness.kind : config.harness.implement.kind
  }

  /** Commit footer provenance, falling back to the configured implement model like the PR body. */
  private commitMeta(model: string | null, effort: string | null): PrBodyMeta {
    const implement = this.deps.config.harness.implement
    return {
      harness: this.implementHarnessKind(),
      model: model ?? implement.model ?? null,
      effort: effort ?? implement.effort ?? null,
    }
  }

  /**
   * Consumes the git shim's rejected-call log for this task into `git.blocked`
   * events and clears the file. Best effort per line, so one malformed entry
   * cannot stop the rest; a missing file is just no blocked calls.
   */
  async drainGitBlocked(taskId: string): Promise<void> {
    const path = rejectedGitLogPath(taskId)
    let lines: string[]
    try {
      lines = readFileSync(path, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
    } catch {
      return
    }
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as { argv?: unknown }
        const argv = Array.isArray(parsed.argv)
          ? parsed.argv.filter((a): a is string => typeof a === 'string')
          : []
        if (argv.length === 0) continue
        this.deps.store.append(taskId, { type: 'git.blocked', argv })
      } catch {
        // Best effort: a malformed line is skipped, never fatal.
      }
    }
    try {
      rmSync(path, { force: true })
    } catch {
      // Best effort: a stale file is harmless.
    }
  }
}
