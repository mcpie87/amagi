import { beforeEach, describe, expect, test } from 'bun:test'
import {
  answerQuestion,
  askQuestion,
  awaitAnswer,
  NODE_QUESTION_PREFIX,
  questionKind,
} from './questions.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import { WORKFLOW_HUMAN_QUESTION_PREFIX, WORKFLOW_PLAN_QUESTION_PREFIX } from './workflow-schema.ts'

let store: Store

beforeEach(() => {
  store = new Store(openDatabase(':memory:'))
  store.append('t1', { type: 'task.claimed', title: 'Task', tracker: 'beads' })
  store.append('t1', { type: 'task.state', from: 'claimed', to: 'implementing' })
})

const ask = (id: string, options: string[] = []) =>
  askQuestion(store, 't1', { id, text: 'Which?', options, gateRef: null })
const live = () => undefined

describe('questions', () => {
  test('asking parks an implementing task and answering resumes it', () => {
    expect(ask('q1')).toBe(true)
    expect(store.task('t1')?.state).toBe('awaiting_answer')
    const question = store.question('q1')
    if (question === null) throw new Error('question missing')
    expect(answerQuestion(store, question, 'yes', 'web', false)).toBeNull()
    expect(store.task('t1')?.state).toBe('implementing')
  })

  test('a plan approval answer leaves the task parked for the runner', () => {
    const id = `${WORKFLOW_PLAN_QUESTION_PREFIX}1`
    ask(id, ['Approve', 'Reject'])
    const question = store.question(id)
    if (question === null) throw new Error('question missing')
    expect(answerQuestion(store, question, 'Maybe', 'web', true)?.status).toBe(400)
    expect(answerQuestion(store, question, 'Approve', 'web', false)?.status).toBe(401)
    expect(answerQuestion(store, question, 'Approve', 'web', true)).toBeNull()
    expect(store.task('t1')?.state).toBe('awaiting_answer')
  })

  test('a timed-out wait closes the question but agent and Human step questions accept late answers', async () => {
    for (const id of [
      'agent-q',
      `${WORKFLOW_HUMAN_QUESTION_PREFIX}1`,
      `${NODE_QUESTION_PREFIX}1`,
    ]) {
      ask(id)
      expect(await awaitAnswer(store, id, { timeoutMs: 0, assertLive: live })).toBeNull()
      const question = store.question(id)
      if (question === null) throw new Error('question missing')
      expect(question.resolvedAt).not.toBeNull()
      const late = answerQuestion(store, question, 'late', 'web', true)
      expect(late === null).toBe(questionKind(id) !== 'node')
    }
  })

  test('a throwing liveness check stops the wait and closes the question', async () => {
    ask('q1')
    const stop = new Error('lease lost')
    const wait = awaitAnswer(store, 'q1', {
      timeoutMs: 60_000,
      assertLive: () => {
        throw stop
      },
    })
    await expect(wait).rejects.toBe(stop)
    expect(store.question('q1')?.resolvedAt).not.toBeNull()
  })

  test('the wait returns an answer recorded while it polls', async () => {
    ask('q1')
    const wait = awaitAnswer(store, 'q1', { timeoutMs: 60_000, assertLive: live, pollMs: 1 })
    store.append('t1', { type: 'question.answered', questionId: 'q1', answer: 'go', via: 'cli' })
    expect(await wait).toBe('go')
  })
})
