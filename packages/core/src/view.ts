import type { TrackerStatus } from './drivers/types.ts'
import { isTerminal, type StoredEvent, type TaskState } from './events.ts'
import {
  emptyProjection,
  type ProjectedQuestion,
  type ProjectedTask,
  type Projection,
  project,
  projectAll,
} from './project.ts'

export type { ProjectedQuestion, ProjectedTask, Projection }
export { emptyProjection, project }

/**
 * The dashboard and TUI fold the event stream through the same pure reducer
 * the server uses to keep its SQL projection (`project` in project.ts), so a
 * client renders exactly what the API would answer, from events alone.
 */
export type DashboardState = Projection & {
  events: StoredEvent[]
  /** `events` split per task, in seq order, so per-task selectors skip the global log. */
  byTask: Record<string, StoredEvent[]>
  latestSeq: number
}

export const initialDashboardState = (): DashboardState => ({
  ...emptyProjection(),
  events: [],
  byTask: {},
  latestSeq: 0,
})

/**
 * What a compact replay carries for this event, or null when it leaves it out:
 * agent log lines other than usage and task chat, running check output
 * (log views backfill both per task), and transient notices. Check
 * output is emptied; the task page fetches its run's output by seq. The
 * store's `withoutAgentLog` SQL filter must agree.
 */
export function compactReplayEvent(event: StoredEvent): StoredEvent | null {
  switch (event.type) {
    case 'notify.idle':
    case 'notify.failed':
    case 'checks.output':
      return null
    case 'agent.stream':
      return event.event.kind === 'usage' || (event.taskId !== null && event.role === 'chat')
        ? event
        : null
    case 'checks.finished':
      return { ...event, results: event.results.map((result) => ({ ...result, output: '' })) }
    default:
      return event
  }
}

/**
 * Folds a batch of events in one pass: the log and each touched task's slice
 * are copied once per batch rather than once per event, which keeps a full
 * replay linear.
 */
export function reduceBatch(state: DashboardState, stored: readonly StoredEvent[]): DashboardState {
  const last = stored.at(-1)
  if (last === undefined) return state
  const projection = projectAll(state, stored)
  const byTask = { ...state.byTask }
  const grown = new Set<string>()
  for (const event of stored) {
    if (event.taskId === null) continue
    if (!grown.has(event.taskId)) {
      byTask[event.taskId] = [...(byTask[event.taskId] ?? [])]
      grown.add(event.taskId)
    }
    byTask[event.taskId]?.push(event)
  }
  return {
    tasks: projection.tasks,
    questions: projection.questions,
    events: state.events.concat(stored),
    byTask,
    latestSeq: last.seq,
  }
}

export function reduceState(state: DashboardState, event: StoredEvent): DashboardState {
  return reduceBatch(state, [event])
}

/** The task's events in seq order. */
export function taskEvents(state: DashboardState, taskId: string): StoredEvent[] {
  return state.byTask[taskId] ?? []
}

/**
 * The dashboard state as it stood at the end of one attempt of a task: the
 * task's events are cut at the reset that started the next attempt and
 * re-projected, so every per-task view renders that attempt unchanged.
 * Other tasks keep their full history.
 */
export function stateAtAttempt(
  state: DashboardState,
  taskId: string,
  attempt: number,
): DashboardState {
  let seen = 1
  const events = state.events.filter((e) => {
    if (e.taskId !== taskId) return true
    if (e.type === 'task.reset') seen++
    return seen <= attempt
  })
  return { ...reduceBatch(initialDashboardState(), events), latestSeq: state.latestSeq }
}

/** Tasks currently owned by a run, most recently touched first. */
export function activeTasks(state: DashboardState): ProjectedTask[] {
  return Object.values(state.tasks)
    .filter((t) => t.state !== 'queued' && !isTerminal(t.state))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

const STAGES = ['Backlog', 'Ready', 'Running', 'Review', 'Needs you', 'PR open', 'Done'] as const

export type Stage = (typeof STAGES)[number]

export type StageIssue = {
  status: TrackerStatus
  /**
   * Whether the tracker's ready queue lists the issue: no open blockers, not
   * deferred, not human-only. Only read for an open issue without a run.
   */
  ready: boolean
}

/**
 * Where a task sits on its path to a merged PR, from its tracker issue and its
 * projected run state (`null` before any run). A closed issue is Done whatever
 * the run says. An open issue without a run is Ready when claimable; an issue
 * claimed or blocked outside amagi, with no run, is Backlog. Exhaustive over
 * TaskState: a new state fails typecheck here.
 */
const STAGE_BY_STATE: Record<TaskState, Stage> = {
  queued: 'Ready',
  claimed: 'Running',
  worktree_ready: 'Running',
  implementing: 'Running',
  awaiting_answer: 'Needs you',
  checks: 'Running',
  reviewing: 'Review',
  fixing: 'Review',
  committed: 'PR open',
  pr_open: 'PR open',
  pr_flagged: 'PR open',
  pr_merge_conflict: 'Needs you',
  pr_conflict_fixing: 'PR open',
  retrying: 'Running',
  chatting: 'Running',
  done: 'Done',
  no_pr: 'Needs you',
  needs_human: 'Needs you',
  abandoned: 'Done',
  cancelled: 'Done',
}

export function taskStage(issue: StageIssue, state: TaskState | null): Stage {
  if (issue.status === 'closed') return 'Done'
  if (state === null) return issue.status === 'open' && issue.ready ? 'Ready' : 'Backlog'
  return STAGE_BY_STATE[state]
}

export function tasksNeedingAttention(state: DashboardState): ProjectedTask[] {
  return Object.values(state.tasks)
    .filter((t) => t.state === 'needs_human' || t.state === 'no_pr' || t.state === 'pr_flagged')
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function openQuestionsFor(state: DashboardState, taskId: string): ProjectedQuestion[] {
  return Object.values(state.questions)
    .filter((q) => q.taskId === taskId && q.resolvedAt === null)
    .sort((a, b) => a.askedAt - b.askedAt)
}

export function currentAgentFor(
  state: DashboardState,
  taskId: string,
): Extract<StoredEvent, { type: 'agent.started' }> | null {
  const events = taskEvents(state, taskId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    // A chat run is not the implementing agent; skip it so the task detail
    // keeps naming the agent that actually did the work.
    if (event?.taskId === taskId && event.type === 'agent.started' && event.role !== 'chat') {
      return event
    }
  }
  return null
}

/** Context size of the agent currently running on the task, if any usage has been reported. */
export function currentUsageFor(
  state: DashboardState,
  taskId: string,
): { inputTokens: number; outputTokens: number; cachedTokens: number } | null {
  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  const events = taskEvents(state, taskId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event === undefined) continue
    // Stop at the current implementing run; earlier runs are another context.
    // Chat runs are not the implementing agent, so their usage is skipped like
    // currentAgentFor skips their starts.
    if (event.type === 'agent.started' && event.role !== 'chat') break
    if (event.type === 'agent.stream' && event.event.kind === 'usage' && event.role !== 'chat') {
      inputTokens += event.event.inputTokens
      outputTokens += event.event.outputTokens
      cachedTokens += event.event.cachedTokens ?? 0
    }
  }
  if (inputTokens === 0 && outputTokens === 0 && cachedTokens === 0) return null
  return { inputTokens, outputTokens, cachedTokens }
}
