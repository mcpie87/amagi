import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { ProjectedQuestion, ProjectedTask } from '@amagi/core'
import {
  WORKFLOW_HUMAN_QUESTION_PREFIX,
  WORKFLOW_PLAN_QUESTION_PREFIX,
} from '@amagi/core/workflow-schema'
import { claim, h, operatorApp, postJson, setupApp } from './app-test-fixture.ts'
import { FakeTracker } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('question channel', () => {
  let tracker: FakeTracker

  beforeEach(() => {
    tracker = new FakeTracker()
    setupApp(tracker)
  })

  const token = (id: string) => h.store.token(id)
  const implementing = (id: string) => {
    for (const to of ['worktree_ready', 'implementing'] as const) {
      h.store.append(id, { type: 'task.state', from: null, to })
    }
  }
  const ask = (id: string, question: string, options: string[] = []) =>
    postJson(`/api/repos/repo1/tasks/${id}/questions`, { question, options })
  const answer = (id: string, questionId: string, text: string, token?: string) =>
    h.app.request(`/api/repos/repo1/tasks/${id}/questions/${questionId}/answer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { 'X-Amagi-Token': token }),
      },
      body: JSON.stringify({ answer: text }),
    })
  const askedQ = async (id = 'bd-1') => {
    claim(id)
    implementing(id)
    const res = await ask(id, 'which registry?')
    return ((await res.json()) as { question: ProjectedQuestion }).question
  }
  const seedQuestion = (id: string, questionId: string, question: string, options: string[]) =>
    h.store.append(id, { type: 'question.asked', questionId, question, options, gateRef: null })
  const awaitQ = (id: string, questionId: string, t: string, deadlineMs?: number) =>
    h.app.request(
      `/api/repos/repo1/tasks/${id}/questions/${questionId}/await${deadlineMs ? `?deadlineMs=${deadlineMs}` : ''}`,
      { headers: { 'X-Amagi-Token': t } },
    )

  test('asking persists the question and parks the task', async () => {
    claim('bd-1')
    implementing('bd-1')
    const res = await ask('bd-1', 'which registry?', ['npm', 'nexus'])
    expect(res.status).toBe(201)
    const body = (await res.json()) as { task: ProjectedTask; question: ProjectedQuestion }
    expect(body.task.state).toBe('awaiting_answer')
    expect(body.question.question).toBe('which registry?')
    expect(h.store.task('bd-1')?.state).toBe('awaiting_answer')
  })

  test('asking an unknown task is a 404', async () => {
    const res = await ask('nope', 'which registry?')
    expect(res.status).toBe(404)
  })

  test('one task cannot see or answer another tasks question', async () => {
    claim('bd-1')
    claim('bd-2')
    implementing('bd-1')
    const asked = await ask('bd-1', 'which registry?')
    const q = ((await asked.json()) as { question: ProjectedQuestion }).question

    const spied = await awaitQ('bd-1', q.id, token('bd-2'))
    expect(spied.status).toBe(401)

    const stolen = await answer('bd-1', q.id, 'yes', token('bd-2'))
    expect(stolen.status).toBe(401)
    expect(h.store.question(q.id)?.answer).toBeNull()

    const own = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(own.status).toBe(200)
    expect(h.store.question(q.id)?.answer).toBe('npm')
  })

  test('a workflow plan can only be approved by an operator', async () => {
    claim('bd-1')
    implementing('bd-1')
    const questionId = `${WORKFLOW_PLAN_QUESTION_PREFIX}${crypto.randomUUID()}`
    seedQuestion('bd-1', questionId, 'Approve the reviewed plan?', ['Approve', 'Reject'])
    h.store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })

    expect((await answer('bd-1', questionId, 'Approve', token('bd-1'))).status).toBe(401)
    expect((await awaitQ('bd-1', questionId, token('bd-1'), 20)).status).toBe(401)
    expect((await answer('bd-1', questionId, 'approve')).status).toBe(400)
    expect(h.store.question(questionId)).toMatchObject({ answer: null, resolvedAt: null })
    expect((await answer('bd-1', questionId, 'Approve')).status).toBe(200)
    expect(h.store.question(questionId)?.answer).toBe('Approve')
    expect(h.store.task('bd-1')?.state).toBe('awaiting_answer')
  })

  test('a human workflow step can only be answered by an operator', async () => {
    claim('bd-1')
    const questionId = `${WORKFLOW_HUMAN_QUESTION_PREFIX}${crypto.randomUUID()}`
    seedQuestion('bd-1', questionId, 'Review the generated plan.', [])

    expect((await answer('bd-1', questionId, 'approved', token('bd-1'))).status).toBe(401)
    expect((await answer('bd-1', questionId, 'approved')).status).toBe(200)
  })

  test('an answer landing before the poll starts is not lost', async () => {
    const q = await askedQ()
    await answer('bd-1', q.id, 'npm', token('bd-1'))

    const res = await awaitQ('bd-1', q.id, token('bd-1'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { question: ProjectedQuestion }
    expect(body.question.answer).toBe('npm')
    expect(body.question.resolvedAt).not.toBeNull()
  })

  test('awaiting holds the request open until the answer arrives', async () => {
    const q = await askedQ()

    const pending = awaitQ('bd-1', q.id, token('bd-1'))
    const answered = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(answered.status).toBe(200)

    const res = await pending
    expect(res.status).toBe(200)
    const body = (await res.json()) as { question: ProjectedQuestion }
    expect(body.question.answer).toBe('npm')
    expect(h.store.task('bd-1')?.state).toBe('implementing')
  })

  test('awaiting times out and marks the question resolved', async () => {
    const q = await askedQ()
    const res = await awaitQ('bd-1', q.id, token('bd-1'), 20)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { question: ProjectedQuestion }
    expect(body.question.resolvedAt).not.toBeNull()
    expect(h.store.question(q.id)?.answer).toBeNull()
  })

  test('a question that timed out can still be answered later', async () => {
    const q = await askedQ()
    await awaitQ('bd-1', q.id, token('bd-1'), 20)
    expect(h.store.question(q.id)?.resolvedAt).not.toBeNull()

    const res = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(res.status).toBe(200)
    expect(h.store.question(q.id)?.answer).toBe('npm')
    expect(h.store.task('bd-1')?.state).toBe('implementing')

    const twice = await answer('bd-1', q.id, 'again', token('bd-1'))
    expect(twice.status).toBe(409)
  })

  test('asking fires the notifiers and records notify.sent', async () => {
    const delivered: string[] = []
    const failing = {
      kind: 'broken',
      notify: async () => {
        throw new Error('channel down')
      },
    }
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      notify: [
        {
          kind: 'spy',
          notify: async (title: string) => {
            delivered.push(title)
          },
        },
        failing,
      ],
    })
    claim('bd-1')
    implementing('bd-1')

    const res = await ask('bd-1', 'which registry?')
    expect(res.status).toBe(201)
    await Bun.sleep(10)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('bd-1')
    const sent = h.store.events().filter((e) => e.type === 'notify.sent')
    expect(sent).toHaveLength(2)
    expect(sent.map((e) => e.type === 'notify.sent' && e.channel).sort()).toEqual(['broken', 'spy'])
  })

  test('asking records desktop delivery failures when dashboard alerts are enabled', async () => {
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    workspace.config.notify.desktopFailureAlerts = true
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      notify: [
        {
          kind: 'libnotify',
          notify: async () => {
            throw new Error('notify-send unavailable')
          },
        },
      ],
    })
    claim('bd-1')
    implementing('bd-1')

    const res = await ask('bd-1', 'which registry?')
    expect(res.status).toBe(201)
    await Bun.sleep(10)
    expect(h.store.events().filter((event) => event.type === 'notify.failed')).toMatchObject([
      {
        type: 'notify.failed',
        channel: 'libnotify',
        detail: 'notify-send unavailable',
      },
    ])
  })

  test('asking opens a gate on the issue and records its ref', async () => {
    claim('bd-1')
    implementing('bd-1')
    const res = await ask('bd-1', 'which registry?', ['npm', 'nexus'])
    expect(res.status).toBe(201)
    const body = (await res.json()) as { question: ProjectedQuestion }

    expect(tracker.opened).toHaveLength(1)
    expect(tracker.opened[0]?.id).toBe(body.question.id)
    expect(tracker.opened[0]?.text).toBe('which registry?')
    expect(h.store.question(body.question.id)?.gateRef).toBe('gate-7')
  })

  test('asking outside implementing is a 409 that leaves no question or gate', async () => {
    claim('bd-1')
    for (const to of ['worktree_ready', 'implementing', 'checks', 'reviewing', 'fixing'] as const) {
      h.store.append('bd-1', { type: 'task.state', from: null, to })
    }
    claim('bd-2')
    h.store.append('bd-2', { type: 'task.state', from: null, to: 'cancelled' })

    for (const id of ['bd-1', 'bd-2']) {
      const res = await ask(id, 'which registry?')
      expect(res.status).toBe(409)
    }
    expect(tracker.opened).toEqual([])
    expect(h.store.events().filter((e) => e.type === 'question.asked')).toEqual([])
    expect(h.store.task('bd-1')?.state).toBe('fixing')
  })

  test('stopping a parked task resolves its gate', async () => {
    claim('bd-1')
    implementing('bd-1')
    await ask('bd-1', 'which registry?')
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST' })
    expect(res.status).toBe(200)
    await Bun.sleep(0)
    expect(tracker.resolved).toEqual(['gate-7'])
  })

  test('answering resolves the gate', async () => {
    const q = await askedQ()

    const res = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(res.status).toBe(200)
    expect(tracker.resolved).toEqual(['gate-7'])
  })
})
