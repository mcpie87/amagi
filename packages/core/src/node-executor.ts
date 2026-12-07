import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync } from 'node:fs'
import { ATTACHMENTS_DIR } from './attachments.ts'
import type { AgentProcess } from './drivers/types.ts'
import { AgentEvent, CheckResult } from './events.ts'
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
import type { NativeNodeProfile, NodeConfig } from './node-config.ts'
import { nodeHarnessStatus, removeNodeHarnessState, startNodeAgent } from './node-harness.ts'
import type { NodeLease } from './node-registry.ts'
import {
  assertNodeSandbox,
  createNodeSandbox,
  type NodeSandbox,
  reconcileNodeSandboxes,
} from './node-sandbox.ts'
import type { NodeExecutor } from './node-service.ts'
import {
  jsonBytes,
  type NodeInteraction,
  nodeJson,
  type WorkspaceCommand,
} from './node-workspace-wire.ts'
import { TASK_SCRATCH_DIR, type WorkspaceAgentRequest } from './task-workspace.ts'

const MAX_REPORT_TEXT = 4000
const MAX_EVENT_BYTES = 48 * 1024
const MAX_REPLIES_BYTES = 1024 * 1024

type Runtime = {
  ready: typeof assertNodeSandbox
  sandbox: typeof createNodeSandbox
  reconcile: typeof reconcileNodeSandboxes
  startAgent: typeof startNodeAgent
  harnessStatus: typeof nodeHarnessStatus
  removeHarnessState: typeof removeNodeHarnessState
}

const realRuntime: Runtime = {
  ready: assertNodeSandbox,
  sandbox: createNodeSandbox,
  reconcile: reconcileNodeSandboxes,
  startAgent: startNodeAgent,
  harnessStatus: nodeHarnessStatus,
  removeHarnessState: removeNodeHarnessState,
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
  profile: NativeNodeProfile
  sessions: Map<string, Pick<WorkspaceAgentRequest, 'role' | 'permissions'>>
  replyRounds: Set<number>
  sandbox?: NodeSandbox
  active?: Active
  stopping?: Promise<void>
}

type Emit = Parameters<NodeExecutor['run']>[3]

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

export function makeNodeExecutor(config: NodeConfig, runtime: Runtime = realRuntime): NodeExecutor {
  const attempts = new Map<string, Attempt>()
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
    const sameRole = (known: Pick<WorkspaceAgentRequest, 'role' | 'permissions'>) =>
      known.role === request.role && known.permissions === request.permissions
    if (sessionId !== null) {
      const known = attempt.sessions.get(sessionId)
      if (known === undefined || !sameRole(known))
        throw new Error('session is not available for this workspace and role')
    }
    const proc = await runtime.startAgent(
      attempt.profile,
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
    )
    active.process = proc
    const done = proc.done
    void done.catch(() => undefined)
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
      await checkout.prepare(mirror, command.branch, signal)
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
      case 'replies.prepare': {
        const path = replyPath(command.round)
        removeWorkspaceFile(checkout.cwd, path)
        writeWorkspaceEntry(
          checkout.cwd,
          `${path}.schema.json`,
          Buffer.from(JSON.stringify(command.schema)),
        )
        attempt.replyRounds.add(command.round)
        return { agentPath: `/workspace/${path}` }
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
            if (profile.kind === 'agy') {
              return {
                id,
                kind: profile.kind,
                ready: false,
                reason:
                  'Antigravity CLI tool isolation has not been qualified for native subscription credentials',
              }
            }
            let probe = checks.get(name)
            if (probe === undefined) {
              probe = runtime.harnessStatus(profile, config).catch(() => ({
                ready: false,
                reason: 'Native subscription readiness check failed',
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
      return { repos: Object.keys(repoBases), repoBases, repoSetup, workers }
    },
    async run(lease, id, command, emit, signal) {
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
          profile.kind === 'agy' ||
          (lease.workerKind !== undefined && profile.kind !== lease.workerKind)
        )
          throw new Error('invalid node worker profile')
        attempt = {
          lease: { ...lease },
          checkout: new NodeCheckout(mkdtempSync(`${root()}/lease-`), lease.base),
          profile: { ...profile },
          sessions: new Map(),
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
    },
    stop,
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
