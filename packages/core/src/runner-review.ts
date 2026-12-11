import * as z from 'zod'
import type { Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import {
  Finding,
  FindingReply,
  findingSeverityAtOrAbove,
  type Finding as ReviewFinding,
  type ReviewStopReason,
  type StoredEvent,
  SuggestedPriority,
} from './events.ts'
import { attachmentsBlock, WHOLE_TASK_FINAL_MESSAGE } from './prompt.ts'
import { reviewPrompt } from './review-pack.ts'
import {
  type AgentLease,
  type AgentRun,
  mergeFixRun,
  type ParkAndResumeDeps,
  parkAndResume,
  runAgentWithRetry,
  scopeImplementation,
  type TaskBudget,
  throwIfBudgetExhausted,
  throwIfCancelled,
} from './runner-agent.ts'
import { type NodeTaskWorkspace, TASK_SCRATCH_DIR } from './task-workspace.ts'
import {
  isWorkflowPark,
  type WorkflowCustomRoute,
  type WorkflowCustomStep,
  type WorkflowNode,
  type WorkflowRoute,
  workflowRouteTarget,
} from './workflow.ts'

export type ReviewLoopDeps = ParkAndResumeDeps & {
  tracker: Tracker
  repoRoot: string
  startWorkflowStep: (taskId: string, node: WorkflowNode | WorkflowCustomStep) => void
  finishWorkflowStep: (taskId: string, outcome: string, message?: string, output?: string) => void
  parkOnOutcome: (taskId: string, route: WorkflowRoute, reason: string) => boolean
  runCustomWorkflowSteps: (
    taskId: string,
    workspace: NodeTaskWorkspace,
    route: WorkflowCustomRoute,
    context: string,
    budget: TaskBudget,
    reason?: string,
  ) => Promise<string | null>
}

export type ReviewRoundOptions = {
  task: TrackerTask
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

export type ReviewPrSummary = {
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

function reviewTokens(events: StoredEvent[]): number {
  return events.reduce((total, event) => {
    if (event.type !== 'agent.stream') return total
    if (event.event.kind !== 'usage') return total
    return total + event.event.inputTokens + event.event.outputTokens
  }, 0)
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export async function reviewWorkspace(
  deps: ReviewLoopDeps,
  workspace: NodeTaskWorkspace,
  options: ReviewRoundOptions,
  budget: TaskBudget | null = null,
): Promise<ReviewRoundResult> {
  const { store, config } = deps
  const { task, round } = options
  if (!Number.isInteger(round) || round < 1) throw new Error('review round must be positive')
  const finalPass = options.finalPass ?? false
  const { diff, changedFiles } = await workspace.reviewChanges(options.previousSnapshot)
  const openIssues = await deps.tracker.ready(200)
  const workflow = deps.workflow
  const reviewerConfig = config.harness.implement
  const harness = deps.harness
  const instructions = [
    `Task: ${task.id} ${task.title}`,
    `Description:\n${task.description}`,
    `Acceptance criteria:\n${task.acceptanceCriteria ?? '(none provided)'}`,
    options.approvedPlan === undefined ? '' : `Approved scope:\n${options.approvedPlan}`,
    `Code review instructions:\n${workflow.review}`,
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
    repoRoot: deps.repoRoot,
    changedFiles,
    roundInstructions: instructions,
  })
  const previousReviewerSession = finalPass ? null : (options.reviewerSession ?? null)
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
    const run = await runAgentWithRetry(
      deps,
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

export async function reviewAndFix(
  deps: ReviewLoopDeps,
  task: TrackerTask,
  workspace: NodeTaskWorkspace,
  initialRun: AgentRun,
  lease: AgentLease,
  budget: TaskBudget,
  approvedPlan: string | null,
): Promise<ReviewPrSummary | null> {
  const { config, store, workflow } = deps
  const maxRounds = workflow.maxReviewRounds ?? config.review.maxRounds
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
    throwIfCancelled(deps, task.id)
    if (budget.spentReason() !== null) {
      stopReason = 'cost'
      break
    }
    round++
    deps.startWorkflowStep(task.id, 'review')
    deps.transition(task.id, 'reviewing')
    const finalPass = finalPassPending
    finalPassPending = false
    let result: ReviewRoundResult
    try {
      result = await reviewWorkspace(
        deps,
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
        deps.finishWorkflowStep(task.id, 'Confirmation pending')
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
    if (isWorkflowPark(workflowRouteTarget(workflow.graph, 'canRetry'))) {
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
    const prompt = scopeImplementation(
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
      workflow,
    )
    deps.finishWorkflowStep(task.id, 'Can retry', `${blocking.length} blocking findings`)
    deps.startWorkflowStep(task.id, 'fix')
    deps.transition(task.id, 'fixing')
    let replies: FindingReply[]
    try {
      // A fix killed by the budget can leave edits that have not been checked.
      const fix = await runAgentWithRetry(
        deps,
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
      const resumed = await parkAndResume(
        deps,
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
    deps.finishWorkflowStep(task.id, 'Fixed')
    priorReplies = replies
    for (const reply of replies) if (reply.outcome === 'fixed') fixedIds.add(reply.id)
    const notes = await deps.runCustomWorkflowSteps(
      task.id,
      workspace,
      'fixed',
      `Task ${task.id}: ${task.title}\n${task.description}\n\nApproved scope:\n${approvedPlan ?? ''}`,
      budget,
      'Review fix finished',
    )
    if (notes === null || !(await verifyWorktree(deps, task.id, workspace, budget))) return null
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
    deps.finishWorkflowStep(task.id, stopReason === 'workflow' ? 'Can retry' : 'Blocked', reason)
    if (!deps.parkOnOutcome(task.id, outcome, reason)) {
      deps.transition(task.id, 'needs_human', reason)
    }
    return null
  }
  deps.finishWorkflowStep(task.id, 'No blockers')
  deps.transition(task.id, 'checks')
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
    proposalCreationSupported: deps.tracker.capabilities.create,
    history,
  }
}

export async function verifyWorktree(
  deps: ReviewLoopDeps,
  taskId: string,
  workspace: NodeTaskWorkspace,
  budget: TaskBudget,
): Promise<boolean> {
  throwIfCancelled(deps, taskId)
  deps.startWorkflowStep(taskId, 'checks')
  deps.transition(taskId, 'checks')
  const results = await workspace.check(deps.checksSignal)
  throwIfCancelled(deps, taskId)
  throwIfBudgetExhausted(taskId, budget)
  const failure = results.find(({ exitCode }) => exitCode !== 0)
  const ok = failure === undefined
  deps.store.append(taskId, { type: 'checks.finished', ok, results })
  deps.finishWorkflowStep(taskId, ok ? 'Passed' : 'Failed', failure?.output)
  if (ok) return !deps.parkOnOutcome(taskId, 'checksPassed', 'Worktree safety passed')
  const reason = `Worktree safety failed: ${failure.output}`
  if (!deps.parkOnOutcome(taskId, 'checksFailed', reason))
    deps.transition(taskId, 'needs_human', reason)
  return false
}
