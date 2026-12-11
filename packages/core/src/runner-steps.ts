import type { Harness } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { attachmentsBlock, type PromptContext } from './prompt.ts'
import { askQuestion, awaitAnswer } from './questions.ts'
import { runAgent } from './runner-agent.ts'
import {
  agentProfile,
  isAgentCancelled,
  LeaseLostError,
  PARK_POLL_MS,
  type ParkAndResumeDeps,
  type RunnerAgentOptions,
  type TaskBudget,
  throwIfBudgetExhausted,
  throwIfCancelled,
} from './runner-agent-types.ts'
import type { Lease } from './runner-lease.ts'
import type { NodeTaskWorkspace } from './task-workspace.ts'
import { type TaskWorkflow, type WorkflowIntervention, workflowRouteTarget } from './workflow.ts'
import {
  WORKFLOW_HUMAN_QUESTION_PREFIX,
  WORKFLOW_PLAN_QUESTION_PREFIX,
  type WorkflowCustomRoute,
  type WorkflowCustomStep,
  type WorkflowNode,
  type WorkflowRoute,
  workflowRouteDefault,
} from './workflow-schema.ts'

export type DiscussionRequest = Extract<
  WorkflowIntervention,
  { action: 'reply' | 'finishDiscussion' }
>

export type ActiveDiscussion = {
  id: string
  phase: string
  stepSeq: number
  waiting: false | 'waitingForOpening' | 'waitingForReply'
  request: DiscussionRequest | null
}

export type WorkflowStepDeps = ParkAndResumeDeps & {
  approvePlan?: ((proposal: string, signal: AbortSignal) => Promise<boolean>) | undefined
  snapshot?: (() => Promise<void>) | undefined
  holdDiscussionSeat?: ((held: boolean) => boolean) | undefined
  issueAction?:
    | ((
        action: { kind: 'openMergeRequest'; branch: string } | { kind: 'closeIssue' },
        signal: AbortSignal,
      ) => Promise<{ url: string; number: number } | null>)
    | undefined
  startWorkflowStep: (taskId: string, node: WorkflowNode | WorkflowCustomStep) => void
  finishWorkflowStep: (taskId: string, outcome: string, message?: string, output?: string) => void
  parkWorkflow: (taskId: string, target: string, reason: string) => boolean
  parkOnOutcome: (taskId: string, route: WorkflowRoute, reason: string) => boolean
  resumeFinished: (
    nodeId: string,
  ) => { outcome: string; output?: string | undefined; message?: string | undefined } | undefined
  resumeSession: (step: string, role: string) => string | null
  resumeHandoff: (step: string) => string
  setDiscussion: (discussion: ActiveDiscussion | null) => void
  currentStepSeq: () => number | null
  markIssueClosed: () => void
  markWorkflowCompleted: () => void
}

export async function workflowSummary(
  deps: WorkflowStepDeps,
  taskId: string,
  workspace: NodeTaskWorkspace,
  prompt: string,
  nodeId: 'plan' | 'planReview' | 'pullRequest',
  phase: string,
  budget: TaskBudget,
): Promise<string> {
  deps.startWorkflowStep(taskId, nodeId)
  const prior = deps.resumeFinished(nodeId)
  if (prior?.outcome === 'Completed' && prior.output !== undefined) {
    deps.finishWorkflowStep(taskId, 'Completed', 'resumed from snapshot', prior.output)
    return prior.output
  }
  throwIfBudgetExhausted(taskId, budget)
  const session = deps.resumeSession(nodeId, 'verify')
  const handoff = session === null ? deps.resumeHandoff(nodeId) : ''
  const run = await runAgent(
    deps,
    taskId,
    session,
    {
      workspace,
      prompt:
        handoff === ''
          ? prompt
          : `${prompt}\n\nPrevious attempt handoff:\n${handoff}\nInspect the current worktree state and continue from it.`,
      permissions: 'read-only',
      systemPrompt:
        'Inspect the task worktree without modifying files. Do not write to git or contact the tracker or forge. Return your work in the final response.',
    },
    phase,
    budget,
    'verify',
  )
  throwIfCancelled(deps, taskId)
  throwIfBudgetExhausted(taskId, budget)
  if (!run.ok || run.contextExceeded) {
    throw new Error(`${phase} failed: ${run.detail ?? 'agent stopped'}`)
  }
  const summary = run.summary?.trim()
  if (!summary) throw new Error(`${phase} produced no summary`)
  deps.finishWorkflowStep(taskId, 'Completed', undefined, summary)
  return summary
}

export async function runCustomWorkflowSteps(
  deps: WorkflowStepDeps,
  taskId: string,
  workspace: NodeTaskWorkspace,
  route: WorkflowCustomRoute,
  context: string,
  budget: TaskBudget,
  reason = 'Workflow step finished',
  standaloneInputs?: Record<string, string>,
): Promise<string | null> {
  const graph = deps.workflow.graph
  const to = workflowRouteDefault(route)
  let target = workflowRouteTarget(graph, route)
  if (deps.parkWorkflow(taskId, target, reason)) return null
  if (target === to) return ''
  let notes = ''
  while (target !== to) {
    const step = graph.steps?.find((item) => item.id === target)
    if (step === undefined) throw new Error(`Unknown workflow step ${target}`)
    if (
      standaloneInputs === undefined &&
      step.next === undefined &&
      (route !== 'start' || step.kind !== 'terminal')
    )
      throw new Error(`Connect the completed outcome of ${step.title}`)
    deps.startWorkflowStep(taskId, step)
    target = step.next ?? to
    const prior = deps.resumeFinished(step.id)
    if (
      prior !== undefined &&
      (prior.outcome === 'Completed' || prior.outcome === 'Answered' || prior.outcome === 'Passed')
    ) {
      deps.finishWorkflowStep(taskId, prior.outcome, prior.message, prior.output)
      if (prior.output) notes += `\n\n### ${step.title}\n\n${prior.output}`
      if (deps.parkWorkflow(taskId, target, `${step.title} completed`)) return null
      continue
    }
    if (prior?.outcome === 'Failed') {
      deps.finishWorkflowStep(taskId, 'Failed', prior.message, prior.output)
      const destination = step.continueOnFailure ? step.next : step.failed
      if (destination === undefined) throw new Error(prior.message ?? `${step.title} failed`)
      target = destination
      if (deps.parkWorkflow(taskId, target, prior.message ?? `${step.title} failed`)) return null
      continue
    }
    const fail = (reason: string): boolean => {
      deps.finishWorkflowStep(taskId, 'Failed', reason)
      const destination = step.continueOnFailure ? step.next : step.failed
      if (destination === undefined) throw new Error(reason)
      target = destination
      if (deps.parkWorkflow(taskId, target, reason)) return true
      deps.store.append(taskId, { type: 'error', message: reason, fatal: false })
      return false
    }
    throwIfBudgetExhausted(taskId, budget)
    deps.assertWorkflowClaim(taskId)
    if (step.kind === 'human') {
      const { store, config } = deps
      const questionId = `${WORKFLOW_HUMAN_QUESTION_PREFIX}${crypto.randomUUID()}`
      await deps.snapshot?.()
      const parked = askQuestion(store, taskId, {
        id: questionId,
        text: [step.title, step.prompt, `${context}${notes}`.trim()].filter(Boolean).join('\n\n'),
        options: [],
        gateRef: null,
      })
      store.append(taskId, { type: 'question.parked', questionId })
      const answer = await awaitAnswer(store, questionId, {
        timeoutMs: config.loop.questionParkTimeoutSec * 1000,
        assertLive: () => deps.assertParkLive(taskId, null, budget),
        pollMs: PARK_POLL_MS,
      })
      if (parked) deps.transition(taskId, 'implementing')
      if (answer === null) {
        if (fail(`${step.title} timed out waiting for an answer`)) return null
        continue
      }
      notes += `\n\n### ${step.title}\n\n${answer}`
      deps.finishWorkflowStep(taskId, 'Answered', undefined, answer)
      if (deps.parkWorkflow(taskId, target, `${step.title} answered`)) return null
      continue
    }
    if (step.kind === 'openMergeRequest' || step.kind === 'closeIssue') {
      const issueAction = deps.issueAction
      if (issueAction === undefined) throw new Error(`${step.title} needs a tracker issue`)
      let pr: { url: string; number: number } | null
      try {
        pr = await issueAction(
          step.kind === 'closeIssue'
            ? { kind: 'closeIssue' }
            : { kind: 'openMergeRequest', branch: standaloneInputs?.BRANCH ?? '' },
          deps.checksSignal,
        )
      } catch (error) {
        throwIfCancelled(deps, taskId)
        deps.assertWorkflowClaim(taskId)
        if (fail(`${step.title} failed: ${errMsg(error)}`)) return null
        continue
      }
      if (step.kind === 'closeIssue') deps.markIssueClosed()
      else if (pr !== null) {
        deps.store.append(taskId, { type: 'pr.created', url: pr.url, number: pr.number })
        deps.store.append(taskId, { type: 'checks.output', text: `Opened ${pr.url}\n` })
      }
      deps.finishWorkflowStep(taskId, 'Completed', undefined, pr?.url)
      if (deps.parkWorkflow(taskId, target, `${step.title} completed`)) return null
      continue
    }
    if (step.kind === 'terminal') {
      const log = (text: string) => deps.store.append(taskId, { type: 'checks.output', text })
      if (!step.command) throw new Error(`${step.title} needs a terminal command`)
      log(`$ ${step.command}\n`)
      throwIfCancelled(deps, taskId)
      deps.assertWorkflowClaim(taskId)
      const leaseAbort = new AbortController()
      const leaseCheck = setInterval(() => {
        if (isAgentCancelled(deps, taskId) || !deps.workflowClaimActive(taskId)) leaseAbort.abort()
      }, PARK_POLL_MS)
      let output = ''
      let exitCode = 0
      try {
        if (workspace.terminal === undefined)
          throw new Error('Node workspace does not support terminal steps')
        const result = await workspace.terminal(
          step.command,
          standaloneInputs,
          AbortSignal.any([deps.checksSignal, leaseAbort.signal]),
          step.sandboxImage,
        )
        if (result.output) log(result.output.slice(-8000))
        output = result.output.trim()
        exitCode = result.exitCode
      } finally {
        clearInterval(leaseCheck)
      }
      throwIfCancelled(deps, taskId)
      deps.assertWorkflowClaim(taskId)
      if (exitCode !== 0) {
        const reason = `${step.title} failed: command exited ${exitCode}${output ? `\n${output}` : ''}`
        if (fail(reason)) return null
        continue
      }
      deps.finishWorkflowStep(taskId, 'Completed', undefined, output)
      if (step.next === undefined && standaloneInputs === undefined) {
        deps.markWorkflowCompleted()
        deps.transition(
          taskId,
          'needs_human',
          `${step.title} completed${output ? `\n${output}` : ''}`,
        )
        return null
      }
      notes += `\n\n### ${step.title}${output ? `\n\n${output}` : ''}`
      if (deps.parkWorkflow(taskId, target, `${step.title} completed`)) return null
      continue
    }
    const readOnly =
      step.discussion === undefined
        ? route !== 'implemented' && route !== 'fixed'
        : step.discussion === 'read-only'
    let opts: RunnerAgentOptions = {
      workspace,
      prompt:
        standaloneInputs === undefined
          ? `${context}${notes}\n\nInstructions for ${step.title}:\n${step.prompt ?? ''}`
          : [step.prompt, `${context}${notes}`.trim()].filter(Boolean).join('\n\n'),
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
    }
    const role = readOnly ? 'verify' : 'implement'
    const session = step.discussion === undefined ? deps.resumeSession(step.id, role) : null
    const handoff = session === null ? deps.resumeHandoff(step.id) : ''
    if (handoff !== '')
      opts = {
        ...opts,
        prompt: `${opts.prompt}\n\nPrevious attempt handoff:\n${handoff}\nInspect the current worktree state and continue from it.`,
      }
    let stepHarness: Harness
    let resumeFrom = session
    try {
      ;({
        opts,
        harness: stepHarness,
        resumeFrom,
      } = agentProfile(deps, step.title, step, session, opts, deps.harness))
    } catch (error) {
      if (fail(`${step.title} failed: ${errMsg(error)}`)) return null
      continue
    }
    const run =
      step.discussion === undefined
        ? await runAgent(deps, taskId, resumeFrom, opts, step.title, budget, role, stepHarness)
        : await runDiscussion(deps, taskId, opts, step.title, budget, stepHarness)
    throwIfCancelled(deps, taskId)
    throwIfBudgetExhausted(taskId, budget)
    if (!run.ok || run.contextExceeded) {
      if (fail(`${step.title} failed: ${run.detail ?? 'agent stopped'}`)) return null
      continue
    }
    const summary = run.summary?.trim()
    if (summary) notes += `\n\n### ${step.title}\n\n${summary}`
    deps.finishWorkflowStep(taskId, 'Completed', undefined, summary)
    if (deps.parkWorkflow(taskId, target, `${step.title} completed`)) return null
  }
  return notes
}

export async function runDiscussion(
  deps: WorkflowStepDeps,
  taskId: string,
  opts: RunnerAgentOptions,
  phase: string,
  budget: TaskBudget,
  harnessOverride?: Harness,
) {
  const { store, holdDiscussionSeat } = deps
  const stepSeq = deps.currentStepSeq()
  if (stepSeq === null) throw new Error('Discussion requires a dashboard workflow run')
  const discussion: ActiveDiscussion = {
    id: crypto.randomUUID(),
    phase,
    stepSeq,
    waiting: false,
    request: null,
  }
  deps.setDiscussion(discussion)
  let sessionId: string | null = null
  try {
    for (;;) {
      deps.assertWorkflowClaim(taskId)
      throwIfBudgetExhausted(taskId, budget)
      const opening = sessionId === null
      const canPark = store.task(taskId)?.state === 'implementing'
      if (canPark) deps.transition(taskId, 'awaiting_answer')
      holdDiscussionSeat?.(false)
      discussion.waiting = opening ? 'waitingForOpening' : 'waitingForReply'
      budget.pause()
      let request: DiscussionRequest
      try {
        while (discussion.request === null) {
          await Bun.sleep(PARK_POLL_MS)
          deps.assertWorkflowClaim(taskId)
        }
        request = discussion.request
        discussion.request = null
        while (holdDiscussionSeat?.(true) === false) {
          await Bun.sleep(PARK_POLL_MS)
          deps.assertWorkflowClaim(taskId)
        }
      } finally {
        budget.resume()
      }
      if (canPark) deps.transition(taskId, 'implementing')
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
      const run = await runAgent(
        deps,
        taskId,
        sessionId,
        { ...opts, prompt },
        phase,
        budget,
        'verify',
        harnessOverride,
      )
      throwIfBudgetExhausted(taskId, budget)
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
    deps.setDiscussion(null)
  }
}

export async function approveWorkflowPlan(
  deps: WorkflowStepDeps,
  workspace: NodeTaskWorkspace,
  ctx: PromptContext,
  workflow: TaskWorkflow,
  lease: Lease,
  budget: TaskBudget,
): Promise<{ scope: string; notes: string } | null> {
  const { store, config, approvePlan } = deps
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
  const custom = (
    route: WorkflowCustomRoute,
    context: string,
    reason?: string,
  ): Promise<string | null> =>
    runCustomWorkflowSteps(deps, task.id, workspace, route, context, budget, reason)
  deps.transition(task.id, 'implementing', 'preparing a plan for operator approval')
  const startNotes = await custom('start', taskContext)
  if (startNotes === null) return null
  taskContext += startNotes
  const plan = await workflowSummary(
    deps,
    task.id,
    workspace,
    `${taskContext}\n\nPlanning instructions:\n${workflow.plan}\n\nReturn the proposed plan.`,
    'plan',
    'plan',
    budget,
  )
  if (lease.isLost) throw new LeaseLostError(task.id)
  if (deps.parkOnOutcome(task.id, 'planned', 'Plan drafted')) return null
  const review = await workflowSummary(
    deps,
    task.id,
    workspace,
    `${taskContext}\n\nProposed plan:\n${plan}\n\nPlan review instructions:\n${workflow.planReview}\n\nReturn the plan review.`,
    'planReview',
    'plan review',
    budget,
  )
  if (lease.isLost) throw new LeaseLostError(task.id)
  const proposal = `Proposed plan:\n${plan}\n\nPlan review:\n${review}`
  const notes = await custom('planReviewed', `${taskContext}\n\n${proposal}`)
  if (notes === null) return null
  const approvalProposal = proposal + notes
  const approved = async (): Promise<{ scope: string; notes: string } | null> => {
    if (deps.parkOnOutcome(task.id, 'approved', 'Operator approved the plan')) return null
    deps.transition(task.id, 'implementing', 'operator approved the plan')
    const approvedNotes = await custom('approved', approvalProposal)
    return approvedNotes === null ? null : { scope: approvalProposal, notes: approvedNotes }
  }
  const rejected = async (reason: string): Promise<null> => {
    await custom('rejected', approvalProposal, reason)
    return null
  }
  const priorOutcome = deps.resumeFinished('approval')?.outcome
  if (priorOutcome === 'Approved' || priorOutcome === 'Rejected' || priorOutcome === 'Timed out') {
    deps.startWorkflowStep(task.id, 'approval')
    deps.finishWorkflowStep(task.id, priorOutcome, 'resumed from snapshot', approvalProposal)
    if (priorOutcome === 'Approved') return approved()
    return rejected('operator did not approve the plan')
  }
  const questionId = `${WORKFLOW_PLAN_QUESTION_PREFIX}${crypto.randomUUID()}`
  const localApproval = approvePlan === undefined ? null : new AbortController()
  deps.startWorkflowStep(task.id, 'approval')
  try {
    await deps.snapshot?.()
    deps.transition(task.id, 'awaiting_answer')
    askQuestion(store, task.id, {
      id: questionId,
      text: `Approve this plan?\n\n${approvalProposal}`,
      options: ['Approve', 'Reject'],
      gateRef: null,
    })
    store.append(task.id, { type: 'question.parked', questionId })
    if (approvePlan !== undefined && localApproval !== null) {
      const answerLocally = (answer: 'Approve' | 'Reject') => {
        if (store.question(questionId)?.resolvedAt !== null) return
        store.append(task.id, { type: 'question.answered', questionId, answer, via: 'cli' })
      }
      void approvePlan(approvalProposal, localApproval.signal).then(
        (approved) => answerLocally(approved === true ? 'Approve' : 'Reject'),
        () => answerLocally('Reject'),
      )
    }
    const answer = await awaitAnswer(store, questionId, {
      timeoutMs: config.loop.questionParkTimeoutSec * 1000,
      assertLive: () => {
        deps.assertParkLive(task.id, lease, budget)
        if (store.task(task.id)?.state !== 'awaiting_answer') {
          throw new Error('plan approval is no longer active')
        }
      },
      pollMs: PARK_POLL_MS,
    })
    if (answer === 'Approve') {
      deps.finishWorkflowStep(task.id, 'Approved', undefined, approvalProposal)
      return approved()
    }
    if (answer !== null) {
      deps.finishWorkflowStep(task.id, 'Rejected')
      return rejected('operator did not approve the plan')
    }
    throwIfCancelled(deps, task.id)
    deps.finishWorkflowStep(task.id, 'Timed out')
    return rejected('no plan approval within the parking window')
  } finally {
    localApproval?.abort()
  }
}
