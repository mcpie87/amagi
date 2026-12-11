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
  const taskId = event.taskId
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
  const current = tasks[taskId]
  const patch = (fields: Partial<ProjectedTask>) => {
    if (current) writeTasks()[taskId] = { ...current, ...fields, updatedAt: event.ts }
  }
  const freshRun = {
    branch: null,
    worktree: null,
    sessionId: null,
    prUrl: null,
    prNumber: null,
    prMergeStatus: null,
    lastError: null,
    retryAt: null,
    lastCommit: null,
    checks: null,
    checksOk: null,
    reviewRound: 0,
    reviewFindings: null,
    reviewStopReason: null,
    reviewUnresolved: 0,
    reviewSkipped: null,
  } satisfies Partial<ProjectedTask>

  switch (event.type) {
    case 'task.created':
    case 'task.claimed': {
      const tracker = event.type === 'task.created' ? 'amagi' : event.tracker
      // A local claim carries no node, which clears one a previous attempt left behind.
      const executionNode = event.executionNode
      if (current) {
        patch({
          title: event.title,
          tracker,
          state: 'claimed',
          executionNode,
          retryCount: 0,
          statusReason: null,
        })
      } else {
        writeTasks()[taskId] = {
          id: event.taskId,
          title: event.title,
          tracker,
          state: 'claimed',
          ...(executionNode === undefined ? {} : { executionNode }),
          ...freshRun,
          statusReason: null,
          retryCount: 0,
          attempt: 1,
          createdAt: event.ts,
          updatedAt: event.ts,
        }
      }
      break
    }
    case 'task.reset':
      if (current) {
        patch({
          ...freshRun,
          state: 'claimed',
          executionNode: undefined,
          statusReason: event.reason ?? null,
          retryCount: 0,
          attempt: current.attempt + 1,
          createdAt: event.ts,
        })
        for (const q of Object.values(questions)) {
          if (q.taskId === taskId && q.resolvedAt === null) {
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
        patch({ state: event.to, statusReason: event.reason ?? null })
      }
      break
    case 'task.reclaimed':
      patch({ state: 'queued', executionNode: undefined, statusReason: event.reason ?? null })
      break
    case 'review.started':
      patch({ reviewRound: event.round, reviewStopReason: null })
      break
    case 'review.finished':
      patch({ reviewRound: event.round, reviewFindings: event.findings })
      break
    case 'review.stopped':
      if (current) {
        patch({
          reviewStopReason: event.reason,
          reviewFindings: event.findings ?? current.reviewFindings,
          reviewUnresolved: event.unresolvedIds.length,
        })
      }
      break
    case 'review.skipped':
      patch({ reviewSkipped: event.reason })
      break
    case 'worktree.created':
      patch({ worktree: event.path, branch: event.branch })
      break
    case 'worktree.removed':
      patch({ worktree: null, branch: null })
      break
    case 'agent.exited':
      if (event.sessionId !== null && event.role !== 'review') patch({ sessionId: event.sessionId })
      break
    case 'commit.created':
      patch({ lastCommit: { sha: event.sha, subject: event.subject } })
      break
    case 'pr.created':
      patch({ prUrl: event.url, prNumber: event.number })
      break
    case 'pr.closed':
      if (current) {
        if (!canTransition(current.state, 'needs_human')) {
          throw new InvalidTransitionError(event.taskId, current.state, 'needs_human')
        }
        patch({
          state: 'needs_human',
          prUrl: null,
          prNumber: null,
          prMergeStatus: null,
          statusReason: event.reason,
        })
      }
      break
    case 'pr.status':
      patch({ prMergeStatus: event.mergeStatus })
      break
    case 'checks.finished':
      patch({ checks: event.results, checksOk: event.ok })
      break
    case 'retry.scheduled':
      if (current) patch({ retryCount: current.retryCount + 1, retryAt: event.ts + event.delayMs })
      break
    case 'error':
      patch({ lastError: event.message })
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
    case 'question.answered': {
      const q = questions[event.questionId]
      if (q) {
        writeQuestions()[event.questionId] = {
          ...q,
          answer: event.answer,
          answeredVia: event.via,
          resolvedAt: event.ts,
        }
      }
      break
    }
    case 'question.timedout': {
      const q = questions[event.questionId]
      if (q) writeQuestions()[event.questionId] = { ...q, resolvedAt: event.ts }
      break
    }
    default:
      break
  }

  return tasks === state.tasks && questions === state.questions
    ? state
    : { ...state, tasks, questions }
}
