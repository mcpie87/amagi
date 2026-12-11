import { afterEach, expect, test } from 'bun:test'
import { openDatabase, type ProjectedQuestion, Store } from '@amagi/core'
import { createApp } from './app.ts'
import { startGatePoller } from './poller.ts'
import { FakeTracker, testWorkspaces } from './test-util.ts'

const claim = (store: Store) =>
  store.append('bd-1', { type: 'task.claimed', title: 'gate work', tracker: 'beads' })

const implementing = (store: Store) => {
  for (const to of ['worktree_ready', 'implementing'] as const) {
    store.append('bd-1', { type: 'task.state', from: null, to })
  }
}

const asked = (store: Store, questionId = 'q1', gateRef = 'gate-7') =>
  store.append('bd-1', {
    type: 'question.asked',
    questionId,
    question: 'which?',
    options: [],
    gateRef,
  })

const setup = (impl = true) => {
  const store = new Store(openDatabase(':memory:'))
  const tracker = new FakeTracker()
  claim(store)
  if (impl) implementing(store)
  return { store, tracker }
}
const start = (store: Store, tracker: FakeTracker) =>
  pollers.push(startGatePoller({ store, tracker, intervalMs: 10 }))

const pollers: ReturnType<typeof startGatePoller>[] = []

afterEach(() => {
  for (const poller of pollers.splice(0)) poller.stop()
})

test('a gate closed with bd alone resolves the question', async () => {
  const { store, tracker } = setup()
  asked(store)

  start(store, tracker)
  await Bun.sleep(40)
  expect(store.question('q1')?.resolvedAt).toBeNull()
  expect(store.openQuestions()).toHaveLength(1)
  tracker.setResolved('gate-7')
  await Bun.sleep(40)

  const question = store.question('q1')
  expect(question?.answer).toBe('')
  expect(question?.answeredVia).toBe('gate')
  expect(store.task('bd-1')?.state).toBe('implementing')
  expect(store.openQuestions()).toHaveLength(0)
})

test('a gate resolved after the question timed out still unblocks the parked runner', async () => {
  const { store, tracker } = setup()
  asked(store)
  store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })
  store.append('bd-1', { type: 'question.timedout', questionId: 'q1' })
  expect(store.unansweredQuestions()).toHaveLength(1)

  start(store, tracker)
  await Bun.sleep(40)
  tracker.setResolved('gate-7')
  await Bun.sleep(40)

  expect(store.question('q1')?.answer).toBe('')
  expect(store.question('q1')?.answeredVia).toBe('gate')
  expect(store.task('bd-1')?.state).toBe('implementing')
  expect(store.unansweredQuestions()).toHaveLength(0)
})

test('a gate from before a reset does not unpark the new attempt', async () => {
  const store = new Store(openDatabase(':memory:'))
  const tracker = new FakeTracker()
  claim(store)
  asked(store, 'q-old', 'gate-old')
  // A reset in the same millisecond as the ask would count it as asked since.
  store.db.query("update questions set asked_at = asked_at - 1000 where id = 'q-old'").run()
  store.append('bd-1', { type: 'task.reset', reason: 'retry' })
  implementing(store)
  asked(store, 'q-new', 'gate-new')
  store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })

  start(store, tracker)
  tracker.setResolved('gate-old')
  await Bun.sleep(40)

  expect(store.question('q-old')?.answer).toBeNull()
  expect(store.task('bd-1')?.state).toBe('awaiting_answer')
  expect(store.unansweredQuestions().map((q) => q.id)).toEqual(['q-new'])
})

test('await unblocks within one poll interval after the gate resolves', async () => {
  const tracker = new FakeTracker()
  const ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
  const store = ws.store('repo1')
  claim(store)
  implementing(store)
  asked(store)

  const app = createApp({ workspaces: ws.workspaces })
  start(store, tracker)

  const token = store.token('bd-1')
  const pending = app.request('/api/repos/repo1/tasks/bd-1/questions/q1/await', {
    headers: { 'X-Amagi-Token': token },
  })
  await Bun.sleep(20)
  tracker.setResolved('gate-7')

  const res = await pending
  expect(res.status).toBe(200)
  const body = (await res.json()) as { question: ProjectedQuestion }
  expect(body.question.answer).toBe('')
  expect(body.question.answeredVia).toBe('gate')
  ws.cleanup()
})

test('a web answer landing while the gate is polled is not overwritten', async () => {
  const { store, tracker } = setup()
  asked(store)
  tracker.gateResolved = async () => {
    store.append('bd-1', {
      type: 'question.answered',
      questionId: 'q1',
      answer: 'the second',
      via: 'web',
    })
    return true
  }

  start(store, tracker)
  await Bun.sleep(40)

  expect(store.question('q1')?.answer).toBe('the second')
})
