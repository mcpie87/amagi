import type { ProfileConfig } from './config.ts'
import type { Harness } from './drivers/types.ts'
import type { AgentEvent, AgentRole } from './events.ts'
import { isMissingSession } from './retry.ts'
import {
  type ActiveWorkflowAgent,
  type AgentRunDeps,
  agentProfile,
  BudgetExhaustedError,
  contextLimits,
  PARK_POLL_MS,
  type RunnerAgentOptions,
  type RunningAgent,
  stopAgent,
  type TaskBudget,
  throwIfBudgetExhausted,
  throwIfCancelled,
} from './runner-agent-types.ts'
import type { WorkspaceAgentRequest } from './task-workspace.ts'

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

async function runAgentProcess(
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
