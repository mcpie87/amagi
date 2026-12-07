import * as z from 'zod'
import { WorkflowStepKind } from './workflow.ts'

/** Whether an open PR can merge, normalized across forges (GitHub and Forgejo report different vocabularies). */
export const MERGE_STATUSES = ['mergeable', 'conflicted', 'unknown'] as const
export const MergeStatus = z.enum(MERGE_STATUSES)
export type MergeStatus = z.infer<typeof MergeStatus>

/**
 * Every mention kind, in the order the responder runs their handlers. The
 * classifier vocabulary (MENTION_KINDS in prompt.ts) is built from this list.
 */
export const MENTION_KIND_NAMES = ['explain', 'fix-pr', 'add-a-task', 'flag', 'ambiguous'] as const
export const MentionKind = z.enum(MENTION_KIND_NAMES)
export type MentionKind = z.infer<typeof MentionKind>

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
 * when the task never ran): any task no worker or watcher is running, short of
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
  // A flagged PR is parked for the operator, not terminal: the watcher owns
  // the label and clears it back to pr_open when the PR stops being pointless.
  pr_flagged: ['pr_open', 'pr_merge_conflict'],
  pr_merge_conflict: ['pr_conflict_fixing', 'pr_open', 'chatting'],
  pr_conflict_fixing: ['pr_merge_conflict', 'pr_open'],
  // The operator's chat holds the task until an approved push puts the PR back
  // under the watchers.
  chatting: ['pr_open'],
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (from === to) return false
  // A PR watcher can reclassify legacy conflict parks once it sees the open PR.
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
export const FindingScope = z.enum(['in-scope', 'follow-up'])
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

export const NodeGitVerb = z.enum(['merge-base', 'commit'])
export type NodeGitVerb = z.infer<typeof NodeGitVerb>

export const EventBody = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.created'), title: z.string() }),
  z.object({
    type: z.literal('task.claimed'),
    title: z.string(),
    tracker: z.string(),
    description: z.string().optional(),
    priority: z.number().nullable().optional(),
    taskType: z.string().nullable().optional(),
    url: z.string().nullable().optional(),
    difficulty: z.string().nullable().optional(),
    /** The task runs on an enrolled execution node instead of this host. */
    executionNode: ExecutionNode.optional(),
  }),
  z.object({
    type: z.literal('claim.rejected'),
    title: z.string(),
    difficulty: z.string().nullable().optional(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('task.state'),
    from: TaskState.nullable(),
    to: TaskState,
    reason: z.string().optional(),
  }),
  z.object({ type: z.literal('task.reclaimed'), reason: z.string().optional() }),
  /** Operator reset: the task starts a fresh attempt; earlier events stay as history. */
  z.object({ type: z.literal('task.reset'), reason: z.string().optional() }),
  z.object({
    type: z.literal('doom.detected'),
    /** Which heuristic tripped: repeated tool calls, identical check failures, static diff. */
    kind: z.enum(['tool_repeat', 'check_repeat', 'diff_static']),
    detail: z.string(),
  }),
  z.object({
    type: z.literal('worktree.created'),
    path: z.string(),
    branch: z.string().nullable(),
  }),
  z.object({ type: z.literal('worktree.removed'), path: z.string() }),
  /** The repo's setupCmd began in a fresh worktree; the task stays claimed until it ends. */
  z.object({ type: z.literal('setup.started'), command: z.string() }),
  /** `output` is the tail of stdout and stderr, kept so a slow or failed setup can be diagnosed. */
  z.object({
    type: z.literal('setup.finished'),
    command: z.string(),
    exitCode: z.number().int(),
    durationMs: z.number().int().nonnegative(),
    output: z.string(),
  }),
  z.object({
    type: z.literal('chat.message'),
    /** The operator's message to the worker; a chat run's answer streams as agent.stream. */
    text: z.string(),
  }),
  z
    .object({
      type: z.literal('agent.started'),
      role: AgentRole,
      harness: z.string(),
      seat: z.string().optional(),
      /** The model the harness resolved at spawn, if it reports one. */
      model: z.string().nullable(),
      /** The reasoning effort the harness resolved at spawn, if known. */
      effort: z.string().nullable(),
      /** Name of the fleet worker whose runner spawned the agent; unset for ad-hoc runs. */
      worker: z.string().optional(),
      cwd: z.string().optional(),
      workspace: z.object({ nodeId: z.string(), id: z.string() }).optional(),
      resumed: z.boolean(),
      /** The harness process a task runner spawned, so a restarted server can tell its agent still runs. */
      pid: z.number().int().optional(),
      /** Unique watcher invocation key; task runs leave this unset. */
      watcherRunId: z.string().optional(),
      /** Human-readable origin for a watcher session. */
      watcherSource: z.string().optional(),
    })
    .refine(({ cwd, workspace, pid }) =>
      workspace === undefined ? cwd !== undefined : cwd === undefined && pid === undefined,
    ),
  z.object({
    type: z.literal('agent.stream'),
    role: AgentRole,
    event: AgentEvent,
    watcherRunId: z.string().optional(),
    watcherSource: z.string().optional(),
  }),
  z.object({
    type: z.literal('agent.exited'),
    role: AgentRole,
    exitCode: z.number().int(),
    sessionId: z.string().nullable(),
    watcherRunId: z.string().optional(),
    watcherSource: z.string().optional(),
  }),
  z.object({
    type: z.literal('workflow.started'),
    name: z.string().nullable(),
    steps: z
      .array(z.object({ id: z.string(), title: z.string(), kind: WorkflowStepKind.optional() }))
      .optional(),
  }),
  z.object({
    type: z.literal('workflow.step.started'),
    runSeq: z.number().int(),
    nodeId: z.string(),
    title: z.string(),
    kind: WorkflowStepKind.optional(),
  }),
  z.object({
    type: z.literal('workflow.step.finished'),
    stepSeq: z.number().int(),
    outcome: z.string(),
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal('workflow.finished'),
    runSeq: z.number().int(),
    status: z.enum(['completed', 'parked', 'failed', 'cancelled', 'interrupted']),
  }),
  z.object({
    type: z.literal('workflow.intervention'),
    phase: z.string(),
    action: z.enum(['paused', 'resumed']),
  }),
  z.object({
    type: z.literal('workflow.discussion.message'),
    stepSeq: z.number().int(),
    author: z.enum(['agent', 'operator', 'summary']),
    text: z.string(),
  }),
  /**
   * The harness reported the run's session id. Appended as soon as it is known,
   * not only on exit, so a run interrupted mid-flight can still be resumed.
   */
  z.object({
    type: z.literal('agent.session'),
    role: AgentRole,
    sessionId: z.string(),
  }),
  /**
   * The run's running peak input context as context events stream in. Appended each time the peak grows; the last one of a run
   * is its peak context.
   */
  z.object({ type: z.literal('run.context'), contextTokens: z.number().int() }),
  /**
   * The effective run-health ceilings for the active harness, appended once per
   * claim so clients can render context/cost/elapsed against them before any
   * guard trips. A maxRunMs or maxCostUsd of 0 means that budget is unbounded.
   */
  z.object({
    type: z.literal('run.limits'),
    contextWarnTokens: z.number().int(),
    contextMaxTokens: z.number().int(),
    maxRunMs: z.number().int(),
    maxCostUsd: z.number(),
  }),
  /** Logged once when the run's peak context crosses the soft limit. */
  z.object({
    type: z.literal('context.warn'),
    contextTokens: z.number().int(),
    limit: z.number().int(),
  }),
  /** Logged once when the run's peak context crosses the hard limit, right before the agent is killed. */
  z.object({
    type: z.literal('context.exceeded'),
    contextTokens: z.number().int(),
    limit: z.number().int(),
  }),
  /**
   * A run that crossed the hard context limit was restarted with a fresh
   * session in the same worktree; `summary` is the handoff of what the killed
   * session did, handed to the new one as context. `restart` is 1-based.
   */
  z.object({
    type: z.literal('run.restarted'),
    phase: z.string(),
    restart: z.number().int().positive(),
    contextTokens: z.number().int(),
    summary: z.string(),
  }),
  /**
   * Whole lines of stdout and stderr from a project check while it runs,
   * batched; the first one of each command is its `$ command` header.
   * checks.finished still carries each command's tail.
   */
  z.object({ type: z.literal('checks.output'), text: z.string() }),
  z.object({ type: z.literal('checks.finished'), ok: z.boolean(), results: z.array(CheckResult) }),
  z.object({
    type: z.literal('review.started'),
    round: z.number().int().positive(),
    finalPass: z.boolean(),
    reviewerSession: z.string().nullable(),
  }),
  z.object({
    type: z.literal('review.finished'),
    round: z.number().int().positive(),
    findings: z.array(Finding),
    blockingIds: z.array(z.string().min(1)),
    snapshot: z.string().min(1),
  }),
  z.object({
    type: z.literal('review.failed'),
    round: z.number().int().positive(),
    reason: z.string().min(1),
    snapshot: z.string().min(1),
  }),
  z.object({
    type: z.literal('review.fixed'),
    round: z.number().int().positive(),
    replies: z.array(FindingReply),
  }),
  z.object({
    type: z.literal('review.stopped'),
    reason: ReviewStopReason,
    unresolvedIds: z.array(z.string().min(1)),
    findings: z.array(Finding).optional(),
  }),
  /** The run reached the review gate with no reviewer configured, so it went to commit unreviewed. */
  z.object({ type: z.literal('review.skipped'), reason: z.string().min(1) }),
  z.object({
    type: z.literal('review.proposal-filed'),
    findingId: z.string().min(1),
    issueId: z.string().min(1),
    title: z.string().min(1),
    url: z.string().nullable(),
  }),
  z.object({ type: z.literal('commit.created'), sha: z.string(), subject: z.string() }),
  /** Demo videos the demo agent recorded; `url` is the forge upload, null when it failed or is unsupported. */
  z.object({
    type: z.literal('demo.recorded'),
    clips: z.array(z.object({ name: z.string().min(1), url: z.string().nullable() })),
  }),
  z.object({ type: z.literal('pr.created'), url: z.string(), number: z.number().int() }),
  z.object({ type: z.literal('pr.closed'), reason: z.string() }),
  z.object({ type: z.literal('pr.status'), mergeStatus: MergeStatus }),
  /**
   * The git shim rejected an agent's write attempt inside the protected repo.
   * `argv` is the rejected call without the leading `git` (e.g. `["commit",
   * "-m", "x"]`).
   */
  z.object({ type: z.literal('git.blocked'), argv: z.array(z.string()) }),
  /**
   * The worktree's HEAD moved during an agent run without the runner doing it:
   * the agent reached the real git past the shim (an absolute path, a
   * rewritten PATH). `entries` are the new HEAD reflog lines, newest first, as
   * `<sha> <reflog subject>` (e.g. `"abc123 reset: moving to HEAD"` for a stash).
   */
  z.object({ type: z.literal('git.bypassed'), entries: z.array(z.string()) }),
  /**
   * A chat agent asked for an outward-facing git write (push, PR, comment,
   * close). It waits for the operator, who approves or declines it in the chat.
   */
  z.object({
    type: z.literal('git.request'),
    requestId: z.string(),
    verb: z.enum(['pr', 'push', 'comment', 'close']),
    /** The comment body or close reason the agent supplied. */
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal('git.request.decided'),
    requestId: z.string(),
    approved: z.boolean(),
    /** What the orchestrator did, or why it failed, as told back to the agent. */
    result: z.string(),
  }),
  /**
   * A node agent's typed Git request. The agent stays read-only to Git: only these
   * verbs exist and the controller performs the workspace-local effect. Distinct
   * from the outward `git.request` verbs (push/pr/comment/close), which a node never holds.
   */
  z.object({
    type: z.literal('node.git.request'),
    requestId: z.string(),
    verb: NodeGitVerb,
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal('node.git.finished'),
    requestId: z.string(),
    ok: z.boolean(),
    /** What the executor did, or why it could not, as told back to the agent. */
    result: z.string(),
  }),
  z.object({
    type: z.literal('question.asked'),
    questionId: z.string(),
    question: z.string(),
    options: z.array(z.string()),
    gateRef: z.string().nullable(),
  }),
  z.object({
    type: z.literal('question.answered'),
    questionId: z.string(),
    answer: z.string(),
    via: z.enum(['web', 'cli', 'gate']),
  }),
  z.object({ type: z.literal('question.timedout'), questionId: z.string() }),
  z.object({ type: z.literal('question.parked'), questionId: z.string() }),
  z.object({
    type: z.literal('retry.scheduled'),
    /** 1-based retry attempt about to run. */
    attempt: z.number().int().positive(),
    delayMs: z.number().int().nonnegative(),
    reason: z.string(),
    detail: z.string(),
  }),
  z.object({
    type: z.literal('retry.filed_as_error'),
    /** The tracker task created to carry the error message. */
    errorTaskId: z.string(),
    /** The recorded error the error task carries. */
    reason: z.string(),
  }),
  z.object({ type: z.literal('notify.sent'), channel: z.string(), title: z.string() }),
  z.object({
    type: z.literal('notify.failed'),
    channel: z.string(),
    title: z.string(),
    detail: z.string(),
  }),
  z.object({ type: z.literal('notify.idle'), title: z.string(), body: z.string() }),
  z.object({
    type: z.literal('watcher.run.started'),
    repo: z.string(),
    name: z.string(),
    runId: z.string(),
  }),
  z.object({
    type: z.literal('watcher.action'),
    repo: z.string(),
    name: z.string(),
    runId: z.string(),
    targetType: z.enum(['pr', 'mention', 'task']),
    targetId: z.string(),
    prNumber: z.number().int().optional(),
    url: z.string().optional(),
    result: z.string(),
    level: z.enum(['info', 'error']).default('info'),
  }),
  z.object({
    type: z.literal('watcher.run.finished'),
    repo: z.string(),
    name: z.string(),
    runId: z.string(),
    ok: z.boolean(),
    error: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal('mention.classified'),
    /**
     * Every response path the classifier chose, in handler order. Events stored
     * before multi-kind routing carry a single `kind`; view.ts folds it in.
     */
    kinds: z.array(MentionKind),
    /** The raw classifier reply; when the parse is wrong this is all that explains why. */
    reply: z.string(),
    /** The PR the mention was on. */
    prNumber: z.number().int(),
    /** The comment id of the mention. */
    mentionId: z.string(),
  }),
  z.object({
    type: z.literal('triage.decision'),
    action: TriageAction,
    reason: z.string(),
    /** Titles of the subtasks a decompose decision created. */
    subtasks: z.array(z.string()).optional(),
    /** The question text when the action was ask. */
    question: z.string().optional(),
    /** The question id when the action was ask, so an answer can be matched back. */
    questionId: z.string().optional(),
  }),
  z.object({ type: z.literal('error'), message: z.string(), fatal: z.boolean() }),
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
