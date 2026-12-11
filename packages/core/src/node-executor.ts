import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { z } from 'zod'
import { ATTACHMENTS_DIR } from './attachments.ts'
import type { Config, HarnessKind } from './config.ts'
import { codexHome } from './drivers/harness/codex.ts'
import { sandboxProjectCommand } from './drivers/harness/sandbox.ts'
import { makePrDriver } from './drivers/pr.ts'
import type { AgentProcess, AgentStartOptions, Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { AgentEvent, CheckResult, type EventBody } from './events.ts'
import { exec, execOk } from './exec.ts'
import { makeHarness } from './factory.ts'
import { listModelsCached } from './models.ts'
import {
  NodeCheckout,
  nodeAttemptRoot,
  nodeMirrorBases,
  readWorkspaceFile,
  removeNodeAttempt,
  removeWorkspaceFile,
  workspaceAttachments,
  writeWorkspaceEntry,
} from './node-checkout.ts'
import { type NodeConfig, type NodeProfile, readNodeToken } from './node-config.ts'
import {
  type NodeTrackerCall,
  nodeIssueActionResult,
  SNAPSHOT_BUNDLE,
  UPLOAD_CHUNK_BYTES,
} from './node-protocol.ts'
import { materializeNodeDelta } from './node-publish.ts'
import type { NodeLease } from './node-registry.ts'
import type { NodeSandbox } from './node-sandbox.ts'
import type { NodeExecutor, NodeTaskHost } from './node-service.ts'
import { createNodeTaskWorkspace } from './node-task-workspace.ts'
import type { RequestNodeInteraction } from './node-tool-bridge.ts'
import {
  jsonBytes,
  type NodeInteraction,
  nodeJson,
  type WorkspaceCommand,
} from './node-workspace-wire.ts'
import { Runner, type WorkflowTask } from './runner.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'
import {
  MAX_WORKSPACE_DELTA_BYTES,
  TASK_SCRATCH_DIR,
  type WorkspaceAgentRequest,
} from './task-workspace.ts'
import type { TaskWorkflow } from './workflow.ts'
import { WorkflowSandbox } from './workflow-sandbox.ts'
import type { SetupReport } from './worktree.ts'

const MAX_REPORT_TEXT = 4000
const SNAPSHOT_INTERVAL_MS = 30_000
const MAX_EVENT_BYTES = 48 * 1024
const MAX_REPLIES_BYTES = 1024 * 1024
const COMMAND_TIMEOUT_MS = 30 * 60_000

type NodeHarnessKind = z.infer<typeof HarnessKind>

const HARNESS_BIN: Record<NodeHarnessKind, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  omp: 'omp',
  agy: 'agy',
}

type Runtime = {
  ready: (config: NodeConfig) => Promise<void>
  sandbox: (
    config: NodeConfig,
    lease: NodeLease,
    cwd: string,
    signal: AbortSignal,
  ) => Promise<NodeSandbox>
  reconcile: (config: NodeConfig) => Promise<void>
  startAgent: (
    profile: NodeProfile,
    config: NodeConfig,
    sandbox: NodeSandbox,
    request: WorkspaceAgentRequest,
    sessionId: string | null,
    signal: AbortSignal,
    onInteraction?: RequestNodeInteraction,
    cwd?: string,
  ) => Promise<AgentProcess>
  harnessStatus: (
    profile: NodeProfile,
    config: NodeConfig,
  ) => Promise<{ ready: boolean; reason?: string }>
  removeHarnessState: (config: NodeConfig, attemptLabel?: string) => void
  listModels?: (kind: NodeHarnessKind) => Promise<string[]>
  /** Downloads the lease's pinned base bundle, or the named file of the snapshot it resumes from. */
  fetchBundle?: (
    config: NodeConfig,
    leaseId: string,
    signal: AbortSignal,
    snapshot?: string,
  ) => Promise<Uint8Array>
  /** Where the harness keeps a session's transcript, named as a snapshot file. */
  sessionFile?: (
    kind: NodeHarnessKind,
    cwd: string,
    sessionId: string,
  ) => { name: string; path: string } | null
  /** Installs a snapshot's session file so the harness can resume it from `cwd`. */
  restoreSession?: (
    cwd: string,
    name: string,
    bytes: Uint8Array,
  ) => { kind: NodeHarnessKind; sessionId: string } | null
}

// shortcut: only Claude Code and Codex sessions move between nodes (verified by copying their files), other harnesses rerun the step with a handoff, add theirs once their session stores are known.
const claudeProjectDir = (cwd: string) =>
  join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    'projects',
    cwd.replace(/[^A-Za-z0-9]/g, '-'),
  )

function hostSessionFile(
  kind: NodeHarnessKind,
  cwd: string,
  sessionId: string,
): { name: string; path: string } | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,100}$/.test(sessionId)) return null
  if (kind === 'claude')
    return {
      name: `claude.${sessionId}.jsonl`,
      path: join(claudeProjectDir(cwd), `${sessionId}.jsonl`),
    }
  const sessions = join(codexHome(), 'sessions')
  if (kind !== 'codex' || !existsSync(sessions)) return null
  for (const path of new Bun.Glob(`**/rollout-*-${sessionId}.jsonl`).scanSync({
    cwd: sessions,
    absolute: true,
  }))
    return { name: `codex.${basename(path)}`, path }
  return null
}

function hostRestoreSession(
  cwd: string,
  name: string,
  bytes: Uint8Array,
): { kind: NodeHarnessKind; sessionId: string } | null {
  const claude = /^claude\.([A-Za-z0-9-]+)\.jsonl$/.exec(name)
  const codex = /^codex\.(rollout-(\d{4})-(\d{2})-(\d{2})T[\d-]+-([0-9a-f-]{36})\.jsonl)$/.exec(
    name,
  )
  const target =
    claude !== null
      ? {
          dir: claudeProjectDir(cwd),
          file: `${claude[1]}.jsonl`,
          kind: 'claude' as const,
          sessionId: claude[1] as string,
        }
      : codex !== null
        ? {
            dir: join(
              codexHome(),
              'sessions',
              codex[2] as string,
              codex[3] as string,
              codex[4] as string,
            ),
            file: codex[1] as string,
            kind: 'codex' as const,
            sessionId: codex[5] as string,
          }
        : null
  if (target === null) return null
  mkdirSync(target.dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(target.dir, target.file), bytes, { mode: 0o600 })
  return { kind: target.kind, sessionId: target.sessionId }
}

async function hostSandbox(
  _config: NodeConfig,
  lease: NodeLease,
  cwd: string,
  signal: AbortSignal,
): Promise<NodeSandbox> {
  signal.throwIfAborted()
  const closing = new AbortController()
  return {
    name: lease.workspaceId,
    label: lease.workspaceId,
    async run(command, opts) {
      const runSignal = opts?.signal
        ? AbortSignal.any([closing.signal, opts.signal])
        : closing.signal
      runSignal.throwIfAborted()
      if (opts?.image !== undefined) {
        await using box = new WorkflowSandbox(exec)
        return await box.run(opts.image, command, {
          ...(opts.env === undefined ? {} : { env: opts.env }),
          signal: runSignal,
          timeoutMs: COMMAND_TIMEOUT_MS,
        })
      }
      const { command: argv, env } = await sandboxProjectCommand(command, cwd)
      return exec(argv, {
        cwd,
        env: opts?.env === undefined ? env : { ...env, ...opts.env },
        signal: runSignal,
        timeoutMs: COMMAND_TIMEOUT_MS,
      })
    },
    async stop() {
      closing.abort()
    },
  }
}

async function hostHarnessStatus(
  profile: NodeProfile,
): Promise<{ ready: boolean; reason?: string }> {
  const bin = HARNESS_BIN[profile.kind]
  if (Bun.which(bin) === null) {
    return { ready: false, reason: `${bin} CLI is not on PATH` }
  }
  return { ready: true }
}

async function hostStartAgent(
  profile: NodeProfile,
  _config: NodeConfig,
  _sandbox: NodeSandbox,
  request: WorkspaceAgentRequest,
  sessionId: string | null,
  signal: AbortSignal,
  _onInteraction?: RequestNodeInteraction,
  cwd?: string,
): Promise<AgentProcess> {
  signal.throwIfAborted()
  if (cwd === undefined) throw new Error('node workspace directory is required')
  const harness = makeHarness({
    kind: profile.kind,
    permissions: 'workspace-write',
    extraArgs: [],
  })
  const schema =
    request.outputSchema === undefined
      ? undefined
      : join(tmpdir(), `amagi-node-schema-${randomUUID()}.json`)
  if (schema !== undefined) {
    writeFileSync(schema, JSON.stringify(request.outputSchema, null, 2), { mode: 0o600 })
  }
  const cleanup = () => {
    if (schema !== undefined) rmSync(schema, { force: true })
  }
  const opts: AgentStartOptions = {
    cwd,
    prompt: request.prompt,
    ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.effort === undefined ? {} : { effort: request.effort }),
    permissions: request.permissions,
    ...(schema === undefined ? {} : { outputSchema: schema }),
    seat: null,
  }
  try {
    const proc = sessionId === null ? harness.start(opts) : harness.resume(sessionId, opts)
    if (schema !== undefined) void proc.done.then(cleanup, cleanup).catch(() => undefined)
    return proc
  } catch (error) {
    cleanup()
    throw error
  }
}

async function fetchControllerBundle(
  config: NodeConfig,
  leaseId: string,
  signal: AbortSignal,
  snapshot?: string,
): Promise<Uint8Array> {
  const token = readNodeToken(config.tokenFile)
  const url = new URL(`/api/node/v1/${config.id}/bundle`, config.controller)
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(snapshot === undefined ? { leaseId } : { leaseId, snapshot }),
    signal,
  })
  if (!response.ok) {
    throw new Error(`controller bundle request failed (HTTP ${response.status})`)
  }
  return new Uint8Array(await response.arrayBuffer())
}

const realRuntime: Runtime = {
  ready: async () => {},
  sandbox: hostSandbox,
  reconcile: async () => {},
  startAgent: hostStartAgent,
  harnessStatus: hostHarnessStatus,
  removeHarnessState: () => {},
  listModels: (kind) =>
    listModelsCached(kind, () =>
      makeHarness({ kind, permissions: 'workspace-write', extraArgs: [] }).listModels(),
    ).catch(() => []),
  fetchBundle: fetchControllerBundle,
  sessionFile: hostSessionFile,
  restoreSession: hostRestoreSession,
}

type Active = {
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

type Attempt = {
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

type Emit = (event: AgentEvent | SetupReport | NodeInteraction) => Promise<void>

/**
 * The tracker a node-side run sees: the controller claimed the task and owns the tracker, so
 * reads and writes go through it and the claim lifecycle stays there.
 */
function nodeTracker(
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

function assertPin(attempt: Attempt, lease: NodeLease): void {
  const pin = attempt.lease
  if (
    pin.nodeId !== lease.nodeId ||
    pin.repo !== lease.repo ||
    pin.taskId !== lease.taskId ||
    pin.attempt !== lease.attempt ||
    pin.workerId !== lease.workerId ||
    pin.seat !== lease.seat ||
    pin.seatKey !== lease.seatKey ||
    pin.base !== lease.base ||
    pin.workspaceId !== lease.workspaceId
  ) {
    throw new Error('node workspace lease pin does not match the live attempt')
  }
}

function killAgent(active: Active): Promise<void> | undefined {
  active.abort.abort()
  if (active.process !== undefined) active.killing ??= active.process.kill()
  return active.killing
}

function replyPath(round: number): string {
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('invalid review replies round')
  return `${TASK_SCRATCH_DIR}/review-replies-${round}.json`
}

async function emitAgent(raw: AgentEvent, emit: Emit): Promise<void> {
  const event = AgentEvent.parse(raw)
  if (nodeJson.safeParse(event).success && jsonBytes(event) <= MAX_EVENT_BYTES) return emit(event)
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

export function makeNodeExecutor(
  config: NodeConfig,
  runtime: Runtime = realRuntime,
): NodeExecutor & {
  /** Runs one workspace operation of a lease; the in-process transport of its task workspace. */
  command(
    lease: NodeLease,
    id: string,
    command: WorkspaceCommand,
    emit: Emit,
    signal: AbortSignal,
  ): Promise<unknown>
} {
  const attempts = new Map<string, Attempt>()
  const resumes = new Map<string, (signal: AbortSignal) => Promise<void>>()
  const runners = new Map<string, Runner>()
  const root = () => nodeAttemptRoot(config.stateDir, config.id)

  function stop(lease: NodeLease): Promise<void> {
    const attempt = attempts.get(lease.leaseId)
    if (attempt === undefined) return Promise.resolve()
    assertPin(attempt, lease)
    attempt.stopping ??= (async () => {
      const active = attempt.active
      const sandbox = attempt.sandbox
      const killing = active === undefined ? undefined : killAgent(active)
      const [stopped, killed] = await Promise.allSettled([sandbox?.stop(), killing, active?.task])
      if (stopped.status === 'rejected') throw stopped.reason
      if (killed.status === 'rejected') throw killed.reason
      await active?.killing
      if (sandbox === undefined) await attempt.sandbox?.stop()
      if (attempt.sandbox !== undefined)
        await runtime.removeHarnessState(config, attempt.sandbox.label)
      removeNodeAttempt(attempt.checkout.directory)
      attempts.delete(lease.leaseId)
    })().catch((error: unknown) => {
      delete attempt.stopping
      throw error
    })
    return attempt.stopping
  }

  async function agent(
    attempt: Attempt,
    active: Active,
    sandbox: NodeSandbox,
    { request, sessionId }: Extract<WorkspaceCommand, { kind: 'agent' }>,
    emit: Emit,
    signal: AbortSignal,
  ) {
    const worker = request.profile ?? attempt.lease.workerId
    const name = Object.hasOwn(config.workers, worker) ? config.workers[worker] : undefined
    const profile =
      worker === attempt.lease.workerId
        ? attempt.profile
        : name === undefined
          ? undefined
          : config.profiles[name]
    if (profile === undefined) throw new Error(`node worker ${worker} is not configured`)
    const sameRole = (known: Pick<WorkspaceAgentRequest, 'role' | 'permissions' | 'profile'>) =>
      known.role === request.role &&
      known.permissions === request.permissions &&
      known.profile === request.profile
    if (sessionId !== null) {
      const known = attempt.sessions.get(sessionId)
      const restored = known === undefined && attempt.restored.get(sessionId) === profile.kind
      if (!restored && (known === undefined || !sameRole(known)))
        throw new Error('session is not available for this workspace and role')
      attempt.restored.delete(sessionId)
    }
    const proc = await runtime.startAgent(
      profile,
      config,
      sandbox,
      request,
      sessionId,
      signal,
      async (interaction, connection) => {
        const pending = AbortSignal.any([connection, signal])
        pending.throwIfAborted()
        const write = request.role === 'implement' && request.permissions === 'workspace-write'
        if (
          active.interaction ||
          (interaction.kind === 'task.question'
            ? !write || request.phase !== 'implement'
            : interaction.verb === 'commit' && !write)
        ) {
          throw new Error('Interaction is not allowed in this agent step')
        }
        const { promise, resolve, reject } = Promise.withResolvers<string>()
        const abort = () => reject(pending.reason)
        const entry = { request: interaction, accept: resolve, refuse: reject, signal: pending }
        active.interaction = entry
        pending.addEventListener('abort', abort, { once: true })
        try {
          const [, value] = await Promise.all([emit(interaction), promise])
          return value
        } finally {
          pending.removeEventListener('abort', abort)
          if (active.interaction === entry) delete active.interaction
        }
      },
      attempt.checkout.cwd,
    )
    active.process = proc
    attempt.agent = { kind: profile.kind, proc }
    const done = proc.done
    void done.catch(() => undefined)
    const kill = () => void killAgent(active)?.catch(() => undefined)
    signal.addEventListener('abort', kill, { once: true })
    try {
      if (signal.aborted) await killAgent(active)
      signal.throwIfAborted()
      for await (const event of proc.events()) await emitAgent(event, emit)
      const outcome = await done
      if (outcome.sessionId !== null) {
        const existing = attempt.sessions.get(outcome.sessionId)
        if (existing !== undefined && (!sameRole(existing) || sessionId !== outcome.sessionId)) {
          throw new Error('agent reported a duplicate session identity')
        }
        attempt.sessions.set(outcome.sessionId, {
          role: request.role,
          permissions: request.permissions,
          ...(request.profile === undefined ? {} : { profile: request.profile }),
        })
      }
      return outcome
    } catch (error) {
      try {
        await killAgent(active)
      } finally {
        await done.catch(() => undefined)
      }
      throw error
    } finally {
      signal.removeEventListener('abort', kill)
    }
  }

  async function execute(
    attempt: Attempt,
    active: Active,
    command: WorkspaceCommand,
    emit: Emit,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted()
    const { checkout, lease } = attempt
    const project = Object.hasOwn(config.projects, lease.repo)
      ? config.projects[lease.repo]
      : undefined
    if (command.kind === 'prepare') {
      const setup = project?.setup ?? null
      if (command.setupCommand !== setup)
        throw new Error('node setup does not match the configured project')
      const mirror = config.repos[lease.repo]
      if (mirror === undefined) throw new Error('node repository is not configured')
      if (existsSync(mirror)) {
        await checkout.prepare(mirror, command.branch, signal)
      } else if (runtime.fetchBundle !== undefined) {
        const bundle = await runtime.fetchBundle(config, lease.leaseId, signal)
        await checkout.prepareFromBundle(bundle, command.branch, signal)
      } else {
        await checkout.prepare(mirror, command.branch, signal)
      }
      const sandbox = await runtime.sandbox(config, lease, checkout.cwd, signal)
      attempt.sandbox = sandbox
      signal.throwIfAborted()
      if (setup !== null) {
        const start = performance.now()
        const { exitCode, stdout, stderr } = await sandbox.run(setup, { signal })
        await emit({
          command: setup,
          exitCode,
          durationMs: performance.now() - start,
          output: `${stdout}${stderr}`.slice(-MAX_REPORT_TEXT),
        })
        if (exitCode !== 0) throw new Error('node project setup failed')
      }
      signal.throwIfAborted()
      return
    }
    const sandbox = attempt.sandbox
    if (sandbox === undefined) throw new Error('node workspace is not prepared')
    switch (command.kind) {
      case 'attach':
        for (const { path, content } of command.entries) {
          signal.throwIfAborted()
          writeWorkspaceEntry(
            checkout.cwd,
            `${ATTACHMENTS_DIR}/${path}`,
            content === null ? null : Buffer.from(content, 'base64'),
          )
        }
        return
      case 'attachments':
        return workspaceAttachments(checkout.cwd)
      case 'status':
        return checkout.status(signal)
      case 'snapshot':
        return checkout.snapshot(signal)
      case 'review':
        return checkout.review(command.previousSnapshot, signal)
      case 'check': {
        const results = await checkout.guard(signal)
        signal.throwIfAborted()
        if (results.length > 0) return results
        for (const check of project?.checks ?? []) {
          signal.throwIfAborted()
          const { exitCode, stdout, stderr } = await sandbox.run(check, { signal })
          results.push(
            CheckResult.parse({
              command: check,
              exitCode,
              output: `${stdout}${stderr}`.slice(-MAX_REPORT_TEXT),
            }),
          )
        }
        return results
      }
      case 'terminal': {
        const unsafe = await checkout.guard(signal)
        signal.throwIfAborted()
        if (unsafe.length > 0) throw new Error(unsafe[0]?.output ?? 'Unsafe worktree change')
        const { exitCode, stdout, stderr } = await sandbox.run(command.command, {
          ...(command.env === undefined ? {} : { env: command.env }),
          // Like a local image step: no network and no writes to the workspace.
          ...(command.image === undefined ? {} : { image: command.image, readOnly: true }),
          signal,
        })
        return { exitCode, output: `${stdout}${stderr}`.slice(-64 * 1024) }
      }
      case 'replies.prepare': {
        const path = replyPath(command.round)
        removeWorkspaceFile(checkout.cwd, path)
        writeWorkspaceEntry(
          checkout.cwd,
          `${path}.schema.json`,
          Buffer.from(JSON.stringify(command.schema)),
        )
        attempt.replyRounds.add(command.round)
        return { agentPath: path }
      }
      case 'replies.read': {
        if (!attempt.replyRounds.has(command.round))
          throw new Error('review replies were not prepared')
        const value = readWorkspaceFile(checkout.cwd, replyPath(command.round), MAX_REPLIES_BYTES)
        if (value === undefined) throw new Error('review replies file was not written')
        return value
      }
      case 'replies.remove': {
        if (attempt.replyRounds.has(command.round)) {
          const path = replyPath(command.round)
          removeWorkspaceFile(checkout.cwd, path)
          removeWorkspaceFile(checkout.cwd, `${path}.schema.json`)
          attempt.replyRounds.delete(command.round)
        }
        return
      }
      case 'agent':
        return agent(attempt, active, sandbox, command, emit, signal)
      case 'delta':
        return checkout.delta(command.maxBytes, signal)
      case 'git':
        return command.verb === 'merge-base'
          ? checkout.mergeBase(signal)
          : checkout.checkpoint(command.message, signal)
      case 'agent.kill':
      case 'task.respond':
      case 'release':
        throw new Error('invalid node workspace operation')
    }
  }

  /**
   * Runs the whole task of a lease in a Runner whose workspace is this executor. The run keeps
   * a private event store seeded from the controller and forwards every event it records.
   */
  async function runTask(lease: NodeLease, host: NodeTaskHost, signal: AbortSignal) {
    signal.throwIfAborted()
    if (lease.nodeId !== config.id) throw new Error('lease is assigned to another node')
    const repoRoot = Object.hasOwn(config.repos, lease.repo) ? config.repos[lease.repo] : undefined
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
          const attempt = attempts.get(lease.leaseId)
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
              ? runtime.sessionFile?.(agent.kind, attempt.checkout.cwd, sessionId)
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
          await attempts.get(lease.leaseId)?.sandbox?.stop()
          await host.park(signal)
        })
        .catch(() => undefined)
    })
    resumes.set(lease.leaseId, async (resumeSignal) => {
      await parking
      const attempt = attempts.get(lease.leaseId)
      if (attempt?.sandbox !== undefined) {
        attempt.sandbox = await runtime.sandbox(config, lease, attempt.checkout.cwd, resumeSignal)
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
      (id, op, opSignal, observe) => runCommand(lease, id, op, observe, opSignal),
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
                    const attempt = attempts.get(lease.leaseId)
                    const fetch = runtime.fetchBundle
                    if (attempt === undefined || fetch === undefined)
                      throw new Error('this node cannot restore a task snapshot')
                    const bundles: Uint8Array[] = []
                    for (let n = 1; n <= resumeFrom.bundles; n++)
                      bundles.push(
                        await fetch(
                          config,
                          lease.leaseId,
                          input.signal,
                          `${String(n).padStart(4, '0')}.bundle`,
                        ),
                      )
                    await attempt.checkout.restore(bundles, input.signal)
                    for (const name of resumeFrom.sessions) {
                      const bytes = await fetch(config, lease.leaseId, input.signal, name)
                      const session = runtime.restoreSession?.(attempt.checkout.cwd, name, bytes)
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
          const attempt = attempts.get(lease.leaseId)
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
            const delta = await attempts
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
    runners.set(lease.leaseId, runner)
    try {
      await ('inputs' in task ? runner.runWorkflowTask(task) : runner.runClaimed(task))
    } finally {
      unsubscribe()
      resumes.delete(lease.leaseId)
      runners.delete(lease.leaseId)
    }
  }

  async function runCommand(
    lease: NodeLease,
    id: string,
    command: WorkspaceCommand,
    emit: Emit,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted()
    if (lease.nodeId !== config.id) throw new Error('lease is assigned to another node')
    if (command.kind === 'release') return stop(lease)
    let attempt = attempts.get(lease.leaseId)
    if (attempt !== undefined) assertPin(attempt, lease)
    if (command.kind === 'agent.kill') {
      const active = attempt?.active
      if (active?.kind === 'agent' && active.id === command.commandId) await killAgent(active)
      return
    }
    if (command.kind === 'task.respond') {
      const active = attempt?.active
      const waiting = active?.interaction
      if (
        !attempt ||
        !active ||
        active.id !== command.commandId ||
        !waiting ||
        waiting.request.requestId !== command.requestId
      ) {
        throw new Error('No matching request in the live node agent')
      }
      const lifetime = AbortSignal.any([signal, waiting.signal])
      lifetime.throwIfAborted()
      const { response } = command
      const { request } = waiting
      if (response.kind === 'answer' && request.kind === 'task.question') {
        delete active.interaction
        waiting.accept(response.text)
        return
      }
      if (
        response.kind !== 'git' ||
        request.kind !== 'task.git' ||
        request.verb !== response.verb ||
        request.message !== response.message
      ) {
        throw new Error('Response does not match the live node request')
      }
      delete active.interaction
      try {
        if (response.verb === 'commit' && (await attempt.checkout.guard(lifetime)).length !== 0) {
          throw new Error('Node checkpoint changes protected check tooling')
        }
        const sha =
          response.verb === 'merge-base'
            ? await attempt.checkout.mergeBase(lifetime)
            : await attempt.checkout.checkpoint(response.message ?? 'Amagi checkpoint', lifetime)
        lifetime.throwIfAborted()
        waiting.accept(sha)
        return sha
      } catch (error) {
        waiting.refuse(error)
        throw error
      }
    }
    if (command.kind === 'prepare') {
      if (attempt !== undefined) throw new Error('node workspace is already allocated')
      const worker = Object.hasOwn(config.workers, lease.workerId)
        ? config.workers[lease.workerId]
        : undefined
      if (
        worker === undefined ||
        !Object.hasOwn(config.profiles, worker) ||
        !Object.hasOwn(config.repos, lease.repo)
      ) {
        throw new Error('node lease repository or worker is not configured')
      }
      const profile = config.profiles[worker]
      if (
        profile === undefined ||
        (lease.workerKind !== undefined && profile.kind !== lease.workerKind)
      )
        throw new Error('invalid node worker profile')
      attempt = {
        lease: { ...lease },
        checkout: new NodeCheckout(mkdtempSync(`${root()}/lease-`), lease.base),
        profile: { ...profile },
        sessions: new Map(),
        restored: new Map(),
        uploaded: new Map(),
        replyRounds: new Set(),
      }
      attempts.set(lease.leaseId, attempt)
    }
    if (attempt === undefined || attempt.stopping !== undefined || attempt.active !== undefined) {
      throw new Error('node workspace is unavailable')
    }
    const current = attempt
    const abort = new AbortController()
    const active: Active = {
      id,
      kind: command.kind,
      abort,
      task: Promise.resolve().then(() =>
        execute(current, active, command, emit, AbortSignal.any([signal, abort.signal])),
      ),
    }
    current.active = active
    try {
      return await active.task
    } catch (error) {
      if (command.kind === 'prepare') await stop(lease)
      throw error
    } finally {
      if (current.active === active) delete current.active
    }
  }

  return {
    async hello() {
      const directory = root()
      const repoSetup = Object.fromEntries(
        Object.keys(config.repos).map((repo) => {
          const setup = config.projects[repo]?.setup
          return [
            repo,
            setup === undefined ? null : createHash('sha256').update(setup).digest('hex'),
          ]
        }),
      )
      const checks = new Map<string, Promise<{ ready: boolean; reason?: string }>>()
      const [baseEntries, workers] = await Promise.all([
        Promise.all(
          Object.entries(config.repos).map(async ([repo, mirror]) => {
            const bases = await nodeMirrorBases(
              mirror,
              directory,
              AbortSignal.timeout(30_000),
            ).catch(() => [])
            return [repo, bases] as const
          }),
        ),
        Promise.all(
          Object.entries(config.workers).map(async ([id, name]) => {
            const profile = config.profiles[name]
            if (profile === undefined)
              return { id, ready: false, reason: 'Worker profile is not configured' }
            let probe = checks.get(name)
            if (probe === undefined) {
              probe = runtime.harnessStatus(profile, config).catch(() => ({
                ready: false,
                reason: 'Harness readiness check failed',
              }))
              checks.set(name, probe)
            }
            const status = await probe
            const reason = status.reason
              ?.replace(/\p{Cc}/gu, ' ')
              .trim()
              .slice(0, 256)
            return { id, kind: profile.kind, ready: status.ready, ...(reason ? { reason } : {}) }
          }),
        ),
      ])
      const repoBases = Object.fromEntries(baseEntries.filter(([, bases]) => bases.length > 0))
      const modelKinds = [
        ...new Set(Object.values(config.profiles).map((profile) => profile.kind)),
      ] as NodeHarnessKind[]
      const modelEntries =
        runtime.listModels === undefined
          ? []
          : await Promise.all(
              modelKinds.map(async (kind) => {
                const listed = await runtime.listModels?.(kind).catch(() => [])
                return [kind, listed ?? []] as const
              }),
            )
      const models = Object.fromEntries(modelEntries.filter(([, listed]) => listed.length > 0))
      const repos =
        runtime.fetchBundle !== undefined ? Object.keys(config.repos) : Object.keys(repoBases)
      return {
        repos,
        ...(Object.keys(repoBases).length > 0 ? { repoBases } : {}),
        repoSetup,
        workers,
        ...(Object.keys(models).length > 0 ? { models } : {}),
      }
    },
    run: (lease, host, signal) => runTask(lease, host, signal),
    async resume(lease, signal) {
      const resume = resumes.get(lease.leaseId)
      if (resume === undefined) throw new Error('lease is not parked on this node')
      await resume(signal)
    },
    command: runCommand,
    stop,
    step: (lease) => runners.get(lease.leaseId)?.currentWorkflowStep() ?? null,
    intervene(lease, request) {
      runners.get(lease.leaseId)?.intervene(lease.taskId, request)
    },
    async reconcile() {
      if (attempts.size !== 0) throw new Error('cannot reconcile while node workspaces are active')
      await runtime.reconcile(config)
      await runtime.removeHarnessState(config)
      const directory = root()
      for (const entry of readdirSync(directory)) {
        if (/^(?:lease|seed)-[A-Za-z0-9]{6}$/.test(entry))
          removeNodeAttempt(`${directory}/${entry}`)
      }
      await runtime.ready(config)
    },
  }
}
