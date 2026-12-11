import type { Workspace, Workspaces } from '@amagi/core'
import { Hono } from 'hono'

export function createSeatRoutes({
  workspaces,
  runnerFor,
}: {
  workspaces: Workspaces
  runnerFor: (repo: string) => import('@amagi/core').RunServiceApi | undefined
}) {
  return new Hono().get('/api/seats', async (c) => {
    type Holder = {
      repo: string
      taskId?: string
      /** The task's current attempt, which keys its agent log. */
      attempt?: number
      title?: string
      status?: string
      since?: number | null
    }
    type QueuedTask = {
      repo: string
      taskId: string
      title: string
      status: string
      since: number | null
    }
    const workspace = (key: string): Workspace | null => {
      const lookup = workspaces.lookup(key)
      return lookup.status === 'ready' ? lookup.workspace : null
    }
    const configured = new Set<string>()
    for (const entry of workspaces.list()) {
      const ws = workspace(entry.key)
      if (ws === null) continue
      const implementSeat = ws.config.harness.implement.seat ?? ws.config.harness.implement.kind
      configured.add(implementSeat)
    }

    const holders = new Map<string, Holder>()
    const waiters = new Map<string, QueuedTask[]>()
    const setHolder = (seat: string | undefined, holder: Holder): void => {
      if (seat !== undefined && !holders.has(seat)) holders.set(seat, holder)
    }
    const addWaiter = (seat: string | undefined, waiter: QueuedTask): void => {
      if (seat === undefined) return
      const queue = waiters.get(seat) ?? []
      if (!queue.some((entry) => entry.repo === waiter.repo && entry.taskId === waiter.taskId)) {
        queue.push(waiter)
      }
      waiters.set(seat, queue)
    }

    const runners = workspaces.list().flatMap((entry) => {
      const service = runnerFor(entry.key)
      return service === undefined ? [] : [{ repo: entry.key, service }]
    })
    const statuses = await Promise.all(runners.map(({ service }) => service.status()))

    for (const [index, { repo }] of runners.entries()) {
      const status = statuses[index]
      if (status === undefined) continue
      for (const taskId of status.running) {
        const task = status.tasks[taskId]
        const ws = workspace(repo)
        const projected = ws?.store.task(taskId)
        const taskStatus = projected?.state ?? 'running'
        if (task?.waitingOnSeat) {
          addWaiter(task.seat, {
            repo,
            taskId,
            title: task?.title ?? projected?.title ?? taskId,
            status: taskStatus,
            since: task.waitingSince ?? status.startedAt[taskId] ?? null,
          })
        } else {
          setHolder(task?.seat, {
            repo,
            taskId,
            attempt: projected?.attempt ?? 1,
            title: task?.title ?? projected?.title ?? taskId,
            status: taskStatus,
            since: task?.agentStartedAt ?? status.startedAt[taskId] ?? null,
          })
        }
      }
    }
    for (const { key: repo } of workspaces.list()) {
      const ws = workspace(repo)
      if (ws === null) continue
      for (const chat of ws.store.activeChatAgents()) {
        const startedAt = ws.store
          .events({ taskId: chat.taskId, limit: 100_000 })
          .filter((event) => event.type === 'agent.started' && event.role === 'chat')
          .at(-1)?.ts
        const task = ws.store.task(chat.taskId)
        setHolder(chat.seat, {
          repo,
          taskId: chat.taskId,
          attempt: task?.attempt ?? 1,
          title: task?.title ?? chat.taskId,
          status: 'chat',
          since: startedAt ?? null,
        })
      }
    }

    return c.json({
      seats: [...new Set([...configured, ...holders.keys(), ...waiters.keys()])]
        .sort()
        .map((seat) => ({
          seat,
          state: holders.has(seat) ? 'held' : 'free',
          holder: holders.get(seat) ?? null,
          waiters: waiters.get(seat) ?? [],
        })),
    })
  })
}
