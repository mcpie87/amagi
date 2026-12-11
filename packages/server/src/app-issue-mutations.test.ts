import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  BeadsBlocker,
  BeadsIssue,
  EpicCloseEligible,
  EpicCloseResult,
  TrackerTask,
} from '@amagi/core'
import { PROPOSED_LABEL } from '@amagi/core/drivers/tracker/beads'
import { TaskWorkflow } from '@amagi/core/workflow'
import { WORKFLOW_ROLE_NODES } from '@amagi/core/workflow-schema'
import {
  FakeEpicTracker,
  FakeIssueTracker,
  h,
  issueApp,
  operatorApp,
  postJson,
  reqJson,
  stubRunner,
} from './app-test-fixture.ts'
import { FakeTracker, testWorkspaces } from './test-util.ts'
import { createWorkflowAutomation } from './workflow-automation.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('issue mutations', () => {
  test('PATCH /api/repos/:repo/issues/:id accepts a proposal into the ready queue', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-proposal', labels: [PROPOSED_LABEL], priority: 3 })
    h.app = issueApp(tracker)

    const res = await reqJson('PATCH', '/api/repos/repo1/issues/bd-proposal', {
      labels: [],
      priority: 2,
    })

    expect(res.status).toBe(200)
    expect((await tracker.getIssue('bd-proposal'))?.labels).not.toContain(PROPOSED_LABEL)
    expect((await tracker.getIssue('bd-proposal'))?.priority).toBe(2)
    expect((await tracker.ready()).map((issue) => issue.id)).toContain('bd-proposal')
  })

  test('POST /api/repos/:repo/issues/:id/close closes only the requested issue with its reason', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', type: 'epic' })
    tracker.seed({ id: 'bd-2', type: 'epic' })
    h.app = issueApp(tracker)

    const res = await postJson('/api/repos/repo1/issues/bd-1/close', { reason: 'completed' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'bd-1', status: 'closed', reason: 'completed' })
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'completed' }])
    expect((await tracker.getIssue('bd-1'))?.status).toBe('closed')
    expect((await tracker.getIssue('bd-2'))?.status).toBe('open')
  })

  test('POST /api/repos/:repo/issues/:id/close rejects a blank reason', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', type: 'epic' })
    h.app = issueApp(tracker)
    const res = await postJson('/api/repos/repo1/issues/bd-1/close', { reason: '   ' })
    expect(res.status).toBe(400)
    expect(tracker.closed).toHaveLength(0)
  })

  test('POST /api/repos/:repo/issues creates through the tracker and returns the issue', async () => {
    const tracker = new FakeIssueTracker()
    h.app = issueApp(tracker)
    const res = await postJson('/api/repos/repo1/issues', {
      title: 'Plan the board',
      description: 'Make it writable',
      acceptanceCriteria: 'It saves',
      priority: 1,
      labels: ['ui'],
      dependencies: [],
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as BeadsIssue
    expect(body.title).toBe('Plan the board')
    expect(body.priority).toBe(1)
    expect(body.labels).toEqual(['ui'])
    expect(tracker.created).toHaveLength(1)
    expect(tracker.created[0]).toMatchObject({ title: 'Plan the board' })
  })

  test('files an explicitly reviewed plan once and remembers its issue', async () => {
    const tracker = new FakeIssueTracker()
    h.app = issueApp(tracker)
    const id = crypto.randomUUID()
    const plan = { prompt: 'Draft a task', tracker: tracker.kind, draft: null }
    const chat = { id, title: 'Planning', harness: 'codex', model: '', effort: '', messages: [] }
    h.store.saveChatConversation({ ...chat, plan })
    const submit = () =>
      postJson('/api/repos/repo1/issues', { title: 'Edited title', planSessionId: id })

    expect((await submit()).status).toBe(409)
    expect(tracker.created).toHaveLength(0)
    h.store.saveChatConversation({
      ...chat,
      plan: { ...plan, draft: { title: 'Original title', description: 'Draft description' } },
    })
    const [first, second] = await Promise.all([submit(), submit()])
    const created = first.status === 201 ? first : second
    const duplicate = first.status === 201 ? second : first
    expect(duplicate.status).toBe(409)
    expect(created.status).toBe(201)
    expect(tracker.created).toMatchObject([{ title: 'Edited title', labels: [] }])

    const { id: issueId } = await created.json()
    const reopened = await h.app.request(`/api/repos/repo1/chat/${id}`)
    expect(await reopened.json()).toMatchObject({ plan: { issueId, draft: null } })
    expect((await submit()).status).toBe(409)
    expect(tracker.created).toHaveLength(1)
  })

  test('only files a queued issue for the workflow and label the operator selected', async () => {
    const tracker = new FakeIssueTracker()
    const root = mkdtempSync(join(tmpdir(), 'amagi-issue-filing-'))
    try {
      const workflowPath = join(root, 'workflows.json')
      const workflow = TaskWorkflow.parse({
        plan: 'Plan the change',
        planReview: 'Review the plan',
        implement: 'Implement the approved plan',
        review: 'Review the patch',
        maxReviewRounds: 1,
        pullRequest: 'Summarize the change',
        profileGroup: 'default',
        roles: Object.fromEntries(WORKFLOW_ROLE_NODES.map((node) => [node, 'Implementer'])),
      })
      const binding = { workflowId: crypto.randomUUID(), label: 'amagi:implement' }
      writeFileSync(
        workflowPath,
        JSON.stringify([{ id: binding.workflowId, name: 'Coding', workflow }]),
      )
      const started: string[] = []
      const automation = createWorkflowAutomation({
        path: join(root, 'triggers.json'),
        workflowPath,
        repositories: () => [
          {
            key: 'repo1',
            name: 'repo1',
            ready: async () =>
              (await tracker.ready()).map((task) => ({
                ...task,
                labels: task.labels ?? [],
                inputs: task.workflowInputs ?? {},
              })),
            async startTask(id) {
              started.push(id)
              return { ok: true, taskId: id }
            },
          },
        ],
      })
      automation.enable('repo1', binding)
      h.app = issueApp(tracker, automation)
      const submit = (body: object) =>
        postJson('/api/repos/repo1/issues', { title: 'Plan the board', labels: ['ui'], ...body })

      expect((await submit({ queue: null })).status).toBe(201)
      expect((await submit({ labels: [binding.label], queue: null })).status).toBe(409)
      expect((await submit({ queue: { ...binding, label: 'old-label' } })).status).toBe(409)
      const queued = await submit({ queue: binding })
      expect(queued.status).toBe(201)
      const issue = (await queued.json()) as BeadsIssue
      expect(tracker.created.map(({ labels }) => labels)).toEqual([['ui'], ['ui', binding.label]])
      await automation.tick()
      expect(started).toEqual([issue.id])

      const terminal = crypto.randomUUID()
      writeFileSync(
        workflowPath,
        JSON.stringify([
          {
            id: binding.workflowId,
            name: 'Print greeting',
            workflow: TaskWorkflow.parse({
              ...workflow,
              inputs: ['GREETING'],
              graph: {
                ...workflow.graph,
                routes: { start: terminal },
                steps: [
                  {
                    id: terminal,
                    title: 'Print',
                    kind: 'terminal',
                    prompt: 'Print greeting',
                    position: { x: 100, y: 100 },
                    command: 'printf "%s" "$GREETING"',
                  },
                ],
              },
            }),
          },
        ]),
      )
      expect((await submit({ queue: binding })).status).toBe(409)
      expect((await submit({ queue: { ...binding, inputs: { OLD_NAME: 'hello' } } })).status).toBe(
        409,
      )
      expect((await submit({ queue: { ...binding, inputs: { GREETING: '' } } })).status).toBe(409)
      const GREETING = ' hello $(echo not a command)\nnext line '
      const terminalIssue = await submit({ queue: { ...binding, inputs: { GREETING } } })
      expect(terminalIssue.status).toBe(201)
      expect(tracker.created).toHaveLength(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('POST /api/repos/:repo/issues surfaces an unsupported tracker explicitly', async () => {
    h.app = issueApp(new FakeTracker())
    const res = await postJson('/api/repos/repo1/issues', { title: 'x' })
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('does not support')
  })

  test('POST /api/repos/:repo/issues rejects an empty title', async () => {
    const tracker = new FakeIssueTracker()
    h.app = issueApp(tracker)
    const res = await postJson('/api/repos/repo1/issues', { title: '   ' })
    expect(res.status).toBe(400)
    expect(tracker.created).toHaveLength(0)
  })

  test('PATCH /api/repos/:repo/issues/:id updates fields and diffs dependencies', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({
      id: 'bd-1',
      title: 'Old',
      dependencies: [
        {
          id: 'bd-0',
          title: 'd0',
          description: '',
          status: 'open',
          priority: null,
          type: null,
          url: null,
          labels: [],
        },
      ],
    })
    h.app = issueApp(tracker)

    const res = await reqJson('PATCH', '/api/repos/repo1/issues/bd-1', {
      title: 'New',
      priority: 2,
      labels: ['y'],
      dependencies: ['bd-0', 'bd-9'],
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as BeadsIssue
    expect(body.title).toBe('New')
    expect(tracker.updated).toHaveLength(1)
    expect(tracker.updated[0]?.input).toMatchObject({
      title: 'New',
      dependencies: { add: ['bd-9'], remove: [] },
    })
  })

  test('PATCH /api/repos/:repo/issues/:id rejects dependency edits on a tracker without them', async () => {
    h.app = issueApp(new FakeTracker())
    const res = await reqJson('PATCH', '/api/repos/repo1/issues/bd-1', { dependencies: ['bd-9'] })
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('managing dependencies')
  })

  test('PATCH /api/repos/:repo/issues/:id surfaces an unsupported tracker explicitly', async () => {
    h.app = issueApp(new FakeTracker())
    const res = await reqJson('PATCH', '/api/repos/repo1/issues/bd-1', { title: 'x' })
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('does not support')
  })

  test('GET /api/repos/:repo/issues/:id returns the issue detail', async () => {
    const tracker = new FakeIssueTracker()
    const issue = tracker.seed({ id: 'bd-1', labels: ['x'] })
    tracker.seed({ id: 'bd-2', dependencies: [issue] })
    h.app = issueApp(tracker)
    const res = await h.app.request('/api/repos/repo1/issues/bd-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as BeadsIssue & { dependents: BeadsBlocker[] }
    expect(body.id).toBe('bd-1')
    expect(body.labels).toEqual(['x'])
    expect(body.dependents.map((d) => d.id)).toEqual(['bd-2'])
  })

  test('GET /api/repos/:repo/issues/:id 404s on an unknown issue', async () => {
    const tracker = new FakeIssueTracker()
    h.app = issueApp(tracker)
    const res = await h.app.request('/api/repos/repo1/issues/nope')
    expect(res.status).toBe(404)
  })
})
describe('GET /api/repos/:repo/ready-queue', () => {
  test('returns the tracker-ready queue in its given order', async () => {
    const tracker = new FakeIssueTracker()
    const a = tracker.seed({ id: 'bd-old', title: 'oldest' })
    const b = tracker.seed({ id: 'bd-new', title: 'newest' })
    h.app = issueApp(tracker)
    const res = await h.app.request('/api/repos/repo1/ready-queue')
    expect(res.status).toBe(200)
    expect((await res.json()) as TrackerTask[]).toEqual([a, b])
  })

  test("carries the runner's claim skip on each task it has one for", async () => {
    const tracker = new FakeIssueTracker()
    const a = tracker.seed({ id: 'bd-gated', title: 'gated' })
    const b = tracker.seed({ id: 'bd-open', title: 'open' })
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    const skip = { state: 'gated' as const, reason: 'Worker 1 does not take high difficulty tasks' }
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runnerForRepo: () => stubRunner({ claimSkip: (taskId) => (taskId === a.id ? skip : null) }),
    })
    const res = await h.app.request('/api/repos/repo1/ready-queue')
    expect(await res.json()).toEqual([{ ...a, claimSkip: skip }, b])
  })

  test('404s on an unknown repository', async () => {
    h.app = issueApp(new FakeIssueTracker())
    const res = await h.app.request('/api/repos/nope/ready-queue')
    expect(res.status).toBe(404)
  })
})
describe('epic close-eligible endpoints', () => {
  const post = (reason: string) => postJson('/api/repos/repo1/epics/close-eligible', { reason })

  test('GET reports when epic closure is unavailable (non-beads tracker)', async () => {
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeTracker() })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    const res = await h.app.request('/api/repos/repo1/epics/close-eligible')
    expect(res.status).toBe(501)
  })

  test('GET previews the eligible epics', async () => {
    const tracker = new FakeEpicTracker()
    tracker.seedEligible({ id: 'bd-1', title: 'M4', totalChildren: 7, closedChildren: 7 })
    tracker.seedEligible({ id: 'bd-2', title: 'M6', totalChildren: 5, closedChildren: 2 })
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    const res = await h.app.request('/api/repos/repo1/epics/close-eligible')
    expect(res.status).toBe(200)
    const body = (await res.json()) as EpicCloseEligible[]
    expect(body.map((e) => e.id)).toEqual(['bd-1', 'bd-2'])
    expect(body[0]).toMatchObject({ title: 'M4', totalChildren: 7, closedChildren: 7 })
  })

  test('POST closes with the reason and reports the closed epics', async () => {
    const tracker = new FakeEpicTracker()
    tracker.seedEligible({ id: 'bd-1' })
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    const res = await post('All children completed')
    expect(res.status).toBe(200)
    const body = (await res.json()) as EpicCloseResult
    expect(body).toEqual({ closed: ['bd-1'], reason: 'All children completed' })
    expect(tracker.closedReasons).toEqual([{ id: 'bd-1', reason: 'All children completed' }])
  })

  test('POST rejects a blank reason', async () => {
    const tracker = new FakeEpicTracker()
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    expect((await post('   ')).status).toBe(400)
    expect(tracker.closedReasons).toHaveLength(0)
  })

  test('POST is 501 on a tracker without epic closure', async () => {
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeTracker() })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    expect((await post('x')).status).toBe(501)
  })
})
