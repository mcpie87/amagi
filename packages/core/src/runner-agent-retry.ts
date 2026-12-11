import type { Harness } from './drivers/types.ts'
import type { AgentRole } from './events.ts'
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
import { runAgent } from './runner-agent.ts'
import {
  type AgentLease,
  type AgentRun,
  type AgentRunDeps,
  agentProfile,
  contextLimits,
  isAgentCancelled,
  LeaseLostError,
  PARK_POLL_MS,
  type ParkAndResumeDeps,
  type RunnerAgentOptions,
  scopeImplementation,
  type TaskBudget,
  throwIfCancelled,
} from './runner-agent-types.ts'
import type { Store } from './store/store.ts'
import type { NodeTaskWorkspace } from './task-workspace.ts'
import {
  acquireUsageProbe,
  clearUsageHold,
  readUsageHold,
  recordUsageHold,
  usageHoldKey,
} from './usage-hold.ts'
import { WORKFLOW_PLAN_QUESTION_PREFIX } from './workflow-schema.ts'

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
