import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { ATTACHMENTS_DIR } from './attachments.ts'
import { CheckResult } from './events.ts'
import {
  nodeAttemptRoot,
  readWorkspaceFile,
  removeNodeAttempt,
  removeWorkspaceFile,
  workspaceAttachments,
  writeWorkspaceEntry,
} from './node-checkout.ts'
import { NodeCheckout } from './node-checkout-workspace.ts'
import type { NodeConfig } from './node-config.ts'
import {
  MAX_REPLIES_BYTES,
  MAX_REPORT_TEXT,
  type NodeSandbox,
  nodeHello,
  type Runtime,
  realRuntime,
} from './node-executor-host.ts'
import {
  type Active,
  type Attempt,
  assertPin,
  type Emit,
  emitAgent,
  killAgent,
  type RunCommand,
  replyPath,
  runNodeTask,
} from './node-executor-run.ts'
import type { WorkspaceCommand } from './node-protocol.ts'
import type { NodeLease } from './node-registry.ts'
import type { NodeExecutor } from './node-service.ts'
import type { Runner } from './runner.ts'
import type { WorkspaceAgentRequest } from './task-workspace.ts'

export function makeNodeExecutor(
  config: NodeConfig,
  runtime: Runtime = realRuntime,
): NodeExecutor & { command: RunCommand } {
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

  async function reported(sandbox: NodeSandbox, command: string, signal: AbortSignal) {
    const start = performance.now()
    const { exitCode, stdout, stderr } = await sandbox.run(command, { signal })
    return {
      command,
      exitCode,
      durationMs: performance.now() - start,
      output: `${stdout}${stderr}`.slice(-MAX_REPORT_TEXT),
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
      const fetchBundle = runtime.fetchBundle
      if (!existsSync(mirror) && fetchBundle !== undefined) {
        await checkout.prepareFromBundle(
          await fetchBundle(config, lease.leaseId, signal),
          command.branch,
          signal,
        )
      } else {
        await checkout.prepare(mirror, command.branch, signal)
      }
      const sandbox = await runtime.sandbox(config, lease, checkout.cwd, signal)
      attempt.sandbox = sandbox
      signal.throwIfAborted()
      if (setup !== null) {
        const report = await reported(sandbox, setup, signal)
        await emit(report)
        if (report.exitCode !== 0) throw new Error('node project setup failed')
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
          results.push(CheckResult.parse(await reported(sandbox, check, signal)))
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
    hello: () => nodeHello(config, runtime, root()),
    run: (lease, host, signal) =>
      runNodeTask({ config, runtime, attempts, resumes, runners, runCommand }, lease, host, signal),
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
      for (const entry of readdirSync(directory).filter((entry) =>
        /^(?:lease|seed)-[A-Za-z0-9]{6}$/.test(entry),
      ))
        removeNodeAttempt(`${directory}/${entry}`)
    },
  }
}
