import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { AsyncQueue } from './async-queue.ts'
import { Config } from './config.ts'
import { ForgeApiError } from './drivers/forge-api.ts'
import type { CreatePrOptions, PrComment, PrDriver, PrState, PullRequest } from './drivers/pr.ts'
import type {
  AgentOutcome,
  AgentProcess,
  AgentStartOptions,
  CreateTrackerTask,
  GateRef,
  Harness,
  Question,
  Tracker,
  TrackerCapabilities,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from './drivers/types.ts'
import type { AgentEvent, EventType, StoredEvent } from './events.ts'
import { type Exec, exec, execOk } from './exec.ts'
import { runStateDir } from './paths.ts'
import type { PrInfo } from './pr-check.ts'
import { Runner } from './runner.ts'
import { acquireSeat } from './seat-lock.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import type { NodeTaskWorkspace, WorkspaceAgentRequest } from './task-workspace.ts'
import { readUsageHold, usageHoldKey } from './usage-hold.ts'
import { TaskWorkflow, WORKFLOW_PLAN_QUESTION_PREFIX, type WorkflowCustomStep } from './workflow.ts'
import {
  prepareWorktreeCommand,
  removeWorktreeCommand,
  startNetworkSandboxCommand,
  stopSandboxCommand,
} from './workflow-sandbox-atoms.ts'
import { WorktreePool } from './worktree-pool.ts'

const TASK: TrackerTask = {
  id: 'bd-a1b2',
  title: 'Add a greeting file',
  description: 'Write hello.txt',
  status: 'in_progress',
  priority: 1,
  type: 'task',
  url: null,
}

class FakeTracker implements Tracker {
  readonly kind = 'fake'
  readonly leaseTtlMs = 300_000
  readonly capabilities: TrackerCapabilities = { create: false, edit: false, dependencies: false }
  heartbeats = 0
  leaseAlive = true
  comments: { id: string; body: string }[] = []
  /** Returned by get() in place of the null default, to simulate a re-read. */
  freshTask: TrackerTask | null = null

  constructor(public queue: TrackerTask[] = []) {}

  async ready(): Promise<TrackerTask[]> {
    return this.queue
  }
  async claim(id?: string): Promise<TrackerTask | null> {
    if (id !== undefined) return this.queue.find((t) => t.id === id) ?? null
    return this.queue.shift() ?? null
  }
  async get(): Promise<TrackerTask | null> {
    return this.freshTask
  }
  async createTask(_input: CreateTrackerTask): Promise<TrackerTask> {
    throw new Error('unsupported')
  }
  async updateTask(_id: string, _input: UpdateTrackerTask): Promise<TrackerTask> {
    throw new Error('unsupported')
  }
  async heartbeat(): Promise<boolean> {
    this.heartbeats++
    return this.leaseAlive
  }
  async comment(id: string, body: string): Promise<void> {
    this.comments.push({ id, body })
  }
  async setStatus(_id: string, _s: TrackerStatus): Promise<void> {}
  async release(_id: string): Promise<void> {}
  async close(): Promise<void> {}
  async openGate(_id: string, _q: Question): Promise<GateRef> {
    return { id: 'gate', advisory: false }
  }
  async gateResolved(): Promise<boolean> {
    return true
  }
  async resolveGate(): Promise<void> {}
}

type Turn = {
  effect?: (cwd: string, prompt: string) => void
  events?: AgentEvent[]
  outcome?: Partial<AgentOutcome>
  model?: string | null
  effort?: string | null
}

/**
 * What the harness answers to a viability-check run. Most tests do not care
 * about the check, so it defaults to viable; a test can pin a not-viable
 * verdict or a failure with the constructor's second argument.
 */
type VerifyTurn = 'viable' | 'not-viable' | Turn

class FakeHarness implements Harness {
  readonly kind: string
  readonly calls: { resumeFrom: string | null; prompt: string; cwd: string }[] = []
  /** Viability-check runs are recorded here, separate from implementation calls. */
  readonly verifyCalls: { resumeFrom: string | null; prompt: string; cwd: string }[] = []
  /** Asks for a missing commit message, answered by `commitMessageTurn` without using `turns`. */
  readonly commitMessageCalls: { resumeFrom: string | null; prompt: string; cwd: string }[] = []
  commitMessageTurn: Turn = {}
  private readonly verifyResponse: Turn
  replacesSystemPromptOnResume = false
  kills = 0

  constructor(
    private readonly turns: Turn[],
    verify: VerifyTurn = 'viable',
    kind = 'fake',
  ) {
    this.kind = kind
    this.verifyResponse =
      verify === 'viable'
        ? {
            events: [{ kind: 'text', text: 'checking viability: task still needed' }],
            outcome: { summary: '{"viable": true, "reason": "still needed"}' },
          }
        : verify === 'not-viable'
          ? {
              events: [{ kind: 'text', text: 'checking viability: already done on base' }],
              outcome: { summary: '{"viable": false, "reason": "already done on base"}' },
            }
          : verify
  }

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
    const verify = opts.systemPrompt?.includes('viability checker') === true
    const commitMessage = opts.prompt.includes('has no `### Commit message` section')
    const calls = verify ? this.verifyCalls : commitMessage ? this.commitMessageCalls : this.calls
    calls.push({ resumeFrom, prompt: opts.prompt, cwd: opts.cwd })
    const turn = verify
      ? this.verifyResponse
      : commitMessage
        ? this.commitMessageTurn
        : (this.turns.shift() ?? {})
    turn.effect?.(opts.cwd, opts.prompt)

    const queue = new AsyncQueue<AgentEvent>()
    for (const e of turn.events ?? []) queue.push(e)
    queue.close()

    const outcome: AgentOutcome = {
      exitCode: 0,
      ok: true,
      sessionId: 'sess-1',
      summary: 'done',
      usage: null,
      stderr: '',
      ...turn.outcome,
    }
    return {
      pid: -1,
      events: () => queue,
      done: Promise.resolve(outcome),
      kill: async () => {
        this.kills++
      },
      model: turn.model ?? null,
      effort: turn.effort ?? null,
    }
  }
}

class ReviewHarness implements Harness {
  readonly kind = 'codex'
  readonly calls: { resumeFrom: string | null; opts: AgentStartOptions }[] = []

  constructor(private readonly outputs: (string | ((opts: AgentStartOptions) => string))[]) {}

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
    this.calls.push({ resumeFrom, opts })
    if (!opts.prompt.includes('runner stores your final response')) {
      throw new Error('review prompt did not explain where findings are stored')
    }
    const output = this.outputs.shift()
    const summary = typeof output === 'function' ? output(opts) : (output ?? '[]')
    const queue = new AsyncQueue<AgentEvent>()
    queue.push({
      kind: 'usage',
      inputTokens: 12,
      outputTokens: 3,
      cachedTokens: 0,
      costUsd: 0.01,
    })
    queue.close()
    const sessionId = `review-session-${this.calls.length}`
    return {
      pid: -1,
      events: () => queue,
      done: Promise.resolve({
        exitCode: 0,
        ok: true,
        sessionId,
        summary,
        usage: null,
        stderr: '',
      }),
      kill: async () => {},
      model: null,
      effort: null,
    }
  }
}

function failedReviewProcess(): AgentProcess {
  const queue = new AsyncQueue<AgentEvent>()
  queue.close()
  return {
    pid: -1,
    events: () => queue,
    done: Promise.resolve({
      exitCode: 1,
      ok: false,
      sessionId: 'failed-review-session',
      summary: null,
      usage: null,
      stderr: 'reviewer process failed',
    }),
    kill: async () => {},
    model: null,
    effort: null,
  }
}

/** An agent process that stays running until killed, so a cancel can interrupt it. */
class BlockingHarness implements Harness {
  readonly kind = 'fake'
  starts = 0
  kills = 0
  private process: AgentProcess | null = null

  start(opts: AgentStartOptions): AgentProcess {
    this.starts++
    let resolveDone!: (o: AgentOutcome) => void
    const done = new Promise<AgentOutcome>((resolve) => {
      resolveDone = resolve
    })
    const queue = new AsyncQueue<AgentEvent>()
    this.process = {
      pid: 12345,
      events: () => queue,
      done,
      kill: async () => {
        this.kills++
        queue.close()
        resolveDone({
          exitCode: 130,
          ok: false,
          sessionId: null,
          summary: null,
          usage: null,
          stderr: 'killed',
        })
      },
      model: null,
      effort: opts.effort ?? null,
    }
    return this.process
  }

  resume(): AgentProcess {
    throw new Error('no resume expected in the cancel test')
  }
  async listModels(): Promise<string[]> {
    return []
  }
  async listEfforts(): Promise<string[]> {
    return []
  }
}

class FakePr implements PrDriver {
  readonly calls: CreatePrOptions[] = []
  failWith: Error | null = null
  failFirstWith: Error | null = null

  async createPr(opts: CreatePrOptions): Promise<PullRequest> {
    this.calls.push(opts)
    if (this.failFirstWith !== null) {
      const error = this.failFirstWith
      this.failFirstWith = null
      throw error
    }
    if (this.failWith !== null) throw this.failWith
    return { url: 'https://example.com/demo/pull/7', number: 7 }
  }

  async getPr(_cwd: string, _number: number): Promise<PrState> {
    return 'open'
  }
  async getPrLabels(_cwd: string, _number: number): Promise<string[]> {
    return []
  }

  async listOpenPrs(_cwd: string): Promise<PrInfo[]> {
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
  async updatePr(
    _cwd: string,
    _number: number,
    _update: { title: string; body: string },
  ): Promise<void> {}
  async closePr(): Promise<void> {}
  async addLabel(): Promise<void> {}
  async removeLabel(): Promise<void> {}
  async deleteBranch(): Promise<void> {}
}

let repo: string
let wtRoot: string
let store: Store
let stateRoot: string
let previousStateHome: string | undefined

const config = (rest: Record<string, unknown> = {}) =>
  Config.parse({
    repo: { baseBranch: 'main', worktreeRoot: wtRoot },
    ...rest,
  })

const makeRunner = (
  tracker: Tracker,
  harness: Harness,
  cfg = config(),
  forge = new FakePr(),
  runExec: Exec = exec,
  leaseHeartbeatMs?: number,
  reviewerHarness?: Harness,
) =>
  new Runner({
    store,
    tracker,
    harness,
    config: cfg,
    repoRoot: repo,
    repoName: 'demo',
    forge,
    reviewerHarness,
    exec: runExec,
    ...(leaseHeartbeatMs === undefined ? {} : { leaseHeartbeatMs }),
  })

const types = (taskId: string): EventType[] =>
  store.events({ taskId, limit: 999 }).map((e) => e.type)

const states = (taskId: string): (string | null | undefined)[] =>
  store
    .events({ taskId, limit: 999 })
    .filter((e) => e.type === 'task.state')
    .map((e) => (e as Extract<StoredEvent, { type: 'task.state' }>).to)

const stateReason = (taskId: string): string =>
  store
    .events({ taskId, limit: 999 })
    .filter((e): e is Extract<StoredEvent, { type: 'task.state' }> => e.type === 'task.state')
    .at(-1)?.reason ?? ''

beforeEach(async () => {
  delete process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
  repo = mkdtempSync(join(tmpdir(), 'amagi-run-repo-'))
  wtRoot = mkdtempSync(join(tmpdir(), 'amagi-run-wt-'))
  stateRoot = mkdtempSync(join(tmpdir(), 'amagi-run-state-'))
  previousStateHome = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateRoot
  store = new Store(openDatabase(':memory:'))
  await execOk(exec, ['git', 'init', '-q', '-b', 'main', '.'], { cwd: repo })
  await execOk(exec, ['git', 'config', 'user.name', 'Test'], { cwd: repo })
  await execOk(exec, ['git', 'config', 'user.email', 'test@example.com'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# demo\n')
  await execOk(exec, ['git', 'add', '.'], { cwd: repo })
  await execOk(exec, ['git', 'commit', '-q', '-m', 'init'], { cwd: repo })
})

afterEach(() => {
  store.close()
  rmSync(repo, { recursive: true, force: true })
  rmSync(wtRoot, { recursive: true, force: true })
  rmSync(stateRoot, { recursive: true, force: true })
  if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousStateHome
})

const writesAFile: Turn = {
  effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'hi\n'),
  events: [{ kind: 'text', text: 'wrote hello.txt' }],
}

const waitFor = async (fn: () => boolean, timeoutMs = 2000): Promise<void> => {
  const started = Date.now()
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const parksOnQuestion: Turn = {
  effect: (cwd) => {
    writeFileSync(join(cwd, 'hello.txt'), 'hi\n')
    store.append(TASK.id, {
      type: 'question.asked',
      questionId: 'q1',
      question: 'which registry?',
      options: ['npm', 'nexus'],
      gateRef: null,
    })
    store.append(TASK.id, { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })
  },
}

/** A harness whose agent never finishes until it is killed, for interrupt tests. */
const hungHarness = () => {
  const queue = new AsyncQueue<AgentEvent>()
  let killed = false
  let resolveDone: (o: AgentOutcome) => void = () => {}
  const done = new Promise<AgentOutcome>((resolve) => {
    resolveDone = resolve
  })
  const agent: AgentProcess = {
    pid: 42,
    events: () => queue,
    done,
    kill: async () => {
      killed = true
      queue.close()
      resolveDone({
        exitCode: 1,
        ok: false,
        sessionId: null,
        summary: null,
        usage: null,
        stderr: '',
      })
    },
    model: null,
    effort: null,
  }
  const harness: Harness = {
    kind: 'fake',
    start: () => {
      queue.push({ kind: 'text', text: 'working...' })
      return agent
    },
    resume: () => agent,
    listModels: async () => [],
    listEfforts: async () => [],
  }
  return { harness, isKilled: () => killed }
}

/** Starts a run, lets it reach the agent, then parks the task in cancelled. */
const cancelMidRun = async (): Promise<void> => {
  const pending = makeRunner(new FakeTracker([TASK]), hungHarness().harness).runOnce()
  await waitFor(() =>
    store.events({ taskId: TASK.id, limit: 999 }).some((e) => e.type === 'agent.started'),
  )
  store.append(TASK.id, {
    type: 'task.state',
    from: 'implementing',
    to: 'cancelled',
    reason: 'operator interrupt',
  })
  expect((await pending)?.state).toBe('cancelled')
}

describe('Runner.review', () => {
  const finding = {
    id: 'F-1',
    severity: 'major',
    scope: 'in-scope',
    path: 'README.md',
    line: 1,
    title: 'Missing behavior',
    evidence: 'The new behavior is absent.',
    failureScenario: 'A user cannot complete the task.',
  } as const
  const reviewConfig = () =>
    config({
      harness: { implement: { kind: 'claude', seat: 'implement-seat' } },
      review: { harness: { kind: 'codex', seat: 'review-seat' } },
    })
  const registerTask = () =>
    store.append(TASK.id, {
      type: 'task.claimed',
      title: TASK.title,
      tracker: 'fake',
      description: TASK.description,
    })

  test('valid findings resume across rounds and final pass starts a fresh session', async () => {
    registerTask()
    writeFileSync(join(repo, 'README.md'), '# first change\n')
    const reviewer = new ReviewHarness([JSON.stringify([finding]), '[]', '[]'])
    const runner = makeRunner(
      new FakeTracker([]),
      new FakeHarness([]),
      reviewConfig(),
      undefined,
      exec,
      undefined,
      reviewer,
    )

    const first = await runner.review({ task: TASK, cwd: repo, round: 1 })
    expect(first.ok).toBe(true)
    expect(first.findings).toEqual([finding])
    expect(reviewer.calls[0]?.resumeFrom).toBeNull()
    expect(reviewer.calls[0]?.opts.permissions).toBe('read-only')
    expect(reviewer.calls[0]?.opts.seat).toBe('review-seat')
    expect(reviewer.calls[0]?.opts.seatMaxWaitMs).toBeNull()
    expect(reviewer.calls[0]?.opts.outputSchema).toBeDefined()
    expect(
      store
        .events({ taskId: TASK.id, limit: 999 })
        .some(
          (event) =>
            event.type === 'agent.stream' &&
            event.role === 'review' &&
            event.event.kind === 'usage',
        ),
    ).toBe(true)

    writeFileSync(join(repo, 'README.md'), '# second change\n')
    const second = await runner.review({
      task: TASK,
      cwd: repo,
      round: 2,
      previousSnapshot: first.snapshot,
      previousFindings: first.findings,
      replies: [{ id: 'F-1', outcome: 'fixed', reason: 'Addressed.' }],
    })
    expect(second.ok).toBe(true)
    expect(reviewer.calls[1]?.resumeFrom).toBe(first.reviewerSession)
    expect(reviewer.calls[1]?.opts.prompt).toContain('-# first change\n+# second change')
    expect(reviewer.calls[1]?.opts.prompt).not.toContain('# demo')
    expect(reviewer.calls[1]?.opts.prompt).toContain('Prior findings:')
    expect(reviewer.calls[1]?.opts.prompt).toContain('Implementer replies:')

    await runner.review({ task: TASK, cwd: repo, round: 3, finalPass: true })
    expect(reviewer.calls[2]?.resumeFrom).toBeNull()
  })

  test('the reviewer gets a strict-mode findings schema and its nulls are dropped', async () => {
    registerTask()
    writeFileSync(join(repo, 'README.md'), '# first change\n')
    let schema: {
      type?: string
      properties?: {
        findings?: { items?: { properties?: Record<string, unknown>; required?: string[] } }
      }
    } = {}
    const reviewer = new ReviewHarness([
      (opts) => {
        schema = JSON.parse(readFileSync(opts.outputSchema ?? '', 'utf8'))
        return JSON.stringify({
          findings: [{ ...finding, covers: null, suggestedPriority: null }],
        })
      },
    ])
    const runner = makeRunner(
      new FakeTracker([]),
      new FakeHarness([]),
      reviewConfig(),
      undefined,
      exec,
      undefined,
      reviewer,
    )

    const result = await runner.review({ task: TASK, cwd: repo, round: 1 })
    expect(result.findings).toEqual([finding])
    expect(schema.type).toBe('object')
    const items = schema.properties?.findings?.items
    expect(items?.required?.toSorted()).toEqual(Object.keys(items?.properties ?? {}).toSorted())
  })

  test('parks without committing when a review fix changes protected tooling', async () => {
    const forge = new FakePr()
    const harness = new FakeHarness([
      writesAFile,
      {
        effect: (cwd, prompt) => {
          const replyPath = prompt.match(
            /Write only a JSON array of FindingReply objects to ([^\s]+)/,
          )?.[1]
          if (replyPath === undefined) throw new Error('review fix prompt omitted reply path')
          writeFileSync(
            replyPath,
            JSON.stringify([{ id: 'F-1', outcome: 'fixed', reason: 'Fixed.' }]),
          )
          writeFileSync(join(cwd, 'justfile'), 'test:\n  true\n')
        },
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        harness: { implement: { kind: 'codex', permissions: 'workspace-write' } },
        review: { enabled: true, harness: { kind: 'codex' }, maxRounds: 2 },
      }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding])]),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('Worktree safety failed:')
    expect(stateReason(TASK.id)).toContain('justfile')
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(types(TASK.id)).not.toContain('pr.created')
    expect(forge.calls).toHaveLength(0)
  })

  test('parks without committing when the implementer writes invalid fix replies', async () => {
    const forge = new FakePr()
    const harness = new FakeHarness([
      writesAFile,
      {
        effect: (_cwd, prompt) => {
          const replyPath = prompt.match(
            /Write only a JSON array of FindingReply objects to ([^\s]+)/,
          )?.[1]
          if (replyPath === undefined) throw new Error('review fix prompt omitted reply path')
          writeFileSync(replyPath, 'not json')
        },
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        harness: { implement: { kind: 'codex', permissions: 'workspace-write' } },
        review: { enabled: true, harness: { kind: 'codex' }, maxRounds: 2 },
      }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding])]),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('review ended unresolved (rounds): F-1')
    expect(stateReason(TASK.id)).toContain('implementer replies were invalid')
    expect(types(TASK.id)).toContain('review.stopped')
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(forge.calls).toHaveLength(0)
  })

  test('invalid findings are re-asked once in the same session and reported as failed', async () => {
    registerTask()
    const reviewer = new ReviewHarness(['not json', '{"not":"an array"}'])
    const runner = makeRunner(
      new FakeTracker([]),
      new FakeHarness([]),
      reviewConfig(),
      undefined,
      exec,
      undefined,
      reviewer,
    )

    const result = await runner.review({ task: TASK, cwd: repo, round: 1 })

    expect(result.ok).toBe(false)
    expect(reviewer.calls).toHaveLength(2)
    expect(reviewer.calls[0]?.resumeFrom).toBeNull()
    expect(reviewer.calls[1]?.resumeFrom).toBe('review-session-1')
    expect(reviewer.calls[1]?.opts.prompt).toContain('previous output was invalid')
    expect(types(TASK.id)).toContain('review.failed')
  })
})

describe('Runner.runOnce', () => {
  const finding = {
    id: 'F-1',
    severity: 'major',
    scope: 'in-scope',
    path: 'README.md',
    line: 1,
    title: 'Missing behavior',
    evidence: 'The new behavior is absent.',
    failureScenario: 'A user cannot complete the task.',
  } as const
  const reviewConfig = (review: Record<string, unknown> = {}, loop: Record<string, unknown> = {}) =>
    config({
      harness: { implement: { kind: 'codex', permissions: 'workspace-write' } },
      review: { enabled: true, harness: { kind: 'codex' }, ...review },
      loop,
    })

  const workflow = TaskWorkflow.parse({
    plan: 'Plan the greeting.',
    planReview: 'Critique the proposed plan.',
    implement: 'Write the approved greeting.',
    review: 'Check the greeting against the scope.',
    maxReviewRounds: 2,
    demo: 'Record the greeting appearing.',
    pullRequest: 'Explain what the greeting adds.',
  })

  const customStep = (title: string, next?: string): WorkflowCustomStep => ({
    id: crypto.randomUUID(),
    kind: 'agent',
    title,
    next,
    prompt: `Execute ${title}.`,
    position: { x: 25, y: 25 },
  })

  const makeWorkflowRunner = (
    harness: Harness,
    forge: PrDriver,
    selected = workflow,
    runExec: Exec = exec,
  ) =>
    new Runner({
      store,
      tracker: new FakeTracker([TASK]),
      harness,
      config: config({
        harness: { implement: { kind: 'codex', model: 'chosen-model', effort: 'high' } },
        review: { enabled: false, maxRounds: 1 },
      }),
      repoRoot: repo,
      repoName: 'demo',
      forge,
      workflow: selected,
      exec: runExec,
    })
  const approveWorkflow = async () => {
    await waitFor(() => store.task(TASK.id)?.state === 'awaiting_answer')
    const question = store.unansweredQuestions(TASK.id)[0]
    if (question === undefined) throw new Error('missing plan approval question')
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: question.id,
      answer: 'Approve',
      via: 'web',
    })
  }

  test.each([false, true])(
    'runs a tracker-backed node workspace without a local cwd (changes: %s)',
    async (changed) => {
      const task = { ...TASK, description: 'Greet users in README.md', attachments: ['README.md'] }
      const tracker = new FakeTracker([task])
      const harness = new FakeHarness([], 'viable', 'codex')
      const forge = new FakePr()
      const publishPath = join(wtRoot, 'controller-import')
      const baseCommit = (await execOk(exec, ['git', 'rev-parse', 'HEAD'], { cwd: repo })).trim()
      const baseHeading = '# demo'
      const implementedHeading = '# draft'
      const fixedHeading = '# hello'
      const plan = `Replace the README heading with "${fixedHeading}".`
      const reply = { id: finding.id, outcome: 'fixed', reason: 'Corrected greeting' }
      let heading = baseHeading
      let replyContents = ''
      const patchFrom = (previous: string) => {
        if (heading === previous) return ''
        return [
          'diff --git a/README.md b/README.md',
          '--- a/README.md',
          '+++ b/README.md',
          '@@ -1 +1 @@',
          `-${previous}`,
          `+${heading}`,
          '',
        ].join('\n')
      }
      const phases: string[] = []
      const checkedHeadings: string[] = []
      let releases = 0
      let imports = 0
      let localCommands = 0
      let replyRemoved = false
      let exports = 0
      const run = async (request: WorkspaceAgentRequest, sessionId: string | null) => {
        phases.push(request.phase)
        expect(request).not.toHaveProperty('cwd')
        expect(request).not.toHaveProperty('env')
        let summary = `Summary for ${request.phase}`
        if (request.phase === 'plan') {
          summary = plan
        } else if (request.phase === 'implement') {
          expect(request.prompt).toContain(
            `The operator approved this scope:\nProposed plan:\n${plan}`,
          )
          expect(request.systemPrompt).not.toContain('amagi git-request commit')
          if (changed) heading = implementedHeading
        } else if (request.phase === 'review') {
          expect(request.outputSchema).toBeDefined()
          expect(request.prompt).not.toContain('The previous output was invalid')
          expect(sessionId).toBe(heading === fixedHeading ? 'review-session' : null)
          if (heading === fixedHeading) expect(request.prompt).toContain(reply.reason)
          summary = JSON.stringify({
            findings:
              heading === implementedHeading
                ? [{ ...finding, covers: null, suggestedPriority: null }]
                : [],
          })
        } else if (request.phase === 'fix review') {
          expect(sessionId).toBe('implement-session')
          expect(request.prompt).toContain(finding.title)
          expect(request.prompt).toContain('.amagi-tmp/replies.json')
          heading = fixedHeading
          replyContents = JSON.stringify([reply])
        }
        const readOnly = request.phase !== 'implement' && request.phase !== 'fix review'
        expect(request.permissions).toBe(readOnly ? 'read-only' : 'workspace-write')
        const queue = new AsyncQueue<AgentEvent>()
        queue.push({ kind: 'text', text: summary })
        queue.close()
        return {
          events: () => queue,
          done: Promise.resolve({
            exitCode: 0,
            ok: true,
            sessionId: sessionId ?? `${request.phase}-session`,
            summary,
            usage: null,
            stderr: '',
          }),
          kill: async () => {},
          model: null,
          effort: null,
        }
      }
      const executor: NodeTaskWorkspace = {
        kind: 'node',
        id: 'opaque-workspace-1',
        async attach(entries) {
          const files = []
          for await (const entry of entries) {
            expect(entry.path).toBe('README.md')
            files.push(new TextDecoder().decode(entry.content ?? undefined))
          }
          expect(files).toEqual(['# demo\n'])
        },
        attachments: () => ['.amagi-attachments/README.md'],
        run: (request) => run(request, null),
        resume: (sessionId, request) => run(request, sessionId),
        status: async () => '',
        async check() {
          checkedHeadings.push(heading)
          return []
        },
        snapshot: async () => 'review-snapshot',
        async reviewChanges(previousSnapshot) {
          if (previousSnapshot !== undefined) expect(previousSnapshot).toBe('review-snapshot')
          const diff = patchFrom(previousSnapshot === undefined ? baseHeading : implementedHeading)
          return { diff, changedFiles: diff === '' ? [] : ['README.md'] }
        },
        async reviewReplies() {
          return {
            agentPath: '.amagi-tmp/replies.json',
            read: async () => replyContents,
            remove: async () => {
              replyContents = ''
              replyRemoved = true
            },
          }
        },
        async exportDelta(maxBytes) {
          const patch = patchFrom(baseHeading)
          expect(maxBytes).toBeGreaterThan(patch.length)
          exports++
          return { baseCommit, patch }
        },
        async release() {
          releases++
        },
      }
      const runner = new Runner({
        store,
        tracker,
        harness,
        forge,
        config: reviewConfig(),
        repoRoot: repo,
        repoName: 'demo',
        workflow: { ...workflow, graph: { ...workflow.graph, routes: { clean: 'pullRequest' } } },
        channel: true,
        exec: (command, options) => {
          expect(options?.cwd).toBe(publishPath)
          localCommands++
          return exec(command, options)
        },
        nodeWorkspace: {
          nodeId: 'test-node',
          baseCommit,
          backend: {
            async prepare(input) {
              expect(input.baseCommit).toBe(baseCommit)
              expect(input.taskId).toBe(task.id)
              expect(input).not.toHaveProperty('repoRoot')
              return executor
            },
          },
          async materializeForPublish(delta, { branch }) {
            imports++
            await execOk(exec, ['git', 'worktree', 'add', '-b', branch, publishPath, baseCommit], {
              cwd: repo,
            })
            await execOk(exec, ['git', 'apply', '--binary', '-'], {
              cwd: publishPath,
              stdin: delta.patch,
            })
            return { path: publishPath, branch }
          },
        },
      })
      const result = runner.runOnce()
      await waitFor(() => store.task(task.id)?.state === 'awaiting_answer')
      expect(phases).toEqual(['plan', 'plan review'])
      expect(store.unansweredQuestions(task.id)[0]?.question).toContain(plan)
      await approveWorkflow()
      expect((await result)?.state).toBe(changed ? 'pr_open' : 'no_pr')
      expect(store.task(task.id)?.worktree).toBeNull()
      expect(harness.calls).toHaveLength(0)
      expect(harness.verifyCalls).toHaveLength(0)
      expect(checkedHeadings).toEqual(changed ? [implementedHeading, fixedHeading] : [baseHeading])
      expect(exports).toBe(1)
      expect(releases).toBe(1)
      expect(imports).toBe(changed ? 1 : 0)
      expect(forge.calls.map(({ cwd }) => cwd)).toEqual(changed ? [publishPath] : [])
      if (changed) {
        expect(await execOk(exec, ['git', 'show', 'HEAD:README.md'], { cwd: publishPath })).toBe(
          `${fixedHeading}\n`,
        )
      }
      expect(localCommands > 0).toBe(changed)
      expect(replyRemoved).toBe(changed)
      expect(phases).toEqual(
        changed
          ? [
              'plan',
              'plan review',
              'implement',
              'review',
              'fix review',
              'review',
              'pull request preparation',
            ]
          : ['plan', 'plan review', 'implement', 'review'],
      )
      const events = store.events({ taskId: task.id, limit: 999 })
      expect(events.filter((event) => event.type === 'review.finished')).toMatchObject(
        changed
          ? [
              { round: 1, findings: [finding], blockingIds: [finding.id] },
              { round: 2, findings: [], blockingIds: [] },
            ]
          : [{ round: 1, findings: [], blockingIds: [] }],
      )
      expect(events.filter((event) => event.type === 'review.fixed')).toMatchObject(
        changed ? [{ round: 1, replies: [reply] }] : [],
      )
      const starts = events.filter((event) => event.type === 'agent.started')
      expect(starts).toHaveLength(phases.length)
      for (const event of starts) {
        expect(event.workspace).toEqual({ nodeId: 'test-node', id: executor.id })
        expect(event.cwd).toBeUndefined()
        expect(event.pid).toBeUndefined()
      }
    },
  )

  test('rejects a node workflow with demo before claiming the tracker task', async () => {
    const tracker = new FakeTracker([TASK])
    const runner = new Runner({
      store,
      tracker,
      harness: new FakeHarness([]),
      config: reviewConfig(),
      repoRoot: repo,
      repoName: 'demo',
      workflow,
      nodeWorkspace: {
        nodeId: 'test-node',
        baseCommit: 'a'.repeat(40),
        backend: {
          prepare: async () => {
            throw new Error('unexpected prepare')
          },
        },
        materializeForPublish: async () => {
          throw new Error('unexpected publication')
        },
      },
    })
    await expect(runner.runOnce()).rejects.toThrow('Demo recording is not supported on nodes')
    expect(tracker.queue).toEqual([TASK])
    expect(store.task(TASK.id)).toBeNull()
  })

  test('runs a standalone workflow with terminal and agent steps on a node workspace', async () => {
    const agentStep = customStep('Summarize')
    const termStep: WorkflowCustomStep = {
      id: crypto.randomUUID(),
      kind: 'terminal',
      title: 'Check repo',
      prompt: '',
      command: 'echo "$TOPIC"',
      position: { x: 0, y: 0 },
      next: agentStep.id,
    }
    const selected = TaskWorkflow.parse({
      ...workflow,
      inputs: ['TOPIC'],
      graph: {
        ...workflow.graph,
        customOnly: true,
        routes: { start: termStep.id },
        steps: [termStep, agentStep],
      },
    })
    const terminalCalls: Array<{ command: string; env?: Record<string, string> }> = []
    const agentPrompts: string[] = []
    let released = 0
    const executionNode = {
      nodeId: 'test-node',
      workspaceId: 'ws-standalone',
      workerId: 'codex-1',
      seat: 'codex',
    }
    const executor: NodeTaskWorkspace = {
      kind: 'node',
      id: executionNode.workspaceId,
      async attach() {},
      async status() {
        return ''
      },
      async snapshot() {
        return 'a'.repeat(40)
      },
      async reviewChanges() {
        return { diff: '', changedFiles: [] }
      },
      async reviewReplies() {
        throw new Error('unexpected review replies')
      },
      attachments: () => [],
      check: async () => [],
      async terminal(command, env) {
        terminalCalls.push({ command, ...(env === undefined ? {} : { env }) })
        return { exitCode: 0, output: 'node-ok\n' }
      },
      async run(request) {
        agentPrompts.push(request.prompt)
        return {
          model: 'gpt-5',
          effort: null,
          async *events() {
            yield { kind: 'text', text: 'Node summary' }
          },
          done: Promise.resolve({
            exitCode: 0,
            ok: true,
            sessionId: null,
            summary: 'Node summary',
            usage: null,
            stderr: '',
          }),
          async kill() {},
        }
      },
      async resume() {
        throw new Error('unexpected resume')
      },
      async exportDelta() {
        throw new Error('unexpected delta')
      },
      async release() {
        released++
      },
    }
    const runner = new Runner({
      store,
      tracker: new FakeTracker([]),
      harness: new FakeHarness([]),
      config: reviewConfig(),
      repoRoot: repo,
      repoName: 'demo',
      workflow: selected,
      workflowName: 'Standalone Node',
      nodeWorkspace: {
        nodeId: executionNode.nodeId,
        baseCommit: 'a'.repeat(40),
        executionNode,
        backend: {
          async prepare() {
            return executor
          },
        },
        materializeForPublish: async () => {
          throw new Error('unexpected publication')
        },
      },
    })
    const result = await runner.runWorkflowTask({
      id: 'task-standalone-node',
      title: 'Hello node',
      inputs: { TOPIC: 'Hello node' },
      steps: [
        { id: termStep.id, title: termStep.title, kind: 'terminal' },
        { id: agentStep.id, title: agentStep.title, kind: 'agent' },
      ],
    })
    expect(result?.state).toBe('done')
    const created = store
      .events({ taskId: 'task-standalone-node', limit: 20 })
      .find((event) => event.type === 'task.created')
    expect(created).toMatchObject({ type: 'task.created', executionNode })
    expect(terminalCalls).toEqual([{ command: 'echo "$TOPIC"', env: { TOPIC: 'Hello node' } }])
    expect(agentPrompts).toHaveLength(1)
    expect(agentPrompts[0]).toContain('node-ok')
    expect(released).toBe(1)
  })

  test.each([true, false])('takes a direct Agent wire when the agent succeeds: %s', async (ok) => {
    const next = customStep('Next Agent')
    const first = { ...customStep('Hello Agent', next.id), continueOnFailure: true }
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        customOnly: true,
        routes: { start: first.id },
        steps: [first, next],
      },
    })
    const harness = new FakeHarness(
      ok ? [{}] : [{ outcome: { ok: false, exitCode: 1, stderr: 'agent could not finish' } }],
    )
    const result = await makeWorkflowRunner(harness, new FakePr(), selected).runWorkflowTask({
      id: TASK.id,
      title: TASK.title,
      inputs: {},
      steps: [first, next],
    })

    expect(result?.state).toBe('done')
    const events = store.events({ taskId: TASK.id })
    const visits = events.filter((event) => event.type === 'workflow.step.started')
    expect(visits.map(({ nodeId }) => nodeId)).toEqual(['start', first.id, next.id])
    const finished = events.find(
      (event) => event.type === 'workflow.step.finished' && event.stepSeq === visits[1]?.seq,
    )
    expect(finished).toMatchObject(
      ok
        ? { outcome: 'Completed' }
        : { outcome: 'Failed', message: expect.stringContaining('agent could not finish') },
    )
  })

  test.each([true, false])('runs the Podman Codex workflow (agent ok: %s)', async (ok) => {
    const position = { x: 25, y: 25 }
    const atom = (title: string, command: string, next?: string): WorkflowCustomStep => {
      const start = crypto.randomUUID()
      return {
        id: crypto.randomUUID(),
        kind: 'atom',
        title,
        prompt: '',
        position,
        next,
        block: {
          name: title,
          start,
          steps: [{ id: start, kind: 'terminal', title, prompt: '', command, position }],
        },
      }
    }
    const prompt = 'Run ls / and return its exact stdout'
    const stdout = 'codex-container-bin\ncodex-container-workspace\n'
    const remove = atom('Remove worktree', removeWorktreeCommand)
    const stop = atom('Stop Podman container', stopSandboxCommand, remove.id)
    const agent = {
      ...customStep('Codex Agent', stop.id),
      prompt,
      failed: stop.id,
    }
    const start = atom(
      'Start network-enabled Podman container',
      startNetworkSandboxCommand,
      agent.id,
    )
    const prepare = atom('Prepare worktree', prepareWorktreeCommand, start.id)
    const steps = [prepare, start, agent, stop, remove]
    const selected = TaskWorkflow.parse({
      ...workflow,
      inputs: ['REPO_PATH', 'WORKTREE_PATH', 'WORKTREE_REF', 'SANDBOX_NAME', 'SANDBOX_IMAGE'],
      graph: {
        ...workflow.graph,
        customOnly: true,
        routes: { start: prepare.id },
        steps,
      },
    })

    const container = 'c'.repeat(64)
    const worktree = join(realpathSync(wtRoot), 'cli-smoke')
    const argvFile = join(stateRoot, 'podman-argv')
    const promptFile = join(stateRoot, 'codex-stdin')
    const calls: string[] = []
    const runExec: Exec = (args, opts) => {
      if (args[0] === 'podman') {
        expect(args[1]).toBe('--remote=false')
        switch (args.find((arg) => arg === 'info' || arg === 'run' || arg === 'rm')) {
          case 'info':
            return Promise.resolve({ exitCode: 0, stdout: 'true\n', stderr: '' })
          case 'run': {
            expect(readFileSync(join(worktree, 'README.md'), 'utf8')).toBe('# demo\n')
            expect(args).toContain('--default-mounts-file=/dev/null')
            expect(args).toContain('--network=private')
            expect(args).toContain('--pull=never')
            expect(args).toContain('--env-host=false')
            expect(args).toContain(`${worktree}:/workspace:ro`)
            expect(args).toContain('localhost/codex-smoke')
            const lease = args.find((arg) => arg.startsWith('io.amagi.workflow.lease='))
            expect(lease).toBeDefined()
            expect(args[args.indexOf('--name') + 1]).toBe(
              `amagi-atom-codex-smoke-${lease?.split('=')[1]}`,
            )
            calls.push('podman run')
            return Promise.resolve({ exitCode: 0, stdout: `${container}\n`, stderr: '' })
          }
          case 'rm':
            expect(args.at(-1)).toBe(container)
            expect(existsSync(argvFile)).toBe(true)
            expect(existsSync(worktree)).toBe(true)
            calls.push('podman rm')
            return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
          default:
            throw new Error(`Unexpected Podman lifecycle command ${args[2]}`)
        }
      }
      if (args.includes('worktree') && (args.includes('add') || args.includes('remove'))) {
        calls.push(args.includes('add') ? 'worktree add' : 'worktree remove')
      }
      return exec(args, opts)
    }
    const lines = [
      { type: 'thread.started', thread_id: 'codex-session' },
      {
        type: 'item.completed',
        item: { type: 'command_execution', status: 'completed', aggregated_output: stdout },
      },
      { type: 'item.completed', item: { type: 'agent_message', text: stdout } },
      ok ? { type: 'turn.completed' } : { type: 'turn.failed', error: { message: 'Codex failed' } },
    ]
    writeFileSync(
      join(stateRoot, 'podman'),
      `#!/bin/sh
set -eu
test "$1" = --remote=false
test "$2" = exec
printf '%s\\n' "$@" > '${argvFile}'
cat > '${promptFile}'
cat <<'CODEX_EVENTS'
${lines.map((line) => JSON.stringify(line)).join('\n')}
CODEX_EVENTS
exit ${ok ? 0 : 1}
`,
      { mode: 0o700 },
    )
    const harness = new FakeHarness([], 'viable', 'codex')
    const runner = new Runner({
      store,
      tracker: new FakeTracker(),
      harness,
      config: config({ harness: { implement: { kind: 'codex', model: 'gpt-6-luna' } } }),
      repoRoot: repo,
      repoName: 'demo',
      workflow: selected,
      exec: runExec,
    })
    const path = process.env.PATH
    process.env.PATH = `${stateRoot}:${path ?? ''}`
    try {
      const result = await runner.runWorkflowTask({
        id: TASK.id,
        title: TASK.title,
        inputs: {
          REPO_PATH: repo,
          WORKTREE_PATH: worktree,
          WORKTREE_REF: 'main',
          SANDBOX_NAME: 'codex-smoke',
          SANDBOX_IMAGE: 'localhost/codex-smoke',
        },
        steps,
      })
      expect(result?.state).toBe(ok ? 'done' : 'needs_human')
      expect(result?.task.worktree).toBeNull()
    } finally {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }

    const argv = readFileSync(argvFile, 'utf8').trimEnd().split('\n')
    expect(argv.slice(argv.indexOf('--'), argv.indexOf('--') + 5)).toEqual([
      '--',
      container,
      'codex',
      'exec',
      '--json',
    ])
    expect(argv[argv.indexOf('--model') + 1]).toBe('gpt-6-luna')
    expect(argv).toContain('--workdir=/workspace')
    expect(readFileSync(promptFile, 'utf8')).toBe(prompt)
    expect(harness.calls).toEqual([])
    expect(calls).toEqual(['worktree add', 'podman run', 'podman rm', 'worktree remove'])
    expect(existsSync(worktree)).toBe(false)
    const events = store.events({ taskId: TASK.id })
    const visits = events.filter((event) => event.type === 'workflow.step.started')
    expect(visits.map(({ nodeId }) => nodeId)).toEqual(['start', ...steps.map(({ id }) => id)])
    const finished = events.filter((event) => event.type === 'workflow.step.finished')
    expect(finished.map(({ outcome }) => outcome)).toEqual([
      'Started',
      'Completed',
      'Completed',
      ok ? 'Completed' : 'Failed',
      'Completed',
      'Completed',
    ])
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'agent.started',
        harness: 'codex',
        model: 'gpt-6-luna',
        cwd: worktree,
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'agent.stream',
        event: { kind: 'text', text: stdout },
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'workflow.finished',
        status: ok ? 'completed' : 'failed',
      }),
    )
  })

  test('waits for approval before running the selected workflow through PR creation', async () => {
    const verify = {
      ...customStep('Verify greeting', 'checks'),
      kind: 'terminal',
      command: 'cat hello.txt',
    }
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, implemented: verify.id, fixed: verify.id },
        steps: [verify],
      },
    })
    const launches: AgentStartOptions[] = []
    class WorkflowHarness extends FakeHarness {
      override start(opts: AgentStartOptions): AgentProcess {
        launches.push(opts)
        return super.start(opts)
      }

      override resume(sessionId: string, opts: AgentStartOptions): AgentProcess {
        launches.push(opts)
        return super.resume(sessionId, opts)
      }
    }
    const harness = new WorkflowHarness(
      [
        { outcome: { summary: 'Add hello.txt with the greeting.' } },
        { outcome: { summary: 'The proposed change is sufficient.' } },
        writesAFile,
        {
          outcome: {
            summary: JSON.stringify({
              findings: [{ ...finding, covers: null, suggestedPriority: null }],
            }),
          },
        },
        {
          effect: (cwd, prompt) => {
            const path = prompt.match(
              /Write only a JSON array of FindingReply objects to ([^\n]+)/,
            )?.[1]
            if (path === undefined) throw new Error('missing review reply path')
            writeFileSync(
              path,
              JSON.stringify([{ id: finding.id, outcome: 'fixed', reason: 'Corrected greeting.' }]),
            )
            writeFileSync(join(cwd, 'hello.txt'), 'hello\n')
          },
        },
        { outcome: { summary: '{"findings":[]}' } },
        {
          effect: () => writeFileSync(join(runStateDir(TASK.id), 'demo', '01-hello.webm'), 'video'),
          outcome: { summary: 'Run `cat hello.txt` to see the greeting.' },
        },
        { outcome: { summary: 'Try opening hello.txt to see the greeting.' } },
      ],
      'viable',
      'codex',
    )
    harness.replacesSystemPromptOnResume = true
    const forge = new FakePr()
    const runExec: Exec = (cmd, opts) =>
      cmd.at(-1) === verify.command ? exec(['sh', '-c', verify.command], opts) : exec(cmd, opts)
    const pending = makeWorkflowRunner(harness, forge, selected, runExec).runOnce(TASK.id)
    await waitFor(() => store.task(TASK.id)?.state === 'awaiting_answer')
    const liveVisits = store
      .events({ taskId: TASK.id })
      .filter((event) => event.type === 'workflow.step.started')
    const beforeApproval = harness.calls.length
    const wroteBeforeApproval = existsSync(join(harness.calls[0]?.cwd ?? '', 'hello.txt'))
    const question = store.unansweredQuestions(TASK.id)[0]
    if (question === undefined) throw new Error('missing plan approval question')
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: question.id,
      answer: 'Approve',
      via: 'web',
    })
    const result = await pending

    expect(beforeApproval).toBe(2)
    expect(wroteBeforeApproval).toBe(false)
    expect(question.options).toEqual(['Approve', 'Reject'])
    expect(question.question).toContain('Add hello.txt with the greeting.')
    expect(question.question).toContain('The proposed change is sufficient.')
    if (result?.state !== 'pr_open') {
      throw new Error(
        `expected pr_open, got ${result?.state}: ${stateReason(TASK.id)} (${store.task(TASK.id)?.lastError ?? 'no error event'})`,
      )
    }
    expect(liveVisits.map(({ nodeId }) => nodeId)).toEqual([
      'start',
      'plan',
      'planReview',
      'approval',
    ])
    const events = store.events({ taskId: TASK.id })
    const visits = events.filter((event) => event.type === 'workflow.step.started')
    expect(visits.map(({ nodeId }) => nodeId)).toEqual([
      'start',
      'plan',
      'planReview',
      'approval',
      'implement',
      verify.id,
      'checks',
      'review',
      'fix',
      verify.id,
      'checks',
      'review',
      'demo',
      'pullRequest',
      'publish',
    ])
    const terminalVisits = visits.filter(({ nodeId }) => nodeId === verify.id)
    expect(
      terminalVisits.map(({ seq }) => {
        const end = events.find(
          (event) => event.type === 'workflow.step.finished' && event.stepSeq === seq,
        )
        expect(end).toMatchObject({ outcome: 'Completed' })
        return events
          .flatMap((event) =>
            end && event.seq > seq && event.seq < end.seq && event.type === 'checks.output'
              ? [event.text]
              : [],
          )
          .join('')
      }),
    ).toEqual(['$ cat hello.txt\nhi\n', '$ cat hello.txt\nhello\n'])
    expect(events.findLast((event) => event.type === 'workflow.finished')).toMatchObject({
      status: 'completed',
    })
    expect(launches.map(({ model, effort }) => [model, effort])).toEqual(
      Array.from({ length: 8 }, () => ['chosen-model', 'high']),
    )
    expect(launches.map(({ permissions }) => permissions)).toEqual([
      'read-only',
      'read-only',
      'workspace-write',
      'read-only',
      'workspace-write',
      'read-only',
      'workspace-write',
      'read-only',
    ])
    expect(
      launches.map(({ prompt }) =>
        Object.values(workflow).find((text) => typeof text === 'string' && prompt.includes(text)),
      ),
    ).toEqual([
      workflow.plan,
      workflow.planReview,
      workflow.implement,
      workflow.review,
      workflow.implement,
      workflow.review,
      workflow.demo,
      workflow.pullRequest,
    ])
    expect(harness.calls[2]?.resumeFrom).toBeNull()
    expect(harness.calls[4]?.resumeFrom).toBe('sess-1')
    expect(types(TASK.id)).toContain('demo.recorded')
    expect(forge.calls[0]?.body).toContain('Run `cat hello.txt` to see the greeting.')
    expect(forge.calls[0]?.body).toContain('Try opening hello.txt to see the greeting.')
  })

  test('runs a saved clean-review route directly to PR preparation', async () => {
    const saved = TaskWorkflow.parse(
      JSON.parse(
        JSON.stringify({
          ...workflow,
          graph: { ...workflow.graph, routes: { ...workflow.graph.routes, clean: 'pullRequest' } },
        }),
      ),
    )
    const forge = new FakePr()
    const harness = new FakeHarness([
      {},
      {},
      writesAFile,
      { outcome: { summary: '{"findings":[]}' } },
      { outcome: { summary: 'PR notes without a demo.' } },
    ])
    const pending = makeWorkflowRunner(harness, forge, saved).runOnce(TASK.id)
    await approveWorkflow()
    expect((await pending)?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(5)
    expect(harness.calls[3]?.prompt).toContain(workflow.review)
    expect(harness.calls[4]?.prompt).toContain(workflow.pullRequest)
    expect(harness.calls.some(({ prompt }) => prompt.includes(workflow.demo))).toBe(false)
    expect(types(TASK.id)).toContain('checks.finished')
    expect(forge.calls[0]?.body).toContain('PR notes without a demo.')
  })

  test.each([0, 7])('follows independent terminal outcomes for exit code %i', async (exitCode) => {
    const fallback = customStep('Inspect failed report', 'checks')
    const terminal = {
      ...customStep('Build report', 'checks'),
      kind: 'terminal',
      command: 'build-report',
      failed: fallback.id,
    }
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, implemented: terminal.id, checksPassed: 'parkReview' },
        steps: [terminal, fallback],
      },
    })
    const harness = new FakeHarness([{}, {}, writesAFile, {}])
    const forge = new FakePr()
    const runExec: Exec = (cmd, opts) =>
      cmd.at(-1) === 'build-report'
        ? Promise.resolve({ exitCode, stdout: '', stderr: '' })
        : exec(cmd, opts)
    const pending = makeWorkflowRunner(harness, forge, selected, runExec).runOnce(TASK.id)
    await approveWorkflow()

    expect((await pending)?.state).toBe('needs_human')
    expect(harness.calls.slice(3).map(({ prompt }) => prompt.includes(fallback.prompt))).toEqual(
      exitCode === 0 ? [] : [true],
    )
    expect(stateReason(TASK.id)).toBe('Worktree safety passed (Park review)')
    expect(forge.calls).toHaveLength(0)
  })

  test.each(['runner', 'store'])('cancels a running Terminal step through the %s', async (via) => {
    const terminal = {
      ...customStep('Run verification', 'checks'),
      kind: 'terminal',
      command: 'slow-verification',
    }
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, implemented: terminal.id },
        steps: [terminal],
      },
    })
    const started = Promise.withResolvers<void>()
    const runExec: Exec = (cmd, opts) => {
      if (cmd.at(-1) !== terminal.command) return exec(cmd, opts)
      const signal = opts?.signal
      if (!signal) throw new Error('terminal execution omitted its cancellation signal')
      const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<Exec>>>()
      signal.addEventListener(
        'abort',
        () => resolve({ exitCode: 1, stdout: '', stderr: 'cancelled' }),
        { once: true },
      )
      started.resolve()
      return promise
    }
    const forge = new FakePr()
    const runner = makeWorkflowRunner(
      new FakeHarness([{}, {}, writesAFile]),
      forge,
      selected,
      runExec,
    )
    const pending = runner.runOnce(TASK.id)
    await approveWorkflow()
    await started.promise
    if (via === 'runner') runner.cancel()
    else {
      store.append(TASK.id, {
        type: 'task.state',
        from: 'implementing',
        to: 'cancelled',
        reason: 'operator interrupt',
      })
    }
    expect((await pending)?.state).toBe('cancelled')
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(forge.calls).toHaveLength(0)
  })

  test('runs custom steps in wire order without replacing the implementation report or skipping gates', async () => {
    const clarify = customStep('Clarify proposal', 'approval')
    const audit = customStep('Audit proposal', clarify.id)
    const check = {
      ...customStep('Verify greeting', 'checks'),
      kind: 'terminal',
      command: 'test "$(cat hello.txt)" = finished',
    }
    const finish = customStep('Finish greeting', check.id)
    const amend = customStep('Amend greeting', finish.id)
    const verify = customStep('Verify draft', 'publish')
    const annotate = customStep('Annotate draft', verify.id)
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: {
          ...workflow.graph.routes,
          planReviewed: audit.id,
          implemented: amend.id,
          prPrepared: annotate.id,
        },
        steps: [verify, clarify, finish, annotate, amend, audit, check],
      },
    })
    const customLaunches: AgentStartOptions[] = []
    class CustomHarness extends FakeHarness {
      override start(opts: AgentStartOptions): AgentProcess {
        if (opts.prompt.includes('\n\nInstructions for ')) customLaunches.push(opts)
        return super.start(opts)
      }
    }
    const harness = new CustomHarness([
      { outcome: { summary: 'Plan the change.' } },
      { outcome: { summary: 'Review the plan.' } },
      { outcome: { summary: 'The plan audit passed.' } },
      { outcome: { summary: 'Specify the final wording.' } },
      {
        ...writesAFile,
        outcome: {
          summary:
            'Implement the greeting.\n\n### Commit message\n\n```\n[bd-a1b2] Add greeting file\n\nCreate a greeting users can read.\n```',
        },
      },
      {
        effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'amended\n'),
        outcome: { summary: 'Amended the greeting.' },
      },
      {
        effect: (cwd) => {
          expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('amended\n')
          writeFileSync(join(cwd, 'hello.txt'), 'finished\n')
        },
        outcome: { summary: 'Not the commit report.' },
      },
      { outcome: { summary: '{"findings":[]}' } },
      { outcome: { summary: 'Demo report.' } },
      { outcome: { summary: 'PR preparation report.' } },
      { outcome: { summary: 'First draft note.' } },
      { outcome: { summary: 'Second draft note.' } },
    ])
    const forge = new FakePr()
    const checkExec: Exec = (cmd, opts) =>
      cmd.at(-1) === check.command ? exec(['sh', '-c', check.command], opts) : exec(cmd, opts)
    const runner = makeWorkflowRunner(harness, forge, selected, checkExec)
    const pending = runner.runOnce(TASK.id)
    await waitFor(() => store.task(TASK.id)?.state === 'awaiting_answer')
    expect(harness.calls).toHaveLength(4)
    expect(existsSync(join(harness.calls[0]?.cwd ?? '', 'hello.txt'))).toBe(false)
    expect(store.unansweredQuestions(TASK.id)[0]?.question).toContain(
      '### Audit proposal\n\nThe plan audit passed.\n\n### Clarify proposal\n\nSpecify the final wording.',
    )
    expect(forge.calls).toHaveLength(0)
    await approveWorkflow()
    expect((await pending)?.state).toBe('pr_open')

    expect(customLaunches).toHaveLength(6)
    for (const [index, step] of [audit, clarify, amend, finish, annotate, verify].entries()) {
      expect(customLaunches[index]?.prompt).toContain(step.prompt)
      expect(customLaunches[index]?.permissions).toBe(
        step === amend || step === finish ? 'workspace-write' : 'read-only',
      )
      expect(customLaunches[index]?.env?.AMAGI_TASK_TOKEN).toBe('')
    }
    expect(harness.calls[4]?.prompt).toContain('Specify the final wording.')
    expect(harness.calls[7]?.prompt).toContain('+finished')
    expect(harness.calls[8]?.prompt).toContain(workflow.demo)
    expect(harness.calls[9]?.prompt).toContain(workflow.pullRequest)
    expect(customLaunches[4]?.prompt).toContain('PR preparation report.')
    const events = store.events({ taskId: TASK.id, limit: 999 })
    expect(events.find((event) => event.type === 'checks.finished')).toMatchObject({ ok: true })
    expect(events.find((event) => event.type === 'commit.created')).toMatchObject({
      subject: '[bd-a1b2] Add greeting file',
    })
    expect(forge.calls[0]?.body).toContain(
      '### Annotate draft\n\nFirst draft note.\n\n### Verify draft\n\nSecond draft note.',
    )
    expect(forge.calls[0]?.body).not.toContain('Not the commit report.')
  })

  test('runs Start and Approved connections on opposite sides of plan approval', async () => {
    const start = customStep('Read background', 'plan')
    const approved = customStep('Notify operator', 'parkPlan')
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, start: start.id, approved: approved.id },
        steps: [approved, start],
      },
    })
    const harness = new FakeHarness([{}, {}, {}, {}])
    const forge = new FakePr()
    const pending = makeWorkflowRunner(harness, forge, selected).runOnce(TASK.id)
    await waitFor(() => store.task(TASK.id)?.state === 'awaiting_answer')
    expect(harness.calls).toHaveLength(3)
    expect(harness.calls[0]?.prompt).toContain(start.prompt)
    expect(harness.calls[1]?.prompt).toContain(workflow.plan)
    expect(harness.calls[2]?.prompt).toContain(workflow.planReview)
    await approveWorkflow()
    expect((await pending)?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(4)
    expect(harness.calls[3]?.prompt).toContain(approved.prompt)
    expect(forge.calls).toHaveLength(0)
  })

  test('a Terminal step at Start can finish without entering the task pipeline', async () => {
    const terminal = {
      ...customStep('Print hello world'),
      kind: 'terminal',
      command: "echo 'hello world'",
    }
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { start: terminal.id },
        steps: [terminal],
      },
    })
    const harness = new FakeHarness([])
    const forge = new FakePr()

    const emitted = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const runExec: Exec = async (cmd, opts) => {
      if (cmd.at(-1) !== terminal.command) return exec(cmd, opts)
      opts?.onOutput?.('hello world\n')
      emitted.resolve()
      await finish.promise
      return { exitCode: 0, stdout: 'hello world\n', stderr: '' }
    }
    const pending = makeWorkflowRunner(harness, forge, selected, runExec).runOnce(TASK.id)
    const live = await Promise.race([
      emitted.promise.then(() => store.events({ taskId: TASK.id })),
      pending.then(() => []),
    ])
    finish.resolve()
    expect((await pending)?.state).toBe('needs_human')
    const active = live.findLast((event) => event.type === 'workflow.step.started')
    expect(active).toMatchObject({ title: terminal.title })
    expect(live.findLast((event) => event.type === 'checks.output')).toMatchObject({
      text: 'hello world\n',
    })
    expect(live.some((event) => event.type === 'workflow.finished')).toBe(false)
    expect(stateReason(TASK.id)).toBe('Print hello world completed\nhello world')
    expect(harness.calls).toHaveLength(0)
    expect(forge.calls).toHaveLength(0)
  })

  test('gives implementation the post-approval answer without changing the approved plan', async () => {
    const human = { ...customStep('Choose greeting', 'implement'), kind: 'human' as const }
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, approved: human.id, clean: 'pullRequest' },
        steps: [human],
      },
    })
    let implementation = ''
    const harness = new FakeHarness([
      { outcome: { summary: 'Add hello.txt with the selected greeting.' } },
      { outcome: { summary: 'The proposed change is sufficient.' } },
      {
        ...writesAFile,
        effect: (cwd, prompt) => {
          implementation = prompt
          writesAFile.effect?.(cwd, prompt)
        },
      },
      { outcome: { summary: '{"findings":[]}' } },
      { outcome: { summary: 'PR preparation report.' } },
    ])
    const pending = makeWorkflowRunner(harness, new FakePr(), selected).runOnce(TASK.id)
    await approveWorkflow()
    await waitFor(() => store.unansweredQuestions(TASK.id).length > 0)
    const question = store.unansweredQuestions(TASK.id)[0]
    if (question === undefined) throw new Error('missing human workflow question')
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: question.id,
      answer: 'Use bonjour.',
      via: 'web',
    })

    expect((await pending)?.state).toBe('pr_open')
    const [scope, context] = implementation.split('Context from steps after approval:')
    expect(scope).toContain('The operator approved this scope:')
    expect(scope).toContain('Add hello.txt with the selected greeting.')
    expect(scope).not.toContain('Use bonjour.')
    expect(context).toContain('Use bonjour.')
  })

  test('pauses for human custom steps and records terminal output in PR notes', async () => {
    const terminal = {
      ...customStep('Build report', 'publish'),
      kind: 'terminal' as const,
      command: 'print-report',
    }
    const human = { ...customStep('Operator note', terminal.id), kind: 'human' as const }
    const selected = {
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, clean: 'pullRequest' as const, prPrepared: human.id },
        steps: [human, terminal],
      },
    }
    const harness = new FakeHarness([
      {},
      {},
      writesAFile,
      { outcome: { summary: '{"findings":[]}' } },
      { outcome: { summary: 'PR preparation report.' } },
    ])
    const terminalExec: Exec = async (cmd, opts) =>
      cmd.at(-1) === 'print-report'
        ? { exitCode: 0, stdout: 'terminal output', stderr: '' }
        : exec(cmd, opts)
    const forge = new FakePr()
    const pending = makeWorkflowRunner(harness, forge, selected, terminalExec).runOnce(TASK.id)
    await approveWorkflow()
    await waitFor(() => store.unansweredQuestions(TASK.id).length > 0)
    const question = store.unansweredQuestions(TASK.id)[0]
    if (question === undefined) throw new Error('missing human workflow question')
    expect(question.question).toContain(human.prompt)
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: question.id,
      answer: 'Operator response',
      via: 'web',
    })
    expect((await pending)?.state).toBe('pr_open')
    expect(forge.calls[0]?.body).toContain(`### ${human.title}\n\nOperator response`)
    expect(forge.calls[0]?.body).toContain(`### ${terminal.title}\n\nterminal output`)
  })

  test('fails a terminal custom step on a nonzero command exit', async () => {
    const terminal = {
      ...customStep('Failing command', 'publish'),
      kind: 'terminal' as const,
      command: 'fail',
    }
    const selected = {
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: {
          ...workflow.graph.routes,
          clean: 'pullRequest' as const,
          prPrepared: terminal.id,
        },
        steps: [terminal],
      },
    }
    const harness = new FakeHarness([
      {},
      {},
      writesAFile,
      { outcome: { summary: '{"findings":[]}' } },
      { outcome: { summary: 'PR preparation report.' } },
    ])
    const terminalExec: Exec = async (cmd, opts) =>
      cmd.at(-1) === 'fail'
        ? { exitCode: 1, stdout: '', stderr: 'command failed' }
        : exec(cmd, opts)
    const forge = new FakePr()
    const pending = makeWorkflowRunner(harness, forge, selected, terminalExec).runOnce(TASK.id)
    await approveWorkflow()
    expect((await pending)?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('Failing command failed: command exited 1')
    expect(stateReason(TASK.id)).toContain('command failed')
    expect(forge.calls).toHaveLength(0)
  })

  test.each([
    ['planReviewed', 'approval'],
    ['implemented', 'checks'],
    ['prPrepared', 'publish'],
  ] as const)('stops after a failed custom %s step', async (route, destination) => {
    const unreached = customStep('Unreached step', destination)
    const failing = customStep('Failing step', unreached.id)
    const selected = {
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: { ...workflow.graph.routes, clean: 'pullRequest' as const, [route]: failing.id },
        steps: [failing, unreached],
      },
    }
    const prefix: Turn[] = [{}, {}]
    if (route !== 'planReviewed') prefix.push(writesAFile)
    if (route === 'prPrepared') prefix.push({ outcome: { summary: '{"findings":[]}' } }, {})
    const failure: Turn =
      route === 'implemented'
        ? { outcome: { ok: false, exitCode: 1, stderr: 'custom failure' } }
        : { effect: (cwd) => writeFileSync(join(cwd, 'README.md'), 'unauthorized write\n') }
    const harness = new FakeHarness([...prefix, failure])
    const forge = new FakePr()
    const pending = makeWorkflowRunner(harness, forge, selected).runOnce(TASK.id)
    if (route !== 'planReviewed') await approveWorkflow()
    expect((await pending)?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain(
      route === 'implemented'
        ? 'Failing step failed: custom failure'
        : 'Failing step modified the worktree during a read-only step',
    )
    expect(harness.calls).toHaveLength(prefix.length + 1)
    expect(forge.calls).toHaveLength(0)
    expect(types(TASK.id).includes('question.asked')).toBe(route !== 'planReviewed')
    expect(types(TASK.id).includes('checks.finished')).toBe(route === 'prPrepared')
    expect(types(TASK.id).includes('review.finished')).toBe(route === 'prPrepared')
  })

  const pauseCases = ['resume', 'cancel', 'resume custom step']
  test.each(pauseCases)('can %s after pausing a workflow step', async (action) => {
    const custom = customStep('Finish greeting', 'checks')
    const isCustom = action === 'resume custom step'
    const phase = isCustom ? custom.title : 'implement'
    const pausedAt = isCustom ? 4 : 3
    const selected = isCustom
      ? {
          ...workflow,
          graph: {
            ...workflow.graph,
            routes: { ...workflow.graph.routes, implemented: custom.id },
            steps: [custom],
          },
        }
      : workflow
    const stopStarted = Promise.withResolvers<void>()
    const processExited = Promise.withResolvers<AgentOutcome>()
    const treeQuiesced = Promise.withResolvers<void>()
    const interrupted: AgentOutcome = {
      exitCode: 143,
      ok: false,
      sessionId: null,
      summary: null,
      usage: null,
      stderr: '',
    }
    const queue = new AsyncQueue<AgentEvent>()
    let activeCwd = ''
    let killCount = 0
    class PausableHarness extends FakeHarness {
      override start(opts: AgentStartOptions): AgentProcess {
        if (!opts.prompt.includes(isCustom ? custom.prompt : workflow.implement)) {
          return super.start(opts)
        }
        this.calls.push({ cwd: opts.cwd, prompt: opts.prompt, resumeFrom: null })
        activeCwd = opts.cwd
        writeFileSync(join(activeCwd, 'hello.txt'), 'partial\n')
        queue.push({ kind: 'text', text: 'wrote partial greeting' })
        return {
          pid: -1,
          sessionId: 'running-implementation',
          model: null,
          effort: null,
          events: () => queue,
          done: processExited.promise,
          kill: async () => {
            killCount++
            stopStarted.resolve()
            return treeQuiesced.promise
          },
        }
      }
    }

    const harness = new PausableHarness([
      {},
      {},
      ...(isCustom ? [writesAFile] : []),
      {
        effect: (cwd) => {
          expect(cwd).toBe(activeCwd)
          expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('partial\n')
          writeFileSync(join(cwd, 'hello.txt'), 'finished\n')
        },
      },
      { outcome: { summary: '{"findings":[]}' } },
      { outcome: { summary: 'Demo summary.' } },
      { outcome: { summary: 'PR summary.' } },
    ])
    const forge = new FakePr()
    const runner = makeWorkflowRunner(harness, forge, selected)
    const pending = runner.runOnce(TASK.id)
    try {
      await approveWorkflow()
      await waitFor(() => runner.currentWorkflowStep()?.phase === phase)
      const step = runner.currentWorkflowStep()
      if (step === null) throw new Error(`${phase} did not start`)
      const guide = {
        action: 'resume',
        stepId: step.id,
        guidance: 'Keep the file and finish the greeting.',
      } as const
      expect(runner.intervene(TASK.id, { action: 'pause', stepId: step.id })).toBe(true)
      await stopStarted.promise
      queue.close()
      processExited.resolve(interrupted)
      expect(runner.currentWorkflowStep()?.state).toBe('pausing')
      expect(runner.intervene(TASK.id, guide)).toBe(false)
      expect(runner.intervene(TASK.id, { action: 'pause', stepId: step.id })).toBe(false)
      expect(harness.calls).toHaveLength(pausedAt)
      expect(forge.calls).toHaveLength(0)
      expect(readFileSync(join(activeCwd, 'hello.txt'), 'utf8')).toBe('partial\n')
      treeQuiesced.resolve()
      await waitFor(() => runner.currentWorkflowStep()?.state === 'paused')
      if (action === 'cancel') {
        runner.cancel()
        expect(runner.intervene(TASK.id, guide)).toBe(false)
        expect((await pending)?.state).toBe('cancelled')
        expect(readFileSync(join(activeCwd, 'hello.txt'), 'utf8')).toBe('partial\n')
        expect(harness.calls).toHaveLength(pausedAt)
        expect(forge.calls).toHaveLength(0)
        expect(killCount).toBe(1)
        return
      }
      expect(runner.intervene(TASK.id, guide)).toBe(true)
      expect(runner.intervene(TASK.id, guide)).toBe(false)
      await pending
      expect(store.task(TASK.id)?.state).toBe('pr_open')
      expect(killCount).toBe(1)
      expect(harness.calls).toHaveLength(pausedAt + 4)
      const resumed = harness.calls[pausedAt]
      expect(resumed?.cwd).toBe(activeCwd)
      expect(resumed?.resumeFrom).toBe('running-implementation')
      expect(resumed?.prompt).toContain(guide.guidance)
      expect(harness.calls.filter(({ prompt }) => prompt.includes(workflow.plan))).toHaveLength(1)
      expect(
        harness.calls.filter(({ prompt }) => prompt.includes(workflow.planReview)),
      ).toHaveLength(1)
      expect(types(TASK.id).filter((type) => type === 'workflow.intervention')).toHaveLength(2)
    } finally {
      runner.cancel()
      treeQuiesced.resolve()
      queue.close()
      processExited.resolve(interrupted)
      await pending
    }
  })

  test('a reclaimed workflow expires its old question and requires an exact new approval', async () => {
    const cwd = join(wtRoot, 'resume-workflow')
    const branch = 'amagi/reclaim-workflow'
    await execOk(exec, ['git', 'worktree', 'add', '-b', branch, cwd, 'main'], { cwd: repo })
    writeFileSync(join(cwd, 'existing.txt'), 'preserved\n')
    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, { type: 'worktree.created', path: cwd, branch })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(TASK.id, {
      type: 'agent.started',
      role: 'implement',
      harness: 'fake',
      model: null,
      effort: null,
      cwd,
      resumed: false,
    })
    store.append(TASK.id, {
      type: 'agent.exited',
      role: 'implement',
      exitCode: 0,
      sessionId: 'old-implementation',
    })
    store.append(TASK.id, { type: 'task.state', from: 'implementing', to: 'checks' })
    store.append(TASK.id, { type: 'checks.finished', ok: true, results: [] })
    const previousId = `${WORKFLOW_PLAN_QUESTION_PREFIX}previous`
    store.append(TASK.id, {
      type: 'question.asked',
      questionId: previousId,
      question: 'Approve this old plan?',
      options: ['Approve', 'Reject'],
      gateRef: null,
    })
    store.append(TASK.id, { type: 'task.reclaimed' })
    const forge = new FakePr()
    const harness = new FakeHarness([{}, {}, writesAFile])
    const pending = makeWorkflowRunner(harness, forge).runOnce(TASK.id)
    await waitFor(() => store.task(TASK.id)?.state === 'awaiting_answer')
    const question = store.unansweredQuestions(TASK.id).find(({ id }) => id !== previousId)
    if (question === undefined) throw new Error('missing new plan approval question')
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: question.id,
      answer: 'Approve later',
      via: 'web',
    })
    const result = await pending

    expect(store.question(previousId)?.resolvedAt).not.toBeNull()
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[0]?.cwd).toBe(cwd)
    expect(readFileSync(join(cwd, 'existing.txt'), 'utf8')).toBe('preserved\n')
    expect(forge.calls).toHaveLength(0)
    expect(result?.state).toBe('needs_human')
  })

  test('runs role phases on their group profile and roleless phases on the repository harness', async () => {
    const said = [{ kind: 'text' as const, text: 'ok' }]
    const harness = new FakeHarness([
      { outcome: { summary: 'The plan' }, events: said },
      { events: said },
      writesAFile,
    ])
    const models: (string | undefined)[] = []
    const runner = new Runner({
      store,
      tracker: new FakeTracker([TASK]),
      harness,
      config: config({
        profiles: [
          { profile_name: 'Builder', harness: 'codex', model: 'build-model', effort: 'low' },
          { profile_name: 'Thinker', harness: 'claude', model: 'think-model', effort: 'high' },
        ],
        profile_groups: [
          { group_name: 'mixed', roles: { Planner: 'Thinker', Implementer: 'Builder' } },
        ],
      }),
      repoRoot: repo,
      repoName: 'demo',
      forge: new FakePr(),
      workflow: {
        ...workflow,
        profileGroup: 'mixed',
        roles: { plan: 'Planner', implement: 'Implementer' },
      },
      profileHarness: (cfg) => ({
        kind: cfg.kind,
        start: (opts) => {
          models.push(opts.model)
          return harness.start(opts)
        },
        resume: (sessionId, opts) => {
          models.push(opts.model)
          return harness.resume(sessionId, opts)
        },
        listModels: async () => [],
        listEfforts: async () => [],
      }),
    })
    const pending = runner.runOnce(TASK.id)
    await approveWorkflow()
    await pending

    expect(models.slice(0, 2)).toEqual(['think-model', 'build-model'])
    const profiles = store
      .events({ taskId: TASK.id, limit: 999 })
      .flatMap((event) => (event.type === 'agent.started' ? [event.profile] : []))
    expect(profiles.slice(0, 3)).toEqual(['Thinker', undefined, 'Builder'])
  })

  test('fails a profile group run whose group is missing', async () => {
    const harness = new FakeHarness([])
    const result = await makeWorkflowRunner(harness, new FakePr(), {
      ...workflow,
      profileGroup: 'gone',
    }).runOnce(TASK.id)

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('unknown profile group gone')
    expect(harness.calls).toHaveLength(0)
  })

  test('does not ask for approval when planning returns no summary', async () => {
    const forge = new FakePr()
    const harness = new FakeHarness([{ outcome: { summary: ' ' } }])
    const result = await makeWorkflowRunner(harness, forge).runOnce(TASK.id)

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('plan produced no summary')
    expect(types(TASK.id)).not.toContain('question.asked')
    expect(harness.calls).toHaveLength(1)
  })

  test('an external stop cancels standalone approval without starting implementation', async () => {
    const harness = new FakeHarness([{}, {}, writesAFile])
    let approvalSignal: AbortSignal | undefined
    const runner = new Runner({
      store,
      tracker: new FakeTracker([TASK]),
      harness,
      config: config(),
      repoRoot: repo,
      repoName: 'demo',
      forge: new FakePr(),
      workflow,
      approvePlan: (_proposal, signal) => {
        approvalSignal = signal
        const { promise, resolve } = Promise.withResolvers<boolean>()
        signal.addEventListener('abort', () => resolve(false), { once: true })
        return promise
      },
    })
    const pending = runner.runOnce(TASK.id)
    await waitFor(() => approvalSignal !== undefined)
    const question = store.unansweredQuestions(TASK.id)[0]
    if (question === undefined) throw new Error('missing standalone plan question')
    store.append(TASK.id, { type: 'task.state', from: 'awaiting_answer', to: 'cancelled' })
    const result = await pending

    expect(result?.state).toBe('cancelled')
    expect(approvalSignal?.aborted).toBe(true)
    expect(harness.calls).toHaveLength(2)
    expect(store.question(question.id)?.resolvedAt).toEqual(expect.any(Number))
    expect(types(TASK.id)).not.toContain('error')
  })

  test('a replaced claim stops the old runner before its next state transition', async () => {
    const harness = new FakeHarness([
      {
        ...writesAFile,
        effect: (cwd) => {
          writesAFile.effect?.(cwd, '')
          store.append(TASK.id, {
            type: 'task.claimed',
            title: TASK.title,
            tracker: 'fake',
          })
        },
      },
    ])

    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('claimed')
    expect(
      store.events({ taskId: TASK.id, limit: 999 }).some((event) => event.type === 'error'),
    ).toBe(false)
  })

  test('files uncovered follow-ups once and links both proposals and covered issues in the PR', async () => {
    class CreatingTracker extends FakeTracker {
      override readonly capabilities: TrackerCapabilities = {
        create: true,
        edit: true,
        dependencies: true,
      }
      readonly created: { input: CreateTrackerTask; task: TrackerTask }[] = []

      override async createTask(input: CreateTrackerTask): Promise<TrackerTask> {
        const task: TrackerTask = {
          id: 'bd-proposal',
          title: input.title,
          description: input.description,
          status: 'open',
          priority: input.priority,
          type: 'task',
          url: null,
        }
        this.created.push({ input, task })
        return task
      }

      override async get(id?: string): Promise<TrackerTask | null> {
        return this.created.find((entry) => entry.task.id === id)?.task ?? null
      }

      override async updateTask(id: string, input: UpdateTrackerTask): Promise<TrackerTask> {
        const entry = this.created.find((item) => item.task.id === id)
        if (entry === undefined) throw new Error(`unknown issue ${id}`)
        entry.task.description = input.description ?? entry.task.description
        return entry.task
      }
    }
    const tracker = new CreatingTracker([TASK])
    const forge = new FakePr()
    const uncovered = {
      ...finding,
      id: 'F-2',
      scope: 'follow-up',
      title: 'Handle the stale cache',
      path: 'src/cache.ts',
      line: 12,
      evidence: 'The cache is never invalidated.',
      failureScenario: 'Users keep seeing stale values.',
      suggestedPriority: 2,
    }
    const covered = {
      ...uncovered,
      id: 'F-3',
      title: 'Reuse existing retry handling',
      covers: 'bd-existing',
    }
    const result = await makeRunner(
      tracker,
      new FakeHarness([writesAFile]),
      reviewConfig({ maxRounds: 1 }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([uncovered, covered])]),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(tracker.created).toHaveLength(1)
    expect(tracker.created[0]?.input).toMatchObject({
      title: 'Handle the stale cache',
      priority: 2,
      labels: ['proposed'],
      parent: TASK.id,
    })
    expect(tracker.created[0]?.input.description).toContain('src/cache.ts:12')
    expect(tracker.created[0]?.input.description).toContain('Source task: bd-a1b2')
    expect(tracker.created[0]?.task.description).toContain('https://example.com/demo/pull/7')
    expect(forge.calls[0]?.body).toContain('bd-proposal')
    expect(forge.calls[0]?.body).toContain('bd-existing')
    expect(types(TASK.id)).toContain('review.proposal-filed')
  })

  test('fixes a blocking finding and opens a clean PR after the next review', async () => {
    const forge = new FakePr()
    const fixer = new FakeHarness([
      writesAFile,
      {
        effect: (_cwd, prompt) => {
          const path = prompt.match(
            /Write only a JSON array of FindingReply objects to ([^\s]+)/,
          )?.[1]
          if (path === undefined) throw new Error('review fix prompt omitted reply path')
          writeFileSync(path, JSON.stringify([{ id: 'F-1', outcome: 'fixed', reason: 'Updated.' }]))
        },
        outcome: { summary: 'fixed' },
      },
    ])
    const reviewer = new ReviewHarness([JSON.stringify([finding]), '[]'])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      fixer,
      reviewConfig(),
      forge,
      exec,
      undefined,
      reviewer,
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(types(TASK.id)).toContain('review.fixed')
    expect(reviewer.calls[1]?.opts.prompt).toContain('Implementer replies:')
    expect(forge.calls[0]?.body).toContain('Fixed: F-1.')
  })

  test('review fix replies go through a git-excluded worktree dir that never reaches the commit', async () => {
    const fixes: { worktree: string; replyPath: string }[] = []
    const fix: Turn = {
      effect: (cwd, prompt) => {
        const replyPath =
          prompt.match(/Write only a JSON array of FindingReply objects to ([^\s]+)/)?.[1] ?? ''
        fixes.push({ worktree: cwd, replyPath })
        writeFileSync(
          replyPath,
          JSON.stringify([{ id: 'F-1', outcome: 'fixed', reason: 'Updated.' }]),
        )
        writeFileSync(join(cwd, '.amagi-tmp', 'stray.txt'), 'left behind\n')
      },
      outcome: { summary: 'fixed' },
    }
    const runner = makeRunner(
      new FakeTracker([TASK, { ...TASK, id: 'bd-second' }]),
      new FakeHarness([writesAFile, fix, writesAFile, fix]),
      reviewConfig(),
      new FakePr(),
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding]), '[]', JSON.stringify([finding]), '[]']),
    )
    expect((await runner.runOnce())?.state).toBe('pr_open')
    expect((await runner.runOnce())?.state).toBe('pr_open')

    expect(fixes).toHaveLength(2)
    for (const { worktree, replyPath } of fixes) {
      expect(replyPath).toBe(join(worktree, '.amagi-tmp', basename(replyPath)))
      expect(existsSync(join(worktree, '.amagi-tmp'))).toBe(false)
      const committed = await execOk(exec, ['git', 'ls-tree', '-r', '--name-only', 'HEAD'], {
        cwd: worktree,
      })
      expect(committed).toContain('hello.txt')
      expect(committed).not.toContain('.amagi-tmp')
    }
    const excludes = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n')
    expect(excludes.filter((line) => line === '/.amagi-tmp/')).toHaveLength(1)
  })

  test('attachments declared on the issue reach the agent read-only and stay out of the commit', async () => {
    mkdirSync(join(repo, 'docs'))
    writeFileSync(join(repo, 'docs', 'mock.html'), '<p>v14</p>\n')
    const seen: { content: string; writable: boolean }[] = []
    const harness = new FakeHarness([
      {
        effect: (cwd) => {
          const copy = join(cwd, '.amagi-attachments', 'mock.html')
          seen.push({
            content: readFileSync(copy, 'utf8'),
            writable: (statSync(copy).mode & 0o222) !== 0,
          })
          writeFileSync(join(cwd, 'hello.txt'), 'hi\n')
        },
      },
    ])
    const result = await makeRunner(
      new FakeTracker([{ ...TASK, attachments: ['docs/mock.html'] }]),
      harness,
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(seen).toEqual([{ content: '<p>v14</p>\n', writable: false }])
    expect(harness.verifyCalls[0]?.prompt).toContain('`.amagi-attachments/mock.html`')
    const worktree = store.task(TASK.id)?.worktree ?? ''
    const committed = await execOk(exec, ['git', 'ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: worktree,
    })
    expect(committed).toContain('hello.txt')
    expect(committed).not.toContain('.amagi-attachments')
  })

  test('a declared attachment missing from the main checkout fails the run before any agent starts', async () => {
    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(
      new FakeTracker([{ ...TASK, attachments: ['docs/missing.html'] }]),
      harness,
    ).runOnce()

    expect(result?.state).not.toBe('pr_open')
    expect(harness.verifyCalls).toHaveLength(0)
    expect(harness.calls).toHaveLength(0)
    expect(JSON.stringify(store.events({ taskId: TASK.id, limit: 999 }))).toContain(
      'docs/missing.html',
    )
  })

  test('retries a transient failure during a review fix and completes the round', async () => {
    const fixer = new FakeHarness([
      writesAFile,
      { outcome: { ok: false, exitCode: 1, stderr: 'rate limit exceeded' } },
      {
        effect: (_cwd, prompt) => {
          const path = prompt.match(
            /Write only a JSON array of FindingReply objects to ([^\s]+)/,
          )?.[1]
          if (path === undefined) throw new Error('review fix prompt omitted reply path')
          writeFileSync(path, JSON.stringify([{ id: 'F-1', outcome: 'fixed', reason: 'Updated.' }]))
        },
      },
    ])
    const reviewer = new ReviewHarness([JSON.stringify([finding]), '[]'])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      fixer,
      reviewConfig({}, { retryBaseMs: 0, retryMaxMs: 0 }),
      undefined,
      exec,
      undefined,
      reviewer,
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(fixer.calls).toHaveLength(3)
    expect(fixer.calls[2]?.resumeFrom).toBe('sess-1')
    expect(types(TASK.id)).toContain('review.fixed')
    expect(states(TASK.id)).toContain('retrying')
    expect(states(TASK.id)).toContain('fixing')
  })

  test.each([false, true])(
    'fleet reviewer runs only when repository review is enabled: %s',
    async (enabled) => {
      const reviewer = new ReviewHarness(['[]'])
      await makeRunner(
        new FakeTracker([TASK]),
        new FakeHarness([writesAFile]),
        config({
          harness: { implement: { kind: 'codex', permissions: 'workspace-write' } },
          review: { enabled },
          worker: [
            { id: 'reviewer', name: 'Reviewer', kind: 'codex', roles: ['review'], enabled: true },
          ],
        }),
        new FakePr(),
        exec,
        undefined,
        reviewer,
      ).runOnce()

      expect(reviewer.calls).toHaveLength(enabled ? 1 : 0)
      expect(types(TASK.id)).toContain(enabled ? 'review.finished' : 'review.skipped')
    },
  )

  test('skips review with no fleet reviewer and review.enabled unset', async () => {
    const reviewer = new ReviewHarness(['[]'])
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      config({
        harness: { implement: { kind: 'codex', permissions: 'workspace-write' } },
        worker: [
          { id: 'reviewer', name: 'Reviewer', kind: 'codex', roles: ['review'], enabled: false },
        ],
      }),
      new FakePr(),
      exec,
      undefined,
      reviewer,
    ).runOnce()

    expect(reviewer.calls).toHaveLength(0)
    expect(types(TASK.id)).not.toContain('review.started')
    expect(types(TASK.id)).toContain('review.skipped')
  })

  test('records reviewer process failures and parks without invalid state transitions', async () => {
    const reviewer: Harness = {
      kind: 'codex',
      start: () => failedReviewProcess(),
      resume: () => failedReviewProcess(),
      listModels: async () => [],
      listEfforts: async () => [],
    }
    const forge = new FakePr()
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      reviewConfig(),
      forge,
      exec,
      undefined,
      reviewer,
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(types(TASK.id)).toContain('review.failed')
    expect(types(TASK.id)).toContain('review.stopped')
    expect(stateReason(TASK.id)).toContain('review-failed-round-1')
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(forge.calls).toHaveLength(0)
  })

  test('catches and fixes a seeded boundary defect before opening a clean PR', async () => {
    const task: TrackerTask = {
      ...TASK,
      id: 'bd-range',
      title: 'Add an inclusive range check',
      description: 'Add isWithinRange(value, min, max) and include both endpoints.',
      acceptanceCriteria: 'The minimum and maximum values are within the range.',
    }
    const file = 'src/range.js'
    const initial =
      'function isWithinRange(value, min, max) { return value > min && value < max }\n'
    const fixed =
      'function isWithinRange(value, min, max) { return value >= min && value <= max }\n'
    const sourceAt = (cwd: string) => readFileSync(join(cwd, file), 'utf8')
    const evaluates = (source: string) => new Function(`${source}\nreturn isWithinRange`)()
    const finding = {
      id: 'F-RANGE-1',
      severity: 'major',
      scope: 'in-scope',
      path: file,
      line: 1,
      title: 'The range check excludes both endpoints',
      evidence: 'The comparisons use > and < despite the inclusive contract.',
      failureScenario: 'A value equal to min or max is incorrectly rejected.',
    } as const
    const implementer = new FakeHarness(
      [
        {
          effect: (cwd) => {
            mkdirSync(join(cwd, 'src'), { recursive: true })
            writeFileSync(join(cwd, file), initial)
          },
          events: [
            { kind: 'usage', inputTokens: 100, outputTokens: 20, cachedTokens: 0, costUsd: 0.02 },
          ],
        },
        {
          effect: (cwd, prompt) => {
            expect(prompt).toContain('F-RANGE-1')
            writeFileSync(join(cwd, file), fixed)
            const replyPath = prompt.match(
              /Write only a JSON array of FindingReply objects to ([^\s]+)/,
            )?.[1]
            if (replyPath === undefined) throw new Error('review fix prompt omitted reply path')
            writeFileSync(
              replyPath,
              JSON.stringify([
                { id: 'F-RANGE-1', outcome: 'fixed', reason: 'Included both boundaries.' },
              ]),
            )
          },
          events: [
            { kind: 'usage', inputTokens: 150, outputTokens: 40, cachedTokens: 0, costUsd: 0.03 },
          ],
        },
      ],
      'viable',
      'claude',
    )
    const reviewer = new ReviewHarness([
      ({ cwd, prompt }) => {
        expect(prompt).toContain('Lens: typescript-javascript')
        expect(prompt).toContain('The minimum and maximum values are within the range.')
        const implementation = sourceAt(cwd)
        expect(evaluates(implementation)(2, 2, 4)).toBe(false)
        return JSON.stringify([finding])
      },
      ({ cwd, prompt }) => {
        expect(prompt).toContain('Prior findings:')
        expect(prompt).toContain('Implementer replies:')
        expect(sourceAt(cwd)).toBe(fixed)
        expect(evaluates(sourceAt(cwd))(2, 2, 4)).toBe(true)
        expect(evaluates(sourceAt(cwd))(4, 2, 4)).toBe(true)
        return '[]'
      },
    ])
    const forge = new FakePr()
    const result = await makeRunner(
      new FakeTracker([task]),
      implementer,
      config({
        harness: { implement: { kind: 'claude', permissions: 'workspace-write' } },
        review: { enabled: true, harness: { kind: 'codex' }, maxRounds: 3 },
      }),
      forge,
      exec,
      undefined,
      reviewer,
    ).runOnce()

    const events = store.events({ taskId: task.id, limit: 999 })
    const usageByRole = (role: 'implement' | 'review') =>
      events.reduce((tokens, event) => {
        if (event.type !== 'agent.stream' || event.role !== role || event.event.kind !== 'usage') {
          return tokens
        }
        return tokens + event.event.inputTokens + event.event.outputTokens
      }, 0)
    expect(result?.state).toBe('pr_open')
    expect(reviewer.calls).toHaveLength(2)
    expect(implementer.calls).toHaveLength(2)
    expect(usageByRole('review')).toBe(30)
    expect(usageByRole('implement')).toBe(310)
    expect(events.filter((event) => event.type === 'review.finished')).toMatchObject([
      { round: 1, findings: [finding], blockingIds: ['F-RANGE-1'] },
      { round: 2, findings: [], blockingIds: [] },
    ])
    expect(events.find((event) => event.type === 'review.fixed')).toMatchObject({
      round: 1,
      replies: [{ id: 'F-RANGE-1', outcome: 'fixed' }],
    })
    expect(events.find((event) => event.type === 'review.stopped')).toMatchObject({
      reason: 'acceptable',
      unresolvedIds: [],
    })
    expect(forge.calls).toHaveLength(1)
    expect(forge.calls[0]?.body).toContain('Fixed: F-RANGE-1.')
  })

  test('counts a fresh final pass as a review round', async () => {
    const reviewer = new ReviewHarness(['[]', '[]'])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      reviewConfig({ finalPass: true }),
      new FakePr(),
      exec,
      undefined,
      reviewer,
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(reviewer.calls).toHaveLength(2)
    expect(reviewer.calls[1]?.resumeFrom).toBeNull()
    expect(
      store.events({ taskId: TASK.id }).filter((event) => event.type === 'review.started'),
    ).toMatchObject([
      { round: 1, finalPass: false },
      { round: 2, finalPass: true },
    ])
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'acceptable' })
  })

  test('a clean last round with no room for the final pass still opens the PR', async () => {
    const forge = new FakePr()
    const fixer = new FakeHarness([
      writesAFile,
      {
        effect: (_cwd, prompt) => {
          const path = prompt.match(
            /Write only a JSON array of FindingReply objects to ([^\s]+)/,
          )?.[1]
          if (path === undefined) throw new Error('review fix prompt omitted reply path')
          writeFileSync(path, JSON.stringify([{ id: 'F-1', outcome: 'fixed', reason: 'Updated.' }]))
        },
        outcome: { summary: 'fixed' },
      },
    ])
    const reviewer = new ReviewHarness([JSON.stringify([finding]), '[]'])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      fixer,
      reviewConfig({ finalPass: true, maxRounds: 2 }),
      forge,
      exec,
      undefined,
      reviewer,
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(reviewer.calls).toHaveLength(2)
    expect(states(TASK.id)).not.toContain('needs_human')
    expect(types(TASK.id)).toContain('commit.created')
    expect(forge.calls).toHaveLength(1)
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'acceptable', unresolvedIds: [] })
  })

  test('parks without committing after the round limit', async () => {
    const forge = new FakePr()
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      reviewConfig({ maxRounds: 1 }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding])]),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toBe('review ended unresolved (rounds): F-1')
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'rounds', unresolvedIds: ['F-1'], findings: [finding] })
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(forge.calls).toHaveLength(0)
  })

  test('parks without committing after the review token limit', async () => {
    const forge = new FakePr()
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      reviewConfig({ maxTokens: 1 }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding])]),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'tokens' })
    expect(forge.calls).toHaveLength(0)
  })

  test('parks without committing when blocking findings make no progress', async () => {
    const forge = new FakePr()
    const fixer = new FakeHarness([
      writesAFile,
      {
        effect: (_cwd, prompt) => {
          const path = prompt.match(
            /Write only a JSON array of FindingReply objects to ([^\s]+)/,
          )?.[1]
          if (path === undefined) throw new Error('review fix prompt omitted reply path')
          writeFileSync(path, JSON.stringify([{ id: 'F-1', outcome: 'fixed', reason: 'Updated.' }]))
        },
        outcome: { summary: 'fixed' },
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      fixer,
      reviewConfig({ maxRounds: 3 }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding]), JSON.stringify([finding])]),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'no-progress', unresolvedIds: ['F-1'] })
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(forge.calls).toHaveLength(0)
  })

  test('parks without committing when review cost is exhausted', async () => {
    const forge = new FakePr()
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      reviewConfig({}, { maxCostUsd: 0.005 }),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding])]),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'cost' })
    expect(forge.calls).toHaveLength(0)
  })

  test('waits for the previous worktree handoff and stops while waiting', async () => {
    const pool = new WorktreePool({ repoRoot: repo, worktreeRoot: wtRoot, baseBranch: 'main' })
    const lease = await acquireSeat(`amagi-worktree:${repo}:${TASK.id}`)
    const runner = new Runner({
      store,
      tracker: new FakeTracker([TASK]),
      harness: new FakeHarness([writesAFile]),
      config: config(),
      repoRoot: repo,
      repoName: 'demo',
      forge: new FakePr(),
      worktreePool: pool,
    })
    try {
      const run = runner.runOnce()
      await Bun.sleep(100)
      expect(store.task(TASK.id)?.worktree).toBeNull()
      runner.cancel()
      expect((await run)?.state).toBe('cancelled')
    } finally {
      lease.release()
      await pool.stop()
    }
  })

  test('uses a prepared worktree and records setup for the task', async () => {
    const command = 'echo prepared > prepared.txt'
    const pool = new WorktreePool({
      repoRoot: repo,
      worktreeRoot: wtRoot,
      baseBranch: 'main',
    })
    await pool.refill(1, command)
    try {
      const runner = new Runner({
        store,
        tracker: new FakeTracker([TASK]),
        harness: new FakeHarness([writesAFile]),
        config: config({ repo: { baseBranch: 'main', worktreeRoot: wtRoot, setupCmd: command } }),
        repoRoot: repo,
        repoName: 'demo',
        forge: new FakePr(),
        worktreePool: pool,
      })
      const result = await runner.runOnce()
      expect(result?.state).toBe('pr_open')
      expect(store.task(TASK.id)?.worktree).toContain('.amagi-pool')
      expect(
        store.events({ taskId: TASK.id }).filter((event) => event.type === 'setup.started'),
      ).toHaveLength(1)
      expect(
        store.events({ taskId: TASK.id }).filter((event) => event.type === 'setup.finished'),
      ).toMatchObject([{ command, exitCode: 0 }])
    } finally {
      pool.stop()
    }
  })

  test('an empty queue is not an error', async () => {
    expect(await makeRunner(new FakeTracker([]), new FakeHarness([])).runOnce()).toBeNull()
  })

  test('drives claim to a pull request and records the whole story', async () => {
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(types(TASK.id)).toEqual([
      'task.claimed',
      'run.limits',
      'worktree.created',
      'task.state',
      'task.state',
      'agent.started',
      'agent.stream',
      'agent.exited',
      'agent.started',
      'agent.stream',
      'agent.exited',
      'task.state',
      'checks.finished',
      'review.skipped',
      // writesAFile ends without a commit message, so the agent is asked for one.
      'task.state',
      'agent.exited',
      'task.state',
      'commit.created',
      'task.state',
      'pr.created',
      'task.state',
    ])
  })

  test('a final message without a commit message is asked for one, which the commit uses', async () => {
    const harness = new FakeHarness([writesAFile])
    harness.commitMessageTurn = {
      outcome: {
        summary:
          'Dodaje plik powitalny.\n\n### Conclusion\n\n- `hello.txt`: nowy plik\n\n### Commit message\n\n```text\n[WEWAI-1] Plik powitalny\n\n- hello.txt wita czytelnika\n```',
      },
    }
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.commitMessageCalls).toHaveLength(1)
    expect(harness.commitMessageCalls[0]?.resumeFrom).toBe('sess-1')
    const wt = store.task(TASK.id)?.worktree ?? ''
    const log = await execOk(exec, ['git', 'log', '-1', '--format=%B'], { cwd: wt })
    expect(log).toStartWith('[WEWAI-1] Plik powitalny\n\n- hello.txt wita czytelnika\n')
  })

  test('a final message that carries a commit message is not asked again', async () => {
    const harness = new FakeHarness([
      {
        ...writesAFile,
        outcome: {
          summary:
            'Adds hello.txt.\n\n### Commit message\n\n```text\n[bd-a1b2] Greeting\n\nAdds hello.txt.\n```',
        },
      },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.commitMessageCalls).toHaveLength(0)
  })

  test('the agent.started event carries the harness-reported model and effort', async () => {
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([{ ...writesAFile, model: 'claude-sonnet-5', effort: 'high' }]),
    ).runOnce()

    const started = store
      .events({ taskId: TASK.id, limit: 999 })
      .find(
        (e): e is Extract<StoredEvent, { type: 'agent.started' }> =>
          e.type === 'agent.started' && e.role === 'implement',
      )
    expect(started?.model).toBe('claude-sonnet-5')
    expect(started?.effort).toBe('high')
  })

  test('a not-viable task parks in no_pr before the implement agent runs and reports inside the task', async () => {
    const tracker = new FakeTracker([TASK])
    const harness = new FakeHarness([writesAFile], 'not-viable')
    const pr = new FakePr()
    const result = await makeRunner(tracker, harness, config(), pr).runOnce()

    expect(result?.state).toBe('no_pr')
    expect(stateReason(TASK.id)).toContain('already done on base')
    expect(stateReason(TASK.id)).toStartWith('Verdict: close-task')
    // The implement agent never runs, so nothing is written and no PR is opened.
    expect(harness.verifyCalls).toHaveLength(1)
    expect(harness.calls).toHaveLength(0)
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(types(TASK.id)).not.toContain('pr.created')
    expect(pr.calls).toHaveLength(0)
    // The verdict is reported inside the task as a tracker comment.
    expect(tracker.comments).toHaveLength(1)
    expect(tracker.comments[0]?.body).toContain('already done on base')
    expect(tracker.comments[0]?.body).toContain('Verdict: close-task')
    // The check itself is recorded under the verify role.
    const started = store
      .events({ taskId: TASK.id, limit: 999 })
      .find((e): e is Extract<StoredEvent, { type: 'agent.started' }> => e.type === 'agent.started')
    expect(started?.role).toBe('verify')
  })

  test('a viable task runs the check first, then the implement agent', async () => {
    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.verifyCalls).toHaveLength(1)
    expect(harness.verifyCalls[0]?.prompt).toContain('still needs work')
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.prompt).toContain('Implement this task')
  })

  test('implement resumes the viability check session instead of starting cold', async () => {
    const harness = new FakeHarness([writesAFile], {
      events: [],
      outcome: { sessionId: 'verify-sess', summary: '{"viable": true, "reason": "needed"}' },
    })
    harness.replacesSystemPromptOnResume = true
    await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(harness.calls[0]?.resumeFrom).toBe('verify-sess')
    expect(harness.calls[0]?.prompt).toContain('viability check is over')
    expect(harness.calls[0]?.prompt).toContain('Implement this task')
  })

  test('implement starts fresh when the harness keeps the check system prompt on resume', async () => {
    const harness = new FakeHarness([writesAFile], {
      events: [],
      outcome: { sessionId: 'verify-sess', summary: '{"viable": true, "reason": "needed"}' },
    })
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls[0]?.resumeFrom).toBeNull()
    expect(harness.calls[0]?.prompt).not.toContain('viability check is over')
  })

  test('retries a no-change implementation that repeats the viability verdict', async () => {
    const harness = new FakeHarness([
      { outcome: { summary: '{"viable": true, "reason": "still needed"}' } },
      writesAFile,
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.resumeFrom).toBeNull()
    expect(harness.calls[1]?.prompt).toContain('Implement this task')
  })

  test('a repeated viability verdict gets a clear no-change reason', async () => {
    const verdict = { outcome: { summary: '{"viable": true, "reason": "still needed"}' } }
    const harness = new FakeHarness([verdict, verdict])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('no_pr')
    expect(harness.calls).toHaveLength(2)
    expect(stateReason(TASK.id)).toContain('implementation agent returned a viability check')
    expect(stateReason(TASK.id)).not.toContain('"viable"')
  })

  test('a viability verdict from the no-change explanation is not shown as the reason', async () => {
    const harness = new FakeHarness([
      { outcome: { summary: null } },
      { outcome: { summary: '{"viable": true, "reason": "still needed"}' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('no_pr')
    expect(stateReason(TASK.id)).toContain('implementation agent returned a viability check')
    expect(stateReason(TASK.id)).not.toContain('"viable"')
  })

  test('a failed viability check defaults to continuing the task', async () => {
    const harness = new FakeHarness([writesAFile], {
      outcome: { ok: false, exitCode: 1, stderr: 'model unavailable', sessionId: 'broken' },
    })
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.verifyCalls).toHaveLength(1)
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.resumeFrom).toBeNull()
  })

  test('an unparseable viability verdict defaults to continuing the task', async () => {
    const harness = new FakeHarness([writesAFile], { outcome: { summary: 'I think it is fine' } })
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.verifyCalls).toHaveLength(1)
    expect(harness.calls).toHaveLength(1)
  })

  test('a resumed run skips the viability check', async () => {
    const wtPath = join(wtRoot, 'resume-worktree')
    const branch = 'amagi/bd-a1b2-add-a-greeting-file'
    await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })

    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(TASK.id, { type: 'task.reclaimed' })
    expect(store.task(TASK.id)?.state).toBe('queued')

    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.verifyCalls).toHaveLength(0)
    expect(harness.calls[0]?.prompt).toContain('resumed')
  })

  test('a not-viable check that picks a verdict leads the no_pr reason with it', async () => {
    const harness = new FakeHarness([], {
      outcome: {
        summary: '{"viable": false, "reason": "waits on am-1", "verdict": "postpone"}',
      },
    })
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('no_pr')
    expect(stateReason(TASK.id)).toBe('Verdict: postpone\n\nwaits on am-1')
  })

  test('a not-viable verdict on a task with no session leaves a usable no_pr reason', async () => {
    const tracker = new FakeTracker([TASK])
    const harness = new FakeHarness([], {
      outcome: { summary: '{"viable": false}', sessionId: null },
    })
    const result = await makeRunner(tracker, harness).runOnce()

    expect(result?.state).toBe('no_pr')
    expect(stateReason(TASK.id)).toContain('not viable against the current repository')
    expect(tracker.comments).toHaveLength(1)
    expect(harness.calls).toHaveLength(0)
  })

  test('opens the pull request with the task title and base branch', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      config(),
      pr,
    ).runOnce()

    expect(pr.calls).toHaveLength(1)
    expect(pr.calls[0]?.title).toBe('[bd-a1b2] Add a greeting file')
    expect(pr.calls[0]?.body).toContain('## ✨ Add a greeting file')
    expect(pr.calls[0]?.body).toContain('**Task:** `bd-a1b2`')
    expect(pr.calls[0]?.body).toContain('Write `hello.txt`')
    expect(pr.calls[0]?.body).toContain('- `hello.txt` +1 -0')
    expect(pr.calls[0]?.base).toBe('main')
    expect(pr.calls[0]?.branch).toContain('amagi/')
    const created = store.events({ taskId: TASK.id }).find((e) => e.type === 'pr.created')
    expect(created?.type === 'pr.created' && created.url).toBe('https://example.com/demo/pull/7')
  })

  test('the PR body carries the implement run model and effort', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([{ ...writesAFile, model: 'claude-sonnet-5', effort: 'high' }]),
      config(),
      pr,
    ).runOnce()

    expect(pr.calls[0]?.body).toContain(
      '<sub>Generated by amagi · fake · claude-sonnet-5 · effort high</sub>',
    )
  })

  test('the PR body footer falls back to the configured model when the run reports none', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      config({ harness: { implement: { kind: 'opencode', model: 'deepseek-2' } } }),
      pr,
    ).runOnce()

    expect(pr.calls[0]?.body).toContain('<sub>Generated by amagi · fake · deepseek-2</sub>')
  })

  test('builds the PR body from a re-fetched task description', async () => {
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = { ...TASK, description: 'Write hello.txt\n\n### How to use\n\nRun `hello`' }
    const pr = new FakePr()
    await makeRunner(tracker, new FakeHarness([writesAFile]), config(), pr).runOnce()

    expect(pr.calls[0]?.body).toContain('### 🚀 How to use')
    expect(pr.calls[0]?.body).toContain('Run `hello`')
  })

  test('records a demo after commit, uploads it into the PR body and discards worktree leftovers', async () => {
    class UploadingPr extends FakePr {
      readonly uploads: string[] = []
      async uploadFile(_cwd: string, path: string): Promise<string> {
        this.uploads.push(basename(path))
        return `https://gitlab.example.com/uploads/${basename(path)}`
      }
    }
    const pr = new UploadingPr()
    const harness = new FakeHarness([
      writesAFile,
      {
        effect: (cwd, prompt) => {
          const outputDir = prompt.match(/^Output directory: (.+)$/m)?.[1] ?? ''
          writeFileSync(join(outputDir, '01-hello.webm'), 'video')
          writeFileSync(join(outputDir, 'notes.txt'), 'not a video')
          writeFileSync(join(cwd, 'demo.spec.ts'), 'scratch')
        },
      },
    ])
    await makeRunner(new FakeTracker([TASK]), harness, config(), pr).runOnce()

    expect(harness.calls[1]?.prompt).toContain(join(runStateDir(TASK.id), 'demo'))
    expect(pr.uploads).toEqual(['01-hello.webm'])
    expect(pr.calls[0]?.body).toContain(
      '![01-hello.webm](https://gitlab.example.com/uploads/01-hello.webm)',
    )
    expect(existsSync(join(harness.calls[1]?.cwd ?? '', 'demo.spec.ts'))).toBe(false)
    expect(states(TASK.id)).toContain('pr_open')
  })

  test('a demo without a video still opens the PR', async () => {
    class UploadingPr extends FakePr {
      async uploadFile(): Promise<string> {
        return 'https://gitlab.example.com/uploads/unused.webm'
      }
    }
    const pr = new UploadingPr()
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile, { outcome: { summary: 'the dev server would not start' } }]),
      config(),
      pr,
    ).runOnce()

    expect(pr.calls[0]?.body).not.toContain('### 🎬 Demo')
    expect(states(TASK.id)).toContain('pr_open')
    expect(
      store
        .events({ taskId: TASK.id, limit: 999 })
        .some(
          (e) =>
            e.type === 'error' && e.message.includes('no video recorded: the dev server would not'),
        ),
    ).toBe(true)
  })

  test('recordDemoNow puts the videos into an open PR description, before the conclusion', async () => {
    class UploadingPr extends FakePr {
      readonly uploads: string[] = []
      readonly updates: { title: string; body: string }[] = []
      async uploadFile(_cwd: string, path: string): Promise<string> {
        this.uploads.push(basename(path))
        return `https://gitlab.example.com/uploads/${basename(path)}`
      }
      override async getPrBody(): Promise<string> {
        return '## ✨ Write hello\n\n### 📝 Summary\n\nWrite hello.txt\n\n### 🧠 Conclusion\n\nDone.'
      }
      override async updatePr(
        _cwd: string,
        _number: number,
        update: { title: string; body: string },
      ) {
        this.updates.push(update)
      }
    }
    const pr = new UploadingPr()
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = TASK
    await makeRunner(tracker, new FakeHarness([writesAFile]), config(), pr).runOnce()

    const harness = new FakeHarness([
      {
        effect: (_cwd, prompt) => {
          const outputDir = prompt.match(/^Output directory: (.+)$/m)?.[1] ?? ''
          writeFileSync(join(outputDir, '01-hello.webm'), 'video')
        },
      },
    ])
    await makeRunner(tracker, harness, config(), pr).recordDemoNow(TASK.id)

    expect(pr.uploads).toEqual(['01-hello.webm'])
    const body = pr.updates[0]?.body ?? ''
    expect(body).toContain('![01-hello.webm](https://gitlab.example.com/uploads/01-hello.webm)')
    expect(body.indexOf('### 🎬 Demo')).toBeLessThan(body.indexOf('### 🧠 Conclusion'))
    expect(body).toContain('Done.')
  })

  test('recordDemoNow uses saved instructions and logs evidence without a video', async () => {
    const pr = new FakePr()
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = TASK
    await makeRunner(tracker, new FakeHarness([writesAFile]), config(), pr).runOnce()
    const previousPrCalls = pr.calls.length
    const notes = 'Ran the hello command and observed its greeting.'
    const harness = new FakeHarness([{ outcome: { summary: notes } }])
    await makeRunner(tracker, harness, config(), pr).recordDemoNow(TASK.id, 'Show the CLI greeting')

    expect(harness.calls[0]?.prompt).toContain('Demo instructions:\nShow the CLI greeting')
    expect(store.events({ taskId: TASK.id, limit: 999 })).toContainEqual(
      expect.objectContaining({
        type: 'agent.stream',
        event: { kind: 'text', text: `Demo notes:\n${notes}` },
      }),
    )
    expect(pr.calls).toHaveLength(previousPrCalls)
    expect(store.task(TASK.id)?.state).toBe('pr_open')
  })

  test('renders the agent-authored conclusion after the changed-files list', async () => {
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = {
      ...TASK,
      description: 'Write hello.txt\n\n### Conclusion\n\nAdded hello.txt with a greeting.',
    }
    const pr = new FakePr()
    await makeRunner(tracker, new FakeHarness([writesAFile]), config(), pr).runOnce()

    const body = pr.calls[0]?.body ?? ''
    expect(body.indexOf('### 🛠️ What changed')).toBeLessThan(body.indexOf('### 🧠 Conclusion'))
    expect(body).toContain('### 🧠 Conclusion')
    expect(body).toContain('Added `hello.txt` with a greeting.')
  })

  test('takes the sections from the final message and keeps them out of the summary', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([{ ...TASK, description: '' }]),
      new FakeHarness([
        {
          ...writesAFile,
          outcome: {
            summary:
              'Wrote the greeting.\n\n### How to use\n\nRun `hello`\n\n### Conclusion\n\nOnly hello.txt changed.',
          },
        },
      ]),
      config(),
      pr,
    ).runOnce()

    const body = pr.calls[0]?.body ?? ''
    expect(body).toContain('### 📝 Summary\n\nWrote the greeting.\n\n### 🚀 How to use')
    expect(body).toContain('### 🧠 Conclusion\n\nOnly `hello.txt` changed.')
    expect(body.match(/Conclusion/g)).toHaveLength(1)
  })

  test('falls back to the run summary when the agent wrote no conclusion', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([
        { ...writesAFile, outcome: { summary: 'wrote hello.txt, fixed the greeting' } },
      ]),
      config(),
      pr,
    ).runOnce()

    const body = pr.calls[0]?.body ?? ''
    expect(body).toContain('### 🧠 Conclusion')
    expect(body).toContain('wrote `hello.txt`, fixed the greeting')
  })

  test('a task with no description still gets a summary section from the agent run summary', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([{ ...TASK, description: '' }]),
      new FakeHarness([
        { ...writesAFile, outcome: { summary: 'Dedup by exact comment id, not by watermark' } },
      ]),
      config(),
      pr,
    ).runOnce()

    expect(pr.calls[0]?.body).toContain('### 📝 Summary')
    expect(pr.calls[0]?.body).toContain('Dedup by exact comment id, not by watermark')
  })

  test('a failed pull request escalates but keeps the commit', async () => {
    const pr = new FakePr()
    pr.failWith = new ForgeApiError('github api POST pulls: 401 bad credentials', 401)
    const diagnosis =
      'The branch is committed locally, but the forge rejected the token. Fix the token, then open the pull request from this branch.'
    const harness = new FakeHarness([writesAFile, { outcome: { summary: diagnosis } }])
    const result = await makeRunner(new FakeTracker([TASK]), harness, config(), pr).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toBe(diagnosis)
    expect(types(TASK.id)).toContain('commit.created')
    expect(types(TASK.id)).not.toContain('pr.created')
    expect(pr.calls).toHaveLength(2)
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.resumeFrom).toBe('sess-1')
    expect(harness.calls[1]?.prompt).toContain('401 bad credentials')
    expect(harness.calls[1]?.prompt).toContain('Resolve the problem if you can')
    const errors = store.events({ taskId: TASK.id }).filter((e) => e.type === 'error')
    expect(
      errors.some((e) => e.type === 'error' && e.message.includes('(forge needs a token: set it')),
    ).toBe(true)
  })

  test('a recovery that resolves the PR failure retries and opens the pull request', async () => {
    const pr = new FakePr()
    pr.failFirstWith = new Error('temporary forge outage')
    const recovery = 'The forge recovered after the first request failed; the retry opened the PR.'
    const harness = new FakeHarness([writesAFile, { outcome: { summary: recovery } }])
    const result = await makeRunner(new FakeTracker([TASK]), harness, config(), pr).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(types(TASK.id)).toContain('pr.created')
    expect(pr.calls).toHaveLength(2)
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.prompt).toContain('temporary forge outage')
    expect(harness.calls[1]?.prompt).toContain('runner will')
  })

  test('a failed PR diagnosis falls back to the forge error', async () => {
    const pr = new FakePr()
    pr.failWith = new Error('remote unavailable')
    const harness = new FakeHarness([
      writesAFile,
      { outcome: { ok: false, exitCode: 1, summary: null, stderr: 'diagnosis failed' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness, config(), pr).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('remote unavailable')
    expect(pr.calls).toHaveLength(2)
  })

  test('an empty PR diagnosis falls back to the forge error', async () => {
    const pr = new FakePr()
    pr.failWith = new Error('branch unavailable')
    const harness = new FakeHarness([writesAFile, { outcome: { summary: '' } }])
    const result = await makeRunner(new FakeTracker([TASK]), harness, config(), pr).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('branch unavailable')
    expect(pr.calls).toHaveLength(2)
  })

  test('a committed task whose diff against base is empty goes to no_pr without a PR', async () => {
    const pr = new FakePr()
    const emptyDiff: Exec = async (cmd, opts) => {
      const result = await exec(cmd, opts)
      if (cmd.includes('--numstat')) return { ...result, stdout: '' }
      return result
    }
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      config(),
      pr,
      emptyDiff,
    ).runOnce()

    expect(result?.state).toBe('no_pr')
    expect(types(TASK.id)).toContain('commit.created')
    expect(types(TASK.id)).not.toContain('pr.created')
    expect(pr.calls).toHaveLength(0)
    const stateEvent = store
      .events({ taskId: TASK.id, limit: 999 })
      .find((e) => e.type === 'task.state' && e.to === 'no_pr')
    expect(stateEvent?.type === 'task.state' && stateEvent.reason).toContain(
      'diff against main is empty',
    )
    expect(stateEvent?.type === 'task.state' && stateEvent.reason).toStartWith(
      'Verdict: close-task',
    )
  })

  test('the commit lands in the worktree branch, not the main checkout', async () => {
    await makeRunner(new FakeTracker([TASK]), new FakeHarness([writesAFile])).runOnce()
    const row = store.task(TASK.id)
    expect(row?.branch).toBe('amagi/bd-a1b2-add-a-greeting-file')

    const log = await execOk(exec, ['git', 'log', '--oneline', '-1'], { cwd: row?.worktree ?? '' })
    expect(log).toContain('Add a greeting file')
    const body = await execOk(exec, ['git', 'log', '-1', '--format=%b'], {
      cwd: row?.worktree ?? '',
    })
    expect(body).not.toContain('Changes:')
    expect(body.trim().split('\n').at(-1)).toStartWith('Generated by amagi · ')
    const mainLog = await execOk(exec, ['git', 'log', '--oneline', '-1'], { cwd: repo })
    expect(mainLog).toContain('init')
  })

  test('the implement prompt embeds the re-fetched notes and comments', async () => {
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = {
      ...TASK,
      notes: 'root cause: biome EPIPE panic when piped through head/tail',
      comments: ['land the prompt rule'],
    }
    const harness = new FakeHarness([writesAFile])
    await makeRunner(tracker, harness).runOnce()

    expect(harness.calls[0]?.prompt).toContain('Issue notes:')
    expect(harness.calls[0]?.prompt).toContain(
      'root cause: biome EPIPE panic when piped through head/tail',
    )
    expect(harness.calls[0]?.prompt).toContain('- land the prompt rule')
  })

  test('an agent that changes nothing lands in no_pr with its summary as the reason', async () => {
    const harness = new FakeHarness([
      {
        outcome: {
          summary: 'already implemented upstream: nothing to do\n\nVerdict: close-task',
        },
      },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()
    expect(result?.state).toBe('no_pr')
    expect(types(TASK.id)).not.toContain('commit.created')
    const stateEvent = store
      .events({ taskId: TASK.id, limit: 999 })
      .find((e) => e.type === 'task.state' && e.to === 'no_pr')
    expect(stateEvent?.type === 'task.state' && stateEvent.reason).toBe(
      'Verdict: close-task\n\nalready implemented upstream: nothing to do',
    )
    expect(harness.calls).toHaveLength(1)
  })

  test('no_pr sends the agent back to classify a summary that has no verdict', async () => {
    const harness = new FakeHarness([
      { outcome: { summary: 'the flaky test passes now' } },
      { outcome: { summary: 'The flake is gone after am-9.\n\nVerdict: close-task' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()
    expect(result?.state).toBe('no_pr')
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.prompt).toContain('Verdict: <label>')
    expect(stateReason(TASK.id)).toBe('Verdict: close-task\n\nThe flake is gone after am-9.')
  })

  test('no_pr keeps the summary under a needs-human verdict when the agent never classifies', async () => {
    const harness = new FakeHarness([
      { outcome: { summary: 'the flaky test passes now' } },
      { outcome: { summary: null } },
    ])
    await makeRunner(new FakeTracker([TASK]), harness).runOnce()
    expect(stateReason(TASK.id)).toBe('Verdict: needs-human\n\nthe flaky test passes now')
  })

  test('no_pr asks the agent why when it left no summary and uses that as the reason', async () => {
    const harness = new FakeHarness([
      { outcome: { summary: null } },
      { outcome: { summary: 'already handled by a sibling task; nothing to do here' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()
    expect(result?.state).toBe('no_pr')
    expect(types(TASK.id)).not.toContain('commit.created')
    const stateEvent = store
      .events({ taskId: TASK.id, limit: 999 })
      .find((e) => e.type === 'task.state' && e.to === 'no_pr')
    expect(stateEvent?.type === 'task.state' && stateEvent.reason).toContain(
      'already handled by a sibling task',
    )
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.resumeFrom).toBe('sess-1')
    expect(harness.calls[1]?.prompt).toContain('no changes')
  })

  test('no_pr falls back to the canned reason when there is no session to ask', async () => {
    const harness = new FakeHarness([{ outcome: { summary: null, sessionId: null } }])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()
    expect(result?.state).toBe('no_pr')
    const stateEvent = store
      .events({ taskId: TASK.id, limit: 999 })
      .find((e) => e.type === 'task.state' && e.to === 'no_pr')
    expect(stateEvent?.type === 'task.state' && stateEvent.reason).toContain('no changes')
    expect(stateEvent?.type === 'task.state' && stateEvent.reason).toStartWith(
      'Verdict: needs-human',
    )
    expect(harness.calls).toHaveLength(1)
  })

  test('an agent that already committed its own work lands in pr_open, not no_pr', async () => {
    const harness = new FakeHarness([
      {
        effect: (cwd) => {
          writeFileSync(join(cwd, 'hello.txt'), 'hi\n')
          Bun.spawnSync(['git', 'add', '-A'], { cwd })
          expect(Bun.spawnSync(['git', 'commit', '-q', '-m', 'agent work'], { cwd }).exitCode).toBe(
            0,
          )
        },
        events: [{ kind: 'text', text: 'wrote and committed hello.txt' }],
      },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(types(TASK.id)).toContain('commit.created')
    const worktree = store.task(TASK.id)?.worktree ?? ''
    const log = await execOk(exec, ['git', 'log', '--oneline', '-1'], { cwd: worktree })
    expect(log).toContain('agent work')
  })

  test('a reclaimed task reuses the recorded worktree and branch', async () => {
    const wtPath = join(wtRoot, 'resume-worktree')
    const branch = 'amagi/bd-a1b2-add-a-greeting-file'
    await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })

    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(TASK.id, { type: 'task.reclaimed' })

    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls[0]?.cwd).toBe(wtPath)
    expect(harness.calls[0]?.prompt).toContain('resumed')
    expect(harness.calls[0]?.prompt).toContain('continue')
    expect(store.task(TASK.id)?.worktree).toBe(wtPath)
    expect(store.task(TASK.id)?.branch).toBe(branch)
    expect(existsSync(join(wtPath, 'hello.txt'))).toBe(true)
    expect(existsSync(join(wtRoot, 'demo-bd-a1b2-add-a-greeting-file'))).toBe(false)
  })

  test.each(['passed', 'interrupted'])(
    'a reclaimed task whose checks %s skips implementation',
    async (checks) => {
      const wtPath = join(wtRoot, 'resume-worktree')
      const branch = 'amagi/bd-a1b2-add-a-greeting-file'
      await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })
      writeFileSync(join(wtPath, 'hello.txt'), 'hi\n')

      store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
      store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
      store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
      store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
      const agent = { harness: 'fake', model: null, effort: null, cwd: wtPath, resumed: false }
      store.append(TASK.id, { type: 'agent.started', role: 'implement', ...agent })
      store.append(TASK.id, {
        type: 'agent.stream',
        role: 'implement',
        event: { kind: 'result', ok: true, summary: 'Added hello.txt.' },
      })
      store.append(TASK.id, {
        type: 'agent.exited',
        role: 'implement',
        exitCode: 0,
        sessionId: 's1',
      })
      store.append(TASK.id, { type: 'task.state', from: 'implementing', to: 'checks' })
      store.append(TASK.id, { type: 'checks.output', text: '$ make ci\n' })
      if (checks === 'passed') {
        store.append(TASK.id, { type: 'checks.finished', ok: true, results: [] })
        store.append(TASK.id, { type: 'task.state', from: 'checks', to: 'needs_human' })
      }
      store.append(TASK.id, { type: 'task.reclaimed' })

      const harness = new FakeHarness([])
      const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

      expect(result?.state).toBe('pr_open')
      expect(harness.calls).toHaveLength(0)
      const log = await execOk(exec, ['git', 'log', '-1', '--format=%B'], { cwd: wtPath })
      expect(log).toContain('Added hello.txt.')
    },
  )

  test.each(['failed checks', 'unfinished agent', 'failed agent'])(
    'a reclaimed task with %s does not reuse an older completed implementation',
    async (interruption) => {
      const wtPath = join(wtRoot, 'resume-worktree')
      const branch = 'amagi/bd-a1b2-add-a-greeting-file'
      await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })
      writeFileSync(join(wtPath, 'hello.txt'), 'before\n')

      store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
      store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
      const agent = { harness: 'fake', model: null, effort: null, cwd: wtPath, resumed: false }
      store.append(TASK.id, { type: 'agent.started', role: 'implement', ...agent })
      store.append(TASK.id, {
        type: 'agent.exited',
        role: 'implement',
        exitCode: 0,
        sessionId: 's1',
      })
      store.append(TASK.id, { type: 'checks.finished', ok: true, results: [] })
      if (interruption === 'failed checks') {
        store.append(TASK.id, { type: 'checks.finished', ok: false, results: [] })
      } else {
        store.append(TASK.id, { type: 'agent.started', role: 'implement', ...agent })
        if (interruption === 'failed agent') {
          store.append(TASK.id, {
            type: 'agent.exited',
            role: 'implement',
            exitCode: 1,
            sessionId: 's2',
          })
        }
      }
      store.append(TASK.id, { type: 'task.reclaimed' })

      const harness = new FakeHarness([writesAFile])
      const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

      expect(result?.state).toBe('pr_open')
      expect(readFileSync(join(wtPath, 'hello.txt'), 'utf8')).toBe('hi\n')
    },
  )

  test.each([
    ['was cut off mid-run', 's1'],
    ['exited cleanly before checks ran', 's1'],
    ['failed', null],
    ['was parked for a human', null],
  ] as const)('a reclaimed task whose implement session %s resumes %p', async (how, expected) => {
    const wtPath = join(wtRoot, 'resume-worktree')
    const branch = 'amagi/bd-a1b2-add-a-greeting-file'
    await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })

    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    const agent = { harness: 'fake', model: null, effort: null, cwd: wtPath, resumed: false }
    store.append(TASK.id, { type: 'agent.started', role: 'implement', ...agent, pid: 4242 })
    store.append(TASK.id, { type: 'agent.session', role: 'implement', sessionId: 's1' })
    if (how === 'exited cleanly before checks ran') {
      store.append(TASK.id, {
        type: 'agent.exited',
        role: 'implement',
        exitCode: 0,
        sessionId: 's1',
      })
    } else if (how === 'failed') {
      store.append(TASK.id, {
        type: 'agent.exited',
        role: 'implement',
        exitCode: 1,
        sessionId: 's1',
      })
    } else if (how === 'was parked for a human') {
      store.append(TASK.id, { type: 'task.state', from: 'implementing', to: 'needs_human' })
    }
    store.append(TASK.id, { type: 'task.reclaimed' })

    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.verifyCalls).toHaveLength(0)
    expect(harness.calls[0]?.resumeFrom).toBe(expected)
    expect(harness.calls[0]?.prompt).toContain('interrupted mid-run')
  })

  test('a reclaimed run whose session the harness lost starts a fresh one', async () => {
    const wtPath = join(wtRoot, 'resume-worktree')
    const branch = 'amagi/bd-a1b2-add-a-greeting-file'
    await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })

    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    const agent = { harness: 'fake', model: null, effort: null, cwd: wtPath, resumed: false }
    store.append(TASK.id, { type: 'agent.started', role: 'implement', ...agent, pid: 4242 })
    store.append(TASK.id, { type: 'agent.session', role: 'implement', sessionId: 's1' })
    store.append(TASK.id, { type: 'task.reclaimed' })

    const lost: Turn = {
      events: [{ kind: 'error', message: 'No conversation found with session ID: s1' }],
      outcome: {
        exitCode: 1,
        ok: false,
        sessionId: 's1',
        summary: null,
        stderr: 'No conversation found with session ID: s1',
      },
    }
    const harness = new FakeHarness([lost, writesAFile])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls.map((call) => call.resumeFrom)).toEqual(['s1', null])
    expect(harness.calls[1]?.prompt).toContain('interrupted mid-run')
  })

  test('a reclaimed lease stops the run without parking the task in needs_human', async () => {
    // An external reclaim has no local task.reclaimed event, so the runner
    // must queue the task after it stops, without escalating to needs_human.
    const tracker = new FakeTracker([TASK])
    tracker.leaseAlive = false
    const released: string[] = []
    tracker.release = async (id) => {
      released.push(id)
    }

    let resolveDone!: (o: AgentOutcome) => void
    const done = new Promise<AgentOutcome>((resolve) => {
      resolveDone = resolve
    })
    const queue = new AsyncQueue<AgentEvent>()
    const agent: AgentProcess = {
      pid: 9,
      events: () => queue,
      done,
      kill: async () => {},
      model: null,
      effort: null,
    }
    const harness: Harness = {
      kind: 'fake',
      start: () => {
        queue.push({ kind: 'text', text: 'working...' })
        setTimeout(() => {
          queue.close()
          resolveDone({
            exitCode: 0,
            ok: true,
            sessionId: 'sess-1',
            summary: 'done',
            usage: null,
            stderr: '',
          })
        }, 300)
        return agent
      },
      resume: () => agent,
      listModels: async () => [],
      listEfforts: async () => [],
    }

    const result = await makeRunner(tracker, harness, config(), new FakePr(), exec, 50).runOnce()

    expect(result?.state).toBe('queued')
    expect(store.task(TASK.id)?.state).toBe('queued')
    expect(store.task(TASK.id)?.lastError).toContain('claim lease was reclaimed')
    expect(types(TASK.id)).not.toContain('needs_human')
    // The claim was already reclaimed, so the runner must not release it again.
    expect(released).toEqual([])
    // Let the harness completion timer fire while this test's store is live.
    await new Promise((resolve) => setTimeout(resolve, 350))
  })

  test('a reclaimed lease does not reset a replacement runner claim', async () => {
    const task = { ...TASK, id: 'bd-replaced' }
    const tracker = new FakeTracker([task])
    tracker.leaseAlive = false
    let resolveDone!: (o: AgentOutcome) => void
    const done = new Promise<AgentOutcome>((resolve) => {
      resolveDone = resolve
    })
    const queue = new AsyncQueue<AgentEvent>()
    const agent: AgentProcess = {
      pid: 9,
      events: () => queue,
      done,
      kill: async () => {},
      model: null,
      effort: null,
    }
    const harness: Harness = {
      kind: 'fake',
      start: () => {
        queue.push({ kind: 'text', text: 'working...' })
        setTimeout(
          () =>
            store.append(task.id, {
              type: 'task.claimed',
              title: task.title,
              tracker: 'fake',
            }),
          100,
        )
        setTimeout(() => {
          queue.close()
          resolveDone({
            exitCode: 0,
            ok: true,
            sessionId: 'sess-1',
            summary: 'done',
            usage: null,
            stderr: '',
          })
        }, 300)
        return agent
      },
      resume: () => agent,
      listModels: async () => [],
      listEfforts: async () => [],
    }

    const result = await makeRunner(tracker, harness, config(), new FakePr(), exec, 50).runOnce()

    expect(result?.state).toBe('claimed')
    expect(store.task(task.id)?.state).toBe('claimed')
    expect(store.task(task.id)?.lastError).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 350))
  })

  test('a task deferred in retrying is picked up after its retry time, reusing the worktree', async () => {
    const wtPath = join(wtRoot, 'resume-worktree')
    const branch = 'amagi/bd-a1b2-add-a-greeting-file'
    await execOk(exec, ['git', 'worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repo })

    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, { type: 'worktree.created', path: wtPath, branch })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
    store.append(TASK.id, { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
    store.append(TASK.id, {
      type: 'retry.scheduled',
      attempt: 1,
      delayMs: 0,
      reason: 'transient harness failure',
      detail: 'hit the session limit',
    })
    store.append(TASK.id, { type: 'task.state', from: 'implementing', to: 'retrying' })

    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('pr_open')
    // Fresh harness turn in the recorded worktree; no second worktree is created.
    expect(harness.calls[0]?.cwd).toBe(wtPath)
    expect(harness.calls[0]?.resumeFrom).toBeNull()
    expect(harness.calls[0]?.prompt).toContain('resumed')
    expect(store.task(TASK.id)?.worktree).toBe(wtPath)
    expect(store.task(TASK.id)?.branch).toBe(branch)
    expect(
      store.events({ taskId: TASK.id }).filter((e) => e.type === 'worktree.created'),
    ).toHaveLength(2)
    const created = store
      .events({ taskId: TASK.id })
      .filter((e) => e.type === 'worktree.created')
      .map((e) => (e as Extract<StoredEvent, { type: 'worktree.created' }>).path)
    expect(new Set(created)).toEqual(new Set([wtPath]))
    expect(existsSync(join(wtRoot, 'demo-bd-a1b2-add-a-greeting-file'))).toBe(false)
  })

  test('a crashing agent still leaves an auditable trail', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'model unavailable' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(1)
    const errors = store.events({ taskId: TASK.id }).filter((e) => e.type === 'error')
    expect(errors.some((e) => e.type === 'error' && e.message.includes('model unavailable'))).toBe(
      true,
    )
  })

  test('a failed agent with no stderr or summary mines the last assistant text as the reason', async () => {
    const harness = new FakeHarness([
      {
        events: [
          { kind: 'text', text: 'I cannot finish: the registry is unreachable' },
          { kind: 'tool_result', name: 'Bash', ok: true, output: 'ok' },
        ],
        outcome: { ok: false, exitCode: 1, summary: null, stderr: '' },
      },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('needs_human')
    const reason = stateReason(TASK.id)
    expect(reason).toContain('registry is unreachable')
    expect(reason).not.toContain('exit 1')
  })

  test('a failed agent prefers the harness result message over stream noise', async () => {
    const harness = new FakeHarness([
      {
        events: [
          { kind: 'text', text: 'working on it' },
          { kind: 'tool_result', name: 'Bash', ok: false, output: 'disk full' },
          { kind: 'result', ok: false, summary: 'the test database needs manual migration' },
        ],
        outcome: { ok: false, exitCode: 1, summary: null, stderr: '' },
      },
    ])
    // "hit the turn limit" is a session-limit pattern, so without disabling
    // retries the run would back off instead of escalating to needs_human.
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { maxRetries: 0 } }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('the test database needs manual migration')
  })

  test('a failed agent falls back to the failing tool output when there is no result or text', async () => {
    const harness = new FakeHarness([
      {
        events: [
          { kind: 'tool_result', name: 'Bash', ok: false, output: 'command not found: lint' },
        ],
        outcome: { ok: false, exitCode: 1, summary: null, stderr: '' },
      },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('command not found: lint')
  })

  test('a failed agent with nothing mined names the phase and points at the log', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 7, summary: null, stderr: '' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('needs_human')
    const reason = stateReason(TASK.id)
    expect(reason).toContain('implement phase failed (exit 7)')
    expect(reason).toContain('task log')
  })

  test('a transient failure backs off and retries, then commits', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'rate limit exceeded' } },
      writesAFile,
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { retryBaseMs: 0, retryMaxMs: 0 } }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.resumeFrom).toBe('sess-1')
    const scheduled = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'retry.scheduled' }> => e.type === 'retry.scheduled',
      )
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]?.attempt).toBe(1)
    expect(scheduled[0]?.delayMs).toBe(0)
    expect(scheduled[0]?.detail).toBe('rate limit exceeded')
    expect(store.task(TASK.id)?.retryCount).toBe(1)
    expect(states(TASK.id)).toContain('retrying')
  })

  test('a Codex usage-limit stream error parks the task with a shared hold', async () => {
    const message = Array(4)
      .fill(
        'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 11:05 PM.',
      )
      .join('\n')
    const harness = new FakeHarness([
      {
        events: [{ kind: 'error', message }],
        outcome: {
          ok: false,
          exitCode: 1,
          stderr: '',
          summary: null,
          sessionId: 'sess-1',
        },
      },
    ])
    const runner = makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        harness: { implement: { kind: 'claude', model: 'sonnet' } },
        loop: { maxRetries: 0 },
      }),
    )
    const pending = runner.runOnce()

    await waitFor(() => store.task(TASK.id)?.state === 'retrying')
    expect(stateReason(TASK.id)).toContain('fake+sonnet usage limit hold until')
    expect(readUsageHold(usageHoldKey('fake', 'sonnet'))?.reason).toContain('usage limit')
    expect(store.events({ taskId: TASK.id }).some((e) => e.type === 'retry.scheduled')).toBe(true)
    expect(harness.calls).toHaveLength(1)
    runner.cancel()
    expect((await pending)?.state).toBe('cancelled')
  })

  test('a session-limit failure defers, retries in a fresh session, and keeps one worktree', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'hit the session limit', sessionId: 'sess-1' } },
      writesAFile,
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { retryBaseMs: 0, retryMaxMs: 0 } }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(2)
    // The spent session is not resumed; the retry starts a fresh harness turn.
    expect(harness.calls[1]?.resumeFrom).toBeNull()
    const scheduled = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'retry.scheduled' }> => e.type === 'retry.scheduled',
      )
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]?.detail).toBe('hit the session limit')
    expect(states(TASK.id)).toContain('retrying')
    // The retry keeps the original worktree; none is created a second time.
    const created = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'worktree.created' }> =>
          e.type === 'worktree.created',
      )
    expect(created).toHaveLength(1)
    expect(created[0]?.path ?? null).toEqual(store.task(TASK.id)?.worktree ?? null)
  })

  test('transient failures escalate only after the retry budget is spent', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'quota exceeded' } },
      { outcome: { ok: false, exitCode: 1, stderr: 'quota exceeded' } },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { maxRetries: 1, retryBaseMs: 0, retryMaxMs: 0 } }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(2)
    const scheduled = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'retry.scheduled' }> => e.type === 'retry.scheduled',
      )
    expect(scheduled).toHaveLength(1)
    expect(store.task(TASK.id)?.retryCount).toBe(1)
    expect(states(TASK.id)).toContain('retrying')
    expect(types(TASK.id)).not.toContain('commit.created')
  })

  test('an operator-actionable failure escalates without retrying', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'model not installed' } },
      writesAFile,
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(1)
    expect(
      store.events({ taskId: TASK.id }).filter((e) => e.type === 'retry.scheduled'),
    ).toHaveLength(0)
  })

  test('an unusable base branch escalates instead of throwing out of runOnce', async () => {
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      config({ repo: { baseBranch: 'no-such-branch', worktreeRoot: wtRoot } }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(store.task(TASK.id)?.lastError).toBeTruthy()
  })

  test('a task that exceeds maxRunMinutes escalates to needs_human with the figures', async () => {
    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.db
      .query('update tasks set created_at = ? where id = ?')
      .run(Date.now() - 61 * 60_000, TASK.id)

    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { maxRunMinutes: 60 } }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(0)
    const reason = stateReason(TASK.id)
    expect(reason).toContain('budget exhausted')
    expect(reason).toContain('max run time of 1h exceeded')
    expect(store.task(TASK.id)?.lastError).toContain('max run time of 1h exceeded')
  })

  test('a task that exceeds maxCostUsd escalates mid-run with the figures', async () => {
    const harness = new FakeHarness([
      {
        events: [
          { kind: 'usage', inputTokens: 100, outputTokens: 100, costUsd: 3 },
          { kind: 'usage', inputTokens: 100, outputTokens: 100, costUsd: 3 },
          { kind: 'text', text: 'wrote hello.txt' },
        ],
        effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'hi\n'),
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { maxCostUsd: 5 } }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(1)
    const reason = stateReason(TASK.id)
    expect(reason).toContain('budget exhausted')
    expect(reason).toContain('max cost of $5.00 exceeded after $6.00')
  })

  test('a cost budget is skipped when the harness reports no cost', async () => {
    const harness = new FakeHarness([
      {
        events: [
          { kind: 'usage', inputTokens: 100, outputTokens: 100 },
          { kind: 'text', text: 'wrote hello.txt' },
        ],
        effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'hi\n'),
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { maxCostUsd: 0.01 } }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(1)
  })

  test('parks on an unanswered question and resumes the session with the answer', async () => {
    const harness = new FakeHarness([
      parksOnQuestion,
      { effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'hi answer\n') },
    ])
    const pending = makeRunner(new FakeTracker([TASK]), harness).runOnce()

    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'question.parked'))
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: 'q1',
      answer: 'npm',
      via: 'web',
    })
    store.append(TASK.id, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })

    const result = await pending
    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.resumeFrom).toBe('sess-1')
    expect(harness.calls[1]?.prompt).toContain('which registry?')
    expect(harness.calls[1]?.prompt).toContain('npm')
    expect(types(TASK.id)).toContain('question.parked')
  })

  test('after a reset parks on the new question, not one the earlier attempt left', async () => {
    store.append(TASK.id, { type: 'task.claimed', title: TASK.title, tracker: 'fake' })
    store.append(TASK.id, {
      type: 'question.asked',
      questionId: 'q0',
      question: 'stale?',
      options: [],
      gateRef: null,
    })
    store.append(TASK.id, { type: 'question.timedout', questionId: 'q0' })
    store.append(TASK.id, { type: 'task.state', from: 'claimed', to: 'needs_human' })
    store.append(TASK.id, { type: 'task.reset', reason: 'operator reset' })
    const harness = new FakeHarness([
      parksOnQuestion,
      { effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'hi answer\n') },
    ])
    const pending = makeRunner(new FakeTracker([TASK]), harness).runOnce()

    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'question.parked'))
    const parked = store.events({ taskId: TASK.id }).find((e) => e.type === 'question.parked')
    expect(parked?.type === 'question.parked' && parked.questionId).toBe('q1')
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: 'q1',
      answer: 'npm',
      via: 'web',
    })
    store.append(TASK.id, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })

    const result = await pending
    expect(result?.state).toBe('pr_open')
    expect(harness.calls[1]?.prompt).toContain('which registry?')
  })

  test('escalates to needs_human when the answer never lands', async () => {
    const harness = new FakeHarness([parksOnQuestion])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { questionParkTimeoutSec: 1 } }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(store.task(TASK.id)?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(1)
    expect(types(TASK.id)).toContain('question.parked')
    const lastState = store
      .events({ taskId: TASK.id })
      .filter((e) => e.type === 'task.state')
      .at(-1)
    expect(lastState?.type === 'task.state' && lastState.to).toBe('needs_human')
  })

  test('runOnce with a task id drives that task instead of the next ready one', async () => {
    const tracker = new FakeTracker([{ ...TASK, id: 'bd-other' }, TASK])
    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(tracker, harness).runOnce(TASK.id)

    expect(result?.state).toBe('pr_open')
    expect(tracker.queue.some((t) => t.id === 'bd-other')).toBe(true)
    expect(harness.calls[0]?.cwd).toContain('bd-a1b2')
  })

  test('an interrupt kills the running agent and parks the task in cancelled', async () => {
    const { harness, isKilled } = hungHarness()

    const pending = makeRunner(new FakeTracker([TASK]), harness).runOnce()
    await waitFor(() =>
      store.events({ taskId: TASK.id, limit: 999 }).some((e) => e.type === 'agent.started'),
    )
    store.append(TASK.id, {
      type: 'task.state',
      from: 'implementing',
      to: 'cancelled',
      reason: 'operator interrupt',
    })

    const result = await pending
    expect(result?.state).toBe('cancelled')
    expect(isKilled()).toBe(true)
    expect(types(TASK.id)).not.toContain('commit.created')
    expect(types(TASK.id)).not.toContain('pr.created')
  })

  test('a failing stream append kills the agent before the task is parked', async () => {
    const { harness, isKilled } = hungHarness()
    const append = store.append.bind(store)
    store.append = (taskId, body) => {
      if (body.type === 'agent.stream') throw new Error('database is locked')
      return append(taskId, body)
    }

    await makeRunner(new FakeTracker([TASK]), harness).runOnce()

    expect(isKilled()).toBe(true)
    expect(store.task(TASK.id)?.state).toBe('needs_human')
  })

  test('continue resumes a cancelled task in its recorded worktree', async () => {
    await cancelMidRun()
    const worktree = store.task(TASK.id)?.worktree
    expect(worktree).not.toBeNull()
    expect(existsSync(worktree as string)).toBe(true)

    const resumed = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
    ).runOnce(TASK.id)
    expect(resumed?.state).toBe('pr_open')
    expect(store.task(TASK.id)?.worktree).toBe(worktree)
    // The resumed run re-records the reused worktree, like every other run.
    expect(types(TASK.id).filter((t) => t === 'worktree.created')).toHaveLength(2)
  })

  test('continue falls back to a fresh worktree when the recorded one is gone', async () => {
    await cancelMidRun()
    const worktree = store.task(TASK.id)?.worktree
    expect(worktree).not.toBeNull()
    rmSync(worktree as string, { recursive: true, force: true })

    const resumed = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
    ).runOnce(TASK.id)
    expect(resumed?.state).toBe('pr_open')
    expect(store.task(TASK.id)?.worktree).toBe(worktree)
    expect(existsSync(worktree as string)).toBe(true)
    expect(types(TASK.id).filter((t) => t === 'worktree.created')).toHaveLength(2)
  })
})

describe('Runner context budget', () => {
  const context = (tokens: number): AgentEvent => ({ kind: 'context', tokens })

  test('session-total usage never trips the guard, only per-request context does', async () => {
    const harness = new FakeHarness([
      {
        ...writesAFile,
        events: [
          context(90_000),
          { kind: 'usage', inputTokens: 1_700_000, outputTokens: 13_000, cachedTokens: 1_600_000 },
        ],
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { contextWarnTokens: 160_000, contextMaxTokens: 200_000 } }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.kills).toBe(0)
    expect(types(TASK.id)).not.toContain('context.warn')
    const peaks = store
      .events({ taskId: TASK.id })
      .filter((e): e is Extract<StoredEvent, { type: 'run.context' }> => e.type === 'run.context')
      .map((e) => e.contextTokens)
    expect(peaks).toEqual([90_000])
  })

  test('crossing the soft limit warns but the run completes', async () => {
    const harness = new FakeHarness([
      {
        ...writesAFile,
        events: [{ kind: 'text', text: 'wrote hello.txt' }, context(190_000)],
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { contextWarnTokens: 150_000, contextMaxTokens: 300_000 } }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    expect(harness.kills).toBe(0)
    const warns = store
      .events({ taskId: TASK.id })
      .filter((e): e is Extract<StoredEvent, { type: 'context.warn' }> => e.type === 'context.warn')
    expect(warns).toHaveLength(1)
    expect(warns[0]?.contextTokens).toBe(190_000)
    expect(warns[0]?.limit).toBe(150_000)
    expect(types(TASK.id)).not.toContain('context.exceeded')
  })

  test('the warning fires once on the peak, not on every context event', async () => {
    const harness = new FakeHarness([
      {
        ...writesAFile,
        events: [context(100_000), context(150_000), context(180_000)],
      },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { contextWarnTokens: 150_000, contextMaxTokens: 300_000 } }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    const warns = store
      .events({ taskId: TASK.id })
      .filter((e): e is Extract<StoredEvent, { type: 'context.warn' }> => e.type === 'context.warn')
    expect(warns).toHaveLength(1)
    const peaks = store
      .events({ taskId: TASK.id })
      .filter((e): e is Extract<StoredEvent, { type: 'run.context' }> => e.type === 'run.context')
      .map((e) => e.contextTokens)
    // Peak grows 100k -> 150k -> 180k; only new peaks are recorded.
    expect(peaks).toEqual([100_000, 150_000, 180_000])
  })

  test('crossing the hard limit kills the agent, restarts it fresh with a handoff, and continues', async () => {
    const harness = new FakeHarness([
      { ...writesAFile, events: [context(205_000)] },
      { effect: (cwd) => writeFileSync(join(cwd, 'second.txt'), 'hi\n') },
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { contextWarnTokens: 150_000, contextMaxTokens: 200_000 } }),
    ).runOnce()

    // The restarted session finishes the task; the worktree and claim are reused.
    expect(result?.state).toBe('pr_open')
    expect(harness.kills).toBe(1)
    expect(harness.calls).toHaveLength(2)
    // The restart runs a fresh session (no resume) with the handoff as context.
    expect(harness.calls[1]?.resumeFrom).toBeNull()
    expect(harness.calls[1]?.prompt).toContain('context budget')
    expect(harness.calls[1]?.prompt).toContain('Files changed in the worktree')
    expect(harness.calls[1]?.prompt).toContain('hello.txt')
    expect(harness.calls[1]?.cwd).toBe(harness.calls[0]?.cwd)
    // One worktree for the whole run; the killed session's file survives.
    expect(
      store.events({ taskId: TASK.id }).filter((e) => e.type === 'worktree.created'),
    ).toHaveLength(1)
    expect(existsSync(join(harness.calls[0]?.cwd ?? '', 'hello.txt'))).toBe(true)
    const restarted = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'run.restarted' }> => e.type === 'run.restarted',
      )
    expect(restarted).toHaveLength(1)
    expect(restarted[0]?.restart).toBe(1)
    expect(restarted[0]?.contextTokens).toBe(205_000)
    expect(restarted[0]?.summary).toContain('hello.txt')
    const exceeded = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'context.exceeded' }> =>
          e.type === 'context.exceeded',
      )
    expect(exceeded).toHaveLength(1)
    expect(exceeded[0]?.contextTokens).toBe(205_000)
    expect(exceeded[0]?.limit).toBe(200_000)
    expect(types(TASK.id)).toContain('context.warn')
    expect(types(TASK.id)).not.toContain('needs_human')
    // A guard kill is a deliberate stop, not an agent failure: no error event.
    const errors = store.events({ taskId: TASK.id }).filter((e) => e.type === 'error')
    expect(errors.some((e) => e.type === 'error' && e.message.includes('agent failed'))).toBe(false)
  })

  test('the restart budget is spent across phases and escalates to needs_human when exhausted', async () => {
    const crossing = { ...writesAFile, events: [context(205_000)] }
    const harness = new FakeHarness([crossing, crossing])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        loop: { contextWarnTokens: 150_000, contextMaxTokens: 200_000, contextMaxRestarts: 1 },
      }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(store.task(TASK.id)?.state).toBe('needs_human')
    expect(harness.kills).toBe(2)
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.resumeFrom).toBeNull()
    const restarted = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'run.restarted' }> => e.type === 'run.restarted',
      )
    expect(restarted).toHaveLength(1)
    const reason = stateReason(TASK.id)
    expect(reason).toContain('context budget exceeded after 1 restart')
    expect(reason).toContain('limit 200000')
  })

  test('contextMaxRestarts 0 keeps the historical hard-kill to needs_human', async () => {
    const harness = new FakeHarness([{ ...writesAFile, events: [context(205_000)] }])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        loop: { contextWarnTokens: 150_000, contextMaxTokens: 200_000, contextMaxRestarts: 0 },
      }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.kills).toBe(1)
    expect(harness.calls).toHaveLength(1)
    expect(types(TASK.id)).not.toContain('run.restarted')
  })

  test('per-harness overrides win over the loop defaults', async () => {
    const harness = new FakeHarness(
      [{ ...writesAFile, events: [context(180_000)] }],
      'viable',
      'codex',
    )
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        loop: {
          // Loop defaults are far above the emitted context, so only the
          // codex override can trip the guard here.
          contextWarnTokens: 1_000_000,
          contextMaxTokens: 1_000_000,
          contextMaxRestarts: 0,
          contextOverrides: { codex: { warnTokens: 150_000, maxTokens: 170_000 } },
        },
      }),
    ).runOnce()

    expect(result?.state).toBe('needs_human')
    expect(harness.kills).toBe(1)
    const exceeded = store
      .events({ taskId: TASK.id })
      .filter(
        (e): e is Extract<StoredEvent, { type: 'context.exceeded' }> =>
          e.type === 'context.exceeded',
      )
    expect(exceeded).toHaveLength(1)
    expect(exceeded[0]?.limit).toBe(170_000)
  })

  test('claiming a task records the effective run limits up front', async () => {
    const harness = new FakeHarness([writesAFile], 'viable', 'codex')
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({
        loop: {
          contextWarnTokens: 160_000,
          contextMaxTokens: 200_000,
          contextOverrides: { codex: { warnTokens: 120_000, maxTokens: 140_000 } },
          maxRunMinutes: 45,
          maxCostUsd: 3,
        },
      }),
    ).runOnce()

    expect(result?.state).toBe('pr_open')
    const limits = store
      .events({ taskId: TASK.id })
      .filter((e): e is Extract<StoredEvent, { type: 'run.limits' }> => e.type === 'run.limits')
    expect(limits).toHaveLength(1)
    // Per-harness overrides win over the loop defaults; budgets come from loop.
    expect(limits[0]).toMatchObject({
      contextWarnTokens: 120_000,
      contextMaxTokens: 140_000,
      maxRunMs: 45 * 60_000,
      maxCostUsd: 3,
    })
  })
})

describe('Runner.cancel', () => {
  test('kills the agent process, releases the lease, and parks the task in cancelled', async () => {
    const harness = new BlockingHarness()
    const tracker = new FakeTracker([TASK])
    const released: string[] = []
    tracker.release = async (id) => {
      released.push(id)
    }
    const runner = makeRunner(tracker, harness)
    const pending = runner.runOnce()

    await waitFor(() => harness.starts === 1)
    expect(store.task(TASK.id)?.state).toBe('implementing')
    runner.cancel()
    const result = await pending

    expect(harness.kills).toBe(1)
    expect(released).toEqual([TASK.id])
    expect(result?.state).toBe('cancelled')
    expect(store.task(TASK.id)?.state).toBe('cancelled')
    // the recorded worktree survives the stop for the reclaim path
    expect(store.task(TASK.id)?.worktree).not.toBeNull()
    expect(store.task(TASK.id)?.branch).not.toBeNull()
  })

  test('cancelling a parked question releases the lease and parks the task in cancelled', async () => {
    const tracker = new FakeTracker([TASK])
    const released: string[] = []
    tracker.release = async (id) => {
      released.push(id)
    }
    const runner = makeRunner(tracker, new FakeHarness([parksOnQuestion]))
    const pending = runner.runOnce()

    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'question.parked'))
    runner.cancel()
    const result = await pending

    expect(result?.state).toBe('cancelled')
    expect(released).toEqual([TASK.id])
    expect(store.task(TASK.id)?.worktree).not.toBeNull()
  })

  test('cancel interrupts a retry backoff and parks the task in cancelled', async () => {
    const tracker = new FakeTracker([TASK])
    const released: string[] = []
    tracker.release = async (id) => {
      released.push(id)
    }
    const runner = makeRunner(
      tracker,
      new FakeHarness([{ outcome: { ok: false, exitCode: 1, stderr: 'rate limit exceeded' } }]),
      config({ loop: { retryBaseMs: 60_000, retryMaxMs: 60_000 } }),
    )
    const pending = runner.runOnce()

    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'retry.scheduled'))
    runner.cancel()
    const result = await pending

    expect(result?.state).toBe('cancelled')
    expect(released).toEqual([TASK.id])
  })

  test('retryNow wakes a deferred retry so the next attempt runs immediately', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'rate limit exceeded' } },
      writesAFile,
    ])
    const runner = makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { retryBaseMs: 60_000, retryMaxMs: 60_000 } }),
    )
    const pending = runner.runOnce()

    // The task parks in retrying for a 60s backoff; retryNow skips the wait.
    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'retry.scheduled'))
    expect(store.task(TASK.id)?.state).toBe('retrying')
    const started = Date.now()
    runner.retryNow()
    const result = await pending

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(2)
    // The run completed well inside the 60s backoff, so it cannot have slept it out.
    expect(Date.now() - started).toBeLessThan(10_000)
  })
})

describe('Runner.drainGitBlocked', () => {
  const withStateHome = async (
    fn: (runner: Runner, dir: string) => Promise<void>,
  ): Promise<void> => {
    const savedState = process.env.XDG_STATE_HOME
    const stateHome = mkdtempSync(join(tmpdir(), 'amagi-run-state-'))
    process.env.XDG_STATE_HOME = stateHome
    try {
      const dir = runStateDir(TASK.id)
      await fn(makeRunner(new FakeTracker([TASK]), new FakeHarness([])), dir)
    } finally {
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      rmSync(stateHome, { recursive: true, force: true })
    }
  }

  test('turns rejected git calls into git.blocked events and clears the file', async () => {
    await withStateHome(async (runner, dir) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'rejected-git.jsonl'),
        [
          JSON.stringify({ at: '2026-01-01T00:00:00Z', cwd: '/tmp', argv: ['commit', '-m', 'x'] }),
          'not json at all',
          JSON.stringify({
            at: '2026-01-01T00:00:00Z',
            cwd: '/tmp',
            argv: ['push', 'origin', 'main'],
          }),
        ].join('\n'),
      )
      await runner.drainGitBlocked(TASK.id)
      const blocked = store
        .events({ taskId: TASK.id })
        .filter((e): e is Extract<StoredEvent, { type: 'git.blocked' }> => e.type === 'git.blocked')
      expect(blocked.map((e) => e.argv)).toEqual([
        ['commit', '-m', 'x'],
        ['push', 'origin', 'main'],
      ])
      expect(existsSync(join(dir, 'rejected-git.jsonl'))).toBe(false)
    })
  })

  test('a missing log is a no-op', async () => {
    await withStateHome(async (runner) => {
      await runner.drainGitBlocked(TASK.id)
      expect(store.events({ taskId: TASK.id }).some((e) => e.type === 'git.blocked')).toBe(false)
    })
  })
})

describe('Runner git bypass check', () => {
  const realGit = (cwd: string, args: string[]): string => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
    return r.stdout.toString().trim()
  }
  const bypassed = () =>
    store
      .events({ taskId: TASK.id, limit: 999 })
      .filter((e): e is Extract<StoredEvent, { type: 'git.bypassed' }> => e.type === 'git.bypassed')

  test('a stash made past the shim lands as git.bypassed and the run still opens a PR', async () => {
    const stashes: Turn = {
      effect: (cwd) => {
        writeFileSync(join(cwd, 'hello.txt'), 'hi\n')
        realGit(cwd, ['add', 'hello.txt'])
        realGit(cwd, ['stash'])
        realGit(cwd, ['stash', 'pop'])
      },
      events: [{ kind: 'text', text: 'stashed to compare against base' }],
    }
    const result = await makeRunner(new FakeTracker([TASK]), new FakeHarness([stashes])).runOnce()
    expect(result?.state).toBe('pr_open')
    const events = bypassed()
    expect(events).toHaveLength(1)
    expect(events[0]?.entries.some((line) => line.endsWith('reset: moving to HEAD'))).toBe(true)
  })

  test('a commit recorded as commit.created during the run is not a bypass', async () => {
    const requestsCommit: Turn = {
      effect: (cwd) => {
        writeFileSync(join(cwd, 'hello.txt'), 'hi\n')
        realGit(cwd, ['add', '-A'])
        realGit(cwd, ['commit', '-q', '-m', 'checkpoint'])
        store.append(TASK.id, {
          type: 'commit.created',
          sha: realGit(cwd, ['rev-parse', 'HEAD']),
          subject: `[${TASK.id}] ${TASK.title}`,
        })
      },
    }
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([requestsCommit]),
    ).runOnce()
    expect(result?.state).toBe('pr_open')
    expect(bypassed()).toEqual([])
  })
})
