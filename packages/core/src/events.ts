import * as z from 'zod'
import { WorkflowStepKind } from './workflow-schema.ts'

/** Whether an open PR can merge, normalized across forges (GitHub and Forgejo report different vocabularies). */
const MERGE_STATUSES = ['mergeable', 'conflicted', 'unknown'] as const
export const MergeStatus = z.enum(MERGE_STATUSES)
export type MergeStatus = z.infer<typeof MergeStatus>

export const TASK_STATES = [
  'queued',
  'claimed',
  'worktree_ready',
  'implementing',
  'awaiting_answer',
  'checks',
  'reviewing',
  'fixing',
  'committed',
  'pr_open',
  'pr_flagged',
  'pr_merge_conflict',
  'pr_conflict_fixing',
  'retrying',
  'chatting',
  'done',
  'no_pr',
  'needs_human',
  'abandoned',
  'cancelled',
] as const

export const TaskState = z.enum(TASK_STATES)
export type TaskState = z.infer<typeof TaskState>

export const TERMINAL_STATES = [
  'done',
  'no_pr',
  'needs_human',
  'abandoned',
  'cancelled',
] as const satisfies readonly TaskState[]

export function isTerminal(state: TaskState): boolean {
  return (TERMINAL_STATES as readonly TaskState[]).includes(state)
}

/**
 * Whether the operator may start a task over from scratch: any parked task,
 * or an in-flight one stuck before it got a worktree. Never done/abandoned
 * (the tracker issue is closed) nor a task with a live PR, which would dangle.
 */
export function canReset(state: TaskState, hasWorktree: boolean): boolean {
  if (state === 'cancelled' || state === 'needs_human' || state === 'no_pr' || state === 'chatting')
    return true
  if (
    isTerminal(state) ||
    state === 'pr_open' ||
    state === 'pr_flagged' ||
    state === 'pr_merge_conflict' ||
    state === 'pr_conflict_fixing'
  )
    return false
  return !hasWorktree
}

/**
 * Whether the operator may drive a task from the chat page in `state` (null
 * when the task never ran): any task no worker is running, short of
 * a closed one. A chat on an unrun, parked or conflicted task holds it in
 * `chatting`; one on an open PR leaves it there.
 */
export function canChatTask(state: TaskState | null): boolean {
  return (
    state === null ||
    state === 'needs_human' ||
    state === 'no_pr' ||
    state === 'cancelled' ||
    state === 'chatting' ||
    state === 'pr_open' ||
    state === 'pr_flagged' ||
    state === 'pr_merge_conflict'
  )
}

/**
 * Any state may fall to a terminal state, so those edges are implicit rather
 * than listed here. Only forward progress is enumerated; the operator-settled
 * exits of the parked/stopped states are special-cased in canTransition, not
 * listed here.
 */
const FORWARD: Partial<Record<TaskState, readonly TaskState[]>> = {
  queued: ['worktree_ready'],
  claimed: ['worktree_ready', 'implementing', 'chatting'],
  // A reclaimed worktree whose work already passed checks skips implement.
  worktree_ready: ['implementing', 'checks'],
  implementing: ['awaiting_answer', 'checks', 'retrying'],
  awaiting_answer: ['implementing'],
  checks: ['implementing', 'reviewing', 'committed'],
  reviewing: ['fixing', 'checks', 'retrying'],
  fixing: ['reviewing', 'checks', 'retrying'],
  retrying: ['implementing', 'reviewing', 'fixing'],
  committed: ['pr_open'],
  pr_open: ['pr_flagged', 'pr_merge_conflict', 'pr_conflict_fixing'],
  // A flagged PR is parked for the operator, not terminal.
  pr_flagged: ['pr_open', 'pr_merge_conflict'],
  pr_merge_conflict: ['pr_conflict_fixing', 'pr_open', 'chatting'],
  pr_conflict_fixing: ['pr_merge_conflict', 'pr_open'],
  // The operator's chat holds the task until an approved push returns it to pr_open.
  chatting: ['pr_open'],
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (from === to) return false
  // A legacy conflict park can be reclassified once its open PR is seen.
  if (from === 'needs_human' && to === 'pr_merge_conflict') return true
  // A parked or stopped task is retired by the operator's close action: a
  // stopped run parks as cancelled (worktree preserved), and instant close
  // then abandons it and deletes the worktree. A no_pr/needs_human task whose
  // agent left no changes because the work was already done may instead be
  // marked done.
  if (to === 'abandoned' && (from === 'needs_human' || from === 'no_pr' || from === 'cancelled')) {
    return true
  }
  if (to === 'done' && (from === 'needs_human' || from === 'no_pr')) {
    return true
  }
  if (isTerminal(from)) return false
  if (isTerminal(to)) return true
  return FORWARD[from]?.includes(to) ?? false
}

export const AgentRole = z.enum(['implement', 'review', 'triage', 'chat', 'verify'])
export type AgentRole = z.infer<typeof AgentRole>

export const FindingSeverity = z.enum(['blocker', 'major', 'minor', 'nit'])
export type FindingSeverity = z.infer<typeof FindingSeverity>
export const FINDING_SEVERITIES = FindingSeverity.options
export function findingSeverityAtOrAbove(
  severity: FindingSeverity,
  threshold: FindingSeverity,
): boolean {
  return FINDING_SEVERITIES.indexOf(severity) <= FINDING_SEVERITIES.indexOf(threshold)
}
const FindingScope = z.enum(['in-scope', 'follow-up'])
export const SuggestedPriority = z.union([z.number().int().positive(), z.string().min(1)])
export const Finding = z.object({
  id: z.string().min(1),
  severity: FindingSeverity,
  scope: FindingScope,
  path: z.string(),
  line: z.number().int().positive(),
  title: z.string().min(1),
  evidence: z.string().min(1),
  failureScenario: z.string().min(1),
  covers: z.string().min(1).optional(),
  suggestedPriority: SuggestedPriority.optional(),
})
export type Finding = z.infer<typeof Finding>

export const FindingReply = z.object({
  id: z.string().min(1),
  outcome: z.enum(['fixed', 'wont-fix']),
  reason: z.string().min(1),
})
export type FindingReply = z.infer<typeof FindingReply>
export const ReviewStopReason = z.enum([
  'acceptable',
  'rounds',
  'tokens',
  'no-progress',
  'cost',
  'workflow',
])
export type ReviewStopReason = z.infer<typeof ReviewStopReason>

/** What the triage worker decides to do with an unclaimed task. */
export const TriageAction = z.enum(['implement', 'decompose', 'close', 'ask', 'skip'])
export type TriageAction = z.infer<typeof TriageAction>

/** One harness dialect normalized into a single shape. */
export const AgentEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('reasoning'), text: z.string() }),
  z.object({ kind: z.literal('tool_use'), name: z.string(), input: z.unknown() }),
  z.object({
    kind: z.literal('tool_result'),
    name: z.string(),
    ok: z.boolean(),
    output: z.string(),
  }),
  z.object({
    kind: z.literal('usage'),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    seat: z.string().optional(),
    /** Input tokens served from the provider's prompt cache, when reported. */
    cachedTokens: z.number().int().optional(),
    costUsd: z.number().optional(),
  }),
  /**
   * Input context of the latest single model request, which is what the
   * context guard measures. Never derive it from `usage`: harnesses report
   * that as a running total across every request of a session.
   */
  z.object({ kind: z.literal('context'), tokens: z.number().int() }),
  z.object({ kind: z.literal('result'), ok: z.boolean(), summary: z.string().optional() }),
  z.object({ kind: z.literal('error'), message: z.string() }),
  z.object({ kind: z.literal('status'), message: z.string() }),
])
export type AgentEvent = z.infer<typeof AgentEvent>

export const CheckResult = z.object({
  command: z.string(),
  exitCode: z.number().int(),
  output: z.string(),
})
export type CheckResult = z.infer<typeof CheckResult>

/** Where a claimed task executes when it runs on an enrolled node instead of this host. */
export const ExecutionNode = z.object({
  nodeId: z.string().min(1),
  workerId: z.string().min(1),
  /** The attempt-scoped workspace handle on the node. */
  workspaceId: z.string().min(1),
  seat: z.string().min(1),
})
export type ExecutionNode = z.infer<typeof ExecutionNode>

const NodeGitVerb = z.enum(['merge-base', 'commit'])

const str = z.string()
const int = z.number().int()

export const EventBody = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('task.created'),
    title: str,
    executionNode: ExecutionNode.optional(),
  }),
  z.object({
    type: z.literal('task.claimed'),
    title: str,
    tracker: str,
    description: str.optional(),
    priority: z.number().nullable().optional(),
    taskType: str.nullable().optional(),
    url: str.nullable().optional(),
    difficulty: str.nullable().optional(),
    executionNode: ExecutionNode.optional(),
  }),
  z.object({
    type: z.literal('claim.rejected'),
    title: str,
    difficulty: str.nullable().optional(),
    reason: str,
  }),
  z.object({
    type: z.literal('task.state'),
    from: TaskState.nullable(),
    to: TaskState,
    reason: str.optional(),
  }),
  z.object({ type: z.literal('task.reclaimed'), reason: str.optional() }),
  z.object({ type: z.literal('task.reset'), reason: str.optional() }),
  z.object({ type: z.literal('worktree.created'), path: str, branch: str.nullable() }),
  z.object({ type: z.literal('worktree.removed'), path: str }),
  z.object({ type: z.literal('setup.started'), command: str }),
  z.object({
    type: z.literal('setup.finished'),
    command: str,
    exitCode: int,
    durationMs: int.nonnegative(),
    output: str,
  }),
  z.object({ type: z.literal('chat.message'), text: str }),
  z
    .object({
      type: z.literal('agent.started'),
      role: AgentRole,
      harness: str,
      seat: str.optional(),
      model: str.nullable(),
      effort: str.nullable(),
      worker: str.optional(),
      profile: str.optional(),
      cwd: str.optional(),
      workspace: z.object({ nodeId: str, id: str }).optional(),
      resumed: z.boolean(),
      pid: int.optional(),
    })
    .refine(({ cwd, workspace, pid }) =>
      workspace === undefined ? cwd !== undefined : cwd === undefined && pid === undefined,
    ),
  z.object({ type: z.literal('agent.stream'), role: AgentRole, event: AgentEvent }),
  z.object({
    type: z.literal('agent.exited'),
    role: AgentRole,
    exitCode: int,
    sessionId: str.nullable(),
  }),
  z.object({
    type: z.literal('workflow.started'),
    name: str.nullable(),
    steps: z.array(z.object({ id: str, title: str, kind: WorkflowStepKind.optional() })).optional(),
  }),
  z.object({
    type: z.literal('workflow.step.started'),
    runSeq: int,
    nodeId: str,
    title: str,
    kind: WorkflowStepKind.optional(),
  }),
  // `output` is what the step added to later steps' context, so a resumed run can replay it.
  z.object({
    type: z.literal('workflow.step.finished'),
    stepSeq: int,
    outcome: str,
    message: str.optional(),
    output: str.optional(),
  }),
  z.object({
    type: z.literal('workflow.finished'),
    runSeq: int,
    status: z.enum(['completed', 'parked', 'failed', 'cancelled', 'interrupted']),
  }),
  z.object({
    type: z.literal('workflow.intervention'),
    phase: str,
    action: z.enum(['paused', 'resumed']),
  }),
  z.object({
    type: z.literal('workflow.discussion.message'),
    stepSeq: int,
    author: z.enum(['agent', 'operator', 'summary']),
    text: str,
  }),
  // Appended as soon as the harness reports it, so an interrupted run can still be resumed.
  z.object({ type: z.literal('agent.session'), role: AgentRole, sessionId: str }),
  z.object({ type: z.literal('run.context'), contextTokens: int }),
  // Effective ceilings appended once per claim; maxRunMs/maxCostUsd of 0 means unbounded.
  z.object({
    type: z.literal('run.limits'),
    contextWarnTokens: int,
    contextMaxTokens: int,
    maxRunMs: int,
    maxCostUsd: z.number(),
  }),
  z.object({ type: z.literal('context.warn'), contextTokens: int, limit: int }),
  z.object({ type: z.literal('context.exceeded'), contextTokens: int, limit: int }),
  z.object({
    type: z.literal('run.restarted'),
    phase: str,
    restart: int.positive(),
    contextTokens: int,
    summary: str,
  }),
  z.object({ type: z.literal('checks.output'), text: str }),
  z.object({ type: z.literal('checks.finished'), ok: z.boolean(), results: z.array(CheckResult) }),
  z.object({
    type: z.literal('review.started'),
    round: int.positive(),
    finalPass: z.boolean(),
    reviewerSession: str.nullable(),
  }),
  z.object({
    type: z.literal('review.finished'),
    round: int.positive(),
    findings: z.array(Finding),
    blockingIds: z.array(str.min(1)),
    snapshot: str.min(1),
  }),
  z.object({
    type: z.literal('review.failed'),
    round: int.positive(),
    reason: str.min(1),
    snapshot: str.min(1),
  }),
  z.object({
    type: z.literal('review.fixed'),
    round: int.positive(),
    replies: z.array(FindingReply),
  }),
  z.object({
    type: z.literal('review.stopped'),
    reason: ReviewStopReason,
    unresolvedIds: z.array(str.min(1)),
    findings: z.array(Finding).optional(),
  }),
  z.object({ type: z.literal('review.skipped'), reason: str.min(1) }),
  z.object({
    type: z.literal('review.proposal-filed'),
    findingId: str.min(1),
    issueId: str.min(1),
    title: str.min(1),
    url: str.nullable(),
  }),
  z.object({ type: z.literal('commit.created'), sha: str, subject: str }),
  z.object({ type: z.literal('pr.created'), url: str, number: int }),
  z.object({ type: z.literal('pr.closed'), reason: str }),
  z.object({ type: z.literal('pr.status'), mergeStatus: MergeStatus }),
  z.object({ type: z.literal('git.blocked'), argv: z.array(str) }),
  // New HEAD reflog lines, newest first, when an agent moved HEAD past the shim.
  z.object({ type: z.literal('git.bypassed'), entries: z.array(str) }),
  z.object({
    type: z.literal('git.request'),
    requestId: str,
    verb: z.enum(['pr', 'push', 'comment', 'close']),
    message: str.optional(),
  }),
  z.object({
    type: z.literal('git.request.decided'),
    requestId: str,
    approved: z.boolean(),
    result: str,
  }),
  // Node agents stay read-only to git; only these verbs exist (unlike outward git.request).
  z.object({
    type: z.literal('node.git.request'),
    requestId: str,
    verb: NodeGitVerb,
    message: str.optional(),
  }),
  z.object({ type: z.literal('node.git.finished'), requestId: str, ok: z.boolean(), result: str }),
  z.object({
    type: z.literal('question.asked'),
    questionId: str,
    question: str,
    options: z.array(str),
    gateRef: str.nullable(),
  }),
  z.object({
    type: z.literal('question.answered'),
    questionId: str,
    answer: str,
    via: z.enum(['web', 'cli', 'gate']),
  }),
  z.object({ type: z.literal('question.timedout'), questionId: str }),
  z.object({ type: z.literal('question.parked'), questionId: str }),
  z.object({
    type: z.literal('retry.scheduled'),
    attempt: int.positive(),
    delayMs: int.nonnegative(),
    reason: str,
    detail: str,
  }),
  z.object({ type: z.literal('retry.filed_as_error'), errorTaskId: str, reason: str }),
  z.object({ type: z.literal('notify.sent'), channel: str, title: str }),
  z.object({ type: z.literal('notify.failed'), channel: str, title: str, detail: str }),
  z.object({ type: z.literal('notify.idle'), title: str, body: str }),
  z.object({
    type: z.literal('triage.decision'),
    action: TriageAction,
    reason: str,
    subtasks: z.array(str).optional(),
    question: str.optional(),
    questionId: str.optional(),
  }),
  z.object({ type: z.literal('error'), message: str, fatal: z.boolean() }),
])
export type EventBody = z.infer<typeof EventBody>
export type EventType = EventBody['type']

export const StoredEvent = z.intersection(
  z.object({
    seq: z.number().int(),
    ts: z.number().int(),
    taskId: z.string().nullable(),
  }),
  EventBody,
)
export type StoredEvent = z.infer<typeof StoredEvent>

/**
 * The task's events since its last operator reset: budgets, usage and health
 * belong to the current attempt only. Events of other tasks are dropped.
 */
export function currentAttemptEvents(events: StoredEvent[], taskId: string): StoredEvent[] {
  let start = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e?.taskId === taskId && e.type === 'task.reset') {
      start = i
      break
    }
  }
  return events.slice(start).filter((e) => e.taskId === taskId)
}
