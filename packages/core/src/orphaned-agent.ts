import type { AgentRole } from './events.ts'
import type { Exec } from './exec.ts'
import { pidAlive, processStartedAt } from './process.ts'
import type { Store } from './store/store.ts'

/** A harness process a task runner spawned, as recorded on its `agent.started`. */
export type UnfinishedAgent = {
  pid: number
  role: AgentRole
  /** When `agent.started` was recorded, shortly after the process spawned. */
  startedAt: number
}

/** `ps` reports elapsed time to the second, so the computed start can land just after the event. */
const START_SLACK_MS = 2_000

/**
 * The agent the task's current claim spawned and never saw exit. A server
 * that dies mid-run (a `bun --watch` restart) does not take its harness
 * process with it, and records no `agent.exited` for it.
 */
export function unfinishedAgent(store: Store, taskId: string): UnfinishedAgent | null {
  let agent: UnfinishedAgent | null = null
  for (const event of store.events({ taskId, limit: 1_000_000 })) {
    if (event.type === 'task.claimed') {
      agent = null
    } else if (event.type === 'agent.started' && event.pid !== undefined) {
      agent = { pid: event.pid, role: event.role, startedAt: event.ts }
    } else if (event.type === 'agent.exited' && event.role === agent?.role) {
      agent = null
    }
  }
  return agent
}

/**
 * Whether the recorded agent is still running. A process that started after
 * the agent did holds a recycled pid and is someone else's.
 */
export async function agentStillRunning(agent: UnfinishedAgent, run?: Exec): Promise<boolean> {
  if (!pidAlive(agent.pid)) return false
  const startedAt = await processStartedAt(agent.pid, run)
  return startedAt !== null && startedAt <= agent.startedAt + START_SLACK_MS
}
