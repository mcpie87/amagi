import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  AgentEvent,
  AgentOutcome,
  AgentProcess,
  AgentStartOptions,
  BeadsBlocker,
  BeadsIssue,
  CreatePrOptions,
  CreateTrackerTask,
  EpicCloseEligible,
  EpicCloseResult,
  FleetWorkerStatus,
  GateRef,
  Harness,
  PrComment,
  PrDriver,
  PrInfo,
  ProjectedQuestion,
  ProjectedTask,
  PrState,
  PullRequest,
  Question,
  RunOptions,
  RunServiceApi,
  Store,
  Tracker,
  TrackerCapabilities,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from '@amagi/core'
import {
  AsyncQueue,
  BeadsTracker,
  HARDCODED_EFFORTS,
  HARDCODED_MODELS,
  HarnessKind,
  killTree,
  loadConfig,
  loadGlobalConfig,
  prForgeRouter,
  RunService,
  repoConfigPath,
  saveRegistry,
  WorkerConfig,
  writeGlobalConfig,
} from '@amagi/core'
import { HUMAN_ONLY_LABEL, PROPOSED_LABEL } from '@amagi/core/drivers/tracker/beads'
import { execOk, exec as runCommand } from '@amagi/core/exec'
import {
  TaskWorkflow,
  WORKFLOW_HUMAN_QUESTION_PREFIX,
  WORKFLOW_PLAN_QUESTION_PREFIX,
} from '@amagi/core/workflow'
import { WorktreePool } from '@amagi/core/worktree-pool'
import { hc } from 'hono/client'
import { type AppType, createApp, type ServerDeps } from './app.ts'
import { type TestWorkspaces, testWorkspaces } from './test-util.ts'
import { createWorkflowAutomation, runWorkflowCommand } from './workflow-automation.ts'

let ws: TestWorkspaces
let store: Store
let app: AppType

const claim = (id: string, title = `work on ${id}`) =>
  store.append(id, { type: 'task.claimed', title, tracker: 'beads' })

const OPERATOR_SECRET = 'operator-secret-for-tests'

/**
 * Builds the app with a known operator secret. A request that names no agent
 * token carries the secret, as the dashboard, TUI and CLI do; a request that
 * names one reaches the token check unaided, as an agent's does.
 */
function operatorApp(deps: ServerDeps): AppType {
  const raw = createApp({ ...deps, secret: OPERATOR_SECRET })
  const request = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (!headers.has('X-Amagi-Token')) headers.set('X-Amagi-Secret', OPERATOR_SECRET)
    return raw.request(input, { ...init, headers })
  }) as AppType['request']
  return Object.assign(Object.create(raw), { request }) as AppType
}

class FakeGateTracker implements Tracker {
  readonly kind = 'fake'
  readonly leaseTtlMs = 300_000
  readonly capabilities: TrackerCapabilities = { create: false, edit: false, dependencies: false }
  readonly opened: Question[] = []
  readonly resolved: string[] = []
  readonly released: string[] = []
  readonly closed: { id: string; reason: string | undefined }[] = []
  readonly statuses: { id: string; status: TrackerStatus }[] = []
  releaseError: Error | null = null
  issue: TrackerTask | null = null

  async ready(): Promise<TrackerTask[]> {
    return []
  }
  async claim(): Promise<TrackerTask | null> {
    return null
  }
  async get(): Promise<TrackerTask | null> {
    return this.issue
  }
  async createTask(_input: CreateTrackerTask): Promise<TrackerTask> {
    throw new Error('unsupported')
  }
  async updateTask(_id: string, _input: UpdateTrackerTask): Promise<TrackerTask> {
    throw new Error('unsupported')
  }
  async heartbeat(): Promise<boolean> {
    return true
  }
  async comment(): Promise<void> {}
  async setStatus(id: string, status: TrackerStatus): Promise<void> {
    this.statuses.push({ id, status })
  }
  async release(id: string): Promise<void> {
    this.released.push(id)
    if (this.releaseError !== null) throw this.releaseError
  }
  async close(id: string, reason?: string): Promise<void> {
    this.closed.push({ id, reason })
  }
  async openGate(_id: string, question: Question): Promise<GateRef> {
    this.opened.push(question)
    return { id: 'gate-7', advisory: false }
  }
  async gateResolved(): Promise<boolean> {
    return false
  }
  async resolveGate(ref: GateRef): Promise<void> {
    this.resolved.push(ref.id)
  }
}

afterEach(() => {
  ws.cleanup()
})

describe('GET /api/repos/:repo/git', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('workspace missing')
    mkdirSync(workspace.root, { recursive: true })
    const git = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: workspace.root })
      if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    }
    git(['init', '-q'])
    git(['config', 'user.name', 'Test'])
    git(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(workspace.root, 'note.txt'), 'first version\n')
    git(['add', 'note.txt'])
    git(['commit', '-q', '-m', 'first change', '-m', 'First body'])
    writeFileSync(join(workspace.root, 'note.txt'), 'second version\n')
    git(['commit', '-qam', 'second change'])
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('lists repo commits and returns commit details with a first-parent file diff', async () => {
    const log = await app.request('/api/repos/repo1/git/log')
    expect(log.status).toBe(200)
    const { commits } = (await log.json()) as {
      commits: { hash: string; title: string; timestamp: number }[]
    }
    expect(commits.map((commit) => commit.title)).toEqual(['second change', 'first change'])

    const detail = await app.request(`/api/repos/repo1/git/commits/${commits[0]?.hash}`)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      hash: commits[0]?.hash,
      title: 'second change',
      message: '',
      patch: expect.stringContaining('+second version'),
    })

    const root = await app.request(`/api/repos/repo1/git/commits/${commits[1]?.hash}`)
    expect(root.status).toBe(200)
    expect(await root.json()).toMatchObject({
      hash: commits[1]?.hash,
      title: 'first change',
      message: 'First body',
      patch: expect.stringContaining('note.txt'),
    })
  })

  test('rejects malformed commit references', async () => {
    const response = await app.request('/api/repos/repo1/git/commits/not-a-hash')
    expect(response.status).toBe(400)
  })
})

describe('GET /api/repos/:repo/tasks', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('returns the store projection newest first', async () => {
    claim('bd-1')
    claim('bd-2')
    const res = await app.request('/api/repos/repo1/tasks')
    expect(res.status).toBe(200)
    const body = (await res.json()) as ProjectedTask[]
    expect(body.map((t) => t.id)).toEqual(['bd-2', 'bd-1'])
    expect(body[0]?.state).toBe('claimed')
  })

  test('filters by repeated and comma separated state', async () => {
    claim('bd-1')
    claim('bd-2')
    store.append('bd-2', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })

    const repeated = await app.request('/api/repos/repo1/tasks?state=claimed&state=worktree_ready')
    expect(((await repeated.json()) as ProjectedTask[]).map((t) => t.id).sort()).toEqual([
      'bd-1',
      'bd-2',
    ])

    const csv = await app.request('/api/repos/repo1/tasks?state=worktree_ready')
    expect(((await csv.json()) as ProjectedTask[]).map((t) => t.id)).toEqual(['bd-2'])
  })

  test('rejects an unknown state with a 400 and a readable error', async () => {
    const res = await app.request('/api/repos/repo1/tasks?state=nonsense')
    expect(res.status).toBe(400)
    expect((await res.json()) as { error: string }).toHaveProperty('error')
  })

  test('rejects a limit outside the allowed range', async () => {
    expect((await app.request('/api/repos/repo1/tasks?limit=0')).status).toBe(400)
    expect((await app.request('/api/repos/repo1/tasks?limit=abc')).status).toBe(400)
  })

  test('404s for an unknown repo', async () => {
    expect((await app.request('/api/repos/nope/tasks')).status).toBe(404)
  })

  test('queueing conflict resolution updates the task state', async () => {
    claim('bd-1')
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      store.append('bd-1', { type: 'task.state', from: null, to })
    }
    store.append('bd-1', {
      type: 'pr.created',
      url: 'https://example.com/demo/pull/7',
      number: 7,
    })
    store.append('bd-1', { type: 'pr.status', mergeStatus: 'conflicted' })
    store.append('bd-1', { type: 'task.state', from: 'pr_open', to: 'pr_merge_conflict' })
    app = operatorApp({ workspaces: ws.workspaces, queueConflictResolution: () => 'queued' })

    const response = await app.request('/api/repos/repo1/tasks/bd-1/resolve-conflicts', {
      method: 'POST',
    })

    expect(response.status).toBe(200)
    expect(store.task('bd-1')?.state).toBe('pr_conflict_fixing')
  })

  test('queueing conflict resolution on a forge without a token is refused', async () => {
    const savedState = process.env.XDG_STATE_HOME
    const savedTokens = {
      GITLAB_TOKEN: process.env.GITLAB_TOKEN,
      GITLAB_ACCESS_TOKEN: process.env.GITLAB_ACCESS_TOKEN,
    }
    process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), 'amagi-state-'))
    delete process.env.GITLAB_TOKEN
    delete process.env.GITLAB_ACCESS_TOKEN
    try {
      claim('bd-1')
      for (const to of [
        'worktree_ready',
        'implementing',
        'checks',
        'committed',
        'pr_open',
      ] as const) {
        store.append('bd-1', { type: 'task.state', from: null, to })
      }
      store.append('bd-1', {
        type: 'pr.created',
        url: 'https://gitlab.com/owner/repo/-/merge_requests/7',
        number: 7,
      })
      store.append('bd-1', { type: 'pr.status', mergeStatus: 'conflicted' })
      store.append('bd-1', { type: 'task.state', from: 'pr_open', to: 'pr_merge_conflict' })
      const workspace = ws.workspaces.get('repo1')
      if (workspace === null) throw new Error('workspace missing')
      const driver = new FakeMergePrDriver()
      const gitlabConfig = {
        ...workspace.config,
        forge: { ...workspace.config.forge, kind: 'gitlab' as const, remote: 'gitlab' },
      }
      workspace.prForge = () => ({ key: 'gitlab:gitlab', config: gitlabConfig, driver })
      let queued = 0
      app = operatorApp({
        workspaces: ws.workspaces,
        queueConflictResolution: () => {
          queued++
          return 'queued'
        },
      })

      const response = await app.request('/api/repos/repo1/tasks/bd-1/resolve-conflicts', {
        method: 'POST',
      })

      expect(response.status).toBe(409)
      expect(queued).toBe(0)
      expect(store.task('bd-1')?.state).toBe('pr_merge_conflict')
    } finally {
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      for (const [name, value] of Object.entries(savedTokens)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})

class FakeMergePrDriver implements PrDriver {
  open: PrInfo[] = []
  async listOpenPrs(): Promise<PrInfo[]> {
    return this.open
  }
  async createPr(_opts: CreatePrOptions): Promise<PullRequest> {
    throw new Error('unused')
  }
  async getPr(_cwd: string, _number: number): Promise<PrState> {
    return 'open'
  }
  async getPrLabels(_cwd: string, _number: number): Promise<string[]> {
    return []
  }
  async getMergeStatus(_cwd: string, _number: number) {
    return 'mergeable' as const
  }
  async getPrDiff(_cwd: string, _number: number): Promise<string> {
    return ''
  }
  async getPrChanges() {
    return { baseSha: null, headSha: null, changedFiles: [], fileCount: 0 }
  }
  async listComments(_cwd: string, _number: number): Promise<PrComment[]> {
    return []
  }
  async postComment(_cwd: string, _number: number, _body: string): Promise<void> {}
  async getPrBody(): Promise<string> {
    return ''
  }
  async updatePr(): Promise<void> {}
  async closePr(_cwd: string, _number: number, _reason: string): Promise<void> {}
  async addLabel(_cwd: string, _number: number, _label: string): Promise<void> {}
  async removeLabel(_cwd: string, _number: number, _label: string): Promise<void> {}
  async deleteBranch(): Promise<void> {}
}

describe('POST /api/repos/:repo/resolve-conflicts', () => {
  let forge: FakeMergePrDriver
  let queued: { repo: string; number: number }[]

  const openPr = (number: number): PrInfo => ({
    number,
    title: `PR ${number}`,
    body: '',
    url: `https://github.com/owner/repo/pull/${number}`,
    headRefName: `amagi/bd-${number}`,
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headRefOid: null,
    createdAt: '',
    updatedAt: '',
    labels: [],
  })

  const prTask = (
    target: Store,
    id: string,
    number: number | null,
    extra: readonly ('pr_merge_conflict' | 'pr_conflict_fixing')[] = [],
  ) => {
    target.append(id, { type: 'task.claimed', title: id, tracker: 'beads' })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
      ...extra,
    ] as const) {
      target.append(id, { type: 'task.state', from: null, to })
    }
    if (number !== null) {
      target.append(id, {
        type: 'pr.created',
        url: `https://github.com/owner/repo/pull/${number}`,
        number,
      })
    }
  }

  beforeEach(() => {
    forge = new FakeMergePrDriver()
    queued = []
    ws = testWorkspaces(['repo1', 'repo2'], { forgeFor: () => forge })
    store = ws.store('repo1')
    app = operatorApp({
      workspaces: ws.workspaces,
      queueConflictResolution: (repo, number) => {
        if (queued.some((q) => q.repo === repo && q.number === number)) return 'pending'
        queued.push({ repo, number })
        return 'queued'
      },
    })
  })

  test('queues every open PR of the repository once, including unflagged ones', async () => {
    forge.open = [openPr(7), openPr(8), openPr(10)]
    prTask(store, 'bd-7', 7)
    prTask(store, 'bd-8', 8, ['pr_merge_conflict'])
    prTask(store, 'bd-9', 9)
    prTask(store, 'bd-10', 10, ['pr_merge_conflict', 'pr_conflict_fixing'])
    prTask(store, 'bd-no-pr', null)
    const other = ws.store('repo2')
    prTask(other, 'bd-7', 7)

    const first = await app.request('/api/repos/repo1/resolve-conflicts', { method: 'POST' })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ queued: 2, skipped: 3, failures: [] })
    expect(queued.map((q) => q.number).sort()).toEqual([7, 8])
    expect(queued.every((q) => q.repo === 'repo1')).toBe(true)
    expect(store.task('bd-7')?.state).toBe('pr_conflict_fixing')
    expect(store.task('bd-8')?.state).toBe('pr_conflict_fixing')
    expect(store.task('bd-9')?.state).toBe('pr_open')
    expect(other.task('bd-7')?.state).toBe('pr_open')

    const repeat = await app.request('/api/repos/repo1/resolve-conflicts', { method: 'POST' })
    expect(await repeat.json()).toEqual({ queued: 0, skipped: 5, failures: [] })
    expect(queued).toHaveLength(2)
  })

  test('a PR still pending on the watcher is skipped after its task fell back to pr_open', async () => {
    forge.open = [openPr(7)]
    prTask(store, 'bd-7', 7)
    await app.request('/api/repos/repo1/resolve-conflicts', { method: 'POST' })
    store.append('bd-7', { type: 'task.state', from: 'pr_conflict_fixing', to: 'pr_open' })

    const again = await app.request('/api/repos/repo1/resolve-conflicts', { method: 'POST' })
    expect(await again.json()).toEqual({ queued: 0, skipped: 1, failures: [] })
    expect(store.task('bd-7')?.state).toBe('pr_open')
    expect(queued).toHaveLength(1)
  })

  test('skips flagged PRs and tasks an operator chat is working on', async () => {
    forge.open = [openPr(7), openPr(8)]
    prTask(store, 'bd-7', 7)
    store.append('bd-7', { type: 'task.state', from: 'pr_open', to: 'pr_flagged' })
    prTask(store, 'bd-8', 8)
    store.append('bd-8', {
      type: 'agent.started',
      role: 'chat',
      harness: 'claude',
      seat: 'claude',
      model: null,
      effort: null,
      cwd: '/wt',
      resumed: false,
    })

    const res = await app.request('/api/repos/repo1/resolve-conflicts', { method: 'POST' })
    expect(await res.json()).toEqual({ queued: 0, skipped: 2, failures: [] })
    expect(queued).toEqual([])
  })

  test('reports a forge that cannot list its PRs instead of queueing blind', async () => {
    forge.listOpenPrs = async () => {
      throw new Error('forge down')
    }
    prTask(store, 'bd-7', 7)

    const res = await app.request('/api/repos/repo1/resolve-conflicts', { method: 'POST' })
    expect(await res.json()).toEqual({
      queued: 0,
      skipped: 0,
      failures: ['bd-7: could not list open PRs: forge down'],
    })
    expect(queued).toEqual([])
    expect(store.task('bd-7')?.state).toBe('pr_open')
  })
})

describe('GET /api/repos/:repo/mergeable-prs', () => {
  let forge: FakeMergePrDriver
  beforeEach(() => {
    forge = new FakeMergePrDriver()
    ws = testWorkspaces(['repo1'], { forgeFor: () => forge })
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('returns only the PRs the forge reports as mergeable', async () => {
    forge.open = [
      {
        number: 1,
        title: 'Ready',
        body: '',
        url: 'https://github.com/owner/repo/pull/1',
        headRefName: 'amagi/am-1',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 2,
        title: 'Conflicted',
        body: '',
        url: 'https://github.com/owner/repo/pull/2',
        headRefName: 'amagi/am-2',
        baseRefName: 'main',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 3,
        title: 'Unknown',
        body: '',
        url: 'https://github.com/owner/repo/pull/3',
        headRefName: 'amagi/am-3',
        baseRefName: 'main',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 4,
        title: 'Clean via status',
        body: '',
        url: 'https://github.com/owner/repo/pull/4',
        headRefName: 'amagi/am-4',
        baseRefName: 'main',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
    ]
    const res = await app.request('/api/repos/repo1/mergeable-prs')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { prs: PrInfo[] }
    expect(body.prs.map((p) => p.number)).toEqual([1, 4])
  })

  test.each([false, true])(
    'includes attached GitLab PRs when selected forge fails: %s',
    async (failSelected) => {
      const workspace = ws.workspaces.get('repo1')
      if (workspace === null) throw new Error('workspace missing')
      const gitlab = new FakeMergePrDriver()
      const ready: PrInfo = {
        number: 7,
        title: 'Ready',
        body: '',
        url: 'https://github.com/owner/repo/pull/7',
        headRefName: 'amagi/am-1-ready',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      }
      forge.open = [ready]
      const url = 'https://gitlab.com/owner/repo/-/merge_requests/7'
      gitlab.open = [{ ...ready, url }]
      workspace.prForge = (prUrl) =>
        prUrl === null
          ? { key: '', config: workspace.config, driver: forge }
          : { key: 'gitlab:gitlab', config: workspace.config, driver: gitlab }
      for (const id of ['am-1', 'am-2']) {
        workspace.store.append(id, { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
        for (const to of [
          'worktree_ready',
          'implementing',
          'checks',
          'committed',
          'pr_open',
          'pr_merge_conflict',
        ] as const) {
          workspace.store.append(id, { type: 'task.state', from: null, to })
        }
        workspace.store.append(id, { type: 'pr.created', url, number: 7 })
      }
      if (failSelected)
        forge.listOpenPrs = async () => {
          throw new Error('selected forge unavailable')
        }
      const res = await app.request('/api/repos/repo1/mergeable-prs')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { prs: PrInfo[] }
      expect(body.prs.map((p) => p.url)).toEqual(failSelected ? [url] : [ready.url, url])
    },
  )

  test('404s for an unknown repo', async () => {
    expect((await app.request('/api/repos/nope/mergeable-prs')).status).toBe(404)
  })

  test('501s when the repo has no forge driver', async () => {
    const noForge = testWorkspaces(['repo1'], { forgeFor: () => null })
    const noForgeApp = operatorApp({ workspaces: noForge.workspaces })
    const res = await noForgeApp.request('/api/repos/repo1/mergeable-prs')
    expect(res.status).toBe(501)
    noForge.cleanup()
  })
})

describe('GET /api/repos/:repo/open-prs', () => {
  test('returns every open PR from the forge', async () => {
    const forge = new FakeMergePrDriver()
    forge.open = [
      {
        number: 1,
        title: 'Mergeable',
        body: '',
        url: 'https://github.com/owner/repo/pull/1',
        headRefName: 'feature/one',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
      {
        number: 2,
        title: 'Conflicted',
        body: '',
        url: 'https://github.com/owner/repo/pull/2',
        headRefName: 'feature/two',
        baseRefName: 'main',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        headRefOid: null,
        createdAt: '',
        updatedAt: '',
        labels: [],
      },
    ]
    ws = testWorkspaces(['repo1'], { forgeFor: () => forge })
    app = operatorApp({ workspaces: ws.workspaces })

    const res = await app.request('/api/repos/repo1/open-prs')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { prs: PrInfo[] }
    expect(body.prs.map((pr) => pr.number)).toEqual([1, 2])
  })
})

describe('identical issue ids across repos do not collide', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1', 'repo2'])
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('each repo sees only its own task under the same id', async () => {
    const one = ws.store('repo1')
    const two = ws.store('repo2')
    one.append('42', { type: 'task.claimed', title: 'repo one issue', tracker: 'beads' })
    two.append('42', { type: 'task.claimed', title: 'repo two issue', tracker: 'beads' })

    const body = (await (await app.request('/api/repos/repo1/tasks/42')).json()) as {
      task: ProjectedTask
    }
    expect(body.task.title).toBe('repo one issue')
    expect(one.token('42')).not.toBe(two.token('42'))

    const list1 = (await (await app.request('/api/repos/repo1/tasks')).json()) as ProjectedTask[]
    expect(list1).toHaveLength(1)
    const list2 = (await (await app.request('/api/repos/repo2/tasks')).json()) as ProjectedTask[]
    expect(list2).toHaveLength(1)
  })

  test('an event stream is scoped to one repo', async () => {
    const one = ws.store('repo1')
    one.append('1', { type: 'task.claimed', title: 'a', tracker: 'beads' })
    ws.store('repo2').append('1', { type: 'task.claimed', title: 'b', tracker: 'beads' })
    const body = (await (await app.request('/api/repos/repo1/events')).json()) as {
      taskId: string | null
    }[]
    expect(body.every((e) => e.taskId === '1')).toBe(true)
    expect(body).toHaveLength(1)
  })
})

describe('GET /api/repos/:repo/issues', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeGateTracker() })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('reports when issue browsing is unavailable (non-beads tracker)', async () => {
    const res = await app.request('/api/repos/repo1/issues')
    expect(res.status).toBe(501)
  })
})

class FakeIssueTracker extends BeadsTracker {
  readonly created: CreateTrackerTask[] = []
  readonly updated: { id: string; input: UpdateTrackerTask }[] = []
  readonly released: string[] = []
  readonly closed: { id: string; reason: string | undefined }[] = []
  issues = new Map<string, BeadsIssue>()
  private seq = 0

  constructor() {
    super({ cwd: '/repo' })
  }

  seed(partial: Partial<BeadsIssue>): BeadsIssue {
    const issue: BeadsIssue = {
      id: `bd-${this.seq++}`,
      title: 'Seeded',
      description: '',
      status: 'open',
      priority: null,
      type: 'task',
      url: null,
      acceptanceCriteria: null,
      assignee: null,
      labels: [],
      parent: null,
      dependencies: [],
      childCount: 0,
      ...partial,
    }
    this.issues.set(issue.id, issue)
    return issue
  }

  override async list(): Promise<BeadsIssue[]> {
    return [...this.issues.values()]
  }

  override async openIds(): Promise<string[]> {
    return [...this.issues.values()].filter((i) => i.status !== 'closed').map((i) => i.id)
  }

  override async openWithLabel(label: string): Promise<BeadsIssue[]> {
    return [...this.issues.values()].filter(
      (i) => i.status !== 'closed' && i.labels.includes(label),
    )
  }

  override async getIssue(id: string): Promise<BeadsIssue | null> {
    return this.issues.get(id) ?? null
  }

  override async dependents(id: string): Promise<BeadsBlocker[]> {
    return [...this.issues.values()].filter((i) => i.dependencies.some((d) => d.id === id))
  }

  override async ready(): Promise<TrackerTask[]> {
    return [...this.issues.values()].filter(
      (issue) => issue.status === 'open' && !issue.labels.includes(PROPOSED_LABEL),
    )
  }
  override async claim(): Promise<TrackerTask | null> {
    return null
  }
  override async get(id: string): Promise<TrackerTask | null> {
    return this.issues.get(id) ?? null
  }
  override async createTask(input: CreateTrackerTask): Promise<TrackerTask> {
    this.created.push(input)
    const blocker = (id: string): TrackerTask & { labels: string[] } => ({
      id,
      title: id,
      description: '',
      status: 'open',
      priority: null,
      type: null,
      url: null,
      labels: [],
    })
    return this.seed({
      title: input.title,
      description: input.description,
      priority: input.priority,
      acceptanceCriteria: input.acceptanceCriteria,
      labels: input.labels,
      dependencies: input.dependencies.map(blocker),
      ...(input.workflowInputs === undefined ? {} : { workflowInputs: input.workflowInputs }),
    })
  }
  override async updateTask(id: string, input: UpdateTrackerTask): Promise<TrackerTask> {
    this.updated.push({ id, input })
    const issue = this.issues.get(id)
    if (issue === undefined) throw new Error(`unknown issue ${id}`)
    const { dependencies, ...fields } = input
    const defined = Object.fromEntries(
      Object.entries(fields).filter(([, v]) => v !== undefined),
    ) as Partial<BeadsIssue>
    const next: BeadsIssue = {
      ...issue,
      ...defined,
      // keep the seeded blocker objects when the ids are unchanged
      dependencies:
        dependencies === undefined
          ? issue.dependencies
          : [
              ...dependencies.add.map((id) => ({
                id,
                title: id,
                description: '',
                status: 'open' as const,
                priority: null,
                type: null,
                url: null,
                labels: [],
              })),
              ...issue.dependencies.filter((d) => !dependencies.remove.includes(d.id)),
            ],
    }
    this.issues.set(id, next)
    return next
  }
  override async heartbeat(): Promise<boolean> {
    return true
  }
  override async comment(): Promise<void> {}
  override async setStatus(_id: string, _s: TrackerStatus): Promise<void> {}
  override async release(id: string): Promise<void> {
    this.released.push(id)
  }
  override async close(id: string, reason?: string): Promise<void> {
    this.closed.push({ id, reason })
    const issue = this.issues.get(id)
    if (issue !== undefined) this.issues.set(id, { ...issue, status: 'closed' })
  }
  override async openGate(_id: string, _q: Question): Promise<GateRef> {
    return { id: 'g', advisory: false }
  }
  override async gateResolved(): Promise<boolean> {
    return false
  }
  override async resolveGate(): Promise<void> {}
}

function issueApp(tracker: Tracker, workflowAutomation?: ServerDeps['workflowAutomation']) {
  ws = testWorkspaces(['repo1'], {
    trackerFor: (config) => {
      config.difficulty.enabled = false
      return tracker
    },
  })
  store = ws.store('repo1')
  return operatorApp({
    workspaces: ws.workspaces,
    ...(workflowAutomation === undefined ? {} : { workflowAutomation }),
  })
}

test('GET /api/repos/:repo/issues?label= lists only open issues carrying the label', async () => {
  const tracker = new FakeIssueTracker()
  tracker.seed({ id: 'bd-human', labels: [HUMAN_ONLY_LABEL] })
  tracker.seed({ id: 'bd-done', labels: [HUMAN_ONLY_LABEL], status: 'closed' })
  tracker.seed({ id: 'bd-agent' })
  app = issueApp(tracker)

  const res = await app.request(`/api/repos/repo1/issues?label=${HUMAN_ONLY_LABEL}`)

  expect(res.status).toBe(200)
  expect(((await res.json()) as BeadsIssue[]).map((i) => i.id)).toEqual(['bd-human'])
})

test('tracker lists distinguish a missing Beads database from an empty list', async () => {
  app = issueApp(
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
    const response = await app.request(`/api/repos/repo1/${path}`)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'No Beads database found',
      code: 'beads_database_missing',
    })
  }
})

test('GET /api/repos/:repo/beads measures bd before anything else has', async () => {
  app = issueApp(new FakeIssueTracker())

  const res = await app.request('/api/repos/repo1/beads')

  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ cached: false, samples: 1, lastGc: null })
})

describe('issue mutations', () => {
  test('PATCH /api/repos/:repo/issues/:id accepts a proposal into the ready queue', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-proposal', labels: [PROPOSED_LABEL], priority: 3 })
    app = issueApp(tracker)

    const res = await app.request('/api/repos/repo1/issues/bd-proposal', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labels: [], priority: 2 }),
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
    app = issueApp(tracker)

    const res = await app.request('/api/repos/repo1/issues/bd-1/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'completed' }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'bd-1', status: 'closed', reason: 'completed' })
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'completed' }])
    expect((await tracker.getIssue('bd-1'))?.status).toBe('closed')
    expect((await tracker.getIssue('bd-2'))?.status).toBe('open')
  })

  test('POST /api/repos/:repo/issues/:id/close rejects a blank reason', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', type: 'epic' })
    app = issueApp(tracker)
    const res = await app.request('/api/repos/repo1/issues/bd-1/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: '   ' }),
    })
    expect(res.status).toBe(400)
    expect(tracker.closed).toHaveLength(0)
  })

  test('POST /api/repos/:repo/issues creates through the tracker and returns the issue', async () => {
    const tracker = new FakeIssueTracker()
    app = issueApp(tracker)
    const res = await app.request('/api/repos/repo1/issues', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Plan the board',
        description: 'Make it writable',
        acceptanceCriteria: 'It saves',
        priority: 1,
        labels: ['ui'],
        dependencies: [],
      }),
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
    app = issueApp(tracker)
    const id = crypto.randomUUID()
    const plan = { prompt: 'Draft a task', tracker: tracker.kind, draft: null }
    const chat = { id, title: 'Planning', harness: 'codex', model: '', effort: '', messages: [] }
    store.saveChatConversation({ ...chat, plan })
    const submit = () =>
      app.request('/api/repos/repo1/issues', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Edited title', planSessionId: id }),
      })

    expect((await submit()).status).toBe(409)
    expect(tracker.created).toHaveLength(0)
    store.saveChatConversation({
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
    const reopened = await app.request(`/api/repos/repo1/chat/${id}`)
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
        demo: 'Demonstrate the change',
        pullRequest: 'Summarize the change',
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
            async claim(id) {
              const task = await tracker.get(id)
              if (!task) return null
              return { ...task, labels: task.labels ?? [], inputs: task.workflowInputs ?? {} }
            },
            release: (id) => tracker.release(id),
            runCommand: runWorkflowCommand,
            openMergeRequest: async () => {
              throw new Error('Not an issue workflow')
            },
            closeIssue: async () => {
              throw new Error('Not an issue workflow')
            },
            async startTask(id) {
              started.push(id)
              return { ok: true, taskId: id }
            },
          },
        ],
      })
      automation.enable('repo1', binding)
      app = issueApp(tracker, automation)
      const submit = (body: object) =>
        app.request('/api/repos/repo1/issues', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Plan the board', labels: ['ui'], ...body }),
        })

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
      await automation.tick()
      expect(automation.state().runs[0]).toMatchObject({
        issueId: ((await terminalIssue.json()) as BeadsIssue).id,
        status: 'succeeded',
        stdout: GREETING,
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('POST /api/repos/:repo/issues surfaces an unsupported tracker explicitly', async () => {
    app = issueApp(new FakeGateTracker())
    const res = await app.request('/api/repos/repo1/issues', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x' }),
    })
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('does not support')
  })

  test('POST /api/repos/:repo/issues rejects an empty title', async () => {
    const tracker = new FakeIssueTracker()
    app = issueApp(tracker)
    const res = await app.request('/api/repos/repo1/issues', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '   ' }),
    })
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
    app = issueApp(tracker)

    const res = await app.request('/api/repos/repo1/issues/bd-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'New',
        priority: 2,
        labels: ['y'],
        dependencies: ['bd-0', 'bd-9'],
      }),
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
    app = issueApp(new FakeGateTracker())
    const res = await app.request('/api/repos/repo1/issues/bd-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dependencies: ['bd-9'] }),
    })
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('managing dependencies')
  })

  test('PATCH /api/repos/:repo/issues/:id surfaces an unsupported tracker explicitly', async () => {
    app = issueApp(new FakeGateTracker())
    const res = await app.request('/api/repos/repo1/issues/bd-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x' }),
    })
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('does not support')
  })

  test('GET /api/repos/:repo/issues/:id returns the issue detail', async () => {
    const tracker = new FakeIssueTracker()
    const issue = tracker.seed({ id: 'bd-1', labels: ['x'] })
    tracker.seed({ id: 'bd-2', dependencies: [issue] })
    app = issueApp(tracker)
    const res = await app.request('/api/repos/repo1/issues/bd-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as BeadsIssue & { dependents: BeadsBlocker[] }
    expect(body.id).toBe('bd-1')
    expect(body.labels).toEqual(['x'])
    expect(body.dependents.map((d) => d.id)).toEqual(['bd-2'])
  })

  test('GET /api/repos/:repo/issues/:id 404s on an unknown issue', async () => {
    const tracker = new FakeIssueTracker()
    app = issueApp(tracker)
    const res = await app.request('/api/repos/repo1/issues/nope')
    expect(res.status).toBe(404)
  })
})

describe('GET /api/repos/:repo/ready-queue', () => {
  test('returns the tracker-ready queue in its given order', async () => {
    const tracker = new FakeIssueTracker()
    const a = tracker.seed({ id: 'bd-old', title: 'oldest' })
    const b = tracker.seed({ id: 'bd-new', title: 'newest' })
    app = issueApp(tracker)
    const res = await app.request('/api/repos/repo1/ready-queue')
    expect(res.status).toBe(200)
    expect((await res.json()) as TrackerTask[]).toEqual([a, b])
  })

  test("carries the runner's claim skip on each task it has one for", async () => {
    const tracker = new FakeIssueTracker()
    const a = tracker.seed({ id: 'bd-gated', title: 'gated' })
    const b = tracker.seed({ id: 'bd-open', title: 'open' })
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    const skip = { state: 'gated', reason: 'Worker 1 does not take high difficulty tasks' }
    app = operatorApp({
      workspaces: ws.workspaces,
      runnerForRepo: () =>
        ({
          claimSkip: (taskId: string) => (taskId === a.id ? skip : null),
        }) as RunServiceApi,
    })
    const res = await app.request('/api/repos/repo1/ready-queue')
    expect(await res.json()).toEqual([{ ...a, claimSkip: skip }, b])
  })

  test('404s on an unknown repository', async () => {
    app = issueApp(new FakeIssueTracker())
    const res = await app.request('/api/repos/nope/ready-queue')
    expect(res.status).toBe(404)
  })
})

class FakeEpicTracker extends FakeIssueTracker {
  readonly eligible = new Map<string, EpicCloseEligible>()
  readonly closedReasons: { id: string; reason: string }[] = []
  private epicSeq = 0

  seedEligible(partial: Partial<EpicCloseEligible>): EpicCloseEligible {
    const epic: EpicCloseEligible = {
      id: `bd-${this.epicSeq++}`,
      title: 'Eligible epic',
      status: 'open',
      totalChildren: 7,
      closedChildren: 7,
      ...partial,
    }
    this.eligible.set(epic.id, epic)
    return epic
  }

  override async eligibleEpics(): Promise<EpicCloseEligible[]> {
    return [...this.eligible.values()]
  }

  override async closeEligibleEpics(reason: string): Promise<EpicCloseResult> {
    const closed = [...this.eligible.keys()]
    this.eligible.clear()
    this.closedReasons.push({ id: closed.join(','), reason })
    return { closed, reason }
  }
}

describe('epic close-eligible endpoints', () => {
  const post = (reason: string) =>
    app.request('/api/repos/repo1/epics/close-eligible', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    })

  test('GET reports when epic closure is unavailable (non-beads tracker)', async () => {
    ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeGateTracker() })
    app = operatorApp({ workspaces: ws.workspaces })
    const res = await app.request('/api/repos/repo1/epics/close-eligible')
    expect(res.status).toBe(501)
  })

  test('GET previews the eligible epics', async () => {
    const tracker = new FakeEpicTracker()
    tracker.seedEligible({ id: 'bd-1', title: 'M4', totalChildren: 7, closedChildren: 7 })
    tracker.seedEligible({ id: 'bd-2', title: 'M6', totalChildren: 5, closedChildren: 2 })
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    app = operatorApp({ workspaces: ws.workspaces })
    const res = await app.request('/api/repos/repo1/epics/close-eligible')
    expect(res.status).toBe(200)
    const body = (await res.json()) as EpicCloseEligible[]
    expect(body.map((e) => e.id)).toEqual(['bd-1', 'bd-2'])
    expect(body[0]).toMatchObject({ title: 'M4', totalChildren: 7, closedChildren: 7 })
  })

  test('POST closes with the reason and reports the closed epics', async () => {
    const tracker = new FakeEpicTracker()
    tracker.seedEligible({ id: 'bd-1' })
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    app = operatorApp({ workspaces: ws.workspaces })
    const res = await post('All children completed')
    expect(res.status).toBe(200)
    const body = (await res.json()) as EpicCloseResult
    expect(body).toEqual({ closed: ['bd-1'], reason: 'All children completed' })
    expect(tracker.closedReasons).toEqual([{ id: 'bd-1', reason: 'All children completed' }])
  })

  test('POST rejects a blank reason', async () => {
    const tracker = new FakeEpicTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    app = operatorApp({ workspaces: ws.workspaces })
    expect((await post('   ')).status).toBe(400)
    expect(tracker.closedReasons).toHaveLength(0)
  })

  test('POST is 501 on a tracker without epic closure', async () => {
    ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeGateTracker() })
    app = operatorApp({ workspaces: ws.workspaces })
    expect((await post('x')).status).toBe(501)
  })
})

describe('POST /api/repos/:repo/tasks/:id/reclaim', () => {
  let tracker: FakeGateTracker

  beforeEach(() => {
    tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  const stuckTask = (id: string) => {
    claim(id)
    store.append(id, {
      type: 'worktree.created',
      path: `/tmp/wt/${id}`,
      branch: `amagi/${id}-x`,
    })
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
  }

  test('returns a stuck task with a recorded worktree to the queue and releases it', async () => {
    stuckTask('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('queued')
    expect(body.task.worktree).toBe('/tmp/wt/bd-1')
    expect(body.task.branch).toBe('amagi/bd-1-x')
    expect(tracker.released).toEqual(['bd-1'])
  })

  test('stops a live run before returning the task to the queue', async () => {
    stuckTask('bd-1')
    const stopped: string[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: {
        status: async () => ({
          name: 'repo1',
          available: true,
          capacity: 1,
          busySeats: 1,
          totalSeats: 1,
          running: ['bd-1'],
          startedAt: {},
          resources: {},
          tasks: {},
          autoQueue: false,
        }),
        start: async () => ({ ok: true, taskId: 'bd-1' }),
        stop: async (id) => {
          stopped.push(id)
          return { ok: true, taskId: id }
        },
        retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
      },
    })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(stopped).toEqual(['bd-1'])
  })

  test('reclaims even when releasing the tracker claim fails', async () => {
    tracker.releaseError = new Error('bd down')
    stuckTask('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    expect((await res.json()) as { task: ProjectedTask }).toMatchObject({
      task: { state: 'queued' },
    })
  })

  test('404s on an unknown task', async () => {
    const res = await app.request('/api/repos/repo1/tasks/nope/reclaim', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('restarts a task with no recorded worktree, letting the runner start fresh', async () => {
    const tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
    claim('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('queued')
    expect(body.task.worktree).toBeNull()
    expect(tracker.released).toEqual(['bd-1'])
  })

  test('409s when the task reached a terminal state that cannot be retried', async () => {
    stuckTask('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'done' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('reclaims a cancelled task so its preserved worktree can be resumed', async () => {
    const tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
    stuckTask('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'cancelled' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('queued')
    expect(body.task.worktree).toBe('/tmp/wt/bd-1')
    expect(tracker.released).toEqual(['bd-1'])
  })

  test.each(['needs_human', 'no_pr'] as const)(
    'retries a %s task so its preserved worktree can be resumed',
    async (state) => {
      const tracker = new FakeGateTracker()
      ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
      store = ws.store('repo1')
      app = operatorApp({ workspaces: ws.workspaces })
      stuckTask('bd-1')
      store.append('bd-1', { type: 'task.state', from: 'implementing', to: state })
      const res = await app.request('/api/repos/repo1/tasks/bd-1/reclaim', { method: 'POST' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task.state).toBe('queued')
      expect(body.task.worktree).toBe('/tmp/wt/bd-1')
      expect(tracker.released).toEqual(['bd-1'])
    },
  )
})

describe('POST /api/repos/:repo/tasks/:id/reset', () => {
  let tracker: FakeGateTracker

  beforeEach(() => {
    tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
    // git runs in the repo root to drop the branch, so it has to exist.
    mkdirSync(ws.workspaces.get('repo1')?.root ?? '', { recursive: true })
  })

  const parked = (id: string, to: 'cancelled' | 'needs_human' | 'no_pr' | 'pr_open') => {
    claim(id)
    store.append(id, { type: 'worktree.created', path: `/tmp/wt/${id}`, branch: `amagi/${id}-x` })
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(id, { type: 'agent.exited', role: 'implement', exitCode: 0, sessionId: 'sess-1' })
    if (to === 'pr_open') {
      store.append(id, { type: 'task.state', from: 'implementing', to: 'checks' })
      store.append(id, { type: 'task.state', from: 'checks', to: 'committed' })
      store.append(id, { type: 'task.state', from: 'committed', to: 'pr_open' })
    } else {
      store.append(id, { type: 'task.state', from: 'implementing', to })
    }
  }

  test.each(['cancelled', 'needs_human', 'no_pr'] as const)(
    'starts a %s task over as a fresh attempt with no worktree or session',
    async (state) => {
      parked('bd-1', state)
      const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task).toMatchObject({
        state: 'claimed',
        attempt: 2,
        worktree: null,
        branch: null,
        sessionId: null,
      })
      expect(tracker.released).toEqual(['bd-1'])
      expect(
        store.events({ taskId: 'bd-1', limit: 100 }).some((e) => e.type === 'task.reset'),
      ).toBe(true)
    },
  )

  test('reset removes an unrecorded pooled reservation after setup fails', async () => {
    const workspace = ws.workspaces.get('repo1')
    if (!workspace) throw new Error('missing workspace')
    workspace.config.repo.worktreeRoot = join(workspace.root, 'trees')
    await execOk(runCommand, ['git', 'init', '-q', '-b', 'main'], { cwd: workspace.root })
    await execOk(runCommand, ['git', 'config', 'user.name', 'Test'], { cwd: workspace.root })
    await execOk(runCommand, ['git', 'config', 'user.email', 'test@example.com'], {
      cwd: workspace.root,
    })
    await execOk(runCommand, ['git', 'add', '.amagi'], { cwd: workspace.root })
    await execOk(runCommand, ['git', 'commit', '-qm', 'initial'], { cwd: workspace.root })
    const pool = new WorktreePool({
      repoRoot: workspace.root,
      worktreeRoot: workspace.config.repo.worktreeRoot,
      baseBranch: 'main',
    })
    await pool.refill(1, 'true')
    await expect(
      pool.take(
        'bd-1',
        'work on bd-1',
        'main',
        'false',
        () => {},
        () => {},
      ),
    ).rejects.toThrow()
    const reserved = pool.reservation('bd-1', 'work on bd-1')
    expect(reserved).not.toBeNull()
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'needs_human' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(pool.reservation('bd-1', 'work on bd-1')).toBeNull()
    expect(
      (
        await runCommand(['git', 'branch', '--list', reserved?.branch ?? 'missing'], {
          cwd: workspace.root,
        })
      ).stdout,
    ).toBe('')
    expect(await Bun.file(join(reserved?.path ?? '', '.git')).exists()).toBe(false)
    await pool.stop()
  })

  test('resolves the gate of a question left unanswered so the task is ready again', async () => {
    parked('bd-1', 'needs_human')
    store.append('bd-1', {
      type: 'question.asked',
      questionId: 'q1',
      question: 'which registry?',
      options: [],
      gateRef: 'gate-7',
    })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tracker.resolved).toEqual(['gate-7'])
  })

  test('reopens a tracker issue closed remotely so the runner can claim it again', async () => {
    parked('bd-1', 'needs_human')
    tracker.issue = {
      id: 'bd-1',
      title: 'x',
      description: '',
      status: 'closed',
      priority: 2,
      type: 'task',
      url: null,
    }
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tracker.statuses).toEqual([{ id: 'bd-1', status: 'open' }])
  })

  test('leaves an open tracker issue alone', async () => {
    parked('bd-1', 'needs_human')
    tracker.issue = {
      id: 'bd-1',
      title: 'x',
      description: '',
      status: 'open',
      priority: 2,
      type: 'task',
      url: null,
    }
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tracker.statuses).toEqual([])
  })

  test('starts over an in-flight task stuck before it got a worktree', async () => {
    claim('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task).toMatchObject({
      state: 'claimed',
      attempt: 2,
    })
    expect(tracker.released).toEqual(['bd-1'])
  })

  test('409s on an in-flight task that has a worktree', async () => {
    claim('bd-1')
    store.append('bd-1', { type: 'worktree.created', path: '/tmp/wt/bd-1', branch: 'amagi/bd-1-x' })
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('409s on a task whose PR is open', async () => {
    parked('bd-1', 'pr_open')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/reset', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(store.task('bd-1')?.attempt).toBe(1)
  })

  test('404s on an unknown task', async () => {
    const res = await app.request('/api/repos/repo1/tasks/nope/reset', { method: 'POST' })
    expect(res.status).toBe(404)
  })
})

describe('POST /api/repos/:repo/tasks/:id/filed-as-error', () => {
  const parkedError = (id: string, reason: string) => {
    claim(id)
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(id, { type: 'task.state', from: 'implementing', to: 'needs_human', reason })
  }
  const file = (id: string) =>
    app.request(`/api/repos/repo1/tasks/${id}/filed-as-error`, {
      method: 'POST',
    })

  test('files the error as a human task, blocks the original on it and releases it', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', title: 'work on bd-1' })
    app = issueApp(tracker)
    parkedError('bd-1', 'agent failed: model quota exhausted')

    const res = await file('bd-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask; errorTask: BeadsIssue }

    expect(tracker.created).toHaveLength(1)
    expect(tracker.created[0]).toMatchObject({
      title: 'Error: work on bd-1',
      labels: ['human'],
    })
    expect(tracker.created[0]?.description).toContain('agent failed: model quota exhausted')
    expect(tracker.updated).toHaveLength(1)
    expect(tracker.updated[0]?.input).toEqual({
      dependencies: { add: [body.errorTask.id], remove: [] },
    })
    expect(tracker.released).toEqual(['bd-1'])
    expect(body.errorTask.labels).toEqual(['human'])
    const event = store.events({ taskId: 'bd-1' }).find((e) => e.type === 'retry.filed_as_error')
    expect(event).toMatchObject({
      type: 'retry.filed_as_error',
      errorTaskId: body.errorTask.id,
      reason: 'agent failed: model quota exhausted',
    })
  })

  test('404s on an unknown task', async () => {
    app = issueApp(new FakeIssueTracker())
    expect((await file('nope')).status).toBe(404)
  })

  test('409s when the task is not parked for human attention', async () => {
    app = issueApp(new FakeIssueTracker())
    claim('bd-1')
    const res = await file('bd-1')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain(
      'not waiting for human attention',
    )
  })

  test('409s when the task has no recorded error to carry', async () => {
    app = issueApp(new FakeIssueTracker())
    parkedError('bd-1', '  ')
    const res = await file('bd-1')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain('no recorded error')
  })

  test('501s on a tracker without create or dependency support', async () => {
    app = issueApp(new FakeGateTracker())
    parkedError('bd-1', 'agent failed')
    const res = await file('bd-1')
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toContain('does not support')
  })

  test('filing the same failure twice creates one error bead and reuses it', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', title: 'work on bd-1' })
    app = issueApp(tracker)
    parkedError('bd-1', 'agent failed: model quota exhausted')

    const firstBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }
    const secondBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }

    expect(tracker.created).toHaveLength(1)
    expect(secondBody.errorTask.id).toBe(firstBody.errorTask.id)
  })

  test('a recurring failure after the prior error task was closed files a new bead', async () => {
    const tracker = new FakeIssueTracker()
    tracker.seed({ id: 'bd-1', title: 'work on bd-1' })
    app = issueApp(tracker)
    parkedError('bd-1', 'agent failed: model quota exhausted')

    const firstBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }
    const prior = tracker.issues.get(firstBody.errorTask.id)
    if (prior !== undefined)
      tracker.issues.set(firstBody.errorTask.id, { ...prior, status: 'closed' })
    const secondBody = (await (await file('bd-1')).json()) as { errorTask: BeadsIssue }

    expect(tracker.created).toHaveLength(2)
    expect(secondBody.errorTask.id).not.toBe(firstBody.errorTask.id)
  })
})

describe('POST /api/repos/:repo/tasks/:id/retry', () => {
  let tracker: FakeGateTracker

  beforeEach(() => {
    tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  const deferred = (id: string) => {
    claim(id)
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(id, {
      type: 'retry.scheduled',
      attempt: 1,
      delayMs: 60_000,
      reason: 'transient harness failure',
      detail: 'rate limit exceeded',
    })
    store.append(id, { type: 'task.state', from: 'implementing', to: 'retrying' })
  }

  test('wakes a deferred retry on the runner and reports the task id', async () => {
    const retried: string[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: {
        status: async () => ({
          name: 'repo1',
          available: true,
          capacity: 1,
          busySeats: 0,
          totalSeats: 1,
          running: ['bd-1'],
          startedAt: {},
          resources: {},
          tasks: {},
          autoQueue: false,
        }),
        start: async () => ({ ok: true, taskId: 'bd-1' }),
        stop: async () => ({ ok: true, taskId: 'bd-1' }),
        retryNow: async (id) => {
          retried.push(id)
          return { ok: true, taskId: id }
        },
      },
    })
    deferred('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/retry', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ taskId: 'bd-1' })
    expect(retried).toEqual(['bd-1'])
  })

  test('409s when the task is not deferring a retry', async () => {
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/retry', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('404s on an unknown task', async () => {
    const res = await app.request('/api/repos/repo1/tasks/nope/retry', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('is 501 without a runner service', async () => {
    deferred('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/retry', { method: 'POST' })
    expect(res.status).toBe(501)
  })
})

describe('POST /api/repos/:repo/tasks/:id/redo-pr', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'], { forgeFor: () => new FakeMergePrDriver() })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('409s when the task has no open pull request', async () => {
    claim('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/redo-pr', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('409s on an open pull request whose worktree is gone', async () => {
    claim('bd-1')
    store.append('bd-1', { type: 'worktree.created', path: '/nonexistent/wt', branch: 'amagi/x' })
    store.append('bd-1', { type: 'pr.created', url: 'https://example.com/pull/7', number: 7 })
    for (const to of ['worktree_ready', 'checks', 'committed', 'pr_open'] as const) {
      store.append('bd-1', { type: 'task.state', from: null, to })
    }
    const res = await app.request('/api/repos/repo1/tasks/bd-1/redo-pr', { method: 'POST' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain('no worktree')
  })
})

describe('POST /api/repos/:repo/tasks/:id/recheck', () => {
  let tracker: FakeGateTracker
  let forge: FakeMergePrDriver

  beforeEach(() => {
    tracker = new FakeGateTracker()
    forge = new FakeMergePrDriver()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker, forgeFor: () => forge })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  const parked = (id: string, state: 'pr_open' | 'pr_flagged' = 'pr_open') => {
    claim(id)
    store.append(id, {
      type: 'pr.created',
      url: 'https://example.com/demo/pull/7',
      number: 7,
    })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      store.append(id, { type: 'task.state', from: null, to })
    }
    if (state === 'pr_flagged') {
      store.append(id, { type: 'task.state', from: 'pr_open', to: 'pr_flagged' })
    }
  }

  test('settles a merged pr as done and closes the tracker issue', async () => {
    parked('bd-1')
    forge.getPr = async () => 'merged'
    const res = await app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('done')
    expect(tracker.closed.map((c) => c.id)).toEqual(['bd-1'])
  })

  test('parks a closed, unmerged PR without closing the tracker issue', async () => {
    parked('bd-1')
    forge.getPr = async () => 'closed'
    const res = await app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      task: { state: 'needs_human', prUrl: null, prNumber: null, prMergeStatus: null },
    })
    expect(tracker.released).toEqual(['bd-1'])
    expect(tracker.closed).toEqual([])
    expect(tracker.statuses).toEqual([])
  })

  test('an open pr keeps the task parked and records merge status', async () => {
    parked('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('pr_open')
    expect(store.task('bd-1')?.prMergeStatus).toBe('mergeable')
  })

  test('rechecks a flagged task too', async () => {
    parked('bd-1', 'pr_flagged')
    forge.getPr = async () => 'merged'
    const res = await app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('done')
  })

  test('409s when the task is not parked on a pull request', async () => {
    claim('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(409)
  })

  test('404s on an unknown task', async () => {
    const res = await app.request('/api/repos/repo1/tasks/nope/recheck', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('501s when the repo has no forge driver', async () => {
    const noForge = testWorkspaces(['repo1'], { trackerFor: () => tracker, forgeFor: () => null })
    const noForgeApp = operatorApp({ workspaces: noForge.workspaces })
    const noForgeStore = noForge.store('repo1')
    noForgeStore.append('bd-1', { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
    noForgeStore.append('bd-1', {
      type: 'pr.created',
      url: 'https://example.com/demo/pull/7',
      number: 7,
    })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      noForgeStore.append('bd-1', { type: 'task.state', from: null, to })
    }
    const res = await noForgeApp.request('/api/repos/repo1/tasks/bd-1/recheck', { method: 'POST' })
    expect(res.status).toBe(501)
    noForge.cleanup()
  })
})

describe('POST /api/tasks/:id/stop', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  const running = (id: string) => {
    claim(id)
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
  }

  test('parks a running task in cancelled', async () => {
    running('bd-1')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('cancelled')
    expect(store.task('bd-1')?.state).toBe('cancelled')
  })

  test('404s on an unknown task', async () => {
    const res = await app.request('/api/repos/repo1/tasks/nope/stop', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('409s on an already terminal task', async () => {
    running('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'cancelled' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST' })
    expect(res.status).toBe(409)
  })
})

describe('POST /api/repos/:repo/tasks/:id/close', () => {
  let tracker: FakeGateTracker

  beforeEach(() => {
    tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  const parked = (id: string, state: 'needs_human' | 'no_pr') => {
    claim(id)
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(id, { type: 'task.state', from: 'implementing', to: state, reason: 'parked' })
  }
  const close = (id: string, reason: string) =>
    app.request(`/api/repos/repo1/tasks/${id}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    })

  test('abandons a needs_human task with the reason and closes it on the tracker', async () => {
    parked('bd-1', 'needs_human')
    const res = await close('bd-1', 'operator says done')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('abandoned')
    expect(body.task.statusReason).toBe('operator says done')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'operator says done' }])
  })

  test.each(['no_pr', 'needs_human'] as const)(
    'abandons a %s task recording the reason',
    async (state) => {
      parked('bd-1', state)
      const res = await close('bd-1', 'not needed')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task.state).toBe('abandoned')
      expect(body.task.statusReason).toBe('not needed')
    },
  )

  test.each(['no_pr', 'needs_human'] as const)(
    'marks a %s task done with the reason and closes it on the tracker',
    async (state) => {
      parked('bd-1', state)
      const res = await app.request(`/api/repos/repo1/tasks/bd-1/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'already implemented elsewhere', to: 'done' }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { task: ProjectedTask }
      expect(body.task.state).toBe('done')
      expect(body.task.statusReason).toBe('already implemented elsewhere')
      expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'already implemented elsewhere' }])
    },
  )

  test('rejects marking an in-flight task done', async () => {
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'nope', to: 'done' }),
    })
    expect(res.status).toBe(409)
    expect(tracker.closed).toHaveLength(0)
  })

  test('instantly closes an in-flight task, stopping the worker and deleting the worktree', async () => {
    const stopped: string[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: {
        status: async () => ({
          name: 'repo1',
          available: true,
          capacity: 1,
          busySeats: 0,
          totalSeats: 1,
          running: ['bd-1'],
          startedAt: { 'bd-1': 1720000000000 },
          resources: {},
          tasks: {},
          autoQueue: false,
        }),
        start: async () => ({ ok: true, taskId: 'bd-1' }),
        stop: async (id) => {
          stopped.push(id)
          // Mirror the real stop: a live run parks in cancelled before close.
          store.append(id, { type: 'task.state', from: 'implementing', to: 'cancelled' })
          return { ok: true, taskId: id }
        },
        retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
      },
    })
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append('bd-1', { type: 'worktree.created', path: '/tmp/wt/bd-1', branch: 'amagi/bd-1-x' })
    // The fake workspace root does not exist; give git a valid cwd to run in.
    const root = ws.workspaces.get('repo1')?.root
    if (root) mkdirSync(root, { recursive: true })

    const res = await close('bd-1', 'kill it')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(stopped).toEqual(['bd-1'])
    expect(body.task.state).toBe('abandoned')
    // The recorded worktree is dropped from the projection.
    expect(body.task.worktree).toBeNull()
    expect(body.task.branch).toBeNull()
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'kill it' }])
  })

  test('closing an in-flight task does not require the runner service', async () => {
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await close('bd-1', 'kill it')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('abandoned')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'kill it' }])
  })

  test('abandons a deferred retry, stopping the backoff and retiring the task', async () => {
    const stopped: string[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: {
        status: async () => ({
          name: 'repo1',
          available: true,
          capacity: 1,
          busySeats: 0,
          totalSeats: 1,
          running: ['bd-1'],
          startedAt: {},
          resources: {},
          tasks: {},
          autoQueue: false,
        }),
        start: async () => ({ ok: true, taskId: 'bd-1' }),
        stop: async (id) => {
          stopped.push(id)
          // Mirror the real stop: a sleeping backoff parks in cancelled.
          store.append(id, { type: 'task.state', from: 'retrying', to: 'cancelled' })
          return { ok: true, taskId: id }
        },
        retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
      },
    })
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append('bd-1', {
      type: 'retry.scheduled',
      attempt: 1,
      delayMs: 60_000,
      reason: 'transient harness failure',
      detail: 'rate limit exceeded',
    })
    store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'retrying' })

    const res = await close('bd-1', 'give up on it')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(stopped).toEqual(['bd-1'])
    expect(body.task.state).toBe('abandoned')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'give up on it' }])
  })

  test('404s on an unknown task', async () => {
    const res = await close('nope', 'x')
    expect(res.status).toBe(404)
  })

  test('409s when the task is already settled', async () => {
    claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'done' })
    const res = await close('bd-1', 'no longer wanted')
    expect(res.status).toBe(409)

    store.append('bd-2', {
      type: 'task.claimed',
      title: 'withdrawn',
      tracker: 'beads',
    })
    store.append('bd-2', { type: 'task.state', from: null, to: 'abandoned' })
    expect((await close('bd-2', 'already gone')).status).toBe(409)
  })

  test('rejects a missing or blank reason', async () => {
    parked('bd-1', 'needs_human')
    const missing = await app.request('/api/repos/repo1/tasks/bd-1/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(missing.status).toBe(400)
    expect(tracker.closed).toHaveLength(0)

    const blank = await close('bd-1', '   ')
    expect(blank.status).toBe(400)
    expect(tracker.closed).toHaveLength(0)
  })

  test('a tracker failure still records the abandonment', async () => {
    tracker.close = async () => {
      throw new Error('bd down')
    }
    parked('bd-1', 'no_pr')
    const res = await close('bd-1', 'wont run')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('abandoned')
    expect(body.task.statusReason).toBe('wont run')
  })

  class FakeForge implements PrDriver {
    readonly closed: { number: number; reason: string }[] = []
    readonly deleted: string[] = []
    closeError: Error | null = null
    async createPr(): Promise<PullRequest> {
      throw new Error('unused')
    }
    async getPr(): Promise<PrState> {
      return 'open'
    }
    async getPrLabels(): Promise<string[]> {
      return []
    }
    async getMergeStatus() {
      return 'mergeable' as const
    }
    async getPrDiff(): Promise<string> {
      return ''
    }
    async getPrChanges() {
      return { baseSha: null, headSha: null, changedFiles: [], fileCount: 0 }
    }
    async listOpenPrs(): Promise<PrInfo[]> {
      return []
    }
    async listComments(): Promise<PrComment[]> {
      return []
    }
    async postComment(): Promise<void> {}
    async getPrBody(): Promise<string> {
      return ''
    }
    async updatePr(): Promise<void> {}
    async closePr(_cwd: string, number: number, reason: string): Promise<void> {
      if (this.closeError !== null) throw this.closeError
      this.closed.push({ number, reason })
    }
    async addLabel(): Promise<void> {}
    async removeLabel(): Promise<void> {}
    async deleteBranch(_cwd: string, _remote: string, branch: string): Promise<void> {
      this.deleted.push(branch)
    }
  }

  const withForge = (forge: FakeForge) => {
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('workspace missing')
    workspace.forge = forge
    workspace.prForge = prForgeRouter(workspace.root, workspace.config, forge)
  }

  const flagged = (id: string, number: number) => {
    claim(id)
    store.append(id, {
      type: 'worktree.created',
      path: `/nonexistent/${id}`,
      branch: `amagi/${id}`,
    })
    store.append(id, { type: 'pr.created', url: `https://github.com/x/y/pull/${number}`, number })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      store.append(id, { type: 'task.state', from: null, to })
    }
    store.append(id, {
      type: 'task.state',
      from: 'pr_open',
      to: 'pr_flagged',
      reason: 'this PR is pointless',
    })
  }

  test('closing a pr_flagged task closes its pull request on the forge', async () => {
    const forge = new FakeForge()
    withForge(forge)
    flagged('bd-1', 7)
    const res = await close('bd-1', 'agree, nothing to merge')
    expect(res.status).toBe(200)
    expect(forge.closed).toEqual([{ number: 7, reason: 'agree, nothing to merge' }])
    const body = (await res.json()) as { task: ProjectedTask }
    expect(body.task.state).toBe('abandoned')
    expect(body.task.statusReason).toBe('agree, nothing to merge')
    expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'agree, nothing to merge' }])
    expect(forge.deleted).toEqual(['amagi/bd-1'])
  })

  test('closing a pr_open task does not touch the pull request', async () => {
    const forge = new FakeForge()
    withForge(forge)
    claim('bd-1')
    store.append('bd-1', { type: 'pr.created', url: 'https://github.com/x/y/pull/7', number: 7 })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      store.append('bd-1', { type: 'task.state', from: null, to })
    }

    const res = await close('bd-1', 'abandoning anyway')
    expect(res.status).toBe(200)
    expect(forge.closed).toEqual([])
    expect(((await res.json()) as { task: ProjectedTask }).task.state).toBe('abandoned')
  })

  test('refuses to close a pr_flagged task without a forge driver', async () => {
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('workspace missing')
    workspace.forge = null
    workspace.prForge = null
    flagged('bd-1', 7)
    const res = await close('bd-1', 'close it')
    expect(res.status).toBe(501)
    expect(tracker.closed).toHaveLength(0)
    expect(store.task('bd-1')?.state).toBe('pr_flagged')
  })

  test('a forge failure leaves the flagged task parked so the operator can retry', async () => {
    const forge = new FakeForge()
    forge.closeError = new Error('forge down')
    withForge(forge)
    flagged('bd-1', 7)
    const res = await close('bd-1', 'close it')
    expect(res.status).toBe(502)
    expect(store.task('bd-1')?.state).toBe('pr_flagged')
    expect(tracker.closed).toHaveLength(0)
  })
})

describe('POST /api/repos/:repo/tasks/:id/chat', () => {
  class FakeChatHarness implements Harness {
    readonly kind = 'fake'
    readonly calls: { resumeFrom: string | null; prompt: string; cwd: string }[] = []
    start(opts: AgentStartOptions): AgentProcess {
      return this.run(null, opts)
    }
    resume(sessionId: string, opts: AgentStartOptions): AgentProcess {
      return this.run(sessionId, opts)
    }
    async listModels(): Promise<string[]> {
      return []
    }
    async listEfforts(): Promise<string[]> {
      return []
    }
    private run(resumeFrom: string | null, opts: AgentStartOptions): AgentProcess {
      this.calls.push({ resumeFrom, prompt: opts.prompt, cwd: opts.cwd })
      const queue = new AsyncQueue<AgentEvent>()
      queue.push({ kind: 'text', text: 'the answer' })
      queue.close()
      const outcome: AgentOutcome = {
        exitCode: 0,
        ok: true,
        sessionId: 'sess-1',
        summary: 'the answer',
        usage: null,
        stderr: '',
      }
      return {
        pid: -1,
        events: () => queue,
        done: Promise.resolve(outcome),
        kill: async () => {},
        model: null,
        effort: null,
      }
    }
  }

  let harness: FakeChatHarness

  beforeEach(() => {
    harness = new FakeChatHarness()
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces, chatHarnessFor: () => harness })
  })

  const parked = (id: string) => {
    store.append(id, { type: 'task.claimed', title: 't', tracker: 'beads' })
    store.append(id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(id, { type: 'worktree.created', path: '/tmp/wt', branch: 'amagi/x' })
    store.append(id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(id, { type: 'agent.exited', role: 'implement', exitCode: 0, sessionId: 'sess-1' })
    store.append(id, {
      type: 'task.state',
      from: 'implementing',
      to: 'no_pr',
      reason: 'no changes',
    })
  }
  const chat = (id: string, message: string) =>
    app.request(`/api/repos/repo1/tasks/${id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    })

  test('accepts a message and resumes the recorded session on the worktree', async () => {
    parked('bd-1')
    const res = await chat('bd-1', 'why no pr?')
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ taskId: 'bd-1' })
    expect(harness.calls).toEqual([{ resumeFrom: 'sess-1', prompt: 'why no pr?', cwd: '/tmp/wt' }])
    const events = store.events({ taskId: 'bd-1' })
    expect(events.some((e) => e.type === 'chat.message' && e.text === 'why no pr?')).toBe(true)
  })

  test('rejects a missing or blank message', async () => {
    parked('bd-1')
    expect((await chat('bd-1', '')).status).toBe(400)
    expect((await chat('bd-1', '   ')).status).toBe(400)
    const empty = await app.request('/api/repos/repo1/tasks/bd-1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(empty.status).toBe(400)
    expect(harness.calls).toHaveLength(0)
  })

  test('404s on an unknown task', async () => {
    const res = await chat('nope', 'hi')
    expect(res.status).toBe(404)
    expect(harness.calls).toHaveLength(0)
  })

  test('409s when the task is not a parked no_pr task', async () => {
    store.append('bd-1', { type: 'task.claimed', title: 't', tracker: 'beads' })
    const res = await chat('bd-1', 'hi')
    expect(res.status).toBe(409)
    expect(harness.calls).toHaveLength(0)
  })

  test('409s when the task has no summary to chat about', async () => {
    store.append('bd-1', { type: 'task.claimed', title: 't', tracker: 'beads' })
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append('bd-1', { type: 'worktree.created', path: '/tmp/wt', branch: 'amagi/x' })
    store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append('bd-1', {
      type: 'agent.exited',
      role: 'implement',
      exitCode: 0,
      sessionId: 'sess-1',
    })
    store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'no_pr' })
    const res = await chat('bd-1', 'hi')
    expect(res.status).toBe(409)
    expect(harness.calls).toHaveLength(0)
  })
})

describe('runner endpoints', () => {
  const manualRun = {
    taskId: 'bd-1',
    harness: 'codex',
    model: 'gpt-5.6-luna',
    workflow: {
      plan: 'Propose the smallest change.',
      planReview: 'Check the plan for regressions.',
      implement: 'Implement the approved plan.',
      review: 'Review the patch.',
      maxReviewRounds: 2,
      demo: 'Demonstrate the change.',
      pullRequest: 'Summarize what changed.',
    },
  } as const

  const stubRunner = (over: Partial<RunServiceApi> = {}): RunServiceApi => ({
    status: async () => ({
      name: 'repo1',
      available: true,
      capacity: 1,
      busySeats: 0,
      totalSeats: 1,
      running: [],
      startedAt: {},
      resources: {},
      tasks: {},
      autoQueue: false,
    }),
    start: async () => ({ ok: true, taskId: 'bd-1' }),
    stop: async () => ({ ok: true, taskId: 'bd-1' }),
    retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
    ...over,
  })
  const post = (path: string, body?: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    })

  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('GET /api/runner reports availability, capacity and per-task resources', async () => {
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: stubRunner({
        status: async () => ({
          name: 'repo1',
          available: false,
          capacity: 1,
          busySeats: 1,
          totalSeats: 1,
          running: ['bd-1'],
          startedAt: { 'bd-1': 1720000000000 },
          resources: { 'bd-1': { processes: 3, rssBytes: 1048576, cpuMs: 4200 } },
          tasks: {},
          autoQueue: false,
        }),
      }),
    })
    const res = await app.request('/api/repos/repo1/runner')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      name: 'repo1',
      available: false,
      capacity: 1,
      busySeats: 1,
      totalSeats: 1,
      running: ['bd-1'],
      startedAt: { 'bd-1': 1720000000000 },
      resources: { 'bd-1': { processes: 3, rssBytes: 1048576, cpuMs: 4200 } },
      tasks: {},
      autoQueue: false,
    })
  })

  test('GET /api/runner merges background worker activity when present', async () => {
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: stubRunner(),
      workers: () => [
        {
          repo: 'repo1',
          name: 'mention-watcher',
          lastRunAt: 1720000000000,
          ok: true,
          error: null,
          counters: [
            { label: 'scanned', value: 2 },
            { label: 'responded', value: 1 },
          ],
          detail: 'scanned 2 PRs, responded to 1 mention(s)',
          runs: 1,
          successes: 1,
          failures: 0,
          nextRunAt: 1720000300000,
          intervalMs: 300000,
          status: 'active',
        },
      ],
    })
    const res = await app.request('/api/repos/repo1/runner')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { workers?: unknown }
    expect(body.workers).toEqual([
      {
        repo: 'repo1',
        name: 'mention-watcher',
        lastRunAt: 1720000000000,
        ok: true,
        error: null,
        counters: [
          { label: 'scanned', value: 2 },
          { label: 'responded', value: 1 },
        ],
        detail: 'scanned 2 PRs, responded to 1 mention(s)',
        runs: 1,
        successes: 1,
        failures: 0,
        nextRunAt: 1720000300000,
        intervalMs: 300000,
        status: 'active',
      },
    ])
  })

  test('GET /api/runner merges a live foreground worker into the slots', async () => {
    const proc = Bun.spawn(['sleep', '30'], { stdout: 'ignore' })
    try {
      app = operatorApp({
        workspaces: ws.workspaces,
        runner: stubRunner(),
        liveRuns: () => [
          {
            pid: proc.pid,
            repoKey: 'repo1',
            repoName: 'repo1',
            taskId: 'bd-9',
            title: 'just-run worker',
            harness: 'claude',
            model: 'sonnet',
            effort: null,
            startedAt: 1720000000000,
          },
        ],
      })
      const res = await app.request('/api/repos/repo1/runner')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        running: string[]
        startedAt: Record<string, number>
        tasks: Record<string, unknown>
        resources: Record<string, unknown>
      }
      expect(body.running).toEqual(['bd-9'])
      expect(body.startedAt['bd-9']).toBe(1720000000000)
      expect(body.tasks['bd-9']).toEqual({
        title: 'just-run worker',
        harness: 'claude',
        model: 'sonnet',
        effort: null,
        workerId: null,
        workerName: null,
        seat: 'claude',
        waitingOnSeat: false,
        adHoc: true,
      })
      expect(body.resources['bd-9']).toBeDefined()
    } finally {
      await killTree(proc.pid, { graceMs: 50 })
    }
  })

  test('runner endpoints are 501 without a runner service', async () => {
    expect((await app.request('/api/repos/repo1/runner')).status).toBe(501)
    expect((await post('/api/repos/repo1/runs', JSON.stringify(manualRun))).status).toBe(501)
    expect((await post('/api/repos/repo1/runs/bd-1/stop')).status).toBe(501)
  })

  test('POST /api/runs never starts without a complete, explicit manual launch', async () => {
    const launches: { taskId: string; opts: RunOptions }[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: stubRunner({
        start: async (taskId, opts) => {
          launches.push({ taskId, opts })
          return { ok: true, taskId }
        },
      }),
    })
    for (const body of [
      {},
      { ...manualRun, taskId: undefined },
      { ...manualRun, harness: undefined },
      { ...manualRun, harness: 'not-a-harness' },
      { ...manualRun, model: undefined },
      { ...manualRun, model: ' ' },
      { ...manualRun, workflow: undefined },
      { ...manualRun, workflow: { ...manualRun.workflow, planReview: ' ' } },
      {
        ...manualRun,
        workflow: {
          ...manualRun.workflow,
          graph: {
            ...TaskWorkflow.parse(manualRun.workflow).graph,
            routes: { approved: 'publish', clean: 'demo', canRetry: 'fix' },
          },
        },
      },
      { ...manualRun, workerId: 'w-fast' },
    ]) {
      expect((await post('/api/repos/repo1/runs', JSON.stringify(body))).status).toBe(400)
    }
    expect(launches).toEqual([])

    const { taskId, ...opts } = manualRun
    const normalized = { ...opts, workflow: TaskWorkflow.parse(opts.workflow) }
    for (const effort of [{}, { effort: 'high' }]) {
      const body = { ...manualRun, ...effort }
      const res = await post('/api/repos/repo1/runs', JSON.stringify(body))
      expect(res.status).toBe(201)
      expect(await res.json()).toEqual({ taskId })
    }
    expect(launches).toEqual([
      { taskId, opts: normalized },
      { taskId, opts: { ...normalized, effort: 'high' } },
    ])
  })

  test('POST /api/runs resolves a saved workflow and rejects a stale or ambiguous selection', async () => {
    const savedState = process.env.XDG_STATE_HOME
    const state = mkdtempSync(join(tmpdir(), 'amagi-state-'))
    process.env.XDG_STATE_HOME = state
    try {
      const { workflow, taskId, ...options } = manualRun
      const workflowId = crypto.randomUUID()
      const name = 'Saved task workflow'
      mkdirSync(join(state, 'amagi'))
      const path = join(state, 'amagi', 'workflows.json')
      writeFileSync(path, JSON.stringify([{ id: workflowId, name, workflow }]))
      const launches: { taskId: string; opts: RunOptions }[] = []
      app = operatorApp({
        workspaces: ws.workspaces,
        runner: stubRunner({
          start: async (taskId, opts) => {
            launches.push({ taskId, opts })
            return { ok: true, taskId }
          },
        }),
      })
      const start = (selection: object) =>
        post('/api/repos/repo1/runs', JSON.stringify({ taskId, ...options, ...selection }))
      expect((await start({ workflowId, workflow })).status).toBe(400)
      const accepted = await start({ workflowId })
      expect(accepted.status).toBe(201)
      expect(await accepted.json()).toEqual({ taskId })

      rmSync(path)
      const stale = await start({ workflowId })
      expect(stale.status).toBe(409)
      expect(await stale.json()).toMatchObject({
        error: expect.stringContaining('select another workflow'),
      })
      expect(launches).toEqual([
        {
          taskId,
          opts: { ...options, workflow: TaskWorkflow.parse(workflow), workflowName: name },
        },
      ])
    } finally {
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      rmSync(state, { recursive: true, force: true })
    }
  })

  test('runs a saved issue workflow with inputs and records each terminal and tracker step', async () => {
    const savedState = process.env.XDG_STATE_HOME
    const state = mkdtempSync(join(tmpdir(), 'amagi-state-'))
    process.env.XDG_STATE_HOME = state
    const { taskId, workflow: base } = manualRun
    const task: TrackerTask = {
      id: taskId,
      title: 'Print greeting then close',
      description: '',
      status: 'open',
      priority: null,
      type: null,
      url: null,
    }
    const tracker = new FakeGateTracker()
    tracker.ready = async () => [task]
    let claims = 0
    tracker.claim = async () => {
      claims++
      return task
    }
    const local = testWorkspaces(['repo1'], { trackerFor: () => tracker, forgeFor: () => null })
    const events = local.store('repo1')
    const finished = Promise.withResolvers<void>()
    const unsubscribe = events.subscribe((event) => {
      if (event.type === 'workflow.finished') finished.resolve()
    })
    try {
      const workflowId = crypto.randomUUID()
      const command = crypto.randomUUID()
      const close = crypto.randomUUID()
      const workflow = TaskWorkflow.parse({
        ...base,
        inputs: ['MESSAGE'],
        graph: {
          ...TaskWorkflow.parse(base).graph,
          routes: { start: command },
          steps: [
            {
              id: command,
              title: 'Print',
              kind: 'terminal',
              prompt: 'Print the input.',
              command: `printf '%s\\n' "$MESSAGE"`,
              next: close,
              position: { x: 120, y: 120 },
            },
            {
              id: close,
              title: 'Close',
              kind: 'closeIssue',
              prompt: 'Close the issue.',
              position: { x: 240, y: 120 },
            },
          ],
        },
      })
      mkdirSync(join(state, 'amagi'))
      writeFileSync(
        join(state, 'amagi', 'workflows.json'),
        JSON.stringify([{ id: workflowId, name: 'Print and close', workflow }]),
      )
      app = operatorApp({ workspaces: local.workspaces })
      const start = (inputs: Record<string, string>) =>
        post('/api/repos/repo1/runs', JSON.stringify({ taskId, workflowId, inputs }))
      expect((await start({})).status).toBe(409)
      expect((await start({ MESSAGE: 'hi', EXTRA: 'no' })).status).toBe(409)
      expect(claims).toBe(0)
      const res = await start({ MESSAGE: 'hello $(not a shell command)' })
      expect(res.status).toBe(201)
      await finished.promise
      const history = events.events({ taskId })
      const startSeq = history.find((event) => event.type === 'workflow.started')?.seq
      if (startSeq === undefined) throw new Error('missing workflow start')
      const visits = history.filter((event) => event.type === 'workflow.step.started')
      expect(visits.map(({ nodeId, kind }) => [nodeId, kind])).toEqual([
        ['start', 'entry'],
        [command, 'terminal'],
        [close, 'closeIssue'],
      ])
      expect(visits.map(({ runSeq }) => runSeq)).toEqual([startSeq, startSeq, startSeq])
      const output = history.find(
        (event) =>
          event.type === 'checks.output' && event.text === 'hello $(not a shell command)\n',
      )
      expect(output?.seq).toBeGreaterThan(visits[1]?.seq ?? 0)
      expect(output?.seq).toBeLessThan(visits[2]?.seq ?? 0)
      expect(history.at(-1)).toMatchObject({ type: 'workflow.finished', status: 'completed' })
      expect(tracker.closed.map(({ id }) => id)).toEqual([taskId])
      expect(events.task(taskId)?.state).toBe('done')
    } finally {
      unsubscribe()
      local.cleanup()
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      rmSync(state, { recursive: true, force: true })
    }
  })

  test('GET /api/runner/options exposes the repository profile for standalone workflows', async () => {
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 workspace missing')
    Object.assign(workspace.config.harness.implement, {
      kind: 'codex',
      model: 'discussion-model',
      effort: 'low',
    })
    const res = await app.request('/api/repos/repo1/runner/options')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      harnesses: HarnessKind.options.map((kind) => ({ name: kind, kind })),
      models: HARDCODED_MODELS,
      efforts: HARDCODED_EFFORTS,
      default: null,
      workflowDefault: { harness: 'codex', model: 'discussion-model', effort: 'low' },
    })
  })

  test('POST /api/runs propagates a launch failure', async () => {
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: stubRunner({
        start: async () => ({ ok: false, status: 409, error: 'runner at capacity (1/1)' }),
      }),
    })
    const res = await post('/api/repos/repo1/runs', JSON.stringify(manualRun))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'runner at capacity (1/1)' })
  })

  test('POST /api/runs/:id/stop forwards to the runner and propagates failures', async () => {
    const stopped: string[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: stubRunner({
        stop: async (id) => {
          stopped.push(id)
          return id === 'bd-1'
            ? { ok: true, taskId: id }
            : { ok: false, status: 404, error: `task ${id} is not running here` }
        },
      }),
    })
    const ok = await post('/api/repos/repo1/runs/bd-1/stop')
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ taskId: 'bd-1' })
    expect(stopped).toEqual(['bd-1'])

    expect((await post('/api/repos/repo1/runs/bd-9/stop')).status).toBe(404)
  })

  test('workflow intervention accepts only operator pause or resume for the identified step', async () => {
    const calls: unknown[] = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: stubRunner({
        intervene: (taskId, request) => {
          calls.push({ taskId, request })
          return request.action === 'pause'
            ? { ok: true, taskId }
            : { ok: false, status: 409, error: 'step already changed' }
        },
      }),
    })
    const path = '/api/repos/repo1/runs/bd-1/intervention'
    const stepId = crypto.randomUUID()
    const pause = { action: 'pause', stepId }
    claim('bd-1')
    const unauthorized = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Amagi-Token': store.token('bd-1') },
      body: JSON.stringify(pause),
    })
    expect(unauthorized.status).toBe(401)
    expect((await post(path, JSON.stringify({ action: 'pause' }))).status).toBe(400)
    expect(
      (await post(path, JSON.stringify({ action: 'resume', stepId, guidance: ' ' }))).status,
    ).toBe(400)
    expect((await post(path, JSON.stringify(pause))).status).toBe(202)
    const resume = { action: 'resume', stepId, guidance: 'finish the existing edit' }
    expect((await post(path, JSON.stringify(resume))).status).toBe(409)
    expect(calls).toEqual([
      { taskId: 'bd-1', request: pause },
      { taskId: 'bd-1', request: resume },
    ])
  })
})

describe('repository activation', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1', 'repo2'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('opens a workspace without a legacy checks section', () => {
    const entry = ws.workspaces.list().find((repo) => repo.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing')
    writeFileSync(join(entry.path, '.amagi', 'config.toml'), '[repo]\nbaseBranch = "custom"\n')
    ws.workspaces.close()
    expect(ws.workspaces.get('repo1')?.config.repo.baseBranch).toBe('custom')
  })

  test('activation checks readiness before persisting participation', async () => {
    ws.workspaces.updateParticipation('repo1', { workers: false, watchers: false })
    ws.workspaces.diagnose = async () => [{ name: 'config', ok: false, detail: 'Invalid config' }]
    const activate = () =>
      app.request('/api/repos/repo1/participation', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workers: true, watchers: true }),
      })
    expect((await activate()).status).toBe(409)
    expect(ws.workspaces.list().find((entry) => entry.key === 'repo1')).toMatchObject({
      workers: false,
      watchers: false,
    })
    ws.workspaces.diagnose = async () => [{ name: 'config', ok: true }]
    expect((await activate()).status).toBe(200)
    expect(ws.workspaces.list().find((entry) => entry.key === 'repo1')).toMatchObject({
      workers: true,
      watchers: true,
    })
  })
})

describe('repo settings endpoints', () => {
  const patch = (repo: string, body: string) =>
    app.request(`/api/repos/${repo}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body,
    })
  const patchIdentity = (repo: string, body: unknown) =>
    app.request(`/api/repos/${repo}/git-identity`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  beforeEach(() => {
    ws = testWorkspaces(['repo1', 'repo2'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('GET returns the auto-queue and ntfy settings and stale maxParallel notice flag', async () => {
    const res = await app.request('/api/repos/repo1/settings')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      autoQueue: false,
      autoRebase: false,
      epicCloseEnabled: true,
      epicCloseAvailable: true,
      ntfyTopic: null,
      ntfyServer: 'https://ntfy.sh',
      desktopFailureAlerts: false,
      reviewEnabled: false,
      reviewMaxRounds: 3,
      staleMaxParallel: false,
      forgeKind: 'github',
      forgeRemote: 'origin',
      forgeRemotePinned: false,
      remotes: expect.any(Array),
      forgeCredentials: expect.any(Object),
    })
  })

  test('PATCH persists epic closure per repository and updates the workspace config', async () => {
    const res = await patch('repo1', '{"epicCloseEnabled":false}')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      epicCloseEnabled: false,
      epicCloseAvailable: true,
    })
    expect(ws.workspaces.get('repo1')?.config.watchers.epicClose.enabled).toBe(false)
    expect(ws.workspaces.get('repo2')?.config.watchers.epicClose.enabled).toBe(true)
    const entry = ws.workspaces.list().find((candidate) => candidate.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing from registry')
    expect(loadConfig(entry.path).config.watchers.epicClose.enabled).toBe(false)
    expect(await (await app.request('/api/repos/repo2/settings')).json()).toMatchObject({
      epicCloseEnabled: true,
    })
  })

  test('PATCH persists automatic rebasing', async () => {
    expect((await patch('repo1', '{"autoRebase":true}')).status).toBe(200)
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    expect(workspace.config.loop.autoRebase).toBe(true)
    expect(loadConfig(workspace.root).config.loop.autoRebase).toBe(true)
    expect((await patch('repo1', '{"autoRebase":false}')).status).toBe(200)
    expect(loadConfig(workspace.root).config.loop.autoRebase).toBe(false)
    expect(await (await app.request('/api/repos/repo1/settings')).json()).toMatchObject({
      autoRebase: false,
    })
  })

  test('PATCH cannot enable auto-queue or persist accompanying settings', async () => {
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    const configPath = repoConfigPath(workspace.root)
    const before = readFileSync(configPath, 'utf8')
    const res = await patch('repo1', '{"autoQueue":true,"autoRebase":true}')
    expect(res.status).toBe(400)
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(await (await app.request('/api/repos/repo1/settings')).json()).toMatchObject({
      autoQueue: false,
      autoRebase: false,
    })
  })

  test('PATCH picks the forge remote only among the repo remotes', async () => {
    const entry = ws.workspaces.list().find((e) => e.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing from registry')
    mkdirSync(entry.path, { recursive: true })
    Bun.spawnSync(['git', 'init', '-q'], { cwd: entry.path })
    Bun.spawnSync(['git', 'remote', 'add', 'gitlab', 'git@gitlab.com:me/app.git'], {
      cwd: entry.path,
    })
    expect((await patch('repo1', '{"forgeRemote":"nope"}')).status).toBe(400)
    const res = await patch('repo1', '{"forgeRemote":"gitlab"}')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ forgeRemote: 'gitlab', remotes: ['gitlab'] })
    expect(loadConfig(entry.path).config.forge.remote).toBe('gitlab')
  })

  test('PATCH switching the forge unpins the remote and matches it to the new forge', async () => {
    const entry = ws.workspaces.list().find((e) => e.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing from registry')
    const savedState = process.env.XDG_STATE_HOME
    // Credential URLs decide the forge host, so the operator's token store must not leak in.
    process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), 'amagi-state-'))
    try {
      mkdirSync(entry.path, { recursive: true })
      Bun.spawnSync(['git', 'init', '-q'], { cwd: entry.path })
      Bun.spawnSync(['git', 'remote', 'add', 'origin', 'git@github.com:me/app.git'], {
        cwd: entry.path,
      })
      Bun.spawnSync(['git', 'remote', 'add', 'lab', 'git@gitlab.com:me/app.git'], {
        cwd: entry.path,
      })
      expect(await (await patch('repo1', '{"forgeRemote":"origin"}')).json()).toMatchObject({
        forgeRemote: 'origin',
        forgeRemotePinned: true,
      })
      expect(await (await patch('repo1', '{"forgeKind":"gitlab"}')).json()).toMatchObject({
        forgeKind: 'gitlab',
        forgeRemote: 'lab',
        forgeRemotePinned: false,
      })
      expect(ws.workspaces.get('repo1')?.config.forge.remote).toBe('lab')
    } finally {
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
    }
  })

  test('PATCH persists ntfy settings and applies them to the workspace', async () => {
    const res = await patch(
      'repo1',
      JSON.stringify({ ntfyTopic: 'queue-alerts', ntfyServer: 'https://ntfy.example' }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      autoQueue: false,
      autoRebase: false,
      epicCloseEnabled: true,
      epicCloseAvailable: true,
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
      desktopFailureAlerts: false,
      reviewEnabled: false,
      reviewMaxRounds: 3,
      forgeKind: 'github',
      forgeRemote: 'origin',
      forgeRemotePinned: false,
      remotes: expect.any(Array),
      forgeCredentials: expect.any(Object),
    })
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    expect(workspace.config.notify.ntfyTopic).toBe('queue-alerts')
    expect(loadConfig(workspace.root).config.notify).toMatchObject({
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
    })
    expect((await patch('repo1', '{"autoRebase":true}')).status).toBe(200)
    expect(loadConfig(workspace.root).config.notify).toMatchObject({
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
    })
    expect((await patch('repo1', '{"ntfyTopic":""}')).status).toBe(200)
    expect(loadConfig(workspace.root).config.notify).toMatchObject({
      ntfyTopic: '',
      ntfyServer: 'https://ntfy.example',
    })
    expect(loadConfig(workspace.root).config.loop.autoRebase).toBe(true)
    expect((await patch('repo1', '{"ntfyServer":""}')).status).toBe(400)
  })

  test('PATCH persists the desktop failure alert setting for this repository', async () => {
    const res = await patch('repo1', JSON.stringify({ desktopFailureAlerts: true }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ desktopFailureAlerts: true })
    expect(ws.workspaces.get('repo1')?.config.notify.desktopFailureAlerts).toBe(true)
    expect(ws.workspaces.get('repo2')?.config.notify.desktopFailureAlerts).toBe(false)
    expect(await (await app.request('/api/repos/repo1/settings')).json()).toMatchObject({
      desktopFailureAlerts: true,
    })
  })

  test('PATCH persists review enablement independently for each repository', async () => {
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    const res = await patch('repo1', JSON.stringify({ reviewEnabled: true, reviewMaxRounds: 5 }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ reviewEnabled: true, reviewMaxRounds: 5 })
    expect(workspace.config.review.enabled).toBe(true)
    expect(loadConfig(workspace.root).config.review).toMatchObject({ enabled: true, maxRounds: 5 })
    expect(ws.workspaces.get('repo2')?.config.review.enabled).toBe(false)
    expect((await patch('repo1', JSON.stringify({ reviewEnabled: false }))).status).toBe(200)
    expect(loadConfig(workspace.root).config.review).toMatchObject({ enabled: false, maxRounds: 5 })
    expect(await (await app.request('/api/repos/repo1/settings')).json()).toMatchObject({
      reviewEnabled: false,
    })
    expect((await patch('repo1', JSON.stringify({ reviewEnabled: 'true' }))).status).toBe(400)
  })

  test('PATCH persists the maximum review rounds and updates the workspace config', async () => {
    const res = await patch('repo1', JSON.stringify({ reviewMaxRounds: 5 }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ reviewMaxRounds: 5 })
    expect(ws.workspaces.get('repo1')?.config.review.maxRounds).toBe(5)
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    expect(loadConfig(workspace.root).config.review.maxRounds).toBe(5)
    expect((await patch('repo1', JSON.stringify({ reviewMaxRounds: 0 }))).status).toBe(400)
  })

  test('test-ntfy sends to the saved topic and rejects an unset topic', async () => {
    const originalFetch = globalThis.fetch
    const requests: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      requests.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    try {
      expect(
        (await app.request('/api/repos/repo1/settings/test-ntfy', { method: 'POST' })).status,
      ).toBe(400)
      await patch('repo1', JSON.stringify({ ntfyTopic: 'saved-topic' }))
      const response = await app.request('/api/repos/repo1/settings/test-ntfy', { method: 'POST' })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      expect(requests).toEqual(['https://ntfy.sh/saved-topic'])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('PATCH switches the PR forge and picks shared credentials without exposing them', async () => {
    const savedState = process.env.XDG_STATE_HOME
    const tokenVars = ['GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN']
    const savedEnv = Object.fromEntries(tokenVars.map((name) => [name, process.env[name]]))
    const state = mkdtempSync(join(tmpdir(), 'amagi-forge-state-'))
    process.env.XDG_STATE_HOME = state
    for (const name of tokenVars) delete process.env[name]
    try {
      const created = await app.request('/api/forge-credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'gitlab', name: 'bot', token: 'glpat-secret' }),
      })
      expect(created.status).toBe(200)
      const bot = (await created.json()) as { id: string }
      await app.request('/api/forge-credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'gitlab', name: 'other', token: 'glpat-other' }),
      })
      const res = await patch(
        'repo1',
        JSON.stringify({ forgeKind: 'gitlab', forgeCredentials: { gitlab: bot.id } }),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body).toMatchObject({
        forgeKind: 'gitlab',
        forgeRemote: 'origin',
        forgeRemotePinned: false,
        remotes: expect.any(Array),
        forgeCredentials: {
          github: { credential: null, source: null },
          gitlab: { credential: bot.id, source: 'picked' },
        },
      })
      expect(JSON.stringify(body)).not.toContain('glpat-')
      const listed = await (await app.request('/api/forge-credentials')).text()
      expect(listed).toContain('bot')
      expect(listed).not.toContain('glpat-')
      const workspace = ws.workspaces.get('repo1')
      if (workspace === null) throw new Error('repo1 missing')
      expect(workspace.config.forge.kind).toBe('gitlab')
      expect(loadConfig(workspace.root).config.forge.kind).toBe('gitlab')
      expect(readFileSync(repoConfigPath(workspace.root), 'utf8')).not.toContain('glpat-')
      expect(ws.workspaces.get('repo2')?.config.forge.kind).toBe('github')

      expect((await patch('repo1', `{"forgeCredentials":{"github":"${bot.id}"}}`)).status).toBe(400)
      expect(
        (await app.request(`/api/forge-credentials/${bot.id}`, { method: 'DELETE' })).status,
      ).toBe(200)
      expect(await (await app.request('/api/repos/repo1/settings')).json()).toMatchObject({
        forgeCredentials: { gitlab: { source: 'only' } },
      })
      expect((await patch('repo1', '{"forgeKind":"bitbucket"}')).status).toBe(400)
    } finally {
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      rmSync(state, { recursive: true, force: true })
    }
  })

  test('PATCH rejects an empty body', async () => {
    expect((await patch('repo1', '{}')).status).toBe(400)
  })

  test('PATCH rejects unknown settings instead of persisting a worker count', async () => {
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: {
        status: async () => ({
          name: 'repo1',
          available: true,
          capacity: 1,
          busySeats: 0,
          totalSeats: 1,
          running: [],
          startedAt: {},
          resources: {},
          tasks: {},
          autoQueue: false,
        }),
        start: async () => ({ ok: true, taskId: 'bd-1' }),
        stop: async () => ({ ok: true, taskId: 'bd-1' }),
        retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
      },
      runnerRepo: 'repo1',
    })
    expect((await patch('repo1', '{"maxParallel":3}')).status).toBe(400)
  })

  test('404s for an unknown repo', async () => {
    expect((await app.request('/api/repos/nope/settings')).status).toBe(404)
  })

  test('persists inline identities and rejects invalid gitconfig text', async () => {
    expect(await (await app.request('/api/repos/repo1/git-identity')).json()).toEqual({
      gitIdentity: null,
    })
    const identity = {
      mode: 'inline' as const,
      value: '[user]\n\tname = Test\n\temail = test@example.com\n',
    }
    const saved = await patchIdentity('repo1', identity)
    expect({ status: saved.status, body: await saved.text() }).toEqual({
      status: 200,
      body: JSON.stringify({ gitIdentity: identity }),
    })
    expect(ws.workspaces.list().find((entry) => entry.key === 'repo1')?.gitIdentity).toEqual(
      identity,
    )

    const invalid = await patchIdentity('repo1', { mode: 'inline', value: '[user\nname = bad' })
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error).toMatch(/bad config line|invalid/i)
  })

  test('rejects a missing path and accepts a readable gitconfig file', async () => {
    const missing = await patchIdentity('repo1', {
      mode: 'path',
      value: join(tmpdir(), 'amagi-missing-identity.gitconfig'),
    })
    expect(missing.status).toBe(400)

    const dir = mkdtempSync(join(tmpdir(), 'amagi-identity-'))
    try {
      const file = join(dir, 'identity.gitconfig')
      writeFileSync(file, '[user]\nname = Test\n')
      const valid = await patchIdentity('repo1', { mode: 'path', value: file })
      expect(valid.status).toBe(200)
      expect(await valid.json()).toEqual({ gitIdentity: { mode: 'path', value: file } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('fleet endpoints', () => {
  const savedXdg = process.env.XDG_CONFIG_HOME
  let home: string
  let fleet: FleetWorkerStatus[]

  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const create = async (body: unknown) =>
    (await (await send('POST', '/api/workers', body)).json()) as { id: string }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'amagi-fleet-home-'))
    process.env.XDG_CONFIG_HOME = home
    ws = testWorkspaces(['repo1', 'repo2'])
    store = ws.store('repo1')
    fleet = []
    app = operatorApp({
      workspaces: ws.workspaces,
      runner: {
        status: async () => ({
          name: 'repo1',
          available: true,
          capacity: 1,
          busySeats: 0,
          totalSeats: 1,
          running: [],
          startedAt: {},
          resources: {},
          tasks: {},
          autoQueue: false,
          fleet,
        }),
        start: async () => ({ ok: true, taskId: 'bd-1' }),
        stop: async () => ({ ok: true, taskId: 'bd-1' }),
        retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
      },
      runnerRepo: 'repo1',
    })
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = savedXdg
  })

  test('repository workers use profiles and stay isolated when profiles change', async () => {
    const profile = { profile_name: 'Careful', harness: 'codex', model: 'first', effort: 'high' }
    expect((await send('PUT', '/api/profiles', { profiles: [profile] })).status).toBe(200)
    const worker = {
      id: 'local',
      name: 'Local',
      kind: 'claude',
      profile: 'Careful',
      seat: 'shared',
      enabled: true,
    }
    expect((await send('PUT', '/api/repos/repo1/workers', { workers: [worker] })).status).toBe(200)
    expect(ws.workspaces.get('repo1')?.config.worker[0]).toMatchObject({
      kind: 'codex',
      model: 'first',
      seat: 'shared',
    })
    expect(ws.workspaces.get('repo2')?.config.worker).toEqual([])
    expect(
      (await send('PUT', '/api/profiles', { profiles: [{ ...profile, model: 'second' }] })).status,
    ).toBe(200)
    expect(ws.workspaces.get('repo1')?.config.worker[0]?.model).toBe('second')
    expect((await send('PUT', '/api/profiles', { profiles: [] })).status).toBe(400)
    expect(
      (
        await send('PUT', '/api/repos/repo1/workers', {
          workers: [{ ...worker, profile: 'missing' }],
        })
      ).status,
    ).toBe(400)
  })

  test('a created worker persists globally and starts disabled', async () => {
    const res = await send('POST', '/api/workers', { name: 'Codex 1', kind: 'codex' })
    expect(res.status).toBe(201)
    const worker = (await res.json()) as { id: string }
    expect(worker).toMatchObject({ name: 'Codex 1', kind: 'codex', enabled: false })
    expect(loadGlobalConfig().worker.map((w) => w.id)).toEqual([worker.id])
    expect(ws.workspaces.get('repo1')?.config.worker.map((w) => w.id)).toEqual([worker.id])
    const list = (await (await app.request('/api/workers')).json()) as {
      workers: { id: string; enabled: boolean; taskId: string | null }[]
    }
    expect(list.workers).toEqual([
      expect.objectContaining({ id: worker.id, enabled: false, taskId: null }),
    ])
  })

  test('worker count fields persist, lowering count clamps seats, and invalid capacity is rejected', async () => {
    const res = await send('POST', '/api/workers', {
      name: 'Claude',
      kind: 'claude',
      count: 3,
      seatCount: 3,
    })
    expect(res.status).toBe(201)
    const { id } = (await res.json()) as { id: string }
    expect(loadGlobalConfig().worker[0]).toMatchObject({ count: 3, seatCount: 3 })

    const lowered = await send('PATCH', `/api/workers/${id}`, { count: 2 })
    expect(lowered.status).toBe(200)
    expect(loadGlobalConfig().worker[0]).toMatchObject({ count: 2, seatCount: 2 })

    const invalid = await send('PATCH', `/api/workers/${id}`, { count: 1, seatCount: 2 })
    expect(invalid.status).toBe(400)
    expect(loadGlobalConfig().worker[0]).toMatchObject({ count: 2, seatCount: 2 })
  })

  test('worker role assignments persist and reject roles outside the fleet', async () => {
    const created = await send('POST', '/api/workers', {
      name: 'Reviewer',
      kind: 'codex',
      roles: ['review'],
    })
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as { id: string }
    expect(loadGlobalConfig().worker[0]?.roles).toEqual(['review'])

    const updated = await send('PATCH', `/api/workers/${id}`, { roles: ['implement', 'review'] })
    expect(updated.status).toBe(200)
    expect(loadGlobalConfig().worker[0]?.roles).toEqual(['implement', 'review'])
    expect((await send('PATCH', `/api/workers/${id}`, { roles: ['triage'] })).status).toBe(400)
  })

  test('worker difficulty levels persist, a null takes every level again', async () => {
    const { id } = await create({ name: 'Haiku', kind: 'claude', difficulties: ['low'] })
    expect(loadGlobalConfig().worker[0]?.difficulties).toEqual(['low'])
    const list = (await (await app.request('/api/workers')).json()) as {
      difficultyLevels: string[]
    }
    expect(list.difficultyLevels).toEqual(['low', 'medium', 'high'])
    expect((await send('PATCH', `/api/workers/${id}`, { difficulties: null })).status).toBe(200)
    expect(loadGlobalConfig().worker[0]?.difficulties).toBeUndefined()
  })

  test('an edit persists, a null clears a field, and a live run is left alone', async () => {
    const { id } = await create({ name: 'One', kind: 'claude', model: 'opus', seat: 'mine' })
    fleet = [
      {
        id,
        name: 'One',
        roles: ['implement'],
        kind: 'claude',
        model: null,
        effort: null,
        seat: 'claude',
        displaySlot: 1,
        enabled: true,
        busy: true,
        taskId: 'bd-9',
      },
    ]
    const res = await send('PATCH', `/api/workers/${id}`, { name: 'Renamed', model: null })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id, name: 'Renamed', taskId: 'bd-9' })
    const saved = loadGlobalConfig().worker[0]
    expect(saved).toMatchObject({ id, name: 'Renamed', seat: 'mine' })
    expect(saved?.model).toBeUndefined()
  })

  test('enabled persists and is the only worker on/off setting', async () => {
    const { id } = await create({ name: 'One', kind: 'claude' })
    expect((await send('PATCH', `/api/workers/${id}`, { enabled: true })).status).toBe(200)
    expect(loadGlobalConfig().worker[0]?.enabled).toBe(true)
    expect(ws.workspaces.get('repo1')?.config.worker[0]?.enabled).toBe(true)
    expect((await send('PATCH', `/api/workers/${id}`, { on: false })).status).toBe(400)
    expect(loadGlobalConfig().worker[0]?.enabled).toBe(true)
  })

  test('deleting a worker mid-run is refused with the running task', async () => {
    const { id } = await create({ name: 'One', kind: 'claude' })
    fleet = [
      {
        id,
        name: 'One',
        roles: ['implement'],
        kind: 'claude',
        model: null,
        effort: null,
        seat: 'claude',
        displaySlot: 1,
        enabled: true,
        busy: true,
        taskId: 'bd-9',
      },
    ]
    const refused = await send('DELETE', `/api/workers/${id}`)
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { error: string }).error).toContain('bd-9')
    fleet = []
    expect((await send('DELETE', `/api/workers/${id}`)).status).toBe(200)
    expect(loadGlobalConfig().worker).toEqual([])
    expect(ws.workspaces.get('repo1')?.config.worker).toEqual([])
  })

  test('validation failures use the error shape and unknown workers 404', async () => {
    const bad = await send('POST', '/api/workers', { name: 'x', kind: 'gpt' })
    expect(bad.status).toBe(400)
    expect(typeof ((await bad.json()) as { error: string }).error).toBe('string')
    const { id } = await create({ name: 'One', kind: 'claude' })
    expect((await send('PATCH', `/api/workers/${id}`, {})).status).toBe(400)
    expect((await send('PATCH', '/api/workers/w-nope', { name: 'x' })).status).toBe(404)
    expect((await send('DELETE', '/api/workers/w-nope')).status).toBe(404)
  })

  test('watchers are updated in the global config and the stall watcher takes only enabled', async () => {
    const res = await send('PATCH', '/api/watchers/mention', { kind: 'codex', model: 'gpt-x' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      enabled: true,
      allowedAuthors: [],
      kind: 'codex',
      model: 'gpt-x',
    })
    await send('PATCH', '/api/watchers/mention', { model: null, enabled: false })
    expect(loadGlobalConfig().watchers.mention).toEqual({
      enabled: false,
      allowedAuthors: [],
      kind: 'codex',
    })
    expect((await send('PATCH', '/api/watchers/stall', { model: 'x' })).status).toBe(400)
    expect((await send('PATCH', '/api/watchers/stall', { enabled: false })).status).toBe(200)
    expect(loadGlobalConfig().watchers.stall.enabled).toBe(false)
    expect((await send('PATCH', '/api/watchers/review', { enabled: false })).status).toBe(400)
  })

  test('seat names include legacy references and rename or remove references atomically', async () => {
    const { id } = await create({ name: 'One', kind: 'claude', seat: 'old-seat' })
    await send('PATCH', '/api/watchers/mention', { seat: 'old-seat' })
    writeGlobalConfig({
      harness: {
        implement: { kind: 'claude', seat: 'old-seat' },
        definitions: { named: { kind: 'codex', seat: 'old-seat' } },
      },
      review: { harness: { kind: 'codex', seat: 'old-seat' } },
    })

    expect(await (await app.request('/api/seat-names')).json()).toEqual({
      seats: [{ name: 'old-seat', count: 1 }],
    })
    const renamed = await send('PUT', '/api/seat-names', {
      seats: [{ name: 'new-seat', count: 2 }],
      renames: [{ from: 'old-seat', to: 'new-seat' }],
    })
    expect(renamed.status).toBe(200)
    expect(loadGlobalConfig()).toMatchObject({
      seats: [{ name: 'new-seat', count: 2 }],
      worker: [{ id, seat: 'new-seat' }],
      watchers: { mention: { seat: 'new-seat' } },
      harness: {
        implement: { seat: 'new-seat' },
        definitions: { named: { seat: 'new-seat' } },
      },
      review: { harness: { seat: 'new-seat' } },
    })
    for (const entry of ws.workspaces.list()) {
      expect(ws.workspaces.get(entry.key)?.config).toMatchObject({
        seats: [{ name: 'new-seat', count: 2 }],
        worker: [{ id, seat: 'new-seat' }],
        watchers: { mention: { seat: 'new-seat' } },
        harness: {
          implement: { seat: 'new-seat' },
          definitions: { named: { seat: 'new-seat' } },
        },
        review: { harness: { seat: 'new-seat' } },
      })
    }
    const occupancy = (await (await app.request('/api/seats')).json()) as {
      seats: { seat: string }[]
    }
    expect(occupancy.seats.map(({ seat }) => seat)).toContain('new-seat-1')

    const removed = await send('PUT', '/api/seat-names', { seats: [] })
    expect(removed.status).toBe(200)
    const config = loadGlobalConfig()
    expect(config.seats).toEqual([])
    expect(config.worker[0]?.seat).toBeUndefined()
    expect(config.watchers.mention.seat).toBeUndefined()
    expect(config.harness.implement.seat).toBeUndefined()
    expect(config.harness.definitions.named?.seat).toBeUndefined()
    expect(config.review.harness?.seat).toBeUndefined()

    await send('PUT', '/api/seat-names', { seats: ['unused-seat'] })
    expect(await (await app.request('/api/seat-names')).json()).toEqual({
      seats: [{ name: 'unused-seat', count: 1 }],
    })
    const withUnused = (await (await app.request('/api/seats')).json()) as {
      seats: { seat: string }[]
    }
    expect(withUnused.seats.map(({ seat }) => seat)).toContain('unused-seat')
  })

  test('saving seats skips a repo whose config cannot load', async () => {
    const entry = ws.workspaces.list().find((repo) => repo.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing')
    writeFileSync(join(entry.path, '.amagi', 'config.toml'), '[repo]\nbaseBranch = "custom"\n')
    ws.workspaces.close()
    const saved = await send('PUT', '/api/seat-names', { seats: [{ name: 'codex', count: 2 }] })
    expect(saved.status).toBe(200)
    expect(loadGlobalConfig().seats).toEqual([{ name: 'codex', count: 2 }])
    expect(ws.workspaces.get('repo2')?.config.seats).toEqual([{ name: 'codex', count: 2 }])
  })

  test('increasing seat capacity does not start a run', async () => {
    await send('PUT', '/api/seat-names', { seats: [{ name: 'codex', count: 1 }] })
    await create({ name: 'Codex', kind: 'codex', seat: 'codex', count: 2, enabled: true })
    const seats = new Map([['codex', 'existing/task']])
    const services = new Map<string, RunService>()
    let claimCalls = 0
    for (const entry of ws.workspaces.list()) {
      const workspace = ws.workspaces.get(entry.key)
      if (workspace === null) throw new Error('workspace missing')
      const tracker = new FakeGateTracker()
      tracker.claim = async () => {
        claimCalls++
        return null
      }
      workspace.tracker = tracker
      services.set(
        entry.key,
        new RunService({
          store: workspace.store,
          tracker,
          config: workspace.config,
          repoRoot: workspace.root,
          repoName: entry.key,
          seats,
        }),
      )
    }
    app = operatorApp({ workspaces: ws.workspaces, runnerForRepo: (repo) => services.get(repo) })
    const saved = await send('PUT', '/api/seat-names', { seats: [{ name: 'codex', count: 2 }] })
    expect(saved.status).toBe(200)
    for (const service of services.values()) {
      const status = await service.status()
      expect(status.running).toEqual([])
      expect(status.fleet?.map(({ seat }) => seat)).toEqual(['codex-1', 'codex-2'])
    }
    expect(claimCalls).toBe(0)
    const occupancy = (await (await app.request('/api/seats')).json()) as {
      seats: { seat: string }[]
    }
    expect(occupancy.seats.map(({ seat }) => seat)).toEqual(['claude', 'codex-1', 'codex-2'])
  })

  test('participation flags persist and show on the repo list', async () => {
    const res = await send('PATCH', '/api/repos/repo1/participation', { workers: false })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ workers: false, watchers: true })
    await send('PATCH', '/api/repos/repo2/participation', { watchers: false })
    const repos = (await (await app.request('/api/repos')).json()) as {
      key: string
      workers: boolean
      watchers: boolean
    }[]
    expect(repos.map(({ key, workers, watchers }) => ({ key, workers, watchers }))).toEqual([
      { key: 'repo1', workers: false, watchers: true },
      { key: 'repo2', workers: true, watchers: false },
    ])
    expect((await send('PATCH', '/api/repos/nope/participation', { workers: true })).status).toBe(
      404,
    )
  })
})

describe('GET /api/seats', () => {
  const savedConfigHome = process.env.XDG_CONFIG_HOME
  let configHome: string

  beforeEach(() => {
    configHome = mkdtempSync(join(tmpdir(), 'amagi-seats-home-'))
    process.env.XDG_CONFIG_HOME = configHome
    ws = testWorkspaces(['repo-a', 'repo-b'])
    const repoB = ws.workspaces.get('repo-b')
    if (repoB === null) throw new Error('repo-b workspace missing')
    repoB.config.harness.implement.seat = 'free-seat'
    const status = (repo: string, taskId: string, waitingOnSeat: boolean) => ({
      name: repo,
      available: false,
      capacity: 1,
      running: [taskId],
      startedAt: {},
      resources: {},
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
      autoQueue: false,
    })
    app = operatorApp({
      workspaces: ws.workspaces,
      runnerForRepo: (repo) =>
        ({
          status: async () =>
            repo === 'repo-a'
              ? status('repo-a', 'task-a', false)
              : status('repo-b', 'task-b', true),
        }) as RunServiceApi,
    })
  })

  afterEach(() => {
    ws.cleanup()
    rmSync(configHome, { recursive: true, force: true })
    if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = savedConfigHome
  })

  test('aggregates holders and waiters across repos and lists free configured seats', async () => {
    const res = await app.request('/api/seats')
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
    const store = ws.store('repo-a')
    store.append('task-a', { type: 'task.claimed', title: 'task-a', tracker: 'beads' })
    store.append('task-a', { type: 'task.reset', reason: 'retry' })
    const { seats } = (await (await app.request('/api/seats')).json()) as {
      seats: { seat: string; holder: { attempt?: number } | null }[]
    }
    expect(seats.find(({ seat }) => seat === 'claude')?.holder?.attempt).toBe(2)
  })

  test('skips a repo whose config cannot load', async () => {
    const repos = ws.workspaces.list()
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
    const res = await app.request('/api/seats')
    expect(res.status).toBe(200)
    const occupancy = (await res.json()) as { seats: { seat: string; state: string }[] }
    expect(occupancy.seats).toContainEqual(
      expect.objectContaining({ seat: 'claude', state: 'held' }),
    )
  })

  test('seat status does not discover or queue ready tracker issues', async () => {
    const workspace = ws.workspaces.get('repo-b')
    if (workspace === null) throw new Error('repo-b workspace missing')
    workspace.config.worker = [
      WorkerConfig.parse({ id: 'w', name: 'w', kind: 'claude', enabled: true }),
    ]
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
    const res = await app.request('/api/seats')
    expect(res.status).toBe(200)
    expect(queries).toBe(0)
    expect(await res.text()).not.toContain('bd-ready')
  })

  test('usage rates skip a repo whose config cannot load', async () => {
    const repos = ws.workspaces.list()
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
    const res = await app.request('/api/usage-rates')
    expect(res.status).toBe(200)
  })

  test('a run on the original seat stays visible after adding replicas', async () => {
    writeGlobalConfig({ seats: [{ name: 'claude', count: 2 }] })
    const occupancy = (await (await app.request('/api/seats')).json()) as {
      seats: { seat: string; state: string; waiters: { taskId: string }[] }[]
    }
    expect(occupancy.seats.map(({ seat }) => seat)).toEqual([
      'claude',
      'claude-1',
      'claude-2',
      'free-seat',
    ])
    expect(occupancy.seats[0]).toMatchObject({
      state: 'held',
      waiters: [{ taskId: 'task-b' }],
    })
  })
})

describe('GET /api/repos/:repo/tasks/:id', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('returns the task with its open questions', async () => {
    claim('bd-1')
    store.append('bd-1', {
      type: 'question.asked',
      questionId: 'q1',
      question: 'which registry?',
      options: ['npm', 'nexus'],
      gateRef: null,
    })
    const res = await app.request('/api/repos/repo1/tasks/bd-1')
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
    const res = await app.request('/api/repos/repo1/tasks/nope')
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
    ws = testWorkspaces(['repo1'], { trackerFor: () => new FakeIssueTracker() })
    app = operatorApp({ workspaces: ws.workspaces })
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
    return app.request(base, { method: 'POST', body: form })
  }

  test('uploads, lists, downloads as an attachment, and deletes', async () => {
    const posted = await upload('notes.html', '<script>alert(1)</script>')
    expect(posted.status).toBe(200)
    expect(((await posted.json()) as { attachments: { name: string }[] }).attachments).toEqual([
      expect.objectContaining({ name: 'notes.html', directory: false }),
    ])

    const listed = (await (await app.request(base)).json()) as {
      attachments: { name: string }[]
      declared: string[]
    }
    expect(listed.attachments.map((a) => a.name)).toEqual(['notes.html'])
    expect(listed.declared).toEqual([])

    const download = await app.request(`${base}/notes.html`)
    expect(download.status).toBe(200)
    expect(download.headers.get('Content-Disposition')).toStartWith('attachment')
    expect(download.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(await download.text()).toBe('<script>alert(1)</script>')

    const deleted = await app.request(`${base}/notes.html`, { method: 'DELETE' })
    expect(deleted.status).toBe(200)
    expect(((await deleted.json()) as { attachments: unknown[] }).attachments).toEqual([])
    expect((await app.request(`${base}/notes.html`)).status).toBe(404)
    expect((await app.request(`${base}/notes.html`, { method: 'DELETE' })).status).toBe(404)
  })

  test('rejects names that escape the store', async () => {
    expect((await upload('../x', 'escape')).status).toBe(400)
    expect((await app.request(`${base}/..%2Fx`)).status).toBe(400)
    expect((await app.request(`${base}/..%2Fx`, { method: 'DELETE' })).status).toBe(400)
    expect((await app.request(`${base}/..`)).status).not.toBe(200)
    const listed = (await (await app.request(base)).json()) as { attachments: unknown[] }
    expect(listed.attachments).toEqual([])
  })
})

describe('GET /api/repos/:repo/events', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('replays from a sequence number without repeating it', async () => {
    const first = claim('bd-1')
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    const res = await app.request(`/api/repos/repo1/events?sinceSeq=${first.seq}`)
    const body = (await res.json()) as { seq: number; type: string }[]
    expect(body).toHaveLength(1)
    expect(body[0]?.type).toBe('task.state')
  })

  test('pages compact history without dropping a later event or rescanning skipped log lines', async () => {
    const first = claim('bd-1')
    store.append('bd-1', { type: 'checks.output', text: 'skipped between pages' })
    const second = claim('bd-2')
    const last = store.append('bd-2', { type: 'checks.output', text: 'skipped at the tail' })
    const base = '/api/repos/repo1/events?compact=1'

    const firstPage = await app.request(`${base}&limit=1`)
    expect(await firstPage.json()).toEqual([first])
    expect(firstPage.headers.get('x-amagi-next-seq')).toBe(String(first.seq))

    const nextPage = await app.request(`${base}&limit=2&sinceSeq=${first.seq}`)
    expect(await nextPage.json()).toEqual([second])
    expect(nextPage.headers.get('x-amagi-next-seq')).toBe(String(last.seq))
  })

  test('scopes to one task', async () => {
    claim('bd-1')
    claim('bd-2')
    const res = await app.request('/api/repos/repo1/events?taskId=bd-2')
    const body = (await res.json()) as { taskId: string | null }[]
    expect(body.every((e) => e.taskId === 'bd-2')).toBe(true)
  })
})

describe('GET /api/repos/:repo/watchers/:name/runs', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('returns a window of complete runs, newest first', async () => {
    for (const runId of ['old', 'new']) {
      store.append(null, {
        type: 'watcher.run.started',
        repo: 'repo1',
        name: 'stall-watcher',
        runId,
      })
      store.append(null, {
        type: 'watcher.action',
        repo: 'repo1',
        name: 'stall-watcher',
        runId,
        targetType: 'task',
        targetId: `am-${runId}`,
        result: 'recovered',
        level: 'info',
      })
      store.append(null, {
        type: 'watcher.run.finished',
        repo: 'repo1',
        name: 'stall-watcher',
        runId,
        ok: true,
      })
    }
    const res = await app.request('/api/repos/repo1/watchers/stall-watcher/runs?limit=1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      runs: { runId: string; actions: { targetId: string }[] }[]
    }
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]?.runId).toBe('new')
    expect(body.runs[0]?.actions[0]?.targetId).toBe('am-new')
  })
})

describe('GET /api/repos/:repo/questions', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  test('lists only unresolved questions', async () => {
    claim('bd-1')
    for (const id of ['q1', 'q2']) {
      store.append('bd-1', {
        type: 'question.asked',
        questionId: id,
        question: id,
        options: [],
        gateRef: null,
      })
    }
    store.append('bd-1', { type: 'question.answered', questionId: 'q1', answer: 'yes', via: 'web' })
    const res = await app.request('/api/repos/repo1/questions')
    const body = (await res.json()) as ProjectedQuestion[]
    expect(body.map((q) => q.id)).toEqual(['q2'])
  })
})

describe('question channel', () => {
  let tracker: FakeGateTracker

  beforeEach(() => {
    tracker = new FakeGateTracker()
    ws = testWorkspaces(['repo1'], { trackerFor: () => tracker })
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
  })

  const token = (id: string) => store.token(id)
  const implementing = (id: string) => {
    for (const to of ['worktree_ready', 'implementing'] as const) {
      store.append(id, { type: 'task.state', from: null, to })
    }
  }
  const ask = (id: string, question: string, options: string[] = []) =>
    app.request(`/api/repos/repo1/tasks/${id}/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question, options }),
    })
  const answer = (id: string, questionId: string, text: string, token?: string) =>
    app.request(`/api/repos/repo1/tasks/${id}/questions/${questionId}/answer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { 'X-Amagi-Token': token }),
      },
      body: JSON.stringify({ answer: text }),
    })
  const awaitQ = (id: string, questionId: string, t: string, deadlineMs?: number) =>
    app.request(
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
    expect(store.task('bd-1')?.state).toBe('awaiting_answer')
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
    expect(store.question(q.id)?.answer).toBeNull()

    const own = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(own.status).toBe(200)
    expect(store.question(q.id)?.answer).toBe('npm')
  })

  test('a workflow plan can only be approved by an operator', async () => {
    claim('bd-1')
    implementing('bd-1')
    const questionId = `${WORKFLOW_PLAN_QUESTION_PREFIX}${crypto.randomUUID()}`
    store.append('bd-1', {
      type: 'question.asked',
      questionId,
      question: 'Approve the reviewed plan?',
      options: ['Approve', 'Reject'],
      gateRef: null,
    })
    store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })

    expect((await answer('bd-1', questionId, 'Approve', token('bd-1'))).status).toBe(401)
    expect((await awaitQ('bd-1', questionId, token('bd-1'), 20)).status).toBe(401)
    expect((await answer('bd-1', questionId, 'approve')).status).toBe(400)
    expect(store.question(questionId)).toMatchObject({ answer: null, resolvedAt: null })
    expect((await answer('bd-1', questionId, 'Approve')).status).toBe(200)
    expect(store.question(questionId)?.answer).toBe('Approve')
    expect(store.task('bd-1')?.state).toBe('awaiting_answer')
  })

  test('a human workflow step can only be answered by an operator', async () => {
    claim('bd-1')
    const questionId = `${WORKFLOW_HUMAN_QUESTION_PREFIX}${crypto.randomUUID()}`
    store.append('bd-1', {
      type: 'question.asked',
      questionId,
      question: 'Review the generated plan.',
      options: [],
      gateRef: null,
    })

    expect((await answer('bd-1', questionId, 'approved', token('bd-1'))).status).toBe(401)
    expect((await answer('bd-1', questionId, 'approved')).status).toBe(200)
  })

  test('an answer landing before the poll starts is not lost', async () => {
    claim('bd-1')
    implementing('bd-1')
    const asked = await ask('bd-1', 'which registry?')
    const q = ((await asked.json()) as { question: ProjectedQuestion }).question
    await answer('bd-1', q.id, 'npm', token('bd-1'))

    const res = await awaitQ('bd-1', q.id, token('bd-1'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { question: ProjectedQuestion }
    expect(body.question.answer).toBe('npm')
    expect(body.question.resolvedAt).not.toBeNull()
  })

  test('awaiting holds the request open until the answer arrives', async () => {
    claim('bd-1')
    implementing('bd-1')
    const asked = await ask('bd-1', 'which registry?')
    const q = ((await asked.json()) as { question: ProjectedQuestion }).question

    const pending = awaitQ('bd-1', q.id, token('bd-1'))
    const answered = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(answered.status).toBe(200)

    const res = await pending
    expect(res.status).toBe(200)
    const body = (await res.json()) as { question: ProjectedQuestion }
    expect(body.question.answer).toBe('npm')
    expect(store.task('bd-1')?.state).toBe('implementing')
  })

  test('awaiting times out and marks the question resolved', async () => {
    claim('bd-1')
    implementing('bd-1')
    const asked = await ask('bd-1', 'which registry?')
    const q = ((await asked.json()) as { question: ProjectedQuestion }).question
    const res = await awaitQ('bd-1', q.id, token('bd-1'), 20)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { question: ProjectedQuestion }
    expect(body.question.resolvedAt).not.toBeNull()
    expect(store.question(q.id)?.answer).toBeNull()
  })

  test('a question that timed out can still be answered later', async () => {
    claim('bd-1')
    implementing('bd-1')
    const asked = await ask('bd-1', 'which registry?')
    const q = ((await asked.json()) as { question: ProjectedQuestion }).question
    await awaitQ('bd-1', q.id, token('bd-1'), 20)
    expect(store.question(q.id)?.resolvedAt).not.toBeNull()

    const res = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(res.status).toBe(200)
    expect(store.question(q.id)?.answer).toBe('npm')
    expect(store.task('bd-1')?.state).toBe('implementing')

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
    app = operatorApp({
      workspaces: ws.workspaces,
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
    const sent = store.events().filter((e) => e.type === 'notify.sent')
    expect(sent).toHaveLength(2)
    expect(sent.map((e) => e.type === 'notify.sent' && e.channel).sort()).toEqual(['broken', 'spy'])
  })

  test('asking records desktop delivery failures when dashboard alerts are enabled', async () => {
    const workspace = ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    workspace.config.notify.desktopFailureAlerts = true
    app = operatorApp({
      workspaces: ws.workspaces,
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
    expect(store.events().filter((event) => event.type === 'notify.failed')).toMatchObject([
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
    expect(store.question(body.question.id)?.gateRef).toBe('gate-7')
  })

  test('asking outside implementing is a 409 that leaves no question or gate', async () => {
    claim('bd-1')
    for (const to of ['worktree_ready', 'implementing', 'checks', 'reviewing', 'fixing'] as const) {
      store.append('bd-1', { type: 'task.state', from: null, to })
    }
    claim('bd-2')
    store.append('bd-2', { type: 'task.state', from: null, to: 'cancelled' })

    for (const id of ['bd-1', 'bd-2']) {
      const res = await ask(id, 'which registry?')
      expect(res.status).toBe(409)
    }
    expect(tracker.opened).toEqual([])
    expect(store.events().filter((e) => e.type === 'question.asked')).toEqual([])
    expect(store.task('bd-1')?.state).toBe('fixing')
  })

  test('stopping a parked task resolves its gate', async () => {
    claim('bd-1')
    implementing('bd-1')
    await ask('bd-1', 'which registry?')
    const res = await app.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST' })
    expect(res.status).toBe(200)
    await Bun.sleep(0)
    expect(tracker.resolved).toEqual(['gate-7'])
  })

  test('answering resolves the gate', async () => {
    claim('bd-1')
    implementing('bd-1')
    const asked = await ask('bd-1', 'which registry?')
    const q = ((await asked.json()) as { question: ProjectedQuestion }).question

    const res = await answer('bd-1', q.id, 'npm', token('bd-1'))
    expect(res.status).toBe(200)
    expect(tracker.resolved).toEqual(['gate-7'])
  })
})

describe('GET /api/repos', () => {
  test('lists registered repositories while readiness checks are pending', async () => {
    ws = testWorkspaces(['repo1', 'repo2'])
    app = operatorApp({ workspaces: ws.workspaces })
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const diagnose = ws.workspaces.diagnose.bind(ws.workspaces)
    ws.workspaces.diagnose = async (entry) => {
      started.resolve()
      await resume.promise
      return diagnose(entry)
    }

    const readiness = app.request('/api/repos/readiness')
    try {
      await started.promise
      const res = await app.request('/api/repos')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(
        ws.workspaces.list().map(({ key, name, path, workers, watchers }) => ({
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
      path: ws.workspaces.list()[0]?.path,
      ready: [{ name: 'git root', ok: false }],
    })
  })
})

describe('POST /api/repos (onboarding)', () => {
  test('registers a new repo without a restart and reports readiness', async () => {
    ws = testWorkspaces([])
    app = operatorApp({ workspaces: ws.workspaces })
    const res = await app.request('/api/repos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: process.cwd() }),
    })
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
    expect(ws.workspaces.list().some((e) => e.key === body.key)).toBe(true)
  })

  test('rejects a path that is not a git repository', async () => {
    ws = testWorkspaces([])
    app = operatorApp({ workspaces: ws.workspaces })
    const res = await app.request('/api/repos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/nonexistent-path-xyz' }),
    })
    expect(res.status).toBe(400)
  })
})

describe('POST /api/repos/:repo/tasks/:id/git-requests', () => {
  let repo: string
  let wt: string
  const branch = 'amagi/bd-1-do-something'

  const git = (cwd: string, args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'amagi-git-request-repo-'))
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.name', 'Test'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    writeFileSync(join(repo, 'README.md'), '# demo\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])
    wt = mkdtempSync(join(tmpdir(), 'amagi-git-request-wt-'))
    git(repo, ['worktree', 'add', '-b', branch, wt, 'main'])

    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    app = operatorApp({ workspaces: ws.workspaces })
    store.append('bd-1', { type: 'task.claimed', title: 'do something', tracker: 'beads' })
    store.append('bd-1', { type: 'worktree.created', path: wt, branch })
    store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
  })

  afterEach(() => {
    ws.cleanup()
    rmSync(repo, { recursive: true, force: true })
    rmSync(wt, { recursive: true, force: true })
  })

  const request = (id: string, verb: unknown, token?: string) =>
    app.request(`/api/repos/repo1/tasks/${id}/git-requests`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { 'X-Amagi-Token': token }),
      },
      body: JSON.stringify({ verb }),
    })

  test('commits the worktree and returns the sha', async () => {
    writeFileSync(join(wt, 'hello.txt'), 'hi\n')
    const res = await request('bd-1', 'commit', store.token('bd-1'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { verb: string; sha: string }
    expect(body.verb).toBe('commit')
    expect(body.sha).toMatch(/^[0-9a-f]{40}$/)
    const created = store.events({ taskId: 'bd-1' }).find((e) => e.type === 'commit.created')
    expect(created?.type === 'commit.created' ? created.sha : null).toBe(body.sha)
    expect(git(wt, ['rev-parse', 'HEAD']).stdout.trim()).toBe(body.sha)
  })

  test('a checkpoint with changed check tooling keeps changes uncommitted and records the failure', async () => {
    writeFileSync(join(wt, 'tsconfig.json'), '{}\n')
    const before = git(wt, ['rev-parse', 'HEAD']).stdout
    const response = await request('bd-1', 'commit', store.token('bd-1'))
    expect(response.status).toBe(409)
    expect(git(wt, ['rev-parse', 'HEAD']).stdout).toBe(before)
    expect(git(wt, ['status', '--porcelain']).stdout).toContain('tsconfig.json')
    const event = store.events({ taskId: 'bd-1' }).find((e) => e.type === 'checks.finished')
    expect(event).toMatchObject({
      ok: false,
      results: [
        {
          command: 'amagi check-tooling guard',
          exitCode: 1,
          output: expect.stringContaining('tsconfig.json'),
        },
      ],
    })
  })

  test('rejects an unknown verb as a 400 before any git write', async () => {
    writeFileSync(join(wt, 'hello.txt'), 'hi\n')
    const res = await request('bd-1', 'rebase', store.token('bd-1'))
    expect(res.status).toBe(400)
    expect(git(wt, ['status', '--porcelain']).stdout.trim()).not.toBe('')
  })

  test('an outward-facing verb waits for the operator instead of running', async () => {
    const res = await request('bd-1', 'push', store.token('bd-1'))
    expect(res.status).toBe(202)
    const body = (await res.json()) as { requestId: string }
    const asked = store.events({ taskId: 'bd-1' }).find((e) => e.type === 'git.request')
    expect(asked?.type === 'git.request' ? asked.requestId : null).toBe(body.requestId)
  })

  test('a declined request is told back and cannot be decided again', async () => {
    const asked = await request('bd-1', 'pr', store.token('bd-1'))
    const { requestId } = (await asked.json()) as { requestId: string }
    const decide = () =>
      app.request(`/api/repos/repo1/tasks/bd-1/git-requests/${requestId}/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approve: false }),
      })
    const first = await decide()
    expect(first.status).toBe(200)
    expect(((await first.json()) as { result: string }).result).toBe('the operator declined pr')
    expect((await decide()).status).toBe(409)
  })

  test('a missing token is a 401', async () => {
    const res = await createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET }).request(
      '/api/repos/repo1/tasks/bd-1/git-requests',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verb: 'commit' }),
      },
    )
    expect(res.status).toBe(401)
  })

  test('an unknown task is a 404', async () => {
    const res = await request('nope', 'commit', 'x')
    expect(res.status).toBe(404)
  })

  test('a clean worktree fails with the git error', async () => {
    const res = await request('bd-1', 'commit', store.token('bd-1'))
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toContain('nothing to commit')
  })
})

test('unknown routes answer with the shared error shape', async () => {
  ws = testWorkspaces(['repo1'])
  app = operatorApp({ workspaces: ws.workspaces })
  const res = await app.request('/api/nope')
  expect(res.status).toBe(404)
  expect((await res.json()) as { error: string }).toHaveProperty('error')
})

/**
 * The dashboard consumes these routes through hono/client, so the response
 * types have to come out of the app with no hand written API types. This
 * fails at typecheck, not at runtime, if the route chain stops inferring.
 */
test('hono/client infers the store projections', async () => {
  ws = testWorkspaces(['repo1'])
  store = ws.store('repo1')
  app = operatorApp({ workspaces: ws.workspaces })
  claim('bd-1')
  const client = hc<AppType>('http://localhost', { fetch: app.request })

  const tasks = await client.api.repos[':repo'].tasks.$get({ param: { repo: 'repo1' }, query: {} })
  if (tasks.status !== 200) throw new Error('expected 200')
  const rows: ProjectedTask[] = await tasks.json()
  expect(rows[0]?.id).toBe('bd-1')

  const detail = await client.api.repos[':repo'].tasks[':id'].$get({
    param: { repo: 'repo1', id: 'bd-1' },
  })
  if (detail.status !== 200) throw new Error('expected 200')
  const body: { task: ProjectedTask; questions: ProjectedQuestion[] } = await detail.json()
  expect(body.task.title).toBe('work on bd-1')
})

describe('operator access', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    claim('bd-1')
  })

  const stop = (target: AppType, headers: Record<string, string> = {}) =>
    target.request('/api/repos/repo1/tasks/bd-1/stop', { method: 'POST', headers })

  test('a foreign Host is refused, even for reads', async () => {
    const app = createApp({ workspaces: ws.workspaces })
    const res = await app.request('http://evil.example/api/repos/repo1/tasks/bd-1')
    expect(res.status).toBe(403)
    const posted = await app.request('http://evil.example/api/repos/repo1/tasks/bd-1/stop', {
      method: 'POST',
    })
    expect(posted.status).toBe(403)
  })

  test('loopback names pass whatever the port', async () => {
    const app = createApp({ workspaces: ws.workspaces })
    for (const host of ['localhost:7777', '127.0.0.1:5173', '[::1]:7777']) {
      const res = await app.request(`http://${host}/api/repos/repo1/tasks/bd-1`)
      expect(res.status).toBe(200)
    }
  })

  test('the configured bind host passes, other names do not', async () => {
    const app = createApp({ workspaces: ws.workspaces, host: 'amagi.lan' })
    expect((await app.request('http://amagi.lan:7777/api/repos/repo1/tasks/bd-1')).status).toBe(200)
    expect((await app.request('http://amagi.lan.evil/api/repos/repo1/tasks/bd-1')).status).toBe(403)
  })

  test('a mutating request without the secret is a 401', async () => {
    const app = createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET })
    expect((await stop(app)).status).toBe(401)
    expect(store.task('bd-1')?.state).not.toBe('stopped')
  })

  test('an agent token alone does not open an operator route', async () => {
    const app = createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET })
    expect((await stop(app, { 'X-Amagi-Token': store.token('bd-1') })).status).toBe(401)
  })

  test('reading and running workflows require an operator session', async () => {
    const app = createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET })
    expect((await app.request('/api/workflows')).status).toBe(401)
    expect(
      (await app.request('/api/workflows', { headers: { 'X-Amagi-Token': store.token('bd-1') } }))
        .status,
    ).toBe(401)
    const run = '/api/workflows/example/run'
    expect((await app.request(run, { method: 'POST' })).status).toBe(401)
    expect(
      (
        await app.request(run, {
          method: 'POST',
          headers: { 'X-Amagi-Token': store.token('bd-1') },
        })
      ).status,
    ).toBe(401)
  })

  test('the secret header or the dashboard cookie passes the gate', async () => {
    const app = createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET })
    const byHeader = await stop(app, { 'X-Amagi-Secret': OPERATOR_SECRET })
    expect(byHeader.status).not.toBe(401)
    const byCookie = await stop(app, {
      cookie: `amagi_session=${OPERATOR_SECRET}`,
      origin: 'http://localhost',
    })
    expect(byCookie.status).not.toBe(401)
    expect((await stop(app, { 'X-Amagi-Secret': 'wrong' })).status).toBe(401)
  })

  test('login is single-use, expires, and never exposes the secret', async () => {
    const app = createApp({
      workspaces: ws.workspaces,
      secret: OPERATOR_SECRET,
      loginToken: 'login',
    })
    expect((await app.request('/api/session')).status).toBe(404)
    expect((await app.request('/api/auth-status')).status).toBe(200)
    expect(await (await app.request('/api/auth-status')).json()).toEqual({ authenticated: false })
    expect((await app.request('/api/login?token=wrong')).status).toBe(401)
    const res = await app.request('/api/login?token=login')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const cookie = res.headers.get('set-cookie') ?? ''
    expect(cookie).toContain(`amagi_session=${OPERATOR_SECRET}`)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(await (await app.request('/api/auth-status', { headers: { cookie } })).json()).toEqual({
      authenticated: true,
    })
    expect((await app.request('/api/login?token=login')).status).toBe(401)
    const expired = createApp({
      workspaces: ws.workspaces,
      loginToken: 'login',
      loginExpiresAt: Date.now() - 1,
    })
    expect((await expired.request('/api/login?token=login')).status).toBe(401)
  })

  test('the ask route refuses a mutating call with neither token nor secret', async () => {
    const app = createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET })
    const res = await app.request('/api/repos/repo1/tasks/bd-1/questions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'which?', options: [] }),
    })
    expect(res.status).toBe(401)
    expect(store.openQuestions('bd-1')).toHaveLength(0)
  })
})

describe('operator session origin', () => {
  beforeEach(() => {
    ws = testWorkspaces(['repo1'])
    store = ws.store('repo1')
    claim('bd-1')
  })

  const app = () => createApp({ workspaces: ws.workspaces, secret: OPERATOR_SECRET })
  const stop = (headers: Record<string, string>) =>
    app().request('http://localhost:7777/api/repos/repo1/tasks/bd-1/stop', {
      method: 'POST',
      headers,
    })
  const cookie = `amagi_session=${OPERATOR_SECRET}`

  test('a cookie from a same-site page on another port is refused', async () => {
    const res = await stop({ cookie, origin: 'http://localhost:8080' })
    expect(res.status).toBe(401)
  })

  test('a cookie from a sibling hostname is refused', async () => {
    const res = await stop({ cookie, origin: 'http://evil.localhost:7777' })
    expect(res.status).toBe(401)
  })

  test('a cookie without an Origin is refused', async () => {
    expect((await stop({ cookie })).status).toBe(401)
  })

  test('a cookie from the dashboard own origin passes', async () => {
    expect((await stop({ cookie, origin: 'http://localhost:7777' })).status).not.toBe(401)
  })

  test('the header path needs no Origin, as the CLI and TUI send none', async () => {
    const res = await stop({ 'X-Amagi-Secret': OPERATOR_SECRET, origin: 'http://localhost:8080' })
    expect(res.status).not.toBe(401)
  })
})
