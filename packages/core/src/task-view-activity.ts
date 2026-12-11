import { currentAttemptEvents, type StoredEvent } from './events.ts'
import { type DashboardState, taskEvents } from './view.ts'

/** One message in the operator/worker chat: a user message or an assistant turn. */
export type ChatTurn = {
  id: string
  role: 'user' | 'assistant'
  text: string
  ts: number
  /** The assistant turn is still streaming in (no agent.exited yet). */
  pending: boolean
}

/**
 * Folds the event log into a conversation: chat.message events are the
 * operator's side, and the text chunks of each 'chat'-role agent run fold into
 * one assistant turn. A chat run still in flight comes back as a pending turn
 * so the UI can show the worker typing as its text streams in.
 */
export function chatTurns(state: DashboardState, taskId: string): ChatTurn[] {
  const turns: ChatTurn[] = []
  let open: { text: string; seq: number; ts: number } | null = null
  const flush = (pending = false) => {
    if (open === null) return
    turns.push({
      id: `a${open.seq}`,
      role: 'assistant',
      text: open.text,
      ts: open.ts,
      pending,
    })
    open = null
  }
  for (const event of taskEvents(state, taskId)) {
    if (event.type === 'chat.message') {
      flush()
      turns.push({
        id: `u${event.seq}`,
        role: 'user',
        text: event.text,
        ts: event.ts,
        pending: false,
      })
    } else if (event.type === 'agent.started' && event.role === 'chat') {
      flush()
      open = { text: '', seq: event.seq, ts: event.ts }
    } else if (
      event.type === 'agent.stream' &&
      event.role === 'chat' &&
      event.event.kind === 'text' &&
      open !== null
    ) {
      open.text += event.event.text
    } else if (event.type === 'agent.exited' && event.role === 'chat') {
      flush()
    }
  }
  flush(true)
  return turns
}

/** Whether a chat run is currently in flight for the task (worker responding). */
export function chatInFlight(state: DashboardState, taskId: string): boolean {
  let started = false
  for (const event of taskEvents(state, taskId)) {
    if (event.type === 'agent.started' && event.role === 'chat') started = true
    else if (event.type === 'agent.exited' && event.role === 'chat') started = false
  }
  return started
}

/**
 * A task's run health as the guards see it: context against the soft/hard
 * limits, cost and elapsed against the task budgets, and every guard warning
 * already raised. Values come from the event stream alone, so the dashboard
 * and TUI render exactly what the runner enforced.
 */
export type RunHealth = {
  /** Peak input context (input + cached) of the current run, from the last run.context event. */
  contextTokens: number | null
  /** Effective soft context limit for the active harness, from run.limits. */
  contextWarnTokens: number | null
  /** Effective hard context limit for the active harness, from run.limits. */
  contextMaxTokens: number | null
  /** Accumulated implement usage cost in USD; 0 when the harness reports no cost. */
  costUsd: number
  /** Whether any implement usage event carried a dollar figure. */
  costSeen: boolean
  /** Max cost budget in USD; 0 means unbounded. */
  maxCostUsd: number
  /** Wall-clock since first claim, in ms. */
  elapsedMs: number
  /** Max run time budget in ms; 0 or null means unbounded. */
  maxRunMs: number | null
  /** Guard warnings already raised: doom-loop detections and context crossings. */
  warnings: string[]
}

/** Folds a task's run health out of the event stream. `now` is injectable for tests. */
export function runHealth(state: DashboardState, taskId: string, now = Date.now()): RunHealth {
  const task = state.tasks[taskId]
  let contextTokens: number | null = null
  let contextWarnTokens: number | null = null
  let contextMaxTokens: number | null = null
  let maxRunMs: number | null = null
  let maxCostUsd = 0
  let costUsd = 0
  let costSeen = false
  const warnings: string[] = []
  for (const event of currentAttemptEvents(taskEvents(state, taskId), taskId)) {
    switch (event.type) {
      case 'run.context':
        contextTokens = event.contextTokens
        break
      case 'run.limits':
        contextWarnTokens = event.contextWarnTokens
        contextMaxTokens = event.contextMaxTokens
        maxRunMs = event.maxRunMs === 0 ? null : event.maxRunMs
        maxCostUsd = event.maxCostUsd
        break
      case 'agent.stream':
        // Chat runs are not the implementing agent, so their usage is outside
        // the task budgets, matching how the runner accumulates cost.
        if (event.event.kind !== 'usage' || event.role === 'chat') break
        if (event.event.costUsd !== undefined) {
          costUsd += event.event.costUsd
          costSeen = true
        }
        break
      case 'context.warn':
        warnings.push(`context warning: ${event.contextTokens}/${event.limit} tokens`)
        break
      case 'context.exceeded':
        warnings.push(`context exceeded: ${event.contextTokens}/${event.limit} tokens`)
        break
      default:
        break
    }
  }
  return {
    contextTokens,
    contextWarnTokens,
    contextMaxTokens,
    costUsd,
    costSeen,
    maxCostUsd,
    elapsedMs: task === undefined ? 0 : now - task.createdAt,
    maxRunMs,
    warnings,
  }
}

/**
 * Whether a run is nearing a guard limit: a warning already raised, context at
 * or past the soft limit, or elapsed/cost at 80% of the configured budget. The
 * compact marker the workers panels use.
 */
export function runHealthNearLimit(health: RunHealth): boolean {
  if (health.warnings.length > 0) return true
  if (
    health.contextTokens !== null &&
    health.contextWarnTokens !== null &&
    health.contextTokens >= health.contextWarnTokens
  ) {
    return true
  }
  if (
    health.maxRunMs !== null &&
    health.maxRunMs > 0 &&
    health.elapsedMs / health.maxRunMs >= 0.8
  ) {
    return true
  }
  if (health.costSeen && health.maxCostUsd > 0 && health.costUsd / health.maxCostUsd >= 0.8) {
    return true
  }
  return false
}

/** One harness + model + effort configuration's track record over finished tasks. */
export type ScorecardRow = {
  harness: string
  model: string | null
  effort: string | null
  /** Fleet workers that ran this configuration, sorted; ad-hoc runs add none. */
  workers: string[]
  finished: number
  /** Tasks whose PR merged. */
  merged: number
  /** PR closed unmerged, or the task was closed by hand. */
  abandoned: number
  /** Finished with no PR: no changes, or marked done because the work was already there. */
  noPr: number
  needsHuman: number
  /** Agent cost of every finished task in the row, all roles but chat. */
  costUsd: number
  /** Whether any of that usage carried a dollar figure. */
  costSeen: boolean
  /** Median wall-clock from attempt start to merge; null when nothing merged. */
  medianMergeMs: number | null
  /** Mean review rounds per finished task. */
  avgReviewRounds: number
}

/**
 * Outcome per harness + model + effort, from each finished task's current
 * attempt, attributed to the attempt's first implement agent. Cancelled tasks
 * are left out: stopping a run is the operator's call, not the agent's
 * failure. `since` keeps tasks that finished at or after that epoch ms.
 */
export function scorecard(state: DashboardState, since = 0): ScorecardRow[] {
  const rows = new Map<string, ScorecardRow & { mergeMs: number[]; reviewRounds: number }>()
  for (const task of Object.values(state.tasks)) {
    if (
      task.state !== 'done' &&
      task.state !== 'abandoned' &&
      task.state !== 'no_pr' &&
      task.state !== 'needs_human'
    ) {
      continue
    }
    let agent: Extract<StoredEvent, { type: 'agent.started' }> | null = null
    let finishedAt = task.updatedAt
    let costUsd = 0
    let costSeen = false
    for (const event of currentAttemptEvents(taskEvents(state, task.id), task.id)) {
      if (event.type === 'agent.started' && event.role === 'implement' && agent === null) {
        agent = event
      } else if (event.type === 'task.state' && event.to === task.state) {
        finishedAt = event.ts
      } else if (
        event.type === 'agent.stream' &&
        event.role !== 'chat' &&
        event.event.kind === 'usage' &&
        event.event.costUsd !== undefined
      ) {
        costUsd += event.event.costUsd
        costSeen = true
      }
    }
    if (agent === null || finishedAt < since) continue
    const key = JSON.stringify([agent.harness, agent.model, agent.effort])
    let row = rows.get(key)
    if (row === undefined) {
      row = {
        harness: agent.harness,
        model: agent.model,
        effort: agent.effort,
        workers: [],
        finished: 0,
        merged: 0,
        abandoned: 0,
        noPr: 0,
        needsHuman: 0,
        costUsd: 0,
        costSeen: false,
        medianMergeMs: null,
        avgReviewRounds: 0,
        mergeMs: [],
        reviewRounds: 0,
      }
      rows.set(key, row)
    }
    if (agent.worker !== undefined && !row.workers.includes(agent.worker)) {
      row.workers.push(agent.worker)
    }
    row.finished++
    row.costUsd += costUsd
    row.costSeen ||= costSeen
    row.reviewRounds += task.reviewRound
    if (task.state === 'done' && task.prNumber !== null) {
      row.merged++
      row.mergeMs.push(finishedAt - task.createdAt)
    } else if (task.state === 'done' || task.state === 'no_pr') {
      row.noPr++
    } else if (task.state === 'abandoned') {
      row.abandoned++
    } else {
      row.needsHuman++
    }
  }
  return [...rows.values()]
    .map(({ mergeMs, reviewRounds, ...row }) => ({
      ...row,
      workers: row.workers.sort(),
      medianMergeMs: median(mergeMs),
      avgReviewRounds: reviewRounds / row.finished,
    }))
    .sort((a, b) => b.finished - a.finished)
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}
