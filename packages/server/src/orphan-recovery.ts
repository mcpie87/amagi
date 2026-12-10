import {
  agentStillRunning,
  type Exec,
  errMsg,
  isTerminal,
  killTree,
  Lease,
  type LiveRun,
  loadLiveRuns,
  pidAlive,
  type Store,
  type TaskState,
  type Tracker,
  type UnfinishedAgent,
  unfinishedAgent,
} from '@amagi/core'

const STALLED_STATES: readonly TaskState[] = [
  'claimed',
  'worktree_ready',
  'implementing',
  'reviewing',
  'fixing',
  'awaiting_answer',
  'checks',
  'retrying',
  'committed',
]

export type OrphanRecoveryOptions = {
  /** How often a surviving agent is checked for exit. */
  pollMs?: number
  liveRuns?: () => LiveRun[]
  exec?: Exec
}

export type OrphanRecovery = {
  /** Settles once every stalled task is either reclaimed or being watched. */
  ready: Promise<void>
  stop(): void
}

const DEFAULT_POLL_MS = 5_000

/**
 * Releases tracker claims left by a previous server process so the operator
 * can start the tasks again in their preserved worktrees. Only safe on a fresh
 * server, which owns no runs yet.
 *
 * Tasks of a live `amagi run` CLI process are left alone. So is a task whose
 * agent outlived the previous server: reclaiming it would start a second agent
 * in the same worktree while the first keeps working and holds its seat.
 * Recovery keeps that task's lease alive until the agent exits, then reclaims
 * it for a manual restart. A task taken out of the
 * agent's hands meanwhile (stopped, reclaimed) gets the agent killed.
 */
export function recoverOrphanedRuns(
  workspace: { key: string; store: Store; tracker: Tracker },
  { pollMs = DEFAULT_POLL_MS, liveRuns = loadLiveRuns, exec }: OrphanRecoveryOptions = {},
): OrphanRecovery {
  const { store, tracker } = workspace
  const watched = new Map<string, { agent: UnfinishedAgent; lease: Lease }>()
  let stopped = false
  let timer: ReturnType<typeof setInterval> | null = null
  let polling = false

  const reclaim = async (taskId: string, reason: string): Promise<void> => {
    const task = store.task(taskId)
    const remote = task?.executionNode
    if (task?.tracker === 'amagi' || (task && remote !== undefined)) {
      if (isTerminal(task.state)) return
      const run = store
        .events({ taskId, withoutAgentLog: true, limit: 1_000_000 })
        .findLast(({ type }) => type === 'workflow.started' || type === 'workflow.finished')
      if (run?.type === 'workflow.started') {
        store.append(taskId, { type: 'workflow.finished', runSeq: run.seq, status: 'interrupted' })
      }
      for (const question of store.unansweredQuestions(taskId)) {
        store.append(taskId, { type: 'question.timedout', questionId: question.id })
      }
      store.append(taskId, {
        type: 'task.state',
        from: task.state,
        to: 'needs_human',
        reason:
          remote === undefined
            ? reason
            : `Execution node ${remote.nodeId} lost its lease: the controller restarted`,
      })
      return
    }
    try {
      await tracker.release(taskId)
    } catch (err) {
      console.warn(`recover ${taskId}: ${errMsg(err)}`)
      return
    }
    store.append(taskId, { type: 'task.reclaimed', reason })
  }

  const unwatch = (taskId: string): void => {
    watched.get(taskId)?.lease.stop()
    watched.delete(taskId)
    if (watched.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  const poll = async (): Promise<void> => {
    if (polling) return
    polling = true
    try {
      for (const [taskId, { agent, lease }] of watched) {
        if (stopped) return
        const state = store.task(taskId)?.state
        if (state === undefined || !STALLED_STATES.includes(state) || lease.isLost) {
          unwatch(taskId)
          await killTree(agent.pid).catch((err: unknown) =>
            console.warn(`recover ${taskId}: kill orphaned agent ${agent.pid}: ${errMsg(err)}`),
          )
          // A stop normally reaches a runner, which hands the claim back; here none runs.
          if (state === 'cancelled' && store.task(taskId)?.tracker !== 'amagi') {
            await tracker
              .release(taskId)
              .catch((err: unknown) => console.warn(`release ${taskId}: ${errMsg(err)}`))
          }
        } else if (!pidAlive(agent.pid)) {
          unwatch(taskId)
          await reclaim(
            taskId,
            'recovered after restart: the agent the previous server left running exited',
          )
        }
      }
    } finally {
      polling = false
    }
  }

  const ready = (async () => {
    const live = new Set(
      liveRuns()
        .filter((run) => run.repoKey === workspace.key && pidAlive(run.pid))
        .map((run) => run.taskId),
    )
    for (const task of store.stalledTasks(STALLED_STATES, Number.MAX_SAFE_INTEGER)) {
      if (stopped) return
      if (live.has(task.id)) continue
      if (store.task(task.id)?.executionNode !== undefined) {
        await reclaim(task.id, 'the controller restarted')
        continue
      }
      const agent = unfinishedAgent(store, task.id)
      if (agent !== null && (await agentStillRunning(agent, exec))) {
        if (stopped) return
        const lease = new Lease(
          store.task(task.id)?.tracker === 'amagi' ? null : tracker,
          store,
          task.id,
        )
        lease.start()
        watched.set(task.id, { agent, lease })
        timer ??= setInterval(() => void poll(), pollMs)
        continue
      }
      await reclaim(task.id, 'recovered at startup: the server restarted while it was running')
    }
  })()

  return {
    ready,
    stop() {
      stopped = true
      for (const taskId of [...watched.keys()]) unwatch(taskId)
    },
  }
}
