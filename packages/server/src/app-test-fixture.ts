import type {
  BeadsBlocker,
  BeadsIssue,
  CreatePrOptions,
  CreateTrackerTask,
  EpicCloseEligible,
  EpicCloseResult,
  GateRef,
  PrDriver,
  PrInfo,
  PrState,
  PullRequest,
  Question,
  Store,
  TaskState,
  Tracker,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from '@amagi/core'
import { BeadsTracker } from '@amagi/core'
import { PROPOSED_LABEL } from '@amagi/core/drivers/tracker/beads'
import { type AppType, createApp, type ServerDeps } from './app.ts'
import { type TestWorkspaces, testWorkspaces } from './test-util.ts'
export const h = {} as { ws: TestWorkspaces; store: Store; app: AppType }

export const claim = (id: string, title = `work on ${id}`) =>
  h.store.append(id, { type: 'task.claimed', title, tracker: 'beads' })

/** Appends valid task.state transitions in order (the reducer ignores `from`). */
export const walk = (id: string, ...tos: TaskState[]) => {
  for (const to of tos) h.store.append(id, { type: 'task.state', from: null, to })
}

export const OPERATOR_SECRET = 'operator-secret-for-tests'

export function operatorApp(deps: ServerDeps): AppType {
  const raw = createApp({ ...deps, secret: OPERATOR_SECRET })
  const request = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (!headers.has('X-Amagi-Token')) headers.set('X-Amagi-Secret', OPERATOR_SECRET)
    return raw.request(input, { ...init, headers })
  }) as AppType['request']
  return Object.assign(Object.create(raw), { request }) as AppType
}

export function setupApp(tracker?: Tracker, deps: Partial<ServerDeps> = {}): AppType {
  h.ws = testWorkspaces(['repo1'], tracker === undefined ? {} : { trackerFor: () => tracker })
  h.store = h.ws.store('repo1')
  h.app = operatorApp({ workspaces: h.ws.workspaces, ...deps })
  return h.app
}

export const reqJson = (method: string, path: string, body?: unknown) =>
  h.app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
export const postJson = (path: string, body?: unknown) => reqJson('POST', path, body)

export { stubRunner } from './test-util.ts'

export class FakeMergePrDriver implements PrDriver {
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
  async postComment(_cwd: string, _number: number, _body: string): Promise<void> {}
  async closePr(_cwd: string, _number: number, _reason: string): Promise<void> {}
  async deleteBranch(): Promise<void> {}
}

export class FakeIssueTracker extends BeadsTracker {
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

export function issueApp(tracker: Tracker, workflowAutomation?: ServerDeps['workflowAutomation']) {
  h.ws = testWorkspaces(['repo1'], {
    trackerFor: (config) => {
      config.difficulty.enabled = false
      return tracker
    },
  })
  h.store = h.ws.store('repo1')
  return operatorApp({
    workspaces: h.ws.workspaces,
    ...(workflowAutomation === undefined ? {} : { workflowAutomation }),
  })
}

export class FakeEpicTracker extends FakeIssueTracker {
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
