import { afterEach, expect, test } from 'bun:test'
import {
  type GateRef,
  openDatabase,
  pidAlive,
  Store,
  type Tracker,
  type TrackerCapabilities,
  type TrackerTask,
} from '@amagi/core'
import { type OrphanRecovery, recoverOrphanedRuns } from './orphan-recovery.ts'

class FakeTracker implements Tracker {
  readonly kind = 'fake'
  readonly leaseTtlMs = 300_000
  readonly capabilities: TrackerCapabilities = { create: false, edit: false, dependencies: false }
  released: string[] = []

  async ready(): Promise<TrackerTask[]> {
    return []
  }
  async claim(): Promise<TrackerTask | null> {
    return null
  }
  async get(): Promise<TrackerTask | null> {
    return null
  }
  async createTask(): Promise<TrackerTask> {
    throw new Error('unsupported')
  }
  async updateTask(): Promise<TrackerTask> {
    throw new Error('unsupported')
  }
  async heartbeat(): Promise<boolean> {
    return true
  }
  async comment(): Promise<void> {}
  async setStatus(): Promise<void> {}
  async release(id: string): Promise<void> {
    this.released.push(id)
  }
  async close(): Promise<void> {}
  async openGate(): Promise<GateRef> {
    return { id: 'gate-1', advisory: false }
  }
  async gateResolved(): Promise<boolean> {
    return true
  }
  async resolveGate(): Promise<void> {}
}

const recoveries: OrphanRecovery[] = []
const agents: ReturnType<typeof Bun.spawn>[] = []

afterEach(() => {
  for (const recovery of recoveries.splice(0)) recovery.stop()
  for (const agent of agents.splice(0)) agent.kill()
})

function setup() {
  const store = new Store(openDatabase(':memory:'))
  const tracker = new FakeTracker()
  store.append('bd-1', { type: 'task.claimed', title: 'work', tracker: 'fake' })
  store.append('bd-1', { type: 'task.state', from: 'claimed', to: 'worktree_ready' })
  store.append('bd-1', { type: 'task.state', from: 'worktree_ready', to: 'implementing' })
  const recover = () => {
    const recovery = recoverOrphanedRuns(
      { key: 'repo1', store, tracker },
      { pollMs: 20, liveRuns: () => [] },
    )
    recoveries.push(recovery)
    return recovery
  }
  return { store, tracker, recover }
}

/** A stand-in harness process the previous server spawned and never saw exit. */
function orphanedAgent(store: Store): ReturnType<typeof Bun.spawn> {
  const agent = Bun.spawn(['sleep', '30'])
  agents.push(agent)
  store.append('bd-1', {
    type: 'agent.started',
    role: 'implement',
    harness: 'claude',
    model: null,
    effort: null,
    cwd: '/tmp/wt',
    resumed: false,
    pid: agent.pid,
  })
  return agent
}

async function until(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

test('a task without a surviving agent is reclaimed at startup', async () => {
  const { store, tracker, recover } = setup()

  await recover().ready

  expect(tracker.released).toEqual(['bd-1'])
  expect(store.task('bd-1')?.state).toBe('queued')
})

test('a task whose agent outlived the server is reclaimed only once the agent exits', async () => {
  const { store, tracker, recover } = setup()
  const agent = orphanedAgent(store)

  await recover().ready
  await Bun.sleep(100)
  expect(tracker.released).toEqual([])
  expect(store.task('bd-1')?.state).toBe('implementing')

  agent.kill()
  await until(() => tracker.released.length > 0)
  expect(tracker.released).toEqual(['bd-1'])
  expect(store.task('bd-1')?.state).toBe('queued')
})

test('a recycled pid does not hold the task', async () => {
  const { store, tracker, recover } = setup()
  orphanedAgent(store)
  // The recorded agent started a minute before the process now holding its pid.
  store.db
    .query(`update events set ts = ? where task_id = 'bd-1' and type = 'agent.started'`)
    .run(Date.now() - 60_000)

  await recover().ready

  expect(tracker.released).toEqual(['bd-1'])
})

test('stopping the task kills the surviving agent and hands the claim back', async () => {
  const { store, tracker, recover } = setup()
  const agent = orphanedAgent(store)

  await recover().ready
  store.append('bd-1', { type: 'task.state', from: 'implementing', to: 'cancelled' })

  await until(() => !pidAlive(agent.pid))
  await until(() => tracker.released.length > 0)
  expect(tracker.released).toEqual(['bd-1'])
  expect(store.task('bd-1')?.state).toBe('cancelled')
})
