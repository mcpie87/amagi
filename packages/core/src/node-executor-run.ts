import { existsSync, readFileSync, statSync } from 'node:fs'
import { AsyncQueue } from './async-queue.ts'
import type { Config } from './config.ts'
import { makePrDriver } from './drivers/pr.ts'
import type { AgentOutcome, AgentProcess, Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { AgentEvent, type CheckResult, type EventBody } from './events.ts'
import { execOk } from './exec.ts'
import { makeHarness } from './factory.ts'
import type { NodeCheckout } from './node-checkout-workspace.ts'
import type { NodeConfig, NodeProfile } from './node-config.ts'
import {
  MAX_EVENT_BYTES,
  MAX_REPORT_TEXT,
  type NodeHarnessKind,
  type NodeSandbox,
  type Runtime,
  SNAPSHOT_INTERVAL_MS,
} from './node-executor-host.ts'
import {
  isNodeJson,
  jsonBytes,
  type NodeInteraction,
  type NodeTrackerCall,
  nodeIssueActionResult,
  SNAPSHOT_BUNDLE,
  UPLOAD_CHUNK_BYTES,
  type WorkspaceCommand,
} from './node-protocol.ts'
import { materializeNodeDelta } from './node-publish.ts'
import type { NodeLease } from './node-registry.ts'
import type { NodeTaskHost } from './node-service.ts'
import { askQuestion, NODE_QUESTION_PREFIX } from './questions.ts'
import { Runner, type WorkflowTask } from './runner.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import {
  MAX_WORKSPACE_DELTA_BYTES,
  type NodeTaskWorkspace,
  TASK_SCRATCH_DIR,
  type TaskWorkspaceBackend,
  type WorkspaceAgentRequest,
  type WorkspaceAttachment,
  type WorkspaceDelta,
} from './task-workspace.ts'
import type { TaskWorkflow } from './workflow.ts'
import type { SetupReport } from './worktree.ts'

export type Active = {
  id: string
  kind: WorkspaceCommand['kind']
  abort: AbortController
  task: Promise<unknown>
  process?: AgentProcess
  killing?: Promise<void>
  interaction?: {
    request: NodeInteraction
    accept: (text: string) => void
    refuse: (error: unknown) => void
    signal: AbortSignal
  }
}

export type Attempt = {
  lease: NodeLease
  checkout: NodeCheckout
  profile: NodeProfile
  sessions: Map<string, Pick<WorkspaceAgentRequest, 'role' | 'permissions' | 'profile'>>
  /** Sessions restored from the lost attempt's snapshot, resumable once by a profile of their harness. */
  restored: Map<string, NodeHarnessKind>
  /** The latest agent, whose session a snapshot carries. */
  agent?: { kind: NodeHarnessKind; proc: AgentProcess }
  /** Size of each session file as last uploaded, so an unchanged transcript is not sent again. */
  uploaded: Map<string, number>
  replyRounds: Set<number>
  sandbox?: NodeSandbox
  active?: Active
  stopping?: Promise<void>
}

export type Emit = (event: AgentEvent | SetupReport | NodeInteraction) => Promise<void>

export type RunCommand = (
  lease: NodeLease,
  id: string,
  command: WorkspaceCommand,
  emit: Emit,
  signal: AbortSignal,
) => Promise<unknown>

/**
 * The tracker a node-side run sees: the controller claimed the task and owns the tracker, so
 * reads and writes go through it and the claim lifecycle stays there.
 */
export function nodeTracker(
  kind: string,
  capabilities: { create: boolean; edit: boolean } | undefined,
  host: NodeTaskHost,
  signal: AbortSignal,
): Tracker {
  const none = async () => {}
  const call = (request: NodeTrackerCall) => host.tracker(request, signal)
  return {
    kind,
    capabilities: { create: false, edit: false, ...capabilities, dependencies: false },
    leaseTtlMs: 60_000,
    ready: async () => [],
    claim: async () => null,
    get: async (id) => (await call({ op: 'get', id })) as TrackerTask | null,
    createTask: async ({ difficulty: _, workflowInputs: __, parent, ...input }) => {
      if (parent === null) throw new Error('A node run can only file child issues of its task')
      return (await call({ op: 'createTask', input: { ...input, parent } })) as TrackerTask
    },
    updateTask: async (id, { description, ...rest }) => {
      if (description === undefined || Object.keys(rest).length > 0)
        throw new Error('A node run can only edit tracker issue descriptions')
      return (await call({ op: 'updateTask', id, input: { description } })) as TrackerTask
    },
    heartbeat: async () => true,
    comment: async (id, body) => {
      await call({ op: 'comment', id, body })
    },
    setStatus: none,
    release: none,
    close: none,
    openGate: async () => {
      throw new Error('A node run has no tracker gates')
    },
    gateResolved: async () => false,
    resolveGate: none,
  }
}

export function assertPin(attempt: Attempt, lease: NodeLease): void {
  const pin = attempt.lease
  const keys = [
    'nodeId',
    'repo',
    'taskId',
    'attempt',
    'workerId',
    'seat',
    'seatKey',
    'base',
    'workspaceId',
  ] as const
  if (keys.some((key) => pin[key] !== lease[key])) {
    throw new Error('node workspace lease pin does not match the live attempt')
  }
}

export function killAgent(active: Active): Promise<void> | undefined {
  active.abort.abort()
  if (active.process !== undefined) active.killing ??= active.process.kill()
  return active.killing
}

export function replyPath(round: number): string {
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('invalid review replies round')
  return `${TASK_SCRATCH_DIR}/review-replies-${round}.json`
}

export async function emitAgent(raw: AgentEvent, emit: Emit): Promise<void> {
  const event = AgentEvent.parse(raw)
  if (isNodeJson(event) && jsonBytes(event) <= MAX_EVENT_BYTES) return emit(event)
  switch (event.kind) {
    case 'text':
    case 'reasoning': {
      let text = ''
      for (const char of event.text) {
        text += char
        if (text.length < MAX_REPORT_TEXT) continue
        await emit({ kind: event.kind, text })
        text = ''
      }
      if (text !== '') await emit({ kind: event.kind, text })
      return
    }
    case 'tool_use':
      return emit({
        kind: 'tool_use',
        name: event.name.slice(0, 256),
        input: '[Tool input exceeds the observation limit]',
      })
    case 'tool_result':
      return emit({
        ...event,
        name: event.name.slice(0, 256),
        output: `${event.output.slice(0, MAX_REPORT_TEXT)}\n[Output truncated]`,
      })
    case 'result':
      return emit({ ...event, summary: event.summary?.slice(0, MAX_REPORT_TEXT) })
    case 'error':
    case 'status':
      return emit({ kind: event.kind, message: event.message.slice(0, MAX_REPORT_TEXT) })
    case 'usage':
      return emit({ ...event, seat: event.seat?.slice(0, 256) })
    case 'context':
      return emit(event)
  }
}

/**
 * Runs the whole task of a lease in a Runner whose workspace is this executor. The run keeps
 * a private event store seeded from the controller and forwards every event it records.
 */
export type NodeRunDeps = {
  config: NodeConfig
  runtime: Runtime
  attempts: Map<string, Attempt>
  resumes: Map<string, (signal: AbortSignal) => Promise<void>>
  runners: Map<string, Runner>
  runCommand: RunCommand
}

export async function runNodeTask(
  deps: NodeRunDeps,
  lease: NodeLease,
  host: NodeTaskHost,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (lease.nodeId !== deps.config.id) throw new Error('lease is assigned to another node')
  const repoRoot = Object.hasOwn(deps.config.repos, lease.repo)
    ? deps.config.repos[lease.repo]
    : undefined
  if (repoRoot === undefined) throw new Error('node repository is not configured')
  const spec = await host.spec(signal)
  // The controller is trusted: its configuration and task arrive as it holds them.
  const controller = spec.config as Config
  const task = spec.task as TrackerTask | WorkflowTask
  const { taskId } = lease
  if (task.id !== taskId) throw new Error('node task spec does not match the lease')
  const store = new Store(openDatabase(':memory:'))
  let imported = 0
  let importing = false
  const importEvents = (events: EventBody[]) => {
    importing = true
    try {
      for (const event of events.slice(imported)) store.append(taskId, event)
    } finally {
      importing = false
      imported = events.length
    }
  }
  importEvents(spec.events)
  /** Sends a snapshot file to the controller in chunks. */
  const upload = async (name: string, bytes: Buffer) => {
    for (let offset = 0; ; offset += UPLOAD_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES)
      const done = offset + chunk.length >= bytes.length
      const data = chunk.toString('base64')
      const result = await host.upload({ name, offset, data, done }, signal)
      if (done) return result.url
    }
  }
  // Snapshots start once a resumed workspace holds the lost attempt's work.
  let snapshotting = spec.snapshot === undefined
  let snapshotAt = Number.NEGATIVE_INFINITY
  let snapshots: Promise<void> = Promise.resolve()
  let snapshotPending = false
  /** Sends the controller the worktree and the latest agent session, when they changed. */
  const snapshot = () => {
    snapshotAt = performance.now()
    // ponytail: duplicate triggers (agent.exited + step.finished) coalesce into the pending run, which reads the worktree when it starts.
    if (snapshotPending) return snapshots
    snapshotPending = true
    snapshots = snapshots
      .then(async () => {
        snapshotPending = false
        const attempt = deps.attempts.get(lease.leaseId)
        if (!snapshotting || attempt?.sandbox === undefined || signal.aborted) return
        const wip = await attempt.checkout.wip(signal)
        if (wip !== null) {
          await upload(SNAPSHOT_BUNDLE, Buffer.from(wip.bundle))
          wip.sent()
        }
        const agent = attempt.agent
        const sessionId = agent?.proc.sessionId
        const file =
          agent && sessionId
            ? deps.runtime.sessionFile?.(agent.kind, attempt.checkout.cwd, sessionId)
            : null
        if (!file || !existsSync(file.path)) return
        const size = statSync(file.path).size
        if (attempt.uploaded.get(file.name) === size) return
        // shortcut: the whole transcript is sent each time it grows, send appended bytes if transcripts get large.
        await upload(file.name, readFileSync(file.path))
        attempt.uploaded.set(file.name, size)
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          store.append(taskId, {
            type: 'error',
            message: `snapshot: ${errMsg(error)}`,
            fatal: false,
          })
      })
    return snapshots
  }
  let parking: Promise<void> = Promise.resolve()
  const unsubscribe = store.subscribe(({ seq: _, ts: __, taskId: owner, ...body }) => {
    if (importing || owner !== taskId) return
    const delivered = host.emit(body as EventBody)
    if (
      body.type === 'workflow.step.finished' ||
      body.type === 'agent.exited' ||
      (body.type === 'agent.stream' && performance.now() - snapshotAt >= SNAPSHOT_INTERVAL_MS)
    )
      void snapshot()
    if (body.type !== 'question.parked') return
    // Parking waits for delivery, so the controller holds the question before the slot frees.
    parking = parking
      .then(() => delivered)
      .then(snapshot)
      .then(async () => {
        await deps.attempts.get(lease.leaseId)?.sandbox?.stop()
        await host.park(signal)
      })
      .catch(() => undefined)
  })
  deps.resumes.set(lease.leaseId, async (resumeSignal) => {
    await parking
    const attempt = deps.attempts.get(lease.leaseId)
    if (attempt?.sandbox !== undefined) {
      attempt.sandbox = await deps.runtime.sandbox(
        deps.config,
        lease,
        attempt.checkout.cwd,
        resumeSignal,
      )
    }
    importEvents((await host.spec(resumeSignal)).events)
  })
  const executionNode = {
    nodeId: lease.nodeId,
    workspaceId: lease.workspaceId,
    workerId: lease.workerId,
    seat: lease.seatKey,
  }
  const backend = createNodeTaskWorkspace(
    (id, op, opSignal, observe) => deps.runCommand(lease, id, op, observe, opSignal),
    lease,
    { store, signal, snapshot: () => snapshot() },
  )
  const resumeFrom = spec.snapshot
  const restored = new Set<string>()
  const runner = new Runner({
    store,
    tracker: nodeTracker(controller.tracker.kind, spec.tracker, host, signal),
    harness: makeHarness(controller.harness.implement),
    config: controller,
    repoRoot,
    repoName: lease.repo,
    // A node holds no forge credentials: the controller publishes.
    forge: makePrDriver(controller.forge.kind, controller.forge.remote),
    workflow: spec.workflow as TaskWorkflow,
    workflowName: spec.workflowName,
    workerName: lease.workerId,
    signal,
    nodeWorkspace: {
      nodeId: lease.nodeId,
      baseCommit: lease.base,
      repoKey: lease.repo,
      executionNode,
      snapshot: () => snapshot(),
      backend:
        resumeFrom === undefined
          ? backend
          : {
              async prepare(input) {
                const workspace = await backend.prepare(input)
                try {
                  const attempt = deps.attempts.get(lease.leaseId)
                  const fetch = deps.runtime.fetchBundle
                  if (attempt === undefined || fetch === undefined)
                    throw new Error('this node cannot restore a task snapshot')
                  const bundles = await Promise.all(
                    Array.from({ length: resumeFrom.bundles }, (_, i) =>
                      fetch(
                        deps.config,
                        lease.leaseId,
                        input.signal,
                        `${String(i + 1).padStart(4, '0')}.bundle`,
                      ),
                    ),
                  )
                  await attempt.checkout.restore(bundles, input.signal)
                  for (const name of resumeFrom.sessions) {
                    const bytes = await fetch(deps.config, lease.leaseId, input.signal, name)
                    const session = deps.runtime.restoreSession?.(attempt.checkout.cwd, name, bytes)
                    if (!session) continue
                    attempt.restored.set(session.sessionId, session.kind)
                    attempt.uploaded.set(name, bytes.length)
                    restored.add(session.sessionId)
                  }
                  snapshotting = true
                  return workspace
                } catch (error) {
                  await workspace.release()
                  throw error
                }
              },
            },
      ...(resumeFrom === undefined ? {} : { resumed: { handoff: resumeFrom.handoff, restored } }),
      async materializeForPublish(delta, input) {
        const attempt = deps.attempts.get(lease.leaseId)
        if (attempt === undefined) throw new Error('node workspace is not prepared')
        const { directory } = attempt.checkout
        const worktree = await materializeNodeDelta({
          ...input,
          // The checkout's HEAD already holds the task branch in this Git directory.
          branch: `${input.branch}-publish`,
          repoRoot: `${directory}/git`,
          config: {
            ...controller,
            repo: { ...controller.repo, worktreeRoot: `${directory}/publish`, persona: null },
          },
          pin: lease,
          delta,
          assertLive: () => signal.throwIfAborted(),
        })
        // The controller recommits the patch under its own identity; this one never leaves the node.
        for (const [key, value] of [
          ['user.name', 'Amagi node'],
          ['user.email', 'node@amagi.invalid'],
        ] as const)
          await execOk(worktree.exec, ['git', 'config', key, value], { cwd: worktree.path })
        // Only the patch leaves the node: the controller publishes it under the task branch.
        return { ...worktree, branch: input.branch }
      },
      async publish(_forge, opts, run) {
        const [patch, message] = await Promise.all([
          execOk(run, ['git', 'diff', '--binary', '--full-index', lease.base, 'HEAD'], {
            cwd: opts.cwd,
          }),
          execOk(run, ['git', 'log', '-1', '--format=%B'], { cwd: opts.cwd }),
        ])
        return host.publish(
          {
            patch,
            message,
            branch: opts.branch,
            title: opts.title,
            body: opts.body,
            labels: [...(opts.labels ?? [])],
          },
          signal,
        )
      },
      async issueAction(action, actionSignal) {
        let call: NodeTrackerCall = { op: 'closeIssue', id: taskId }
        if (action.kind === 'openMergeRequest') {
          if (action.branch === '') throw new Error('BRANCH must name a branch with changes')
          // The merge request carries what the run changed in this workspace, commits included.
          const delta = await deps.attempts
            .get(lease.leaseId)
            ?.checkout.delta(MAX_WORKSPACE_DELTA_BYTES, actionSignal)
          if (!delta?.patch)
            throw new Error(`The run made no changes to publish on ${action.branch}`)
          call = { op: 'openMergeRequest', id: taskId, branch: action.branch, patch: delta.patch }
        }
        const result = nodeIssueActionResult.parse(await host.tracker(call, actionSignal))
        if (result !== null && 'error' in result) throw new Error(result.error)
        return result
      },
    },
  })
  deps.runners.set(lease.leaseId, runner)
  try {
    await ('inputs' in task ? runner.runWorkflowTask(task) : runner.runClaimed(task))
  } finally {
    unsubscribe()
    deps.resumes.delete(lease.leaseId)
    deps.runners.delete(lease.leaseId)
  }
}

/** Runs one workspace command in the node executor, reporting its progress to `observe`. */
type WorkspaceTransport = (
  id: string,
  command: WorkspaceCommand,
  signal: AbortSignal,
  observe: Emit,
) => Promise<unknown>

const NODE_QUESTION_PARKED =
  'Your question is recorded for a human. End your turn now with a short summary of where you stopped: the answer arrives as your next message.'

/**
 * The task workspace a node-side workflow run drives, backed by the node executor.
 * An agent question is recorded and the agent told to end its turn, so the runner
 * parks the task and resumes the session with the answer.
 */
function createNodeTaskWorkspace(
  send: WorkspaceTransport,
  pin: NodeLease,
  {
    store,
    signal: attempt,
    snapshot,
  }: { store: Store; signal: AbortSignal; snapshot?: () => Promise<void> },
) {
  const { taskId } = pin
  let runSignal: AbortSignal | undefined
  const ignore = async () => {}
  async function command<T>(
    op: WorkspaceCommand,
    signal = runSignal ?? attempt,
    observe: Emit = ignore,
  ): Promise<T> {
    signal.throwIfAborted()
    return (await send(crypto.randomUUID(), op, signal, observe)) as T
  }
  async function interact(
    agentId: string,
    event: NodeInteraction,
    request: WorkspaceAgentRequest,
    signal: AbortSignal,
  ) {
    const write = request.role === 'implement' && request.permissions === 'workspace-write'
    const base = { kind: 'task.respond' as const, commandId: agentId, requestId: event.requestId }
    if (event.kind === 'task.git') {
      const { requestId, verb, message } = event
      store.append(taskId, { type: 'node.git.request', requestId, verb, message })
      const finishGit = (ok: boolean, result: string) =>
        store.append(taskId, { type: 'node.git.finished', requestId, ok, result })
      try {
        if (verb === 'commit' && !write) throw new Error('This agent cannot write checkpoints')
        const sha = await command<string>(
          { ...base, response: { kind: 'git', verb, message } },
          signal,
        )
        finishGit(true, sha)
        if (verb === 'commit') {
          store.append(taskId, {
            type: 'commit.created',
            sha,
            subject: message ?? 'Amagi checkpoint',
          })
        }
      } catch (error) {
        finishGit(false, errMsg(error))
        if (signal.aborted) throw error
      }
      return
    }
    if (!write || request.phase !== 'implement' || store.task(taskId)?.state !== 'implementing')
      return
    await snapshot?.()
    askQuestion(store, taskId, {
      id: `${NODE_QUESTION_PREFIX}${event.requestId}`,
      text: event.question,
      options: event.options,
      gateRef: null,
    })
    await command<void>(
      { ...base, response: { kind: 'answer', text: NODE_QUESTION_PARKED } },
      signal,
    )
  }
  async function startAgent(
    sessionId: string | null,
    request: WorkspaceAgentRequest,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    const id = crypto.randomUUID()
    const events = new AsyncQueue<AgentEvent>()
    let exited = false
    const done = (
      send(id, { kind: 'agent', sessionId, request }, signal, async (value) => {
        if (!('kind' in value)) throw new Error('Unexpected setup report from a node agent')
        if (value.kind === 'task.question' || value.kind === 'task.git') {
          return interact(id, value, request, signal)
        }
        events.push(value)
      }) as Promise<AgentOutcome>
    ).finally(() => {
      exited = true
      events.close()
    })
    void done.catch(() => undefined)
    return {
      done,
      model: request.model ?? null,
      effort: request.effort ?? null,
      events: () => events,
      async kill() {
        if (exited || signal.aborted) return
        await command<void>({ kind: 'agent.kill', commandId: id }, signal)
      },
    }
  }
  const workspace: NodeTaskWorkspace = {
    kind: 'node',
    id: pin.workspaceId,
    async attach(entries: AsyncIterable<WorkspaceAttachment>) {
      const items: Extract<WorkspaceCommand, { kind: 'attach' }>['entries'] = []
      let bytes = 0
      for await (const { path, content } of entries) {
        runSignal?.throwIfAborted()
        bytes += content?.byteLength ?? 0
        if (items.length >= 4096 || bytes > MAX_WORKSPACE_DELTA_BYTES) {
          throw new Error('Node workspace attachments exceed the upload limit')
        }
        items.push({
          path,
          content: content === null ? null : Buffer.from(content).toString('base64'),
        })
      }
      if (items.length > 0) await command<void>({ kind: 'attach', entries: items })
    },
    run: (request, signal) => startAgent(null, request, signal),
    resume: startAgent,
    status: () => command<string>({ kind: 'status' }),
    snapshot: () => command<string>({ kind: 'snapshot' }),
    attachments: () => command<string[]>({ kind: 'attachments' }),
    check: (signal) => command<CheckResult[]>({ kind: 'check' }, signal),
    terminal: (cmd, env, signal, image) =>
      command<{ exitCode: number; output: string }>(
        {
          kind: 'terminal',
          command: cmd,
          ...(env === undefined ? {} : { env }),
          ...(image === undefined ? {} : { image }),
        },
        signal,
      ),
    reviewChanges: (previousSnapshot) =>
      command<{ diff: string; changedFiles: string[] }>({ kind: 'review', previousSnapshot }),
    async reviewReplies(round, schema) {
      const { agentPath } = await command<{ agentPath: string }>({
        kind: 'replies.prepare',
        round,
        schema,
      })
      const relativePath = `${TASK_SCRATCH_DIR}/review-replies-${round}.json`
      if (agentPath !== relativePath && agentPath !== `/workspace/${relativePath}`) {
        throw new Error('Node returned an invalid review replies path')
      }
      return {
        agentPath,
        read: () => command<string>({ kind: 'replies.read', round }),
        remove: () => command<void>({ kind: 'replies.remove', round }),
      }
    },
    exportDelta: (maxBytes, signal) => command<WorkspaceDelta>({ kind: 'delta', maxBytes }, signal),
    // Release still runs after a cancel: it is how the run frees its workspace.
    release: () => command<void>({ kind: 'release' }, new AbortController().signal),
  }

  const backend: TaskWorkspaceBackend = {
    async prepare(input) {
      if (
        runSignal ||
        input.repo !== pin.repo ||
        input.taskId !== taskId ||
        input.baseCommit !== pin.base
      ) {
        throw new Error('Node workspace does not match the pinned assignment')
      }
      runSignal = AbortSignal.any([input.signal, attempt])
      if (input.setupCommand !== null) input.onSetupStarted(input.setupCommand)
      await command<void>(
        { kind: 'prepare', branch: input.branch, setupCommand: input.setupCommand },
        runSignal,
        async (value) => {
          if ('kind' in value || input.setupCommand !== value.command) {
            throw new Error('Node setup report does not match the approved command')
          }
          input.onSetupFinished(value)
        },
      )
      return workspace
    },
  }
  return backend
}
