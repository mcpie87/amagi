import { AsyncQueue } from './async-queue.ts'
import type { AgentOutcome } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import type { AgentEvent, CheckResult } from './events.ts'
import type { NodeLease } from './node-registry.ts'
import type { NodeInteraction, WorkspaceCommand } from './node-workspace-wire.ts'
import { askQuestion, NODE_QUESTION_PREFIX } from './questions.ts'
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
import type { SetupReport } from './worktree.ts'

type Observation = AgentEvent | SetupReport | NodeInteraction

/** Runs one workspace command in the node executor, reporting its progress to `observe`. */
export type WorkspaceTransport = (
  id: string,
  command: WorkspaceCommand,
  signal: AbortSignal,
  observe: (value: Observation) => Promise<void>,
) => Promise<unknown>

export const NODE_QUESTION_PARKED =
  'Your question is recorded for a human. End your turn now with a short summary of where you stopped: the answer arrives as your next message.'

/**
 * The task workspace a node-side workflow run drives, backed by the node executor.
 * An agent question is recorded and the agent told to end its turn, so the runner
 * parks the task and resumes the session with the answer.
 */
export function createNodeTaskWorkspace(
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
    observe: (value: Observation) => Promise<void> = ignore,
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
      try {
        if (verb === 'commit' && !write) throw new Error('This agent cannot write checkpoints')
        const sha = await command<string>(
          { ...base, response: { kind: 'git', verb, message } },
          signal,
        )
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
