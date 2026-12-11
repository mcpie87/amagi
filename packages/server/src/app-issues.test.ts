import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { BeadsIssue, ProjectedTask } from '@amagi/core'
import { BeadsTracker } from '@amagi/core'
import { HUMAN_ONLY_LABEL } from '@amagi/core/drivers/tracker/beads'
import { FakeIssueTracker, h, issueApp, operatorApp } from './app-test-fixture.ts'
import { FakeTracker, testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('identical issue ids across repos do not collide', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1', 'repo2'])
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('each repo sees only its own task under the same id', async () => {
    const one = h.ws.store('repo1')
    const two = h.ws.store('repo2')
    one.append('42', { type: 'task.claimed', title: 'repo one issue', tracker: 'beads' })
    two.append('42', { type: 'task.claimed', title: 'repo two issue', tracker: 'beads' })

    const body = (await (await h.app.request('/api/repos/repo1/tasks/42')).json()) as {
      task: ProjectedTask
    }
    expect(body.task.title).toBe('repo one issue')
    expect(one.token('42')).not.toBe(two.token('42'))

    const list1 = (await (await h.app.request('/api/repos/repo1/tasks')).json()) as ProjectedTask[]
    expect(list1).toHaveLength(1)
    const list2 = (await (await h.app.request('/api/repos/repo2/tasks')).json()) as ProjectedTask[]
    expect(list2).toHaveLength(1)
  })

  test('an event stream is scoped to one repo', async () => {
    const one = h.ws.store('repo1')
    one.append('1', { type: 'task.claimed', title: 'a', tracker: 'beads' })
    h.ws.store('repo2').append('1', { type: 'task.claimed', title: 'b', tracker: 'beads' })
    const body = (await (await h.app.request('/api/repos/repo1/events')).json()) as {
      taskId: string | null
    }[]
    expect(body.every((e) => e.taskId === '1')).toBe(true)
    expect(body).toHaveLength(1)
  })
})
describe('GET /api/repos/:repo/issues', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeTracker() })
    h.store = h.ws.store('repo1')
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('reports when issue browsing is unavailable (non-beads tracker)', async () => {
    const res = await h.app.request('/api/repos/repo1/issues')
    expect(res.status).toBe(501)
  })
})
test('GET /api/repos/:repo/issues?label= lists only open issues carrying the label', async () => {
  const tracker = new FakeIssueTracker()
  tracker.seed({ id: 'bd-human', labels: [HUMAN_ONLY_LABEL] })
  tracker.seed({ id: 'bd-done', labels: [HUMAN_ONLY_LABEL], status: 'closed' })
  tracker.seed({ id: 'bd-agent' })
  h.app = issueApp(tracker)

  const res = await h.app.request(`/api/repos/repo1/issues?label=${HUMAN_ONLY_LABEL}`)

  expect(res.status).toBe(200)
  expect(((await res.json()) as BeadsIssue[]).map((i) => i.id)).toEqual(['bd-human'])
})
test('tracker lists distinguish a missing Beads database from an empty list', async () => {
  h.app = issueApp(
    new BeadsTracker({
      cwd: '.',
      exec: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: "Error: no beads database found\nHint: run 'bd where'\n",
      }),
    }),
  )

  for (const path of ['issues', `issues?label=${HUMAN_ONLY_LABEL}`, 'ready-queue']) {
    const response = await h.app.request(`/api/repos/repo1/${path}`)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'No Beads database found',
      code: 'beads_database_missing',
    })
  }
})

test('GET /api/repos/:repo/beads measures bd before anything else has', async () => {
  h.app = issueApp(new FakeIssueTracker())

  const res = await h.app.request('/api/repos/repo1/beads')

  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ cached: false, samples: 1, lastGc: null })
})
