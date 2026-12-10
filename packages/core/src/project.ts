import {
  type CheckResult,
  canTransition,
  type ExecutionNode,
  type Finding,
  type MergeStatus,
  type ReviewStopReason,
  type StoredEvent,
  type TaskState,
} from './events.ts'

export class InvalidTransitionError extends Error {
  constructor(
    readonly taskId: string,
    readonly from: TaskState,
    readonly to: TaskState,
  ) {
    super(`task ${taskId}: illegal transition ${from} -> ${to}`)
    this.name = 'InvalidTransitionError'
  }
}

/**
 * One task as the shared projection sees it, whatever the source: the server
 * mirrors this into SQL (store.apply diffs it) and the clients fold events
 * into it directly (view.reduceState). Both are the same shape so a rebuild
 * reproduces what the clients render.
 */
export type ProjectedTask = {
  id: string
  title: string
  tracker: string
  state: TaskState
  branch: string | null
  worktree: string | null
  sessionId: string | null
  /** Set while the attempt runs on an enrolled execution node; cleared by reset, reclaim or a local claim. */
  executionNode?: ExecutionNode | undefined
  prUrl: string | null
  prNumber: number | null
  /** Merge status of the task's open PR, set by the pr poller while the PR is open. */
  prMergeStatus: MergeStatus | null
  statusReason: string | null
  lastError: string | null
  retryCount: number
  /** Epoch ms when the current deferred automatic retry fires; null when none is scheduled. */
  retryAt: number | null
  lastCommit: { sha: string; subject: string } | null
  /** Clips from the latest demo recording; `url` is null while a clip is only on disk. */
  demo: { name: string; url: string | null }[]
  checks: CheckResult[] | null
  checksOk: boolean | null
  /** Most recent review round, or zero before review begins in this attempt. */
  reviewRound: number
  /** Findings from the most recently completed review round. */
  reviewFindings: Finding[] | null
  /** Why the review loop stopped, if it has stopped. */
  reviewStopReason: ReviewStopReason | null
  /** Blocking findings still open when the review loop stopped. */
  reviewUnresolved: number
  /** Why this attempt went to commit without review, if it did. */
  reviewSkipped: string | null
  /** 1-based; bumped by each operator reset, which wipes the run fields. */
  attempt: number
  /** Start of the current attempt: the first claim, or the latest reset. */
  createdAt: number
  updatedAt: number
}

export type ProjectedQuestion = {
  id: string
  taskId: string
  question: string
  options: string[]
  gateRef: string | null
  answer: string | null
  answeredVia: string | null
  askedAt: number
  resolvedAt: number | null
}

export type Projection = {
  tasks: Record<string, ProjectedTask>
  questions: Record<string, ProjectedQuestion>
}

export const emptyProjection = (): Projection => ({ tasks: {}, questions: {} })

/**
 * The single state machine. Folds one event over a projection; the server and
 * every client run exactly this, so a projection rebuilt from the event log is
 * identical everywhere. The event log is the source of truth; `project` only
 * interprets it, never mutates it.
 */
export function project(state: Projection, event: StoredEvent): Projection {
  return fold(state, event, { owned: new Set() })
}

/**
 * `project` over many events, copying each map at most once for the whole
 * fold instead of once per event. `state` itself is never mutated.
 */
export function projectAll(state: Projection, events: Iterable<StoredEvent>): Projection {
  const scope: FoldScope = { owned: new Set() }
  let projection = state
  for (const event of events) projection = fold(projection, event, scope)
  return projection
}

type FoldScope = {
  /** Maps copied earlier in this fold, so they may be written in place. */
  owned: Set<object>
}

function fold(state: Projection, event: StoredEvent, scope: FoldScope): Projection {
  const own = <T extends object>(map: T): T => {
    if (scope.owned.has(map)) return map
    const copy = { ...map }
    scope.owned.add(copy)
    return copy
  }
  if (event.taskId === null) return state
  // Copy-on-write: the clients fold tens of thousands of events, most of which
  // touch neither map, so copying both on every event made replay quadratic.
  let tasks = state.tasks
  let questions = state.questions
  const writeTasks = () => {
    tasks = own(tasks)
    return tasks
  }
  const writeQuestions = () => {
    questions = own(questions)
    return questions
  }
  const current = tasks[event.taskId]

  switch (event.type) {
    case 'task.created':
    case 'task.claimed': {
      const tracker = event.type === 'task.created' ? 'amagi' : event.tracker
      // A local claim carries no node, which clears one a previous attempt left behind.
      const executionNode = event.executionNode
      writeTasks()[event.taskId] = current
        ? {
            ...current,
            title: event.title,
            tracker,
            state: 'claimed',
            executionNode,
            retryCount: 0,
            statusReason: null,
            updatedAt: event.ts,
          }
        : {
            id: event.taskId,
            title: event.title,
            tracker,
            state: 'claimed',
            ...(executionNode === undefined ? {} : { executionNode }),
            branch: null,
            worktree: null,
            sessionId: null,
            prUrl: null,
            prNumber: null,
            prMergeStatus: null,
            statusReason: null,
            lastError: null,
            retryCount: 0,
            retryAt: null,
            lastCommit: null,
            demo: [],
            checks: null,
            checksOk: null,
            reviewRound: 0,
            reviewFindings: null,
            reviewStopReason: null,
            reviewUnresolved: 0,
            reviewSkipped: null,
            attempt: 1,
            createdAt: event.ts,
            updatedAt: event.ts,
          }
      break
    }

    case 'task.reset':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          state: 'claimed',
          branch: null,
          worktree: null,
          sessionId: null,
          executionNode: undefined,
          prUrl: null,
          prNumber: null,
          prMergeStatus: null,
          statusReason: event.reason ?? null,
          lastError: null,
          retryCount: 0,
          retryAt: null,
          lastCommit: null,
          demo: [],
          checks: null,
          checksOk: null,
          reviewRound: 0,
          reviewFindings: null,
          reviewStopReason: null,
          reviewUnresolved: 0,
          reviewSkipped: null,
          attempt: current.attempt + 1,
          createdAt: event.ts,
          updatedAt: event.ts,
        }
        for (const q of Object.values(questions)) {
          if (q.taskId === event.taskId && q.resolvedAt === null) {
            writeQuestions()[q.id] = { ...q, resolvedAt: event.ts }
          }
        }
      }
      break

    case 'task.state':
      if (current) {
        // Issue-action workflows can publish an existing branch without a worktree or commit step.
        const publishedFromClaim =
          current.state === 'claimed' && event.to === 'pr_open' && current.prNumber !== null
        if (!publishedFromClaim && !canTransition(current.state, event.to)) {
          throw new InvalidTransitionError(event.taskId, current.state, event.to)
        }
        writeTasks()[event.taskId] = {
          ...current,
          state: event.to,
          statusReason: event.reason ?? null,
          updatedAt: event.ts,
        }
      }
      break

    case 'task.reclaimed':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          state: 'queued',
          executionNode: undefined,
          statusReason: event.reason ?? null,
          updatedAt: event.ts,
        }
      }
      break

    case 'review.started':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          reviewRound: event.round,
          reviewStopReason: null,
          updatedAt: event.ts,
        }
      }
      break

    case 'review.finished':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          reviewRound: event.round,
          reviewFindings: event.findings,
          updatedAt: event.ts,
        }
      }
      break

    case 'review.stopped':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          reviewStopReason: event.reason,
          reviewFindings: event.findings ?? current.reviewFindings,
          reviewUnresolved: event.unresolvedIds.length,
          updatedAt: event.ts,
        }
      }
      break

    case 'review.skipped':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          reviewSkipped: event.reason,
          updatedAt: event.ts,
        }
      }
      break

    case 'worktree.created':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          worktree: event.path,
          branch: event.branch,
          updatedAt: event.ts,
        }
      }
      break

    case 'worktree.removed':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          worktree: null,
          branch: null,
          updatedAt: event.ts,
        }
      }
      break

    case 'agent.exited':
      if (current && event.sessionId !== null && event.role !== 'review') {
        writeTasks()[event.taskId] = { ...current, sessionId: event.sessionId, updatedAt: event.ts }
      }
      break

    case 'commit.created':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          lastCommit: { sha: event.sha, subject: event.subject },
          updatedAt: event.ts,
        }
      }
      break

    case 'demo.recorded':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          demo: event.clips,
          updatedAt: event.ts,
        }
      }
      break

    case 'pr.created':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          prUrl: event.url,
          prNumber: event.number,
          updatedAt: event.ts,
        }
      }
      break

    case 'pr.closed':
      if (current) {
        if (!canTransition(current.state, 'needs_human')) {
          throw new InvalidTransitionError(event.taskId, current.state, 'needs_human')
        }
        writeTasks()[event.taskId] = {
          ...current,
          state: 'needs_human',
          prUrl: null,
          prNumber: null,
          prMergeStatus: null,
          statusReason: event.reason,
          updatedAt: event.ts,
        }
      }
      break

    case 'pr.status':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          prMergeStatus: event.mergeStatus,
          updatedAt: event.ts,
        }
      }
      break

    case 'checks.finished':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          checks: event.results,
          checksOk: event.ok,
          updatedAt: event.ts,
        }
      }
      break

    case 'retry.scheduled':
      if (current) {
        writeTasks()[event.taskId] = {
          ...current,
          retryCount: current.retryCount + 1,
          retryAt: event.ts + event.delayMs,
          updatedAt: event.ts,
        }
      }
      break

    case 'error':
      if (current) {
        writeTasks()[event.taskId] = { ...current, lastError: event.message, updatedAt: event.ts }
      }
      break

    case 'question.asked':
      writeQuestions()[event.questionId] = {
        id: event.questionId,
        taskId: event.taskId,
        question: event.question,
        options: event.options,
        gateRef: event.gateRef,
        answer: null,
        answeredVia: null,
        askedAt: event.ts,
        resolvedAt: null,
      }
      break

    case 'question.answered':
      {
        const q = questions[event.questionId]
        if (q) {
          writeQuestions()[event.questionId] = {
            ...q,
            answer: event.answer,
            answeredVia: event.via,
            resolvedAt: event.ts,
          }
        }
      }
      break

    case 'question.timedout':
      {
        const q = questions[event.questionId]
        if (q) writeQuestions()[event.questionId] = { ...q, resolvedAt: event.ts }
      }
      break

    default:
      break
  }

  return tasks === state.tasks && questions === state.questions
    ? state
    : { ...state, tasks, questions }
}
