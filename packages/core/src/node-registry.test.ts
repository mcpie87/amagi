import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NODE_PROTOCOL_VERSION, NodeProtocolError } from './node-protocol.ts'
import {
  NODE_HEARTBEAT_TTL_MS,
  NODE_LEASE_TTL_MS,
  type NodeAttemptHost,
  type NodeLease,
  NodeRegistry,
} from './node-registry.ts'
import { workspaceCommand } from './node-workspace-wire.ts'

const ready = {
  version: NODE_PROTOCOL_VERSION,
  repos: ['repo-one', 'repo-two'],
  workers: [{ id: 'worker-one', ready: true }],
  slots: 2,
}
const pin = {
  repo: 'repo-one',
  taskId: 'bd-1',
  attempt: 1,
  workerId: 'worker-one',
  seat: 'seat',
  base: 'a'.repeat(40),
  workspaceId: 'workspace-1',
  profiles: [],
}
const spec = { task: { id: pin.taskId }, workflow: {}, config: {}, events: [] }
const host = (): NodeAttemptHost => ({
  spec: () => spec,
  events() {},
  async publish() {
    throw new Error('unexpected publish')
  },
  parked() {},
  ended() {},
  heartbeat: () => [],
  async tracker() {
    throw new Error('unexpected tracker call')
  },
  async upload() {
    throw new Error('unexpected upload')
  },
  snapshot() {
    throw new Error('unexpected snapshot')
  },
})
let registry: NodeRegistry
let now: number
let dir: string | undefined

const onClaim = new Map<string, (lease: NodeLease) => NodeAttemptHost>()

function open(path: string): NodeRegistry {
  const opened = new NodeRegistry(path, () => now)
  for (const repo of ['repo-one', 'repo-two']) {
    opened.claimQueued(repo, (lease, key) => {
      const make = onClaim.get(key as string)
      if (make === undefined) throw new Error(`no claimant for ${String(key)}`)
      return make(lease)
    })
  }
  return opened
}

function enqueue(
  task: Parameters<NodeRegistry['enqueue']>[0],
  make: (lease: NodeLease) => NodeAttemptHost,
): void {
  const key = `${task.repo}/${task.taskId}/${task.attempt}`
  registry.enqueue(task, key)
  onClaim.set(key, make)
}

beforeEach(() => {
  now = 100_000
  onClaim.clear()
  registry = open(':memory:')
})

afterEach(() => {
  registry.close()
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function register(id = 'node-one', repo = 'repo-one'): string {
  let token = ''
  registry.register({ id, repos: [repo], workers: ['worker-one'] }, (value) => {
    token = value
  })
  return token
}

function reject(status: NodeProtocolError['status'], call: () => unknown): void {
  try {
    call()
  } catch (error) {
    expect(error).toBeInstanceOf(NodeProtocolError)
    expect((error as NodeProtocolError).status).toBe(status)
    return
  }
  throw new Error(`expected a node protocol error with status ${status}`)
}

function claim(task: Parameters<NodeRegistry['enqueue']>[0] = pin, node = 'node-one'): NodeLease {
  enqueue(task, host)
  const result = registry.poll(node, {})
  if (result.kind !== 'run') throw new Error(`${node} did not claim ${task.taskId}`)
  return result.lease
}

function fileRegistry(): string {
  dir = mkdtempSync(join(tmpdir(), 'amagi-nodes-'))
  const path = join(dir, 'nodes.db')
  registry.close()
  registry = open(path)
  return path
}

test('enrollment rolls back on provisioning failure and stores verifier and token in a private db', () => {
  const path = fileRegistry()
  const identity = { id: 'node-one', repos: ['repo-one'], workers: ['worker-one'] }
  let failedToken = ''
  expect(() =>
    registry.register(identity, (token) => {
      failedToken = token
      throw new Error('provision failed')
    }),
  ).toThrow('provision failed')
  expect(registry.authenticate(identity.id, failedToken)).toBe(false)
  reject(400, () => registry.register({ ...identity, id: 'Bad ID' }, () => {}))
  registry.register({ id: 'node-empty', repos: [], workers: [] }, () => {})
  expect(registry.readCapabilities('node-empty')).toMatchObject({
    id: 'node-empty',
    allowedRepos: [],
    allowedWorkers: [],
  })
  const token = register()
  reject(409, () => register())
  const otherToken = register('node-two', 'repo-two')
  expect(token).not.toBe(otherToken)
  expect(registry.authenticate('node-one', token)).toBe(true)
  expect(registry.authenticate('node-one', otherToken)).toBe(false)
  expect(registry.authenticate('node-missing', token)).toBe(false)
  expect(registry.readCapabilities('node-one')?.token).toBe(token)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const db = new Database(path, { readonly: true })
  try {
    const row = db
      .query<{ verifier: Uint8Array; token: string | null }, []>(
        "select verifier, token from nodes where id = 'node-one'",
      )
      .get()
    expect(Buffer.from(row?.verifier ?? [])).toEqual(createHash('sha256').update(token).digest())
    expect(row?.token).toBe(token)
  } finally {
    db.close()
  }
  expect(registry.revoke('node-one')).toBe(true)
  expect(registry.readCapabilities('node-one')?.token).toBeNull()
})

test('negotiates version, intersects advertised capabilities with ACL, and requires readiness', () => {
  register()
  enqueue({ ...pin, taskId: 'bd-0', repo: 'repo-two' }, host)
  enqueue({ ...pin, taskId: 'bd-00', workerId: 'worker-other' }, host)
  enqueue(pin, host)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'hello-required' })
  reject(426, () => registry.hello('node-one', { ...ready, version: NODE_PROTOCOL_VERSION + 1 }))
  expect(
    registry.hello('node-one', {
      ...ready,
      workers: [
        { id: 'worker-one', ready: false },
        { id: 'worker-other', ready: true },
      ],
    }),
  ).toEqual({
    ...ready,
    repos: ['repo-one'],
    workers: [{ id: 'worker-one', ready: false }],
    draining: false,
  })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  registry.hello('node-one', ready)
  reject(426, () => registry.hello('node-one', { ...ready, version: NODE_PROTOCOL_VERSION + 1 }))
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'hello-required' })
  registry.hello('node-one', ready)
  now += NODE_HEARTBEAT_TTL_MS
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'hello-required' })
  registry.hello('node-one', ready)
  expect(registry.poll('node-one', {})).toMatchObject({ kind: 'run', lease: { taskId: 'bd-1' } })
})

test('reserves one lease per task and enforces per-node slot capacity', () => {
  register()
  register('node-two', 'repo-two')
  registry.hello('node-one', { ...ready, slots: 1 })
  registry.hello('node-two', ready)
  const one = claim()
  expect(one).toMatchObject({ nodeId: 'node-one', seatKey: 'seat', epoch: 1 })
  expect(registry.seats.get('seat')).toBe('node:node-one')
  expect(registry.seats.delete('seat')).toBe(false)
  reject(409, () => registry.seats.set('seat', 'local/task'))
  reject(409, () => enqueue({ ...pin, attempt: 2, seat: 'unused' }, host))
  enqueue({ ...pin, taskId: 'bd-2' }, host)
  reject(409, () => enqueue({ ...pin, taskId: 'bd-2' }, host))
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  const two = claim({ ...pin, repo: 'repo-two' }, 'node-two')
  expect(two.seatKey).toMatch(/^seat-node-two-/)
  expect(registry.dequeue('repo-one', 'bd-2')).toBe(true)
  expect(registry.dequeue('repo-one', 'bd-2')).toBe(false)
})

test('a node claims the oldest task whose every profile it has ready, and epochs grow per lease', () => {
  register()
  registry.setPermissions({
    id: 'node-one',
    repos: ['repo-one'],
    workers: ['worker-one', 'worker-two'],
  })
  const workers = [
    { id: 'worker-one', kind: 'codex' as const, ready: true },
    { id: 'worker-two', kind: 'claude' as const, ready: false },
  ]
  registry.hello('node-one', { ...ready, workers })
  const claims: string[] = []
  const record = (lease: NodeLease) => {
    claims.push(`${lease.taskId}@${lease.epoch}`)
    return host()
  }
  enqueue({ ...pin, profiles: [{ id: 'worker-two', kind: 'claude' }] }, record)
  enqueue({ ...pin, taskId: 'bd-2', profiles: [{ id: 'worker-one', kind: 'codex' }] }, record)
  const second = registry.poll('node-one', {})
  expect(second).toMatchObject({ kind: 'run', lease: { taskId: 'bd-2' } })
  expect(claims).toEqual(['bd-2@1'])
  registry.hello('node-one', { ...ready, workers: workers.map((w) => ({ ...w, ready: true })) })
  expect(registry.poll('node-one', {})).toMatchObject({ kind: 'run', lease: { taskId: 'bd-1' } })
  if (second.kind !== 'run') throw new Error('expected a run')
  registry.cancel(second.lease.leaseId)
  registry.complete('node-one', { leaseId: second.lease.leaseId, status: 'stopped' })
  enqueue({ ...pin, taskId: 'bd-2', attempt: 2 }, record)
  registry.poll('node-one', {})
  expect(claims).toEqual(['bd-2@1', 'bd-1@1', 'bd-2@2'])
})

test('a parked task frees its slot and resumes before new work once answered', () => {
  register()
  registry.hello('node-one', { ...ready, slots: 1 })
  const parked = claim()
  enqueue({ ...pin, taskId: 'bd-2', seat: 'second' }, host)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  expect(registry.park(parked.leaseId)).toBe(true)
  const next = registry.poll('node-one', {})
  expect(next).toMatchObject({ kind: 'run', lease: { taskId: 'bd-2' } })
  expect(registry.answerParked(parked.leaseId)).toBe(true)
  expect(registry.answerParked(parked.leaseId)).toBe(false)
  enqueue({ ...pin, taskId: 'bd-3', seat: 'third' }, host)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  if (next.kind !== 'run') throw new Error('expected a run')
  registry.cancel(next.lease.leaseId)
  registry.complete('node-one', { leaseId: next.lease.leaseId, status: 'stopped' })
  expect(registry.poll('node-one', {})).toMatchObject({
    kind: 'run',
    lease: { leaseId: parked.leaseId, taskId: 'bd-1', expiresAt: now + NODE_LEASE_TTL_MS },
  })
})

test('accepts consecutive events from the owning node once, and ends the host when the run finishes', () => {
  register()
  register('node-two', 'repo-two')
  registry.hello('node-one', ready)
  const received: unknown[] = []
  const ended: boolean[] = []
  let parked = 0
  enqueue(pin, () => ({
    ...host(),
    events: (events) => received.push(...events),
    parked: () => parked++,
    ended: (lost) => ended.push(lost),
  }))
  const result = registry.poll('node-one', {})
  if (result.kind !== 'run') throw new Error('expected a run')
  const { leaseId } = result.lease
  const event = (message: string) => ({ type: 'error' as const, message, fatal: false })
  const first = { seq: 1, event: event('one') }
  const second = { seq: 2, event: event('two') }
  reject(404, () => registry.complete('node-two', { leaseId, status: 'stopped' }))
  reject(404, () => registry.appendEvents('node-two', { leaseId, events: [first] }))
  reject(409, () => registry.appendEvents('node-one', { leaseId, events: [second] }))
  reject(400, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [
        {
          seq: 1,
          event: { type: 'question.answered', questionId: 'q', answer: 'forged', via: 'web' },
        },
      ],
    } as never),
  )
  expect(registry.appendEvents('node-one', { leaseId, events: [first] })).toEqual({
    acknowledged: 1,
  })
  expect(registry.appendEvents('node-one', { leaseId, events: [first, second] })).toEqual({
    acknowledged: 2,
  })
  expect(registry.appendEvents('node-one', { leaseId, events: [second] })).toEqual({
    acknowledged: 2,
  })
  expect(received).toEqual([first.event, second.event])
  expect(registry.spec('node-one', leaseId)).toEqual(spec)
  reject(404, () => registry.spec('node-two', leaseId))
  expect(registry.parkOwned('node-one', leaseId)).toEqual({ parked: true })
  expect(parked).toBe(1)
  expect(registry.answerParked(leaseId)).toBe(true)
  expect(registry.poll('node-one', {})).toMatchObject({ kind: 'run', lease: { leaseId } })
  reject(409, () => registry.complete('node-one', { leaseId, status: 'stopped' }))
  expect(registry.complete('node-one', { leaseId, status: 'finished' })).toEqual({
    status: 'finished',
  })
  expect(registry.complete('node-one', { leaseId, status: 'finished' })).toEqual({
    status: 'finished',
  })
  expect(ended).toEqual([false])
  expect(registry.readLease(leaseId)).toMatchObject({ state: 'succeeded', terminal: true })
  reject(409, () => registry.appendEvents('node-one', { leaseId, events: [{ ...second, seq: 3 }] }))
  expect(registry.seats.has(pin.seat)).toBe(false)
})

test('only the matching active fence renews a lease, and expiry quarantines until stop', () => {
  register()
  register('node-two', 'repo-two')
  registry.hello('node-one', ready)
  const ended: boolean[] = []
  enqueue(pin, () => ({ ...host(), ended: (lost) => ended.push(lost) }))
  const issued = registry.poll('node-one', {})
  if (issued.kind !== 'run') throw new Error('expected a run')
  const { leaseId } = issued.lease
  now += 10_000
  reject(404, () => registry.poll('node-two', { leaseId }))
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'heartbeat',
    leaseId,
    expiresAt: now + NODE_LEASE_TTL_MS,
  })
  now += NODE_LEASE_TTL_MS - 1
  registry.hello('node-one', { ...ready, slots: 1 })
  registry.hello('node-two', ready)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  expect(ended).toEqual([])
  now += 1
  reject(409, () => registry.complete('node-one', { leaseId, status: 'finished' }))
  // A lost node never reports back, so expiry ends the controller run.
  expect(ended).toEqual([true])
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'expired',
  })
  const sameNodeOtherTask = { ...pin, taskId: 'bd-2' }
  enqueue(sameNodeOtherTask, host)
  reject(404, () => registry.complete('node-two', { leaseId, status: 'stopped' }))
  expect(registry.seats.has(pin.seat)).toBe(true)
  expect(registry.complete('node-one', { leaseId, status: 'stopped' })).toEqual({
    status: 'stopped',
  })
  expect(registry.complete('node-one', { leaseId, status: 'stopped' })).toEqual({
    status: 'stopped',
  })
  expect(ended).toEqual([true])
  expect(registry.poll('node-one', {})).toMatchObject({
    kind: 'run',
    lease: { taskId: 'bd-2', seatKey: pin.seat },
  })
})

test('removing a repository fences its issued lease and keeps the seat until cleanup', () => {
  const token = register()
  registry.setPermissions({
    id: 'node-one',
    repos: [pin.repo, 'repo-two'],
    workers: [pin.workerId],
  })
  registry.hello('node-one', ready)
  const { leaseId, seatKey } = claim()
  registry.setPermissions({ id: 'node-one', repos: ['repo-two'], workers: [pin.workerId] })
  expect(registry.authenticate('node-one', token)).toBe(true)
  expect(registry.readCapabilities('node-one')).toMatchObject({
    repos: ['repo-two'],
    allowedRepos: ['repo-two'],
    lastHeartbeat: now,
  })
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'permissions-changed',
  })
  expect(registry.seats.has(seatKey)).toBe(true)
  reject(409, () => registry.spec('node-one', leaseId))
  registry.complete('node-one', { leaseId, status: 'stopped' })
  expect(registry.seats.has(seatKey)).toBe(false)
  expect(claim({ ...pin, repo: 'repo-two', workspaceId: 'workspace-2' })).toMatchObject({
    seatKey,
  })
})

test('a draining node claims nothing new, then revocation quarantines its issued work', () => {
  const token = register()
  registry.hello('node-one', ready)
  const active = claim()
  enqueue({ ...pin, taskId: 'bd-2', seat: 'second' }, host)
  registry.hello('node-one', { ...ready, draining: true })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'draining' })
  expect(registry.poll('node-one', { leaseId: active.leaseId })).toHaveProperty('kind', 'heartbeat')
  expect(registry.seats.has('second')).toBe(false)
  expect(registry.revoke('node-one')).toBe(true)
  expect(registry.revoke('node-one')).toBe(false)
  expect(registry.revoke('node-other')).toBe(false)
  expect(registry.authenticate('node-one', token)).toBe(true)
  reject(403, () => registry.hello('node-one', ready))
  expect(registry.poll('node-one', {})).toEqual({
    kind: 'cancel',
    leaseId: active.leaseId,
    reason: 'revoked',
  })
  expect(registry.seats.has('second')).toBe(false)
  expect(registry.seats.has(active.seat)).toBe(true)
  registry.complete('node-one', { leaseId: active.leaseId, status: 'stopped' })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'revoked' })
  expect(registry.seats.has(active.seat)).toBe(false)
})

test('removing a node requires revocation and no live or quarantined leases, then clears history', () => {
  expect(registry.remove('node-missing')).toBe(false)
  register()
  registry.hello('node-one', ready)
  const active = claim()
  registry.appendEvents('node-one', {
    leaseId: active.leaseId,
    events: [{ seq: 1, event: { type: 'error', message: 'observed', fatal: false } }],
  })
  reject(409, () => registry.remove('node-one'))
  expect(registry.revoke('node-one')).toBe(true)
  reject(409, () => registry.remove('node-one'))
  registry.complete('node-one', { leaseId: active.leaseId, status: 'stopped' })
  expect(registry.remove('node-one')).toBe(true)
  expect(registry.remove('node-one')).toBe(false)
  expect(registry.listCapabilities()).toEqual([])
  expect(registry.readLease(active.leaseId)).toBeUndefined()
  expect(register()).toBeTruthy()
})

test('restart preserves authentication, issued and cancelled leases, and the event cursor', () => {
  const path = fileRegistry()
  const token = register()
  registry.hello('node-one', ready)
  const one = claim()
  const events = {
    leaseId: one.leaseId,
    events: [{ seq: 1, event: { type: 'error' as const, message: 'observed', fatal: false } }],
  }
  registry.appendEvents('node-one', events)
  const two = claim({ ...pin, taskId: 'bd-2', seat: 'other' })
  expect(registry.cancel(two.leaseId)).toBe(true)
  registry.close()
  registry = open(path)
  expect(registry.authenticate('node-one', token)).toBe(true)
  expect(registry.seats.has(two.seat)).toBe(true)
  expect(registry.poll('node-one', {})).toEqual({
    kind: 'cancel',
    leaseId: two.leaseId,
    reason: 'cancelled',
  })
  registry.complete('node-one', { leaseId: two.leaseId, status: 'stopped' })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  reject(409, () => enqueue({ ...pin, attempt: 2 }, host))
  expect(registry.appendEvents('node-one', events)).toEqual({ acknowledged: 1 })
  registry.complete('node-one', { leaseId: one.leaseId, status: 'finished' })
  registry.close()
  registry = open(path)
  reject(409, () => enqueue(pin, host))
  reject(409, () => enqueue({ ...pin, taskId: 'bd-2', seat: 'other' }, host))
  const db = new Database(path, { readonly: true })
  try {
    expect(
      db.query('select state, event_cursor from node_leases where id = ?').get(one.leaseId),
    ).toEqual({ state: 'succeeded', event_cursor: 1 })
  } finally {
    db.close()
  }
})

test('a node claims only work matching its repo setup, base and worker kind', () => {
  register()
  const setup = 'dependency-setup'
  const setupDigest = createHash('sha256').update(setup).digest('hex')
  const hello = {
    ...ready,
    workers: [
      { id: 'worker-one', kind: 'codex' as const, ready: true },
      { id: 'worker-other', kind: 'claude' as const, ready: false, reason: 'sign-in required' },
    ],
    repoBases: { 'repo-one': [pin.base], 'repo-two': [pin.base] },
    repoSetup: { 'repo-one': setupDigest, 'repo-two': null },
  }
  registry.hello('node-one', hello)
  expect(registry.readCapabilities('node-one')).toMatchObject({
    repoBases: { 'repo-one': [pin.base] },
    repoSetup: { 'repo-one': setupDigest },
    workers: [hello.workers[0]],
    presenceUntil: now + NODE_HEARTBEAT_TTL_MS,
    online: true,
  })
  expect(registry.listCapabilities()[0]?.repoBases).toEqual({ 'repo-one': [pin.base] })
  expect(registry.listCapabilities()[0]?.repoSetup).toEqual({ 'repo-one': setupDigest })
  enqueue({ ...pin, taskId: 'bd-2', base: 'b'.repeat(40) }, host)
  enqueue({ ...pin, taskId: 'bd-3', workerKind: 'claude' }, host)
  enqueue({ ...pin, taskId: 'bd-4', setupDigest: null }, host)
  const lease = claim({ ...pin, workerKind: 'codex', setupDigest })
  expect(lease.taskId).toBe('bd-1')
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
})

test('fences issued work at server startup', () => {
  const path = fileRegistry()
  register()
  registry.hello('node-one', ready)
  const issued = claim()
  const other = claim({ ...pin, taskId: 'bd-2', seat: 'second' })
  const { leaseId } = issued
  expect(workspaceCommand.safeParse({ kind: 'exec', command: 'ls' }).success).toBe(false)
  expect(
    workspaceCommand.safeParse({
      kind: 'attach',
      entries: [{ path: '../escape', content: 'eA==' }],
    }).success,
  ).toBe(false)
  registry.close()
  registry = open(path)
  registry.fenceOrphanedLeases()
  expect(registry.readLease(other.leaseId)).toMatchObject({ state: 'quarantined', terminal: false })
  expect(registry.readLease(leaseId)).toMatchObject({ state: 'quarantined', terminal: false })
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'cancelled',
  })
  expect(registry.seats.has(issued.seatKey)).toBe(true)
  registry.complete('node-one', { leaseId, status: 'stopped' })
  expect(registry.seats.has(issued.seatKey)).toBe(false)
  registry.complete('node-one', { leaseId: other.leaseId, status: 'stopped' })
  registry.hello('node-one', ready)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
})

test('the queue survives a controller restart and reports why each task waits', () => {
  const path = fileRegistry()
  enqueue(pin, host)
  expect(registry.queuedTasks('repo-one')).toMatchObject([
    { taskId: 'bd-1', payload: 'repo-one/bd-1/1', waiting: 'No execution node is online' },
  ])
  registry.close()
  registry = open(path)
  register()
  registry.hello('node-one', { ...ready, workers: [{ id: 'worker-one', ready: false }] })
  expect(registry.queuedTasks('repo-one')).toMatchObject([
    {
      taskId: 'bd-1',
      waiting: 'No online execution node is qualified: node-one has no ready profile worker-one',
    },
  ])
  registry.hello('node-one', ready)
  expect(registry.queuedTasks('repo-one')).toMatchObject([
    { waiting: 'Waiting for a qualified node to poll' },
  ])
  expect(registry.poll('node-one', {})).toMatchObject({ kind: 'run', lease: { taskId: 'bd-1' } })
  expect(registry.queuedTasks('repo-one')).toEqual([])
})
