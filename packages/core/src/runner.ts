import { snapshotDeclaredAttachments } from './attachments.ts'
import { diffBase } from './base-diff.ts'
import { type CommitMeta, stageAndCommit } from './commit.ts'
import type { Config, ProfileConfig } from './config.ts'
import type { CreatePrOptions, PrDriver, PullRequest } from './drivers/pr.ts'
import type { Harness, Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import {
  currentAttemptEvents,
  type EventBody,
  type ExecutionNode,
  isTerminal,
  type StoredEvent,
  type TaskState,
} from './events.ts'
import { exec as defaultExec, type Exec } from './exec.ts'
import { harnessStartOpts } from './factory.ts'
import {
  agentCommitMessage,
  commitSummary,
  implementPrompt,
  implementSystemPrompt,
  type PromptContext,
  ticketRef,
} from './prompt.ts'
import {
  parkAndResume as parkAndResumeImpl,
  runAgentWithRetry as runAgentWithRetryImpl,
} from './runner-agent-retry.ts'
import {
  type AgentLease,
  type AgentRun,
  type AgentRunDeps,
  type AgentRunState,
  contextLimits,
  isAgentCancelled,
  LeaseLostError,
  mergeAgentRuns,
  type ParkAndResumeDeps,
  RunCancelledError,
  scopeImplementation as scopeImplementationImpl,
  stopAgent as stopAgentImpl,
  TaskBudget,
  throwIfBudgetExhausted as throwIfBudgetExhaustedImpl,
  throwIfCancelled as throwIfCancelledImpl,
} from './runner-agent-types.ts'
import { Lease } from './runner-lease.ts'
import {
  fileFollowUps as fileFollowUpsImpl,
  openPullRequest as openPullRequestImpl,
  type PullRequestDeps,
} from './runner-pr.ts'
import {
  type ReviewLoopDeps,
  reviewAndFix as reviewAndFixImpl,
  verifyWorktree as verifyWorktreeImpl,
} from './runner-review.ts'
import {
  type ActiveDiscussion,
  approveWorkflowPlan as approveWorkflowPlanImpl,
  runCustomWorkflowSteps as runCustomWorkflowStepsImpl,
  type WorkflowStepDeps,
  workflowSummary as workflowSummaryImpl,
} from './runner-steps.ts'
import type { ProjectedTask, Store } from './store/store.ts'
import {
  LocalTaskWorkspace,
  MAX_WORKSPACE_DELTA_BYTES,
  type NodeTaskWorkspace,
  nodeWorkflowRejection,
  nodeWorkspaceAttachments,
  type TaskWorkspaceBackend,
  type WorkspaceDelta,
} from './task-workspace.ts'
import { withVerdictLine } from './verdict.ts'
import {
  expandWorkflowGraph,
  issueWorkflowSteps,
  isWorkflowPark,
  type TaskWorkflow,
  type WorkflowAgentStep,
  type WorkflowIntervention,
  workflowRouteTarget,
} from './workflow.ts'
import {
  WORKFLOW_PLAN_QUESTION_PREFIX,
  type WorkflowCustomStep,
  type WorkflowNode,
  type WorkflowRoute,
  workflowNodeKinds,
  workflowTitles,
} from './workflow-schema.ts'
import { branchName, type WorktreeSpec } from './worktree.ts'

export type { ReviewRoundOptions, ReviewRoundResult } from './runner-review.ts'
export { RunCancelledError }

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
  /** Builds the harness for a workflow profile; overridable so tests need no harness binaries. */
  profileHarness?: ((cfg: Config['harness']['implement']) => Harness) | undefined
  /** Lease heartbeat cadence override for tests; defaults to a third of the tracker TTL. */
  leaseHeartbeatMs?: number
  /** Fleet worker this runner belongs to, recorded on agent.started for the scorecard. */
  workerName?: string | undefined
  nodeWorkspace: {
    nodeId: string
    baseCommit: string
    backend: TaskWorkspaceBackend
    /** Assignment identity recorded on `task.claimed`, so the dashboard names the seat. */
    executionNode?: ExecutionNode
    /** Repository key the node is assigned to, for launch-side rejection messages. */
    repoKey?: string
    /** Snapshot restored from a lost attempt: resumable session ids, and a handoff for when they are not. */
    resumed?: { handoff: string; restored: Set<string> }
    /** Resolves once a snapshot of the worktree is stored off-node, so a question asked after it can resume from it. */
    snapshot?: () => Promise<void>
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
    /**
     * Has the controller run an issue workflow's tracker or forge action: open the merge request
     * for a branch in its own repository, or close the issue. Resolves to the opened request.
     */
    issueAction?: (
      action: { kind: 'openMergeRequest'; branch: string } | { kind: 'closeIssue' },
      signal: AbortSignal,
    ) => Promise<{ url: string; number: number } | null>
  }
  workflow: TaskWorkflow
  workflowName?: string | undefined
  holdDiscussionSeat?: (held: boolean) => boolean
  /** Aborting it cancels the run, as `cancel` does. */
  signal?: AbortSignal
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

type WorkflowRunStatus = Extract<EventBody, { type: 'workflow.finished' }>['status']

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

export class Runner {
  private readonly exec: Exec
  private readonly agentState: AgentRunState = {
    cancelled: false,
    retryNowRequested: false,
    currentProcess: null,
    workflowAgent: null,
    sessionProfiles: new Map<string, ProfileConfig>(),
    peakContext: 0,
    contextWarned: false,
    contextRestarts: 0,
  }
  private readonly checksAbort = new AbortController()
  private discussion: ActiveDiscussion | null = null
  private workflowLease: Lease | null = null
  private workflowRunSeq: number | null = null
  private workflowStepSeq: number | null = null
  private workflowCompleted = false
  private workflowFailed = false
  private issueClosed = false
  private claimSeq: number | null = null
  /** Steps the lost attempt finished, with the output it recorded for replay. */
  private readonly resumeFinished = new Map<
    string,
    { outcome: string; output?: string | undefined; message?: string | undefined }
  >()
  /** Latest session id per role from the lost attempt. */
  private readonly resumeCandidates = new Map<string, string>()
  /** Latest agent result summary per role from the lost attempt. */
  private readonly resumeSummaries = new Map<string, string>()
  /** The step the lost attempt was on when it stopped, if any. */
  private resumeInterruptedStep: string | null = null
  private resumeSessionUsed = false

  constructor(private readonly deps: RunnerDeps) {
    this.exec = deps.exec ?? defaultExec
    const workflow = deps.workflow
    const graph = expandWorkflowGraph(workflow.graph)
    if (graph !== workflow.graph) this.deps = { ...deps, workflow: { ...workflow, graph } }
    deps.signal?.addEventListener('abort', () => this.cancel(), { once: true })
    if (deps.signal?.aborted) this.cancel()
  }

  private agentDeps(): AgentRunDeps {
    return {
      store: this.deps.store,
      config: this.deps.config,
      workflow: this.deps.workflow,
      harness: this.deps.harness,
      profileHarness: this.deps.profileHarness,
      workerName: this.deps.workerName,
      nodeId: this.deps.nodeWorkspace.nodeId,
      checksSignal: this.checksAbort.signal,
      state: this.agentState,
      assertWorkflowClaim: (taskId) => this.assertWorkflowClaim(taskId),
      workflowClaimActive: (taskId) => this.workflowClaimActive(taskId),
      transition: (taskId, to, reason) => this.transition(taskId, to, reason),
    }
  }

  private parkDeps(): ParkAndResumeDeps {
    return {
      ...this.agentDeps(),
      assertParkLive: (taskId, lease, budget) => this.assertParkLive(taskId, lease, budget),
    }
  }

  private reviewDeps(): ReviewLoopDeps {
    return {
      ...this.parkDeps(),
      tracker: this.deps.tracker,
      repoRoot: this.deps.repoRoot,
      startWorkflowStep: (taskId, node) => this.startWorkflowStep(taskId, node),
      finishWorkflowStep: (taskId, outcome, message, output) =>
        this.finishWorkflowStep(taskId, outcome, message, output),
      parkOnOutcome: (taskId, route, reason) => this.parkOnOutcome(taskId, route, reason),
      runCustomWorkflowSteps: (taskId, workspace, route, context, budget, reason) =>
        runCustomWorkflowStepsImpl(
          this.stepDeps(),
          taskId,
          workspace,
          route,
          context,
          budget,
          reason,
        ),
    }
  }

  private prDeps(): PullRequestDeps {
    return {
      ...this.agentDeps(),
      tracker: this.deps.tracker,
      forge: this.deps.forge,
      exec: this.exec,
      baseCommit: this.deps.nodeWorkspace.baseCommit,
      publish: this.deps.nodeWorkspace.publish,
      workflowSummary: (taskId, workspace, prompt, nodeId, phase, budget) =>
        workflowSummaryImpl(this.stepDeps(), taskId, workspace, prompt, nodeId, phase, budget),
      runCustomWorkflowSteps: (taskId, workspace, route, context, budget, reason) =>
        runCustomWorkflowStepsImpl(
          this.stepDeps(),
          taskId,
          workspace,
          route,
          context,
          budget,
          reason,
        ),
      startWorkflowStep: (taskId, node) => this.startWorkflowStep(taskId, node),
      finishWorkflowStep: (taskId, outcome, message, output) =>
        this.finishWorkflowStep(taskId, outcome, message, output),
      markWorkflowCompleted: () => {
        this.workflowCompleted = true
      },
      markWorkflowFailed: () => {
        this.workflowFailed = true
      },
    }
  }

  /**
   * Ask the run to stop: kill the owned agent or check process and unwind through the
   * next phase boundary into the cancelled state, keeping the worktree.
   */
  cancel(): void {
    this.agentState.cancelled = true
    if (this.agentState.currentProcess !== null) {
      void stopAgentImpl(this.agentState, this.agentState.currentProcess).catch(() => undefined)
    }
    this.checksAbort.abort()
  }

  currentWorkflowStep(): WorkflowAgentStep | null {
    if (this.agentState.cancelled) return null
    const discussion = this.discussion
    if (discussion !== null) {
      return {
        id: discussion.id,
        phase: discussion.phase,
        stepSeq: discussion.stepSeq,
        state: discussion.waiting || 'discussing',
      }
    }
    const step = this.agentState.workflowAgent
    if (step === null || step.guidance !== null) return null
    if (!step.pauseRequested && (step.exited || step.stop !== null)) return null
    return {
      id: step.id,
      phase: step.phase,
      state: step.quiesced ? 'paused' : step.pauseRequested ? 'pausing' : 'running',
    }
  }

  intervene(taskId: string, request: WorkflowIntervention): boolean {
    if (isAgentCancelled(this.agentDeps(), taskId) || !this.workflowClaimActive(taskId))
      return false
    const discussion = this.discussion
    if ('message' in request) {
      if (!discussion?.waiting || discussion.id !== request.stepId) return false
      if (discussion.waiting === 'waitingForOpening' && request.action !== 'reply') return false
      discussion.waiting = false
      discussion.request = request
      return true
    }
    if (discussion !== null) return false
    const step = this.agentState.workflowAgent
    if (step === null || step.id !== request.stepId) return false
    if (request.action === 'pause') {
      if (step.exited || step.stop !== null) return false
      step.pauseRequested = true
      void stopAgentImpl(this.agentState, step.process).catch(() => undefined)
    } else {
      if (!step.quiesced || step.guidance !== null) return false
      step.guidance = request.guidance
    }
    return true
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

  /** A parked task waits under every stop condition: cancel, budget, lost or replaced claim, node lease. */
  private assertParkLive(taskId: string, lease: AgentLease | null, budget: TaskBudget): void {
    throwIfCancelledImpl(this.agentDeps(), taskId)
    throwIfBudgetExhaustedImpl(taskId, budget)
    const { store } = this.deps
    const task = store.task(taskId)
    if (
      task === null ||
      isTerminal(task.state) ||
      (lease ?? this.workflowLease)?.isLost ||
      (this.claimSeq !== null && store.claimReplaced(taskId, this.claimSeq))
    ) {
      throw new LeaseLostError(taskId)
    }
  }

  private assertWorkflowClaim(taskId: string): void {
    throwIfCancelledImpl(this.agentDeps(), taskId)
    if (!this.workflowClaimActive(taskId)) throw new LeaseLostError(taskId)
  }

  /**
   * Wake a task sleeping out its retry backoff so the next attempt starts
   * immediately instead of waiting out the full delay. No-op while the agent
   * is live or the task is not deferring a retry.
   */
  retryNow(): void {
    this.agentState.retryNowRequested = true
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
    const executionNode = this.deps.nodeWorkspace.executionNode
    const standalone = 'inputs' in task
    this.assertWorkspaceSupported(standalone)
    this.agentState.peakContext = 0
    this.agentState.contextWarned = false
    this.agentState.contextRestarts = 0
    if (this.deps.nodeWorkspace.resumed !== undefined) this.analyzeResume(task.id)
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
    this.workflowRunSeq = store.append(task.id, {
      type: 'workflow.started',
      name: this.deps.workflowName ?? null,
      ...(standalone ? { steps: task.steps } : {}),
    }).seq
    this.workflowCompleted = false
    this.workflowFailed = false
    this.startWorkflowStep(task.id, 'start')
    const { warnTokens, maxTokens } = contextLimits(this.deps.config)
    store.append(task.id, {
      type: 'run.limits',
      contextWarnTokens: warnTokens,
      contextMaxTokens: maxTokens,
      maxRunMs: this.deps.config.loop.maxRunMinutes * 60_000,
      maxCostUsd: this.deps.config.loop.maxCostUsd,
    })

    let workflowStatus: WorkflowRunStatus | undefined
    try {
      for (const question of store.unansweredQuestions(task.id)) {
        if (question.id.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX) && question.resolvedAt === null) {
          store.append(task.id, { type: 'question.timedout', questionId: question.id })
        }
      }
      await this.drive(task)
    } catch (err) {
      if (err instanceof RunCancelledError) {
        workflowStatus = 'cancelled'
        await this.finishCancelled(task.id, standalone)
      } else if (err instanceof LeaseLostError) {
        workflowStatus = 'interrupted'
        if (
          !store.claimReplaced(task.id, claimEvent.seq) &&
          store.task(task.id)?.prNumber == null
        ) {
          const message = errMsg(err)
          store.append(task.id, { type: 'error', message, fatal: true })
          this.transition(task.id, 'needs_human', message)
        }
      } else {
        const message = errMsg(err)
        workflowStatus = 'failed'
        store.append(task.id, { type: 'error', message, fatal: true })
        this.transition(task.id, 'needs_human', message)
      }
    } finally {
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
        ? (this.deps.workflow.graph.titles?.[node] ?? workflowTitles[node])
        : node.title,
      kind: builtIn ? workflowNodeKinds[node] : node.kind,
    }).seq
  }

  private finishWorkflowStep(
    taskId: string,
    outcome: string,
    message?: string,
    output?: string,
  ): void {
    const stepSeq = this.workflowStepSeq
    if (stepSeq === null) return
    this.workflowStepSeq = null
    this.deps.store.append(taskId, {
      type: 'workflow.step.finished',
      stepSeq,
      outcome,
      ...(message === undefined ? {} : { message }),
      ...(output === undefined ? {} : { output }),
    })
  }

  /** Reads the lost attempt's events so this run can replay finished steps and resume its session. */
  private analyzeResume(taskId: string): void {
    const events = this.deps.store.events({ taskId, limit: 1_000_000 })
    // Imported events are renumbered without the lost attempt's agent log, so stepSeq cannot match local seqs; steps finish in start order.
    const started: string[] = []
    for (const event of events) {
      if (event.type === 'task.reset') {
        this.resumeFinished.clear()
        this.resumeCandidates.clear()
        this.resumeSummaries.clear()
        started.length = 0
      } else if (event.type === 'workflow.step.started') {
        started.push(event.nodeId)
      } else if (event.type === 'workflow.step.finished') {
        const node = started.pop()
        if (node !== undefined)
          this.resumeFinished.set(node, {
            outcome: event.outcome,
            output: event.output,
            message: event.message,
          })
      } else if (event.type === 'agent.started' && !event.resumed) {
        this.resumeCandidates.delete(event.role)
      } else if (event.type === 'agent.session') {
        this.resumeCandidates.set(event.role, event.sessionId)
      } else if (event.type === 'agent.exited') {
        if (event.exitCode === 0 && event.sessionId !== null)
          this.resumeCandidates.set(event.role, event.sessionId)
        else if (event.exitCode !== 0) this.resumeCandidates.delete(event.role)
      } else if (
        event.type === 'agent.stream' &&
        event.event.kind === 'result' &&
        event.event.summary?.trim()
      ) {
        this.resumeSummaries.set(event.role, event.event.summary)
      }
    }
    this.resumeInterruptedStep = started.at(-1) ?? null
  }

  /** The lost attempt's session for `step`, when its snapshot file was restored here. Used once. */
  private resumeSession(step: string, role: string): string | null {
    if (this.resumeSessionUsed || this.resumeInterruptedStep !== step) return null
    const candidate = this.resumeCandidates.get(role)
    if (
      candidate === undefined ||
      this.deps.nodeWorkspace.resumed?.restored.has(candidate) !== true
    )
      return null
    this.resumeSessionUsed = true
    return candidate
  }

  /** The handoff for rerunning `step` fresh when its session could not move. Used once. */
  private resumeHandoff(step: string): string {
    if (this.resumeSessionUsed || this.resumeInterruptedStep !== step) return ''
    this.resumeSessionUsed = true
    return this.deps.nodeWorkspace.resumed?.handoff.trim() ?? ''
  }

  private parkWorkflow(taskId: string, target: string, reason: string): boolean {
    if (!isWorkflowPark(target)) return false
    this.startWorkflowStep(taskId, target)
    const title = this.deps.workflow.graph.titles?.[target] ?? workflowTitles[target]
    this.transition(taskId, 'needs_human', `${reason} (${title})`)
    this.finishWorkflowStep(taskId, 'Parked', reason)
    return true
  }

  private parkOnOutcome(taskId: string, route: WorkflowRoute, reason: string): boolean {
    return this.parkWorkflow(taskId, workflowRouteTarget(this.deps.workflow.graph, route), reason)
  }

  private assertWorkspaceSupported(standalone: boolean): void {
    const { nodeWorkspace, workflow, config } = this.deps
    const reason = nodeWorkflowRejection(workflow, config.harness.implement, standalone)
    if (reason !== null) throw new Error(reason)
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(nodeWorkspace.baseCommit)) {
      throw new Error('Node execution requires a pinned base commit')
    }
  }

  private async drive(task: TrackerTask | WorkflowTask): Promise<void> {
    const { store, config } = this.deps
    const standalone = 'inputs' in task
    const target = workflowRouteTarget(this.deps.workflow.graph, 'start')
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

    return standalone
      ? this.driveNodeWorkflowTask(task, budget)
      : this.driveNodeWorkspace(task, budget)
  }

  private async driveNodeWorkflowTask(task: WorkflowTask, budget: TaskBudget): Promise<void> {
    const { store } = this.deps
    const branch = branchName(task.id, this.deps.workflowName ?? task.title)
    throwIfCancelledImpl(this.agentDeps(), task.id)
    const lease = new Lease(null, store, task.id)
    this.workflowLease = lease
    lease.start()
    try {
      this.assertWorkflowClaim(task.id)
      const workspace = await this.prepareWorkspace(task.id, branch)
      try {
        this.assertWorkflowClaim(task.id)
        this.transition(task.id, 'worktree_ready')
        this.finishWorkflowStep(task.id, 'Ready')
        this.transition(task.id, 'implementing')
        const context = Object.keys(task.inputs).length
          ? `Workflow inputs:\n${JSON.stringify(task.inputs, null, 2)}`
          : ''
        await runCustomWorkflowStepsImpl(
          this.stepDeps(),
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
        throwIfCancelledImpl(this.agentDeps(), task.id)
        throw error
      } finally {
        await this.releaseWorkspace(task.id, workspace)
      }
    } finally {
      lease.stop()
      this.workflowLease = null
    }
  }

  private async driveNodeWorkspace(task: TrackerTask, budget: TaskBudget): Promise<void> {
    const { store, repoRoot } = this.deps
    const branch = branchName(task.id, task.title)
    return this.withTrackerLease(task.id, async (lease) => {
      this.assertWorkflowClaim(task.id)
      const workspace = await this.prepareWorkspace(task.id, branch)
      try {
        this.assertWorkflowClaim(task.id)
        snapshotDeclaredAttachments(repoRoot, task.id, task.attachments ?? [])
        await workspace.attach(nodeWorkspaceAttachments(repoRoot, task.id))
        this.assertWorkflowClaim(task.id)
        this.transition(task.id, 'worktree_ready')
        this.finishWorkflowStep(task.id, 'Ready')
        const graph = this.deps.workflow.graph
        if (issueWorkflowSteps(graph) === undefined) {
          await this.implementAndReview(task, workspace, branch, lease, budget)
          return
        }
        this.issueClosed = false
        this.transition(task.id, 'implementing')
        try {
          const notes = await runCustomWorkflowStepsImpl(
            this.stepDeps(),
            task.id,
            workspace,
            'start',
            '',
            budget,
            undefined,
            task.workflowInputs ?? {},
          )
          if (notes === null) return
          this.workflowCompleted = true
        } catch (error) {
          // An opened merge request outlives a later failed step, as the task's live PR.
          if (store.task(task.id)?.prUrl == null) throw error
          throwIfCancelledImpl(this.agentDeps(), task.id)
          this.workflowFailed = true
          this.transition(task.id, 'pr_open', errMsg(error))
          return
        }
        this.transition(
          task.id,
          this.issueClosed ? 'done' : store.task(task.id)?.prUrl == null ? 'no_pr' : 'pr_open',
          'Workflow completed',
        )
      } catch (error) {
        throwIfCancelledImpl(this.agentDeps(), task.id)
        throw error
      } finally {
        await this.releaseWorkspace(task.id, workspace)
      }
    })
  }

  private async prepareWorkspace(taskId: string, branch: string): Promise<NodeTaskWorkspace> {
    const { config, nodeWorkspace, store, repoName } = this.deps
    return nodeWorkspace.backend
      .prepare({
        repo: nodeWorkspace.repoKey ?? repoName,
        taskId,
        branch,
        baseCommit: nodeWorkspace.baseCommit,
        setupCommand: config.repo.setupCmd ?? null,
        signal: this.checksAbort.signal,
        onSetupStarted: (command) => store.append(taskId, { type: 'setup.started', command }),
        onSetupFinished: (report) => store.append(taskId, { type: 'setup.finished', ...report }),
      })
      .catch((error: unknown) => {
        throwIfCancelledImpl(this.agentDeps(), taskId)
        throw error
      })
  }

  private async releaseWorkspace(taskId: string, workspace: NodeTaskWorkspace): Promise<void> {
    await workspace.release().catch((error: unknown) => {
      this.deps.store.append(taskId, {
        type: 'error',
        message: `Node workspace cleanup: ${errMsg(error)}`,
        fatal: false,
      })
    })
  }

  private async withTrackerLease(
    taskId: string,
    run: (lease: Lease) => Promise<void>,
  ): Promise<void> {
    const { store, tracker, leaseHeartbeatMs } = this.deps
    const lease = new Lease(tracker, store, taskId, leaseHeartbeatMs)
    this.workflowLease = lease
    lease.start()
    try {
      await run(lease)
    } finally {
      lease.stop()
      this.workflowLease = null
    }
  }

  private stepDeps(): WorkflowStepDeps {
    return {
      ...this.parkDeps(),
      approvePlan: this.deps.approvePlan,
      snapshot: async () => {
        await this.deps.nodeWorkspace.snapshot?.()
      },
      holdDiscussionSeat: this.deps.holdDiscussionSeat,
      issueAction: this.deps.nodeWorkspace.issueAction,
      startWorkflowStep: (taskId, node) => this.startWorkflowStep(taskId, node),
      finishWorkflowStep: (taskId, outcome, message, output) =>
        this.finishWorkflowStep(taskId, outcome, message, output),
      parkWorkflow: (taskId, target, reason) => this.parkWorkflow(taskId, target, reason),
      parkOnOutcome: (taskId, route, reason) => this.parkOnOutcome(taskId, route, reason),
      resumeFinished: (nodeId) => this.resumeFinished.get(nodeId),
      resumeSession: (step, role) => this.resumeSession(step, role),
      resumeHandoff: (step) => this.resumeHandoff(step),
      setDiscussion: (discussion) => {
        this.discussion = discussion
      },
      currentStepSeq: () => this.workflowStepSeq,
      markIssueClosed: () => {
        this.issueClosed = true
      },
      markWorkflowCompleted: () => {
        this.workflowCompleted = true
      },
    }
  }

  private async implementAndReview(
    task: TrackerTask,
    workspace: NodeTaskWorkspace,
    branch: string,
    lease: Lease,
    budget: TaskBudget,
  ): Promise<void> {
    const { workflow, nodeWorkspace } = this.deps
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
      worktree: 'the current working directory',
      branch,
      baseBranch: nodeWorkspace.baseCommit,
      attachments: await workspace.attachments(),
    }

    throwIfCancelledImpl(this.agentDeps(), task.id)
    throwIfBudgetExhaustedImpl(task.id, budget)
    // A reclaimed workflow gets a new approval even when its old worktree and edits survive.
    const approval = await approveWorkflowPlanImpl(
      this.stepDeps(),
      workspace,
      promptCtx,
      workflow,
      lease,
      budget,
    )
    if (approval === null) return
    const approvedPlan = approval.scope
    this.startWorkflowStep(task.id, 'implement')
    const implemented = await this.implement(
      task,
      workspace,
      promptCtx,
      lease,
      budget,
      approvedPlan,
      approval.notes,
    )
    if (implemented === null) return
    this.finishWorkflowStep(task.id, 'Completed', undefined, implemented.summary ?? undefined)
    let current: AgentRun = implemented

    const notes = await runCustomWorkflowStepsImpl(
      this.stepDeps(),
      task.id,
      workspace,
      'implemented',
      `Task ${currentTask.id}: ${currentTask.title}\n${currentTask.description}\n\nApproved scope:\n${approvedPlan}`,
      budget,
    )
    if (notes === null) return

    if (!(await verifyWorktreeImpl(this.reviewDeps(), task.id, workspace, budget))) return

    const reviewSummary = await reviewAndFixImpl(
      this.reviewDeps(),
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
    if (
      nodeWorkspace.resumed !== undefined &&
      (this.resumeFinished.get('publish')?.outcome === 'Published' ||
        this.deps.store.task(task.id)?.prUrl != null)
    ) {
      this.workflowCompleted = true
      this.transition(task.id, 'pr_open')
      return
    }

    throwIfCancelledImpl(this.agentDeps(), task.id)
    this.assertWorkflowClaim(task.id)
    const publishWorkspace = await this.materializeNodeChanges(task.id, branch, workspace)
    try {
      this.assertWorkflowClaim(task.id)
      const committed =
        publishWorkspace !== null &&
        (await this.commit(
          task,
          publishWorkspace.workspace,
          nodeWorkspace.baseCommit,
          {
            summary: commitSummary(current.summary),
            authored: agentCommitMessage(current.summary),
            model: current.model,
            effort: current.effort,
          },
          publishWorkspace.exec,
        ))
      if (!committed) {
        const reason = current.summary?.trim() !== '' ? current.summary : null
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
      await fileFollowUpsImpl(this.prDeps(), task, reviewSummary)
      await openPullRequestImpl(
        this.prDeps(),
        task,
        publishWorkspace.workspace.cwd,
        workspace,
        branch,
        budget,
        reviewSummary,
        publishWorkspace.exec,
      )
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
    const { config, repoRoot } = this.deps
    return {
      ...worktree,
      workspace: new LocalTaskWorkspace(worktree.path, { exec: this.exec, repoRoot, config }),
    }
  }

  /**
   * Runs verify and the implement agent, including the empty-diff retry.
   * Returns null when the run must end.
   */
  private async implement(
    task: TrackerTask,
    workspace: NodeTaskWorkspace,
    promptCtx: PromptContext,
    lease: Lease,
    budget: TaskBudget,
    approvedPlan: string,
    postApprovalNotes?: string,
  ): Promise<AgentRun | null> {
    const { config } = this.deps
    this.transition(task.id, 'implementing')
    const priorImplement = this.resumeFinished.get('implement')
    if (priorImplement?.outcome === 'Completed') {
      const candidate = this.resumeCandidates.get('implement')
      const restored = this.deps.nodeWorkspace.resumed?.restored
      return {
        sessionId: candidate !== undefined && restored?.has(candidate) === true ? candidate : null,
        summary: priorImplement.output?.trim() || this.resumeSummaries.get('implement') || null,
        model: null,
        effort: null,
      }
    }
    const session = this.resumeSession('implement', 'implement')
    const handoff = session === null ? this.resumeHandoff('implement') : ''
    const first = await runAgentWithRetryImpl(
      this.agentDeps(),
      task.id,
      session,
      {
        workspace,
        prompt:
          scopeImplementationImpl(
            implementPrompt(promptCtx),
            approvedPlan,
            this.deps.workflow,
            postApprovalNotes,
          ) +
          (session !== null
            ? '\n\nResuming the interrupted implementation: inspect the current worktree state and continue from the first unfinished part.'
            : handoff !== ''
              ? `\n\nPrevious attempt handoff:\n${handoff}\nInspect the current worktree state and continue from it.`
              : ''),
        systemPrompt: implementSystemPrompt(promptCtx),
        ...harnessStartOpts(config.harness.implement),
      },
      'implement',
      lease,
      budget,
    )
    if (first.stopped) return null
    if (!first.summary?.trim()) {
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

    const parked = await parkAndResumeImpl(
      this.parkDeps(),
      task.id,
      current.sessionId,
      workspace,
      lease,
      budget,
      approvedPlan,
    )
    if (parked === null) return null
    current = mergeAgentRuns(current, parked)

    return current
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

  /** Commit footer provenance, falling back to the configured implement model. */
  private commitMeta(model: string | null, effort: string | null): CommitMeta {
    const implement = this.deps.config.harness.implement
    return {
      harness: this.deps.config.harness.implement.kind,
      model: model ?? implement.model ?? null,
      effort: effort ?? implement.effort ?? null,
    }
  }
}
