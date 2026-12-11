import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { AsyncQueue } from './async-queue.ts'
import { ATTACHMENTS_DIR } from './attachments.ts'
import { Config } from './config.ts'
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
import type { PrInfo } from './pr-check.ts'
import { Runner } from './runner.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import {
  LocalTaskWorkspace,
  type NodeTaskWorkspace,
  type WorkspaceAgentRequest,
  type WorkspaceDelta,
} from './task-workspace.ts'
import { readUsageHold, usageHoldKey } from './usage-hold.ts'
import {
  TaskWorkflow,
  WORKFLOW_PLAN_QUESTION_PREFIX,
  WORKFLOW_ROLE_NODES,
  type WorkflowCustomStep,
} from './workflow.ts'
import { excludeFromGit } from './worktree.ts'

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
let baseCommit: string

const config = (rest: Record<string, unknown> = {}) =>
  Config.parse({
    repo: { baseBranch: 'main', worktreeRoot: wtRoot },
    profiles: [
      { profile_name: 'Default', harness: 'codex', model: 'chosen-model', effort: 'high' },
    ],
    profile_groups: [{ group_name: 'default', roles: { Implementer: 'Default' } }],
    ...rest,
  })

const workflow = TaskWorkflow.parse({
  plan: 'Plan the greeting.',
  planReview: 'Critique the proposed plan.',
  implement: 'Write the approved greeting.',
  review: 'Check the greeting against the scope.',
  maxReviewRounds: 2,
  pullRequest: 'Explain what the greeting adds.',
  profileGroup: 'default',
  roles: Object.fromEntries(WORKFLOW_ROLE_NODES.map((node) => [node, 'Implementer'])),
})

/**
 * A node workspace backed by a Git worktree of the test repo: agent requests
 * run `harness` in it (review requests run `reviewer` when given, and
 * `skipPlan` answers planning and, without a reviewer, review with a clean
 * verdict, both without a harness turn), the delta is its binary
 * diff against the base, and publication applies it to a fresh branch worktree.
 */
const gitNodeWorkspace = (
  harness: Harness,
  cfg = config(),
  {
    reviewer,
    skipPlan = false,
    terminalExec = exec,
  }: { reviewer?: Harness | undefined; skipPlan?: boolean; terminalExec?: Exec } = {},
) => {
  let path = ''
  const local = () => new LocalTaskWorkspace(path, { exec, repoRoot: repo, config: cfg })
  const start = (sessionId: string | null, request: WorkspaceAgentRequest) => {
    const { outputSchema, role: _role, phase: _phase, profile: _profile, ...rest } = request
    const schema = join(stateRoot, `schema-${crypto.randomUUID()}.json`)
    if (outputSchema !== undefined) writeFileSync(schema, JSON.stringify(outputSchema))
    const opts = {
      ...rest,
      cwd: path,
      ...(outputSchema === undefined ? {} : { outputSchema: schema }),
    }
    const agent =
      skipPlan && (request.phase === 'plan' || request.phase === 'plan review')
        ? new FakeHarness([{ outcome: { summary: 'Planned.' } }])
        : request.phase === 'review'
          ? (reviewer ??
            (skipPlan ? new FakeHarness([{ outcome: { summary: '{"findings":[]}' } }]) : harness))
          : harness
    return sessionId === null ? agent.start(opts) : agent.resume(sessionId, opts)
  }
  const workspace: NodeTaskWorkspace = {
    kind: 'node',
    id: 'git-node-workspace',
    async attach(entries) {
      await excludeFromGit(exec, path, ATTACHMENTS_DIR)
      for await (const entry of entries) {
        const target = join(path, ATTACHMENTS_DIR, entry.path)
        mkdirSync(entry.content === null ? target : dirname(target), { recursive: true })
        if (entry.content !== null) writeFileSync(target, entry.content)
      }
    },
    attachments: () => local().attachments(),
    status: () => local().status(),
    snapshot: () => local().snapshot(),
    reviewChanges: (previous) => local().reviewChanges(previous),
    reviewReplies: (round, schema) => local().reviewReplies(round, schema),
    check: (signal) => local().check(signal),
    async terminal(command, env, signal) {
      const result = await terminalExec(['sh', '-c', command], {
        cwd: path,
        env: env ?? {},
        signal,
      })
      return { exitCode: result.exitCode, output: result.stdout + result.stderr }
    },
    run: async (request) => start(null, request),
    resume: async (sessionId, request) => start(sessionId, request),
    async exportDelta() {
      await execOk(exec, ['git', 'add', '-A'], { cwd: path })
      const patch = await execOk(exec, ['git', 'diff', '--cached', '--binary', baseCommit], {
        cwd: path,
      })
      return { baseCommit, patch }
    },
    async release() {
      await exec(['git', 'worktree', 'remove', '--force', path], { cwd: repo })
    },
  }
  return {
    nodeId: 'test-node',
    baseCommit,
    backend: {
      async prepare({ taskId }: { taskId: string }) {
        path = join(wtRoot, `node-${taskId}-${crypto.randomUUID().slice(0, 8)}`)
        await execOk(exec, ['git', 'worktree', 'add', '--detach', path, baseCommit], { cwd: repo })
        return workspace
      },
    },
    async materializeForPublish(delta: WorkspaceDelta, { branch }: { branch: string }) {
      const publish = join(wtRoot, `publish-${crypto.randomUUID().slice(0, 8)}`)
      await execOk(exec, ['git', 'worktree', 'add', '-b', branch, publish, baseCommit], {
        cwd: repo,
      })
      await execOk(exec, ['git', 'apply', '--binary', '-'], { cwd: publish, stdin: delta.patch })
      return { path: publish, branch }
    },
  }
}

const makeRunner = (
  tracker: Tracker,
  harness: Harness,
  cfg = config(),
  forge = new FakePr(),
  runExec: Exec = exec,
  leaseHeartbeatMs?: number,
  reviewer?: Harness,
) =>
  new Runner({
    store,
    tracker,
    harness,
    config: cfg,
    repoRoot: repo,
    repoName: 'demo',
    forge,
    // Planning is answered and approved up front, and a clean review goes straight
    // to PR preparation, so harness turns start at the implementation.
    workflow: {
      ...workflow,
      graph: { ...workflow.graph, routes: { ...workflow.graph.routes, clean: 'pullRequest' } },
    },
    approvePlan: async () => true,
    nodeWorkspace: gitNodeWorkspace(harness, cfg, { reviewer, skipPlan: true }),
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
  baseCommit = (await execOk(exec, ['git', 'rev-parse', 'HEAD'], { cwd: repo })).trim()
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
      review: { ...review },
      loop,
    })

  const customStep = (
    title: string,
    next?: string,
    kind: 'agent' | 'terminal' | 'human' = 'agent',
  ): WorkflowCustomStep => ({
    id: crypto.randomUUID(),
    kind,
    ...(kind === 'agent' && { role: 'Implementer' }),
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
        review: { maxRounds: 1 },
      }),
      repoRoot: repo,
      repoName: 'demo',
      forge,
      workflow: selected,
      profileHarness: () => harness,
      nodeWorkspace: gitNodeWorkspace(harness, config(), { terminalExec: runExec }),
      exec: runExec,
    })
  const makeResumedRunner = (
    harness: Harness,
    forge: PrDriver,
    selected: TaskWorkflow,
    resumed: { handoff: string; restored: Set<string> },
    reviewer?: Harness,
  ) =>
    new Runner({
      store,
      tracker: new FakeTracker([TASK]),
      harness,
      config: config({
        harness: { implement: { kind: 'codex', model: 'chosen-model', effort: 'high' } },
        review: { maxRounds: 1 },
      }),
      repoRoot: repo,
      repoName: 'demo',
      forge,
      workflow: selected,
      approvePlan: async () => true,
      profileHarness: () => harness,
      nodeWorkspace: {
        ...gitNodeWorkspace(harness, config(), { reviewer }),
        resumed,
      },
      exec,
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
      const result = runner.runClaimed(task)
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

  test.each([
    { restored: true, label: 'resumes the interrupted session' },
    { restored: false, label: 'reruns with the handoff when the session cannot move' },
  ])('resumed standalone run skips finished steps and $label', async ({ restored }) => {
    const second = customStep('Second step')
    const first = customStep('First step', second.id)
    const selected = TaskWorkflow.parse({
      ...workflow,
      graph: {
        ...workflow.graph,
        customOnly: true,
        routes: { start: first.id },
        steps: [first, second],
      },
    })
    const seed = (event: Parameters<Store['append']>[1]) => store.append(TASK.id, event)
    seed({ type: 'task.created', title: TASK.title })
    const run = seed({
      type: 'workflow.started',
      name: 'custom',
      steps: [
        { id: first.id, title: first.title, kind: 'agent' },
        { id: second.id, title: second.title, kind: 'agent' },
      ],
    })
    const start = seed({
      type: 'workflow.step.started',
      runSeq: run.seq,
      nodeId: 'start',
      title: 'Start',
      kind: 'agent',
    })
    seed({ type: 'workflow.step.finished', stepSeq: start.seq, outcome: 'Ready' })
    const firstStart = seed({
      type: 'workflow.step.started',
      runSeq: run.seq,
      nodeId: first.id,
      title: first.title,
      kind: 'agent',
    })
    seed({
      type: 'workflow.step.finished',
      stepSeq: firstStart.seq,
      outcome: 'Completed',
      output: 'First step output.',
    })
    seed({
      type: 'workflow.step.started',
      runSeq: run.seq,
      nodeId: second.id,
      title: second.title,
      kind: 'agent',
    })
    seed({
      type: 'agent.started',
      role: 'verify',
      harness: 'codex',
      model: null,
      effort: null,
      cwd: '/tmp/wt',
      resumed: false,
    })
    seed({ type: 'agent.session', role: 'verify', sessionId: 'sess-old' })
    seed({ type: 'workflow.finished', runSeq: run.seq, status: 'interrupted' })

    const harness = new FakeHarness([{}])
    const runner = makeResumedRunner(harness, new FakePr(), selected, {
      handoff: 'Second step was halfway through writing the file.',
      restored: restored ? new Set(['sess-old']) : new Set(),
    })
    const result = await runner.runWorkflowTask({
      id: TASK.id,
      title: TASK.title,
      inputs: {},
      steps: [
        { id: first.id, title: first.title, kind: 'agent' },
        { id: second.id, title: second.title, kind: 'agent' },
      ],
    })

    expect(result?.state).toBe('done')
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.resumeFrom).toBe(restored ? 'sess-old' : null)
    expect(harness.calls[0]?.prompt).toContain('First step output.')
    expect(harness.calls[0]?.prompt).toContain(second.prompt)
    if (!restored) expect(harness.calls[0]?.prompt).toContain('halfway through writing the file')
  })

  test('resumed coding run replays the approved plan and resumes the interrupted implementation', async () => {
    const selected = {
      ...workflow,
      graph: { ...workflow.graph, routes: { ...workflow.graph.routes, clean: 'pullRequest' } },
    }
    const seed = (event: Parameters<Store['append']>[1]) => store.append(TASK.id, event)
    seed({
      type: 'task.claimed',
      title: TASK.title,
      tracker: 'fake',
      description: TASK.description,
      priority: TASK.priority,
      taskType: TASK.type,
      url: TASK.url,
    })
    const run = seed({ type: 'workflow.started', name: null })
    const step = (nodeId: string, outcome?: string, output?: string) => {
      const started = seed({
        type: 'workflow.step.started',
        runSeq: run.seq,
        nodeId,
        title: nodeId,
        kind: 'agent',
      })
      if (outcome !== undefined)
        seed({
          type: 'workflow.step.finished',
          stepSeq: started.seq,
          outcome,
          ...(output === undefined ? {} : { output }),
        })
      return started
    }
    step('start', 'Ready')
    step('plan', 'Completed', 'Plan text.')
    step('planReview', 'Completed', 'Review text.')
    step('approval', 'Approved', 'Proposed plan:\nPlan text.\n\nPlan review:\nReview text.')
    step('implement')
    seed({
      type: 'agent.started',
      role: 'implement',
      harness: 'codex',
      model: null,
      effort: null,
      cwd: '/tmp/wt',
      resumed: false,
    })
    seed({ type: 'agent.session', role: 'implement', sessionId: 'sess-old' })
    seed({ type: 'workflow.finished', runSeq: run.seq, status: 'interrupted' })

    const harness = new FakeHarness([writesAFile, { outcome: { summary: 'PR notes.' } }])
    const reviewer = new FakeHarness([{ outcome: { summary: '{"findings":[]}' } }])
    const forge = new FakePr()
    const runner = makeResumedRunner(
      harness,
      forge,
      TaskWorkflow.parse(selected),
      { handoff: '', restored: new Set(['sess-old']) },
      reviewer,
    )
    const result = await runner.runClaimed(TASK)

    expect(result?.state).toBe('pr_open')
    expect(harness.calls[0]?.resumeFrom).toBe('sess-old')
    expect(harness.calls[0]?.prompt).toContain('Plan text.')
    expect(
      store.events({ taskId: TASK.id, limit: 999 }).filter((e) => e.type === 'question.asked'),
    ).toHaveLength(0)
    expect(forge.calls).toHaveLength(1)
  })

  test('waits for approval before running the selected workflow through PR creation', async () => {
    const verify = {
      ...customStep('Verify greeting', 'checks', 'terminal'),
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
        { outcome: { summary: 'Try opening hello.txt to see the greeting.' } },
      ],
      'viable',
      'codex',
    )
    harness.replacesSystemPromptOnResume = true
    const forge = new FakePr()
    const runExec: Exec = (cmd, opts) =>
      cmd.at(-1) === verify.command ? exec(['sh', '-c', verify.command], opts) : exec(cmd, opts)
    const pending = makeWorkflowRunner(harness, forge, selected, runExec).runClaimed(TASK)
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
      Array.from({ length: 7 }, () => ['chosen-model', 'high']),
    )
    expect(launches.map(({ permissions }) => permissions)).toEqual([
      'read-only',
      'read-only',
      'workspace-write',
      'read-only',
      'workspace-write',
      'read-only',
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
      workflow.pullRequest,
    ])
    expect(harness.calls[2]?.resumeFrom).toBeNull()
    expect(harness.calls[4]?.resumeFrom).toBe('sess-1')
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
      { outcome: { summary: 'PR notes.' } },
    ])
    const pending = makeWorkflowRunner(harness, forge, saved).runClaimed(TASK)
    await approveWorkflow()
    expect((await pending)?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(5)
    expect(harness.calls[3]?.prompt).toContain(workflow.review)
    expect(harness.calls[4]?.prompt).toContain(workflow.pullRequest)
    expect(types(TASK.id)).toContain('checks.finished')
    expect(forge.calls[0]?.body).toContain('PR notes.')
  })

  test.each([0, 7])('follows independent terminal outcomes for exit code %i', async (exitCode) => {
    const fallback = customStep('Inspect failed report', 'checks')
    const terminal = {
      ...customStep('Build report', 'checks', 'terminal'),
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
    const pending = makeWorkflowRunner(harness, forge, selected, runExec).runClaimed(TASK)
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
      ...customStep('Run verification', 'checks', 'terminal'),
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
    const pending = runner.runClaimed(TASK)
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
      ...customStep('Verify greeting', 'checks', 'terminal'),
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
      { outcome: { summary: 'PR preparation report.' } },
      { outcome: { summary: 'First draft note.' } },
      { outcome: { summary: 'Second draft note.' } },
    ])
    const forge = new FakePr()
    const checkExec: Exec = (cmd, opts) =>
      cmd.at(-1) === check.command ? exec(['sh', '-c', check.command], opts) : exec(cmd, opts)
    const runner = makeWorkflowRunner(harness, forge, selected, checkExec)
    const pending = runner.runClaimed(TASK)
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
    }
    expect(harness.calls[4]?.prompt).toContain('Specify the final wording.')
    expect(harness.calls[7]?.prompt).toContain('+finished')
    expect(harness.calls[8]?.prompt).toContain(workflow.pullRequest)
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
    const pending = makeWorkflowRunner(harness, forge, selected).runClaimed(TASK)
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
      ...customStep('Print hello world', undefined, 'terminal'),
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

    const result = await makeWorkflowRunner(harness, forge, selected).runClaimed(TASK)
    expect(result?.state).toBe('no_pr')
    const events = store.events({ taskId: TASK.id })
    expect(events.findLast((event) => event.type === 'checks.output')).toMatchObject({
      text: 'hello world\n',
    })
    expect(stateReason(TASK.id)).toBe('Workflow completed')
    expect(harness.calls).toHaveLength(0)
    expect(forge.calls).toHaveLength(0)
  })

  test('gives implementation the post-approval answer without changing the approved plan', async () => {
    const human = customStep('Choose greeting', 'implement', 'human')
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
    const pending = makeWorkflowRunner(harness, new FakePr(), selected).runClaimed(TASK)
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
      ...customStep('Build report', 'publish', 'terminal'),
      command: 'print-report',
    }
    const human = customStep('Operator note', terminal.id, 'human')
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
    const pending = makeWorkflowRunner(harness, forge, selected, terminalExec).runClaimed(TASK)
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
      ...customStep('Failing command', 'publish', 'terminal'),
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
    const pending = makeWorkflowRunner(harness, forge, selected, terminalExec).runClaimed(TASK)
    await approveWorkflow()
    expect((await pending)?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('Failing command failed: command exited 1')
    expect(stateReason(TASK.id)).toContain('command failed')
    expect(forge.calls).toHaveLength(0)
  })

  test('stops after a failed custom implemented step', async () => {
    const unreached = customStep('Unreached step', 'checks')
    const failing = customStep('Failing step', unreached.id)
    const selected = {
      ...workflow,
      graph: {
        ...workflow.graph,
        routes: {
          ...workflow.graph.routes,
          clean: 'pullRequest' as const,
          implemented: failing.id,
        },
        steps: [failing, unreached],
      },
    }
    const harness = new FakeHarness([
      {},
      {},
      writesAFile,
      { outcome: { ok: false, exitCode: 1, stderr: 'custom failure' } },
    ])
    const forge = new FakePr()
    const pending = makeWorkflowRunner(harness, forge, selected).runClaimed(TASK)
    await approveWorkflow()
    expect((await pending)?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('Failing step failed: custom failure')
    expect(harness.calls).toHaveLength(4)
    expect(forge.calls).toHaveLength(0)
    expect(types(TASK.id)).not.toContain('checks.finished')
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
      { outcome: { summary: 'PR summary.' } },
    ])
    const forge = new FakePr()
    const runner = makeWorkflowRunner(harness, forge, selected)
    const pending = runner.runClaimed(TASK)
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
      expect(harness.calls).toHaveLength(pausedAt + 3)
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
    const pending = makeWorkflowRunner(harness, forge).runClaimed(TASK)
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
    expect(forge.calls).toHaveLength(0)
    expect(result?.state).toBe('needs_human')
  })

  test('runs each phase on the profile its role maps to', async () => {
    const said = [{ kind: 'text' as const, text: 'ok' }]
    const harness = new FakeHarness([
      { outcome: { summary: 'The plan' }, events: said },
      { events: said },
      writesAFile,
    ])
    const models: (string | undefined)[] = []
    const profiled: Harness = {
      kind: harness.kind,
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
    }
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
      nodeWorkspace: gitNodeWorkspace(profiled),
      forge: new FakePr(),
      workflow: {
        ...workflow,
        profileGroup: 'mixed',
        roles: { ...workflow.roles, plan: 'Planner' },
      },
    })
    const pending = runner.runClaimed(TASK)
    await approveWorkflow()
    await pending

    expect(models.slice(0, 2)).toEqual(['think-model', 'build-model'])
    const profiles = store
      .events({ taskId: TASK.id, limit: 999 })
      .flatMap((event) => (event.type === 'agent.started' ? [event.profile] : []))
    expect(profiles.slice(0, 3)).toEqual(['Thinker', 'Builder', 'Builder'])
  })

  test('stops a run whose group does not map a role, without a fallback profile', async () => {
    const harness = new FakeHarness([])
    const result = await makeWorkflowRunner(harness, new FakePr(), {
      ...workflow,
      roles: { ...workflow.roles, plan: 'Planner' },
    }).runClaimed(TASK)

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('profile group default has no profile for role Planner')
    expect(harness.calls).toHaveLength(0)
  })

  test('fails a profile group run whose group is missing', async () => {
    const harness = new FakeHarness([])
    const result = await makeWorkflowRunner(harness, new FakePr(), {
      ...workflow,
      profileGroup: 'gone',
    }).runClaimed(TASK)

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('unknown profile group gone')
    expect(harness.calls).toHaveLength(0)
  })

  test('does not ask for approval when planning returns no summary', async () => {
    const forge = new FakePr()
    const harness = new FakeHarness([{ outcome: { summary: ' ' } }])
    const result = await makeWorkflowRunner(harness, forge).runClaimed(TASK)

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
      nodeWorkspace: gitNodeWorkspace(harness),
      forge: new FakePr(),
      workflow,
      profileHarness: () => harness,
      approvePlan: (_proposal, signal) => {
        approvalSignal = signal
        const { promise, resolve } = Promise.withResolvers<boolean>()
        signal.addEventListener('abort', () => resolve(false), { once: true })
        return promise
      },
    })
    const pending = runner.runClaimed(TASK)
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

    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    const forge = new FakePr()
    const runner = makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile, fix]),
      reviewConfig(),
      forge,
      exec,
      undefined,
      new ReviewHarness([JSON.stringify([finding]), '[]']),
    )
    expect((await runner.runClaimed(TASK))?.state).toBe('pr_open')

    expect(fixes).toHaveLength(1)
    const [{ worktree, replyPath }] = fixes as [(typeof fixes)[number]]
    expect(replyPath).toBe(join(worktree, '.amagi-tmp', basename(replyPath)))
    const committed = await execOk(exec, ['git', 'ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: forge.calls[0]?.cwd ?? '',
    })
    expect(committed).toContain('hello.txt')
    expect(committed).not.toContain('.amagi-tmp')
    const excludes = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n')
    expect(excludes.filter((line) => line === '/.amagi-tmp/')).toHaveLength(1)
  })

  test('attachments declared on the issue reach the agent read-only and stay out of the commit', async () => {
    mkdirSync(join(repo, 'docs'))
    writeFileSync(join(repo, 'docs', 'mock.html'), '<p>v14</p>\n')
    const seen: string[] = []
    const harness = new FakeHarness([
      {
        effect: (cwd) => {
          seen.push(readFileSync(join(cwd, '.amagi-attachments', 'mock.html'), 'utf8'))
          writeFileSync(join(cwd, 'hello.txt'), 'hi\n')
        },
      },
    ])
    const forge = new FakePr()
    const result = await makeRunner(
      new FakeTracker([{ ...TASK, attachments: ['docs/mock.html'] }]),
      harness,
      config(),
      forge,
    ).runClaimed({ ...TASK, attachments: ['docs/mock.html'] })

    expect(result?.state).toBe('pr_open')
    expect(seen).toEqual(['<p>v14</p>\n'])
    const committed = await execOk(exec, ['git', 'ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: forge.calls[0]?.cwd ?? '',
    })
    expect(committed).toContain('hello.txt')
    expect(committed).not.toContain('.amagi-attachments')
  })

  test('a declared attachment missing from the main checkout fails the run before any agent starts', async () => {
    const harness = new FakeHarness([writesAFile])
    const result = await makeRunner(
      new FakeTracker([{ ...TASK, attachments: ['docs/missing.html'] }]),
      harness,
    ).runClaimed({ ...TASK, attachments: ['docs/missing.html'] })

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
    ).runClaimed(TASK)

    expect(result?.state).toBe('pr_open')
    expect(fixer.calls).toHaveLength(4)
    expect(fixer.calls[2]?.resumeFrom).toBe('sess-1')
    expect(types(TASK.id)).toContain('review.fixed')
    expect(states(TASK.id)).toContain('retrying')
    expect(states(TASK.id)).toContain('fixing')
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
    ).runClaimed(TASK)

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
        review: { maxRounds: 3 },
      }),
      forge,
      exec,
      undefined,
      reviewer,
    ).runClaimed(task)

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
    expect(implementer.calls).toHaveLength(3)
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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toStartWith('review ended unresolved (rounds): F-1')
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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

    expect(result?.state).toBe('needs_human')
    expect(
      store.events({ taskId: TASK.id }).find((event) => event.type === 'review.stopped'),
    ).toMatchObject({ reason: 'cost' })
    expect(forge.calls).toHaveLength(0)
  })

  test('drives claim to a pull request and records the whole story', async () => {
    const result = await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
    ).runClaimed(TASK)
    expect(result?.state).toBe('pr_open')
    const story: StoredEvent['type'][] = [
      'task.claimed',
      'workflow.started',
      'checks.finished',
      'review.finished',
      'commit.created',
      'pr.created',
      'workflow.finished',
    ]
    expect(types(TASK.id).filter((type) => story.includes(type))).toEqual(story)
  })

  test('the agent.started event carries the harness-reported model and effort', async () => {
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([{ ...writesAFile, model: 'claude-sonnet-5', effort: 'high' }]),
    ).runClaimed(TASK)

    const started = store
      .events({ taskId: TASK.id, limit: 999 })
      .find(
        (e): e is Extract<StoredEvent, { type: 'agent.started' }> =>
          e.type === 'agent.started' && e.role === 'implement',
      )
    expect(started?.model).toBe('claude-sonnet-5')
    expect(started?.effort).toBe('high')
  })

  test('opens the pull request with the task title and base branch', async () => {
    const pr = new FakePr()
    await makeRunner(
      new FakeTracker([TASK]),
      new FakeHarness([writesAFile]),
      config(),
      pr,
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

    expect(pr.calls[0]?.body).toContain(
      '<sub>Generated by amagi · claude · claude-sonnet-5 · effort high</sub>',
    )
  })

  test('builds the PR body from a re-fetched task description', async () => {
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = { ...TASK, description: 'Write hello.txt\n\n### How to use\n\nRun `hello`' }
    const pr = new FakePr()
    await makeRunner(tracker, new FakeHarness([writesAFile]), config(), pr).runClaimed(TASK)

    expect(pr.calls[0]?.body).toContain('### 🚀 How to use')
    expect(pr.calls[0]?.body).toContain('Run `hello`')
  })

  test('renders the agent-authored conclusion after the changed-files list', async () => {
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = {
      ...TASK,
      description: 'Write hello.txt\n\n### Conclusion\n\nAdded hello.txt with a greeting.',
    }
    const pr = new FakePr()
    await makeRunner(tracker, new FakeHarness([writesAFile]), config(), pr).runClaimed(TASK)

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
    ).runClaimed({ ...TASK, description: '' })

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
    ).runClaimed(TASK)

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
    ).runClaimed({ ...TASK, description: '' })

    expect(pr.calls[0]?.body).toContain('### 📝 Summary')
    expect(pr.calls[0]?.body).toContain('Dedup by exact comment id, not by watermark')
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
    ).runClaimed(TASK)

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

  test('the implement prompt embeds the re-fetched notes and comments', async () => {
    const tracker = new FakeTracker([TASK])
    tracker.freshTask = {
      ...TASK,
      notes: 'root cause: biome EPIPE panic when piped through head/tail',
      comments: ['land the prompt rule'],
    }
    const harness = new FakeHarness([writesAFile])
    await makeRunner(tracker, harness).runClaimed(TASK)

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
    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)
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

  test('a reclaimed lease does not reset a replacement runner claim', async () => {
    const task = { ...TASK, id: 'bd-replaced' }
    const tracker = new FakeTracker([task])
    tracker.heartbeat = async () => {
      store.append(task.id, { type: 'task.claimed', title: task.title, tracker: 'fake' })
      return false
    }

    const result = await makeRunner(
      tracker,
      new FakeHarness([writesAFile]),
      config(),
      new FakePr(),
      exec,
      50,
    ).runClaimed(task)

    expect(result?.state).toBe('claimed')
    expect(store.task(task.id)?.lastError).toBeNull()
  })

  test('a crashing agent still leaves an auditable trail', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'model unavailable' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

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
    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

    expect(result?.state).toBe('needs_human')
    expect(stateReason(TASK.id)).toContain('command not found: lint')
  })

  test('a failed agent with nothing mined names the phase and points at the log', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 7, summary: null, stderr: '' } },
    ])
    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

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
    ).runClaimed(TASK)

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(3)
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
    const pending = runner.runClaimed(TASK)

    await waitFor(() => store.task(TASK.id)?.state === 'retrying')
    expect(stateReason(TASK.id)).toContain('claude+chosen-model usage limit hold until')
    expect(readUsageHold(usageHoldKey('claude', 'chosen-model'))?.reason).toContain('usage limit')
    expect(store.events({ taskId: TASK.id }).some((e) => e.type === 'retry.scheduled')).toBe(true)
    expect(harness.calls).toHaveLength(1)
    runner.cancel()
    expect((await pending)?.state).toBe('cancelled')
  })

  test('a session-limit failure defers and retries in a fresh session', async () => {
    const harness = new FakeHarness([
      { outcome: { ok: false, exitCode: 1, stderr: 'hit the session limit', sessionId: 'sess-1' } },
      writesAFile,
    ])
    const result = await makeRunner(
      new FakeTracker([TASK]),
      harness,
      config({ loop: { retryBaseMs: 0, retryMaxMs: 0 } }),
    ).runClaimed(TASK)

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(3)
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
    ).runClaimed(TASK)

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
    const result = await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

    expect(result?.state).toBe('needs_human')
    expect(harness.calls).toHaveLength(1)
    expect(
      store.events({ taskId: TASK.id }).filter((e) => e.type === 'retry.scheduled'),
    ).toHaveLength(0)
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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(2)
  })

  test('parks on an unanswered question and resumes the session with the answer', async () => {
    const harness = new FakeHarness([
      parksOnQuestion,
      { effect: (cwd) => writeFileSync(join(cwd, 'hello.txt'), 'hi answer\n') },
    ])
    const pending = makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

    await waitFor(() =>
      store
        .events({ taskId: TASK.id })
        .some((e) => e.type === 'question.parked' && e.questionId === 'q1'),
    )
    store.append(TASK.id, {
      type: 'question.answered',
      questionId: 'q1',
      answer: 'npm',
      via: 'web',
    })
    store.append(TASK.id, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })

    const result = await pending
    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(3)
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
    const pending = makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

    await waitFor(() =>
      store
        .events({ taskId: TASK.id })
        .some((e) => e.type === 'question.parked' && e.questionId === 'q1'),
    )
    const parked = store.events({ taskId: TASK.id }).filter((e) => e.type === 'question.parked')
    expect(parked.some((e) => e.type === 'question.parked' && e.questionId === 'q0')).toBe(false)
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
    ).runClaimed(TASK)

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

  test('an interrupt kills the running agent and parks the task in cancelled', async () => {
    const { harness, isKilled } = hungHarness()

    const pending = makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)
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

    await makeRunner(new FakeTracker([TASK]), harness).runClaimed(TASK)

    expect(isKilled()).toBe(true)
    expect(store.task(TASK.id)?.state).toBe('needs_human')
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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

    // The restarted session finishes the task; the worktree and claim are reused.
    expect(result?.state).toBe('pr_open')
    expect(harness.kills).toBe(1)
    expect(harness.calls).toHaveLength(3)
    // The restart runs a fresh session (no resume) with the handoff as context.
    expect(harness.calls[1]?.resumeFrom).toBeNull()
    expect(harness.calls[1]?.prompt).toContain('context budget')
    expect(harness.calls[1]?.prompt).toContain('Files changed in the worktree')
    expect(harness.calls[1]?.prompt).toContain('hello.txt')
    expect(harness.calls[1]?.cwd).toBe(harness.calls[0]?.cwd)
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
    ).runClaimed(TASK)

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
    ).runClaimed(TASK)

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
        harness: { implement: { kind: 'codex' } },
        loop: {
          // Loop defaults are far above the emitted context, so only the
          // codex override can trip the guard here.
          contextWarnTokens: 1_000_000,
          contextMaxTokens: 1_000_000,
          contextMaxRestarts: 0,
          contextOverrides: { codex: { warnTokens: 150_000, maxTokens: 170_000 } },
        },
      }),
    ).runClaimed(TASK)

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
        harness: { implement: { kind: 'codex' } },
        loop: {
          contextWarnTokens: 160_000,
          contextMaxTokens: 200_000,
          contextOverrides: { codex: { warnTokens: 120_000, maxTokens: 140_000 } },
          maxRunMinutes: 45,
          maxCostUsd: 3,
        },
      }),
    ).runClaimed(TASK)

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
    const pending = runner.runClaimed(TASK)

    await waitFor(() => harness.starts === 1)
    expect(store.task(TASK.id)?.state).toBe('implementing')
    runner.cancel()
    const result = await pending

    expect(harness.kills).toBe(1)
    expect(released).toEqual([TASK.id])
    expect(result?.state).toBe('cancelled')
    expect(store.task(TASK.id)?.state).toBe('cancelled')
  })

  test('cancelling a parked question releases the lease and parks the task in cancelled', async () => {
    const tracker = new FakeTracker([TASK])
    const released: string[] = []
    tracker.release = async (id) => {
      released.push(id)
    }
    const runner = makeRunner(tracker, new FakeHarness([parksOnQuestion]))
    const pending = runner.runClaimed(TASK)

    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'question.parked'))
    runner.cancel()
    const result = await pending

    expect(result?.state).toBe('cancelled')
    expect(released).toEqual([TASK.id])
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
    const pending = runner.runClaimed(TASK)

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
    const pending = runner.runClaimed(TASK)

    // The task parks in retrying for a 60s backoff; retryNow skips the wait.
    await waitFor(() => store.events({ taskId: TASK.id }).some((e) => e.type === 'retry.scheduled'))
    expect(store.task(TASK.id)?.state).toBe('retrying')
    const started = Date.now()
    runner.retryNow()
    const result = await pending

    expect(result?.state).toBe('pr_open')
    expect(harness.calls).toHaveLength(3)
    // The run completed well inside the 60s backoff, so it cannot have slept it out.
    expect(Date.now() - started).toBeLessThan(10_000)
  })
})
