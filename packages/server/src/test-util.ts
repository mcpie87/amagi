import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Config,
  type GateRef,
  openDatabase,
  type PrDriver,
  type Question,
  type RunnerStatus,
  type RunServiceApi,
  Store,
  saveRegistry,
  type Tracker,
  type TrackerCapabilities,
  type TrackerStatus,
  type TrackerTask,
  Workspaces,
} from '@amagi/core'

export type TestWorkspaces = {
  workspaces: Workspaces
  stores: Record<string, Store>
  store: (key: string) => Store
  cleanup: () => void
}

export type TestWorkspacesOptions = {
  /** Injects a fake tracker into every workspace. */
  trackerFor?: ((config: Config, path: string) => Tracker) | undefined
  /** Injects a fake forge driver into every workspace. */
  forgeFor?: (config: Config, path: string) => PrDriver | null
}

/**
 * A Workspaces backed by a throwaway registry file and in-memory stores, so
 * server tests exercise the real repo resolution path without touching disk
 * state or real databases.
 */
export function testWorkspaces(keys: string[], opts: TestWorkspacesOptions = {}): TestWorkspaces {
  const dir = mkdtempSync(join(tmpdir(), 'amagi-test-'))
  const registryFile = join(dir, 'registry.json')
  const stores: Record<string, Store> = {}
  for (const key of keys) {
    const configDir = join(dir, key, '.amagi')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'config.toml'), '')
  }
  saveRegistry(
    keys.map((key) => ({
      key,
      name: key,
      path: join(dir, key),
      workers: true,
      watchers: true,
      gitIdentity: null,
    })),
    registryFile,
  )
  const workspaces = new Workspaces({
    registryPath: registryFile,
    storeFor: (key) => {
      stores[key] ??= new Store(openDatabase(':memory:'))
      return stores[key]
    },
    trackerFor: opts.trackerFor,
    ...(opts.forgeFor === undefined ? {} : { forgeFor: opts.forgeFor }),
  })
  for (const key of keys) workspaces.get(key)
  return {
    workspaces,
    stores,
    store: (key: string) => {
      const s = stores[key]
      if (s === undefined) throw new Error(`no store for ${key}`)
      return s
    },
    cleanup: () => {
      for (const store of Object.values(stores)) store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export async function waitFor<T>(
  description: string,
  probe: () => T | null | undefined | Promise<T | null | undefined>,
): Promise<T> {
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline) {
    const value = await probe()
    if (value != null) return value
    // The controller and the child process poll independently.
    await Bun.sleep(30)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

/** In-memory Tracker stub recording claims, closes, comments and gate resolutions. */
export class FakeTracker implements Tracker {
  readonly kind = 'fake'
  readonly leaseTtlMs = 300_000
  readonly capabilities: TrackerCapabilities = { create: false, edit: false, dependencies: false }
  readonly closed: { id: string; reason?: string }[] = []
  readonly statuses: { id: string; status: TrackerStatus }[] = []
  readonly comments: { id: string; body: string }[] = []
  readonly released: string[] = []
  readonly opened: Question[] = []
  readonly resolved: string[] = []
  readonly open = new Set<string>()
  releaseError: Error | null = null
  issue: TrackerTask | null = null
  private resolvedGates = new Set<string>()

  setResolved(id: string): void {
    this.resolvedGates.add(id)
  }

  async ready(): Promise<TrackerTask[]> {
    return []
  }
  async claim(): Promise<TrackerTask | null> {
    return null
  }
  async get(id: string): Promise<TrackerTask | null> {
    if (this.issue !== null) return this.issue
    if (!this.open.has(id)) return null
    return { id, title: id, description: '', status: 'open', priority: null, type: null, url: null }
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
  async comment(id: string, body: string): Promise<void> {
    this.comments.push({ id, body })
  }
  async setStatus(id: string, status: TrackerStatus): Promise<void> {
    this.statuses.push({ id, status })
  }
  async release(id: string): Promise<void> {
    this.released.push(id)
    if (this.releaseError !== null) throw this.releaseError
  }
  async close(id: string, reason?: string): Promise<void> {
    this.closed.push(reason === undefined ? { id } : { id, reason })
  }
  async openGate(_id: string, question: Question): Promise<GateRef> {
    this.opened.push(question)
    return { id: 'gate-7', advisory: false }
  }
  async gateResolved(ref: GateRef): Promise<boolean> {
    return this.resolvedGates.has(ref.id)
  }
  async resolveGate(ref: GateRef): Promise<void> {
    this.resolved.push(ref.id)
  }
}

export function stubRunner(
  over: Partial<Omit<RunServiceApi, 'status'>> & { status?: Partial<RunnerStatus> } = {},
): RunServiceApi {
  const { status, ...rest } = over
  return {
    status: async () => ({
      name: 'repo1',
      available: true,
      capacity: 1,
      busySeats: 0,
      totalSeats: 1,
      running: [],
      startedAt: {},
      resources: {},
      queued: [],
      tasks: {},
      autoQueue: false,
      ...status,
    }),
    start: async () => ({ ok: true, taskId: 'bd-1' }),
    stop: async (id) => ({ ok: true, taskId: id }),
    retryNow: async () => ({ ok: true, taskId: 'bd-1' }),
    ...rest,
  }
}
