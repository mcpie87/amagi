import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ProjectedQuestion, ProjectedTask } from '@amagi/core'
import { saveRegistry } from '@amagi/core'
import { claim, FakeIssueTracker, h, operatorApp, postJson, setupApp } from './app-test-fixture.ts'
import { stubRunner, testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('GET /api/seats', () => {
  const savedConfigHome = process.env.XDG_CONFIG_HOME
  let configHome: string

  beforeEach(() => {
    configHome = mkdtempSync(join(tmpdir(), 'amagi-seats-home-'))
    process.env.XDG_CONFIG_HOME = configHome
    h.ws = testWorkspaces(['repo-a', 'repo-b'])
    const repoB = h.ws.workspaces.get('repo-b')
    if (repoB === null) throw new Error('repo-b workspace missing')
    repoB.config.harness.implement.seat = 'free-seat'
    const status = (repo: string, taskId: string, waitingOnSeat: boolean) =>
      stubRunner({
        status: {
          name: repo,
          available: false,
          running: [taskId],
          tasks: {
            [taskId]: {
              title: taskId,
              seat: 'claude',
              waitingOnSeat,
              harness: 'claude',
              model: null,
              effort: null,
            },
          },
        },
      })
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runnerForRepo: (repo) =>
        repo === 'repo-a' ? status('repo-a', 'task-a', false) : status('repo-b', 'task-b', true),
    })
  })

  afterEach(() => {
    h.ws.cleanup()
    rmSync(configHome, { recursive: true, force: true })
    if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = savedConfigHome
  })

  const breakRepo = () => {
    const repos = h.ws.workspaces.list()
    const dir = dirname(repos[0]?.path ?? '')
    mkdirSync(join(dir, 'broken', '.amagi'), { recursive: true })
    writeFileSync(join(dir, 'broken', '.amagi', 'config.toml'), '[repo]\nbaseBranch = "custom"\n')
    saveRegistry(
      [
        ...repos,
        {
          key: 'broken',
          name: 'broken',
          path: join(dir, 'broken'),
          workers: true,
          watchers: true,
          gitIdentity: null,
        },
      ],
      join(dir, 'registry.json'),
    )
  }

  test('aggregates holders and waiters across repos and lists free configured seats', async () => {
    const res = await h.app.request('/api/seats')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      seats: [
        {
          seat: 'claude',
          state: 'held',
          holder: {
            repo: 'repo-a',
            taskId: 'task-a',
            attempt: 1,
            title: 'task-a',
            status: 'running',
            since: null,
          },
          waiters: [
            {
              repo: 'repo-b',
              taskId: 'task-b',
              title: 'task-b',
              status: 'running',
              since: null,
            },
          ],
        },
        { seat: 'free-seat', state: 'free', holder: null, waiters: [] },
      ],
    })
  })

  test("a holder carries its task's current attempt", async () => {
    const store = h.ws.store('repo-a')
    store.append('task-a', { type: 'task.claimed', title: 'task-a', tracker: 'beads' })
    store.append('task-a', { type: 'task.reset', reason: 'retry' })
    const { seats } = (await (await h.app.request('/api/seats')).json()) as {
      seats: { seat: string; holder: { attempt?: number } | null }[]
    }
    expect(seats.find(({ seat }) => seat === 'claude')?.holder?.attempt).toBe(2)
  })
  test('skips a repo whose config cannot load', async () => {
    breakRepo()
    const res = await h.app.request('/api/seats')
    expect(res.status).toBe(200)
    const occupancy = (await res.json()) as { seats: { seat: string; state: string }[] }
    expect(occupancy.seats).toContainEqual(
      expect.objectContaining({ seat: 'claude', state: 'held' }),
    )
    expect((await h.app.request('/api/usage-rates')).status).toBe(200)
  })

  test('seat status does not discover or queue ready tracker issues', async () => {
    const workspace = h.ws.workspaces.get('repo-b')
    if (workspace === null) throw new Error('repo-b workspace missing')
    let queries = 0
    workspace.tracker.ready = async () => {
      queries++
      return [
        {
          id: 'bd-ready',
          title: 'ready task',
          description: '',
          status: 'open',
          priority: null,
          type: null,
          url: null,
        },
      ]
    }
    const res = await h.app.request('/api/seats')
    expect(res.status).toBe(200)
    expect(queries).toBe(0)
    expect(await res.text()).not.toContain('bd-ready')
  })
})
describe('GET /api/repos/:repo/tasks/:id', () => {
  beforeEach(() => {
    setupApp()
  })

  test('returns the task with its open questions', async () => {
    claim('bd-1')
    h.store.append('bd-1', {
      type: 'question.asked',
      questionId: 'q1',
      question: 'which registry?',
      options: ['npm', 'nexus'],
      gateRef: null,
    })
    const res = await h.app.request('/api/repos/repo1/tasks/bd-1')
    const body = (await res.json()) as {
      task: ProjectedTask
      questions: ProjectedQuestion[]
    }
    expect(body.task.id).toBe('bd-1')
    expect(body).not.toHaveProperty('token')
    expect(body.questions).toHaveLength(1)
    expect(body.questions[0]?.options).toEqual(['npm', 'nexus'])
  })

  test('404s on an unknown id', async () => {
    const res = await h.app.request('/api/repos/repo1/tasks/nope')
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: string }).error).toContain('nope')
  })
})
describe('task attachment routes', () => {
  const savedState = process.env.XDG_STATE_HOME
  let state: string

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'amagi-attach-state-'))
    process.env.XDG_STATE_HOME = state
    h.ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeIssueTracker() })
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  afterEach(() => {
    if (savedState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = savedState
    rmSync(state, { recursive: true, force: true })
  })

  const base = '/api/repos/repo1/tasks/bd-1/attachments'
  const upload = (name: string, content: string) => {
    const form = new FormData()
    form.append('file', new File([content], name))
    return h.app.request(base, { method: 'POST', body: form })
  }

  test('uploads, lists, downloads as an attachment, and deletes', async () => {
    const posted = await upload('notes.html', '<script>alert(1)</script>')
    expect(posted.status).toBe(200)
    expect(((await posted.json()) as { attachments: { name: string }[] }).attachments).toEqual([
      expect.objectContaining({ name: 'notes.html', directory: false }),
    ])

    const listed = (await (await h.app.request(base)).json()) as {
      attachments: { name: string }[]
      declared: string[]
    }
    expect(listed.attachments.map((a) => a.name)).toEqual(['notes.html'])
    expect(listed.declared).toEqual([])

    const download = await h.app.request(`${base}/notes.html`)
    expect(download.status).toBe(200)
    expect(download.headers.get('Content-Disposition')).toStartWith('attachment')
    expect(download.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(await download.text()).toBe('<script>alert(1)</script>')

    const deleted = await h.app.request(`${base}/notes.html`, { method: 'DELETE' })
    expect(deleted.status).toBe(200)
    expect(((await deleted.json()) as { attachments: unknown[] }).attachments).toEqual([])
    expect((await h.app.request(`${base}/notes.html`)).status).toBe(404)
    expect((await h.app.request(`${base}/notes.html`, { method: 'DELETE' })).status).toBe(404)
  })

  test('rejects names that escape the h.store', async () => {
    expect((await upload('../x', 'escape')).status).toBe(400)
    expect((await h.app.request(`${base}/..%2Fx`)).status).toBe(400)
    expect((await h.app.request(`${base}/..%2Fx`, { method: 'DELETE' })).status).toBe(400)
    expect((await h.app.request(`${base}/..`)).status).not.toBe(200)
    const listed = (await (await h.app.request(base)).json()) as { attachments: unknown[] }
    expect(listed.attachments).toEqual([])
  })
})
describe('GET /api/repos/:repo/events', () => {
  beforeEach(() => {
    setupApp()
  })

  test('replays from a sequence number without repeating it', async () => {
    const first = claim('bd-1')
    h.store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await h.app.request(`/api/repos/repo1/events?sinceSeq=${first.seq}`)
    const body = (await res.json()) as { seq: number; type: string }[]
    expect(body).toHaveLength(1)
    expect(body[0]?.type).toBe('task.state')
  })

  test('pages compact history without dropping a later event or rescanning skipped log lines', async () => {
    const first = claim('bd-1')
    h.store.append('bd-1', { type: 'checks.output', text: 'skipped between pages' })
    const second = claim('bd-2')
    const last = h.store.append('bd-2', { type: 'checks.output', text: 'skipped at the tail' })
    const base = '/api/repos/repo1/events?compact=1'

    const firstPage = await h.app.request(`${base}&limit=1`)
    expect(await firstPage.json()).toEqual([first])
    expect(firstPage.headers.get('x-amagi-next-seq')).toBe(String(first.seq))

    const nextPage = await h.app.request(`${base}&limit=2&sinceSeq=${first.seq}`)
    expect(await nextPage.json()).toEqual([second])
    expect(nextPage.headers.get('x-amagi-next-seq')).toBe(String(last.seq))
  })

  test('scopes to one task', async () => {
    claim('bd-1')
    claim('bd-2')
    const res = await h.app.request('/api/repos/repo1/events?taskId=bd-2')
    const body = (await res.json()) as { taskId: string | null }[]
    expect(body.every((e) => e.taskId === 'bd-2')).toBe(true)
  })
})
describe('GET /api/repos/:repo/questions', () => {
  beforeEach(() => {
    setupApp()
  })

  test('lists only unresolved questions', async () => {
    claim('bd-1')
    for (const id of ['q1', 'q2']) {
      h.store.append('bd-1', {
        type: 'question.asked',
        questionId: id,
        question: id,
        options: [],
        gateRef: null,
      })
    }
    h.store.append('bd-1', {
      type: 'question.answered',
      questionId: 'q1',
      answer: 'yes',
      via: 'web',
    })
    const res = await h.app.request('/api/repos/repo1/questions')
    const body = (await res.json()) as ProjectedQuestion[]
    expect(body.map((q) => q.id)).toEqual(['q2'])
  })
})
describe('GET /api/repos', () => {
  test('lists registered repositories while readiness checks are pending', async () => {
    h.ws = testWorkspaces(['repo1', 'repo2'])
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const diagnose = h.ws.workspaces.diagnose.bind(h.ws.workspaces)
    h.ws.workspaces.diagnose = async (entry) => {
      started.resolve()
      await resume.promise
      return diagnose(entry)
    }

    const readiness = h.app.request('/api/repos/readiness')
    try {
      await started.promise
      const res = await h.app.request('/api/repos')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(
        h.ws.workspaces.list().map(({ key, name, path, workers, watchers }) => ({
          key,
          name,
          path,
          workers,
          watchers,
        })),
      )
    } finally {
      resume.resolve()
    }

    const res = await readiness
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(Object.keys(body)).toEqual(['repo1', 'repo2'])
    expect(body.repo1).toMatchObject({
      path: h.ws.workspaces.list()[0]?.path,
      ready: [{ name: 'git root', ok: false }],
    })
  })
})
describe('POST /api/repos (onboarding)', () => {
  test('registers a new repo without a restart and reports readiness', async () => {
    h.ws = testWorkspaces([])
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    const res = await postJson('/api/repos', { path: process.cwd() })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      key: string
      name: string
      ready: unknown[]
      workers: boolean
      watchers: boolean
    }
    expect(body.workers).toBe(false)
    expect(body.watchers).toBe(false)
    expect(body.key).toBeTruthy()
    expect(Array.isArray(body.ready)).toBe(true)
    expect(h.ws.workspaces.list().some((e) => e.key === body.key)).toBe(true)
  })

  test('rejects a path that is not a git repository', async () => {
    h.ws = testWorkspaces([])
    h.app = operatorApp({ workspaces: h.ws.workspaces })
    const res = await postJson('/api/repos', { path: '/nonexistent-path-xyz' })
    expect(res.status).toBe(400)
  })
})
