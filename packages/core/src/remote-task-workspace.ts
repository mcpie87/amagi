import { setTimeout as delay } from 'node:timers/promises'
import { AsyncQueue } from './async-queue.ts'
import type { AgentOutcome, Tracker } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import type { AgentEvent, CheckResult } from './events.ts'
import { NODE_LEASE_TTL_MS, type NodeLease, type NodeRegistry } from './node-registry.ts'
import {
  NODE_MAX_RESULT_BYTES,
  type NodeInteraction,
  type NodeObservation,
  type WorkspaceCommand,
} from './node-workspace-wire.ts'
import type { Store } from './store/store.ts'
import {
  MAX_WORKSPACE_DELTA_BYTES,
  type NodeTaskWorkspace,
  TASK_SCRATCH_DIR,
  type TaskWorkspaceBackend,
  type WorkspaceAgentRequest,
  type WorkspaceAttachment,
  type WorkspaceDelta,
} from './task-workspace.ts'

export const NODE_QUESTION_PREFIX = 'node-question-'

export class NodeExecutionLostError extends Error {
  constructor(nodeId: string, reason: string) {
    super(`Execution node ${nodeId} lost its lease: ${reason}`)
    this.name = 'NodeExecutionLostError'
  }
}

type Observation = Extract<NodeObservation, { kind: 'command.event' }>['value']
type Options = { store: Store; tracker: Tracker; questionTimeoutMs: number; pollMs?: number }

export function createRemoteTaskWorkspace(
  registry: NodeRegistry,
  pin: NodeLease,
  options: Options,
) {
  const { store, tracker, questionTimeoutMs, pollMs = 100 } = options
  const { leaseId, nodeId, taskId } = pin
  let runSignal: AbortSignal | undefined
  let closePending: Promise<void> | undefined
  const cancel = () => {
    registry.cancel(leaseId)
  }

  function lease(allowReleased = false) {
    const current = registry.readLease(leaseId)
    if (
      !current ||
      current.nodeId !== nodeId ||
      current.repo !== pin.repo ||
      current.taskId !== taskId ||
      current.attempt !== pin.attempt ||
      current.workspaceId !== pin.workspaceId ||
      current.base !== pin.base ||
      current.workerId !== pin.workerId ||
      current.seatKey !== pin.seatKey ||
      (current.state !== 'offered' &&
        current.state !== 'active' &&
        !(allowReleased && current.state === 'succeeded'))
    ) {
      throw new NodeExecutionLostError(nodeId, current?.cancelReason ?? 'not active')
    }
    return current
  }

  async function result<T>(
    id: string,
    cursor: number,
    signal: AbortSignal,
    observe?: (value: Observation) => void | Promise<void>,
    releasing = false,
  ): Promise<T> {
    const chunks: Buffer[] = []
    let bytes = 0
    for (;;) {
      signal.throwIfAborted()
      lease(releasing)
      const page = registry.readEvents(leaseId, cursor)
      for (const { seq, event } of page) {
        cursor = seq
        if (event.commandId !== id) continue
        switch (event.kind) {
          case 'command.event':
            await observe?.(event.value)
            break
          case 'command.chunk': {
            bytes += Buffer.byteLength(event.data, 'base64')
            if (bytes > NODE_MAX_RESULT_BYTES) throw new Error('Node command result exceeds limit')
            chunks.push(Buffer.from(event.data, 'base64'))
            break
          }
          case 'command.done':
            signal.throwIfAborted()
            lease(releasing)
            return (
              chunks.length === 0
                ? event.value
                : JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
            ) as T
          case 'command.failed':
            throw new Error(event.message)
        }
      }
      if (page.length === 0) await delay(pollMs, undefined, { signal })
    }
  }

  function command<T>(
    op: WorkspaceCommand,
    signal = runSignal ?? new AbortController().signal,
    observe?: (value: Observation) => void | Promise<void>,
  ) {
    signal.throwIfAborted()
    const { eventCursor } = lease()
    const id = registry.sendCommand(leaseId, op)
    return result<T>(id, eventCursor, signal, observe, op.kind === 'release')
  }

  function close(): Promise<void> {
    closePending ??= (async () => {
      runSignal?.removeEventListener('abort', cancel)
      const live = registry.readLease(leaseId)
      if (!live || live.terminal || live.state === 'quarantined') return
      if (!runSignal || runSignal.aborted) {
        cancel()
        return
      }
      try {
        await command<void>({ kind: 'release' }, AbortSignal.timeout(NODE_LEASE_TTL_MS))
      } catch (error) {
        cancel()
        if (!(error instanceof NodeExecutionLostError)) throw error
      }
    })()
    return closePending
  }

  async function interact(
    agentId: string,
    event: NodeInteraction,
    request: WorkspaceAgentRequest,
    signal: AbortSignal,
  ) {
    const task = store.task(taskId)
    if (task?.executionNode?.workspaceId !== pin.workspaceId) return
    const write = request.role === 'implement' && request.permissions === 'workspace-write'
    const base = { kind: 'task.respond' as const, commandId: agentId, requestId: event.requestId }
    if (event.kind === 'task.git') {
      const { requestId, verb, message } = event
      store.append(taskId, { type: 'node.git.request', requestId, verb, message })
      try {
        if (verb === 'commit' && !write) throw new Error('This agent cannot write checkpoints')
        const sha = await command<string>(
          { ...base, response: { kind: 'git', verb, message } },
          signal,
        )
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error('Invalid node Git result')
        store.append(taskId, { type: 'node.git.finished', requestId, ok: true, result: sha })
        if (verb === 'commit') {
          store.append(taskId, {
            type: 'commit.created',
            sha,
            subject: message ?? 'Amagi checkpoint',
          })
        }
      } catch (error) {
        store.append(taskId, {
          type: 'node.git.finished',
          requestId,
          ok: false,
          result: errMsg(error),
        })
        if (signal.aborted || error instanceof NodeExecutionLostError) throw error
      }
      return
    }
    if (!write || request.phase !== 'implement' || task.state !== 'implementing') return
    const questionId = `${NODE_QUESTION_PREFIX}${event.requestId}`
    const { question, options } = event
    const ref = await tracker
      .openGate(taskId, { id: questionId, text: question, options })
      .catch(() => null)
    let answered = false
    try {
      signal.throwIfAborted()
      lease()
      if (store.task(taskId)?.state !== 'implementing') return
      store.append(taskId, {
        type: 'question.asked',
        questionId,
        question,
        options,
        gateRef: ref?.id ?? null,
      })
      store.append(taskId, { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })
      const deadline = performance.now() + questionTimeoutMs
      let text: string | null = null
      while (performance.now() < deadline) {
        signal.throwIfAborted()
        lease()
        const value = store.question(questionId)
        if (value?.answer != null) {
          answered = true
          text = value.answer
          break
        }
        if (value?.resolvedAt != null) break
        await delay(pollMs, undefined, { signal })
      }
      if (!answered) store.append(taskId, { type: 'question.timedout', questionId })
      if (store.task(taskId)?.state === 'awaiting_answer') {
        store.append(taskId, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })
      }
      await command<void>(
        {
          ...base,
          response: {
            kind: 'answer',
            text: text?.slice(0, 8192) || 'No answer arrived before the deadline.',
          },
        },
        signal,
      )
    } finally {
      const remaining = store.question(questionId)
      if (remaining !== null && remaining.resolvedAt === null) {
        store.append(taskId, { type: 'question.timedout', questionId })
      }
      if (!answered && ref !== null) await tracker.resolveGate(ref).catch(() => undefined)
    }
  }

  async function startAgent(
    sessionId: string | null,
    request: WorkspaceAgentRequest,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    const { eventCursor } = lease()
    const id = registry.sendCommand(leaseId, { kind: 'agent', sessionId, request })
    const events = new AsyncQueue<AgentEvent>()
    let exited = false
    const done = result<AgentOutcome>(id, eventCursor, signal, (value) => {
      if (!('kind' in value)) throw new Error('Unexpected setup report from a node agent')
      if (value.kind === 'task.question' || value.kind === 'task.git') {
        return interact(id, value, request, signal)
      }
      events.push(value)
    }).finally(() => {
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
        try {
          await command<void>({ kind: 'agent.kill', commandId: id }, signal)
        } catch (error) {
          if (!exited && !signal.aborted && !(error instanceof NodeExecutionLostError)) throw error
        }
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
          content:
            content === null
              ? null
              : Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString(
                  'base64',
                ),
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
    terminal: (cmd, env, signal) =>
      command<{ exitCode: number; output: string }>(
        { kind: 'terminal', command: cmd, ...(env === undefined ? {} : { env }) },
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
    release: close,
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
      runSignal = input.signal
      try {
        input.signal.throwIfAborted()
        runSignal.addEventListener('abort', cancel, { once: true })
        if (input.setupCommand !== null) input.onSetupStarted(input.setupCommand)
        await command<void>(
          { kind: 'prepare', branch: input.branch, setupCommand: input.setupCommand },
          input.signal,
          (value) => {
            if ('kind' in value || input.setupCommand !== value.command) {
              throw new Error('Node setup report does not match the approved command')
            }
            input.onSetupFinished(value)
          },
        )
        return workspace
      } catch (error) {
        runSignal.removeEventListener('abort', cancel)
        cancel()
        throw error
      }
    },
  }

  return {
    backend,
    close,
    assertLive: () => {
      lease()
    },
  }
}
