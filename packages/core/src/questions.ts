import { canTransition } from './events.ts'
import type { ProjectedQuestion } from './project.ts'
import type { Store } from './store/store.ts'
import { WORKFLOW_HUMAN_QUESTION_PREFIX, WORKFLOW_PLAN_QUESTION_PREFIX } from './workflow-schema.ts'

/**
 * agent: asked by a local agent over the task channel. human: a workflow Human
 * step. plan: a workflow plan approval. node: asked by an agent on an
 * execution node.
 */
export const NODE_QUESTION_PREFIX = 'node-question-'

export type QuestionKind = 'agent' | 'human' | 'plan' | 'node'

export function questionKind(id: string): QuestionKind {
  if (id.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX)) return 'plan'
  if (id.startsWith(WORKFLOW_HUMAN_QUESTION_PREFIX)) return 'human'
  if (id.startsWith(NODE_QUESTION_PREFIX)) return 'node'
  return 'agent'
}

/** Agent and Human step questions stay answerable after they time out; the others close. */
const acceptsLateAnswer = (kind: QuestionKind) => kind === 'agent' || kind === 'human'

/** Records the question and parks the task when it is implementing. Returns whether it parked. */
export function askQuestion(
  store: Store,
  taskId: string,
  question: { id: string; text: string; options: string[]; gateRef: string | null },
): boolean {
  store.append(taskId, {
    type: 'question.asked',
    questionId: question.id,
    question: question.text,
    options: question.options,
    gateRef: question.gateRef,
  })
  const state = store.task(taskId)?.state
  if (state === undefined || !canTransition(state, 'awaiting_answer')) return false
  store.append(taskId, { type: 'task.state', from: state, to: 'awaiting_answer' })
  return true
}

/**
 * Polls until the question is answered, closed or the timeout passes. `assertLive`
 * runs before every poll and stops the wait by throwing. A question still open
 * when the wait ends, including by a throw, is recorded as timed out.
 */
export async function awaitAnswer(
  store: Store,
  questionId: string,
  opts: { timeoutMs: number; assertLive(): void; signal?: AbortSignal; pollMs?: number },
): Promise<string | null> {
  const late = acceptsLateAnswer(questionKind(questionId))
  const deadline = performance.now() + opts.timeoutMs
  try {
    while (performance.now() < deadline) {
      opts.signal?.throwIfAborted()
      opts.assertLive()
      const question = store.question(questionId)
      if (question?.answer != null) return question.answer
      if (question === null || (question.resolvedAt !== null && !late)) return null
      await Bun.sleep(opts.pollMs ?? 100)
    }
    return null
  } finally {
    const question = store.question(questionId)
    if (question !== null && question.resolvedAt === null) {
      store.append(question.taskId, { type: 'question.timedout', questionId })
    }
  }
}

/**
 * Records an answer without validating it, for out-of-band answers such as a
 * resolved tracker gate. Resumes the task unless a plan approval holds it,
 * since the runner settles plan approvals itself.
 */
export function recordAnswer(
  store: Store,
  question: ProjectedQuestion,
  answer: string,
  via: 'web' | 'cli' | 'gate',
): void {
  const { taskId } = question
  store.append(taskId, { type: 'question.answered', questionId: question.id, answer, via })
  if (
    questionKind(question.id) !== 'plan' &&
    store.task(taskId)?.state === 'awaiting_answer' &&
    !store.openQuestions(taskId).some((open) => questionKind(open.id) === 'plan')
  ) {
    store.append(taskId, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })
  }
}

export type AnswerRejection = { status: 400 | 401 | 409; error: string }

/** Validates an answer against its question's kind, then records it. */
export function answerQuestion(
  store: Store,
  question: ProjectedQuestion,
  answer: string,
  via: 'web' | 'cli' | 'gate',
  operator: boolean,
): AnswerRejection | null {
  const kind = questionKind(question.id)
  if (kind !== 'agent' && !operator) return { status: 401, error: 'operator session required' }
  const pending =
    question.resolvedAt === null && store.task(question.taskId)?.state === 'awaiting_answer'
  if (!acceptsLateAnswer(kind) && !pending) {
    return {
      status: 409,
      error: `${kind === 'plan' ? 'plan approval' : 'Node question'} ${question.id} is no longer pending`,
    }
  }
  if (kind === 'node' && (answer.trim() === '' || answer.length > 8192))
    return { status: 400, error: 'Node answers must contain 1 to 8192 characters' }
  if (kind === 'plan' && !question.options.includes(answer))
    return { status: 400, error: 'select Approve or Reject' }
  if (question.answer !== null)
    return { status: 409, error: `question ${question.id} already answered` }
  recordAnswer(store, question, answer, via)
  return null
}
