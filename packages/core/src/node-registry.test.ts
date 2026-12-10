import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NODE_PROTOCOL_VERSION, NodeProtocolError, nodePollResult } from './node-protocol.ts'
import { NODE_HEARTBEAT_TTL_MS, NODE_LEASE_TTL_MS, NodeRegistry } from './node-registry.ts'
import { NODE_MAX_CHUNK_BYTES, workspaceCommand } from './node-workspace-wire.ts'

const ready = {
  version: NODE_PROTOCOL_VERSION,
  repos: ['repo-one', 'repo-two'],
  workers: [{ id: 'worker-one', ready: true }],
  slots: 2,
}
const pin = {
  nodeId: 'node-one',
  repo: 'repo-one',
  taskId: 'bd-1',
  attempt: 1,
  workerId: 'worker-one',
  seat: 'seat',
  base: 'a'.repeat(40),
  workspaceId: 'workspace-1',
}
let registry: NodeRegistry
let now: number
let dir: string | undefined

beforeEach(() => {
  now = 100_000
  registry = new NodeRegistry(':memory:', () => now)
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

function fileRegistry(): string {
  dir = mkdtempSync(join(tmpdir(), 'amagi-nodes-'))
  const path = join(dir, 'nodes.db')
  registry.close()
  registry = new NodeRegistry(path, () => now)
  return path
}

test('only the exact live agent request can receive one matching Git response', () => {
  register()
  registry.hello('node-one', ready)
  const { leaseId } = registry.queue(pin)
  registry.poll('node-one', {})
  const commandId = registry.sendCommand(leaseId, {
    kind: 'agent',
    sessionId: null,
    request: {
      role: 'implement',
      phase: 'implement',
      permissions: 'workspace-write',
      prompt: 'fixture',
    },
  })
  registry.poll('node-one', { leaseId })
  const requestId = crypto.randomUUID()
  const response = {
    kind: 'task.respond',
    commandId,
    requestId,
    response: { kind: 'git', verb: 'commit', message: 'A checkpoint' },
  } as const
  reject(409, () => registry.sendCommand(leaseId, response))
  const observation = {
    leaseId,
    events: [
      {
        seq: 1,
        event: {
          kind: 'command.event' as const,
          commandId,
          value: {
            kind: 'task.git' as const,
            requestId,
            verb: 'commit' as const,
            message: 'A checkpoint',
          },
        },
      },
    ],
  }
  registry.appendEvents('node-one', observation)
  registry.appendEvents('node-one', observation)
  reject(409, () =>
    registry.sendCommand(leaseId, { ...response, response: { kind: 'git', verb: 'merge-base' } }),
  )
  const replyId = registry.sendCommand(leaseId, response)
  reject(409, () => registry.sendCommand(leaseId, response))
  expect(registry.poll('node-one', { leaseId })).toMatchObject({
    commands: [{ id: commandId }, { id: replyId, command: response }],
  })
  registry.cancel(leaseId)
  reject(409, () => registry.sendCommand(leaseId, response))
})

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
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'hello-required' })
  reject(426, () => registry.hello('node-one', { ...ready, version: NODE_PROTOCOL_VERSION + 1 }))
  reject(409, () => registry.queue(pin))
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
  reject(403, () => registry.queue({ ...pin, repo: 'repo-two' }))
  reject(403, () => registry.queue({ ...pin, workerId: 'worker-other' }))
  reject(409, () => registry.queue(pin))
  registry.hello('node-one', ready)
  reject(426, () => registry.hello('node-one', { ...ready, version: NODE_PROTOCOL_VERSION + 1 }))
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'hello-required' })
  registry.hello('node-one', ready)
  now += NODE_HEARTBEAT_TTL_MS
  reject(409, () => registry.queue(pin))
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'hello-required' })
  registry.hello('node-one', ready)
  expect(registry.queue(pin)).toMatchObject(pin)
})

test('reserves one lease per task and enforces per-node slot capacity', () => {
  register()
  register('node-two', 'repo-two')
  registry.hello('node-one', { ...ready, slots: 1 })
  registry.hello('node-two', ready)
  const one = registry.queue({ ...pin, slotKeys: ['seat-1', 'seat-2', 'seat-3'] })
  expect(one.seatKey).toBe('seat-1')
  expect(registry.seats.get('seat-1')).toBe('node:node-one')
  expect(registry.seats.delete('seat-1')).toBe(false)
  reject(409, () => registry.seats.set('seat-1', 'local/task'))
  reject(409, () => registry.queue({ ...pin, attempt: 2, seat: 'unused' }))
  reject(409, () => registry.queue({ ...pin, taskId: 'bd-2', seat: 'unused' }))
  const other = { ...pin, nodeId: 'node-two', repo: 'repo-two' }
  const two = registry.queue({ ...other, slotKeys: ['seat-1', 'seat-2', 'seat-3'] })
  expect(two.seatKey).toMatch(/^seat-1-node-two-/)
  expect(registry.poll('node-two', {})).toEqual({ kind: 'run', lease: two })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'run', lease: one })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
})

test('fences results and atomically accepts only consecutive observations with safe replay', () => {
  register()
  register('node-two', 'repo-two')
  registry.hello('node-one', ready)
  const { leaseId } = registry.queue(pin)
  const commandId = registry.sendCommand(leaseId, {
    kind: 'prepare',
    branch: 'fix/edit',
    setupCommand: null,
  })
  const statusId = registry.sendCommand(leaseId, { kind: 'status' })
  const releaseId = registry.sendCommand(leaseId, { kind: 'release' })
  const value = { command: 'setup', exitCode: 0, durationMs: 42, output: 'one' }
  const first = { seq: 1, event: { kind: 'command.event' as const, commandId, value } }
  const second = { seq: 2, event: { kind: 'command.done' as const, commandId } }
  const third = {
    seq: 3,
    event: { kind: 'command.done' as const, commandId: statusId, value: ' M code.ts' },
  }
  const final = { seq: 4, event: { kind: 'command.done' as const, commandId: releaseId } }
  reject(409, () => registry.complete('node-one', { leaseId, status: 'stopped' }))
  expect(registry.poll('node-one', {})).toMatchObject({ kind: 'run', lease: { leaseId } })
  reject(404, () => registry.complete('node-two', { leaseId, status: 'stopped' }))
  reject(404, () => registry.appendEvents('node-two', { leaseId, events: [first] }))
  reject(409, () => registry.appendEvents('node-one', { leaseId, events: [first] }))
  const heartbeat = registry.poll('node-one', { leaseId })
  expect(nodePollResult.safeParse(heartbeat).success).toBe(true)
  expect(heartbeat).toMatchObject({
    kind: 'heartbeat',
    commands: [{ id: commandId }, { id: statusId }, { id: releaseId }],
  })
  expect(registry.poll('node-one', { leaseId })).toEqual(heartbeat)
  reject(409, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [{ ...first, event: { ...first.event, commandId: 'other-command' } }],
    }),
  )
  reject(409, () => registry.appendEvents('node-one', { leaseId, events: [first, third] }))
  expect(registry.appendEvents('node-one', { leaseId, events: [first] })).toEqual({
    acknowledged: 1,
  })
  const reordered = {
    seq: 1,
    event: {
      kind: 'command.event' as const,
      commandId,
      value: { output: 'one', durationMs: 42, exitCode: 0, command: 'setup' },
    },
  }
  expect(registry.appendEvents('node-one', { leaseId, events: [reordered, second] })).toEqual({
    acknowledged: 2,
  })
  expect(registry.appendEvents('node-one', { leaseId, events: [first, second] })).toEqual({
    acknowledged: 2,
  })
  reject(409, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [{ ...second, event: { kind: 'command.failed', commandId, message: 'forged' } }],
    }),
  )
  reject(400, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [{ ...third, event: { ...third.event, value: 'é'.repeat(40_000) } }],
    }),
  )
  reject(409, () => registry.appendEvents('node-one', { leaseId, events: [{ ...second, seq: 3 }] }))
  expect(registry.appendEvents('node-one', { leaseId, events: [third] })).toEqual({
    acknowledged: 3,
  })
  expect(registry.poll('node-one', { leaseId })).toMatchObject({
    kind: 'heartbeat',
    commands: [{ id: releaseId }],
  })
  expect(registry.appendEvents('node-one', { leaseId, events: [final] })).toEqual({
    acknowledged: 4,
  })
  expect(registry.appendEvents('node-one', { leaseId, events: [final] })).toEqual({
    acknowledged: 4,
  })
  expect(registry.readLease(leaseId)).toMatchObject({
    state: 'succeeded',
    terminal: true,
    result: null,
  })
  expect(registry.readEvents(leaseId, 2)).toEqual([third, final])
  expect(registry.complete('node-one', { leaseId, status: 'stopped' })).toEqual({
    status: 'stopped',
  })
  expect(registry.readLease(leaseId)?.state).toBe('succeeded')
  reject(409, () => registry.queue(pin))
  expect(registry.seats.has(pin.seat)).toBe(false)
})

test('only the matching active fence renews a lease, and expiry quarantines until stop', () => {
  register()
  register('node-two', 'repo-two')
  registry.hello('node-one', ready)
  const { leaseId } = registry.queue(pin)
  expect(registry.poll('node-one', {})).toHaveProperty('kind', 'run')
  now += 10_000
  reject(404, () => registry.poll('node-two', { leaseId }))
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'heartbeat',
    leaseId,
    expiresAt: now + NODE_LEASE_TTL_MS,
    commands: [],
  })
  now += NODE_LEASE_TTL_MS - 1
  registry.hello('node-one', { ...ready, slots: 1 })
  registry.hello('node-two', ready)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  now += 1
  reject(409, () => registry.complete('node-one', { leaseId, status: 'failed', result: null }))
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'expired',
  })
  const sameNodeOtherTask = { ...pin, taskId: 'bd-2' }
  reject(409, () => registry.queue(sameNodeOtherTask))
  reject(404, () => registry.complete('node-two', { leaseId, status: 'stopped' }))
  expect(registry.seats.has(pin.seat)).toBe(true)
  expect(registry.complete('node-one', { leaseId, status: 'stopped' })).toEqual({
    status: 'stopped',
  })
  expect(registry.complete('node-one', { leaseId, status: 'stopped' })).toEqual({
    status: 'stopped',
  })
  expect(registry.queue(sameNodeOtherTask)).toMatchObject({ seatKey: pin.seat })
})

test('removing a repository fences its issued lease and keeps the seat until cleanup', () => {
  const token = register()
  registry.setPermissions({
    id: pin.nodeId,
    repos: [pin.repo, 'repo-two'],
    workers: [pin.workerId],
  })
  registry.hello(pin.nodeId, ready)
  const { leaseId, seatKey } = registry.queue(pin)
  expect(registry.poll(pin.nodeId, {})).toHaveProperty('kind', 'run')
  registry.setPermissions({ id: pin.nodeId, repos: ['repo-two'], workers: [pin.workerId] })
  expect(registry.authenticate(pin.nodeId, token)).toBe(true)
  expect(registry.readCapabilities(pin.nodeId)).toMatchObject({
    repos: ['repo-two'],
    allowedRepos: ['repo-two'],
    lastHeartbeat: now,
  })
  expect(registry.poll(pin.nodeId, { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'permissions-changed',
  })
  expect(registry.seats.has(seatKey)).toBe(true)
  reject(409, () => registry.sendCommand(leaseId, { kind: 'status' }))
  registry.complete(pin.nodeId, { leaseId, status: 'stopped' })
  expect(registry.seats.has(seatKey)).toBe(false)
  expect(registry.queue({ ...pin, repo: 'repo-two', workspaceId: 'workspace-2' })).toMatchObject({
    seatKey,
  })
})

test('an expired unsent offer yields its seat to local work without delivery on reconnect', () => {
  register()
  registry.hello('node-one', ready)
  const { leaseId, seatKey } = registry.queue(pin)
  now += NODE_LEASE_TTL_MS
  expect(registry.seats.has(seatKey)).toBe(false)
  registry.seats.set(seatKey, 'local/task')
  registry.hello('node-one', ready)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'expired',
  })
  expect(registry.seats.get(seatKey)).toBe('local/task')
})

test('draining stops undelivered offers, then revocation quarantines only issued work', () => {
  const token = register()
  registry.hello('node-one', ready)
  const active = registry.queue(pin)
  expect(registry.poll('node-one', {})).toHaveProperty('kind', 'run')
  const offered = registry.queue({ ...pin, taskId: 'bd-2', seat: 'second' })
  registry.hello('node-one', { ...ready, draining: true })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'draining' })
  expect(registry.poll('node-one', { leaseId: active.leaseId })).toHaveProperty('kind', 'heartbeat')
  reject(409, () => registry.queue({ ...pin, taskId: 'bd-3', seat: 'second' }))
  expect(registry.seats.has(offered.seat)).toBe(false)
  registry.hello('node-one', ready)
  const neverIssued = registry.queue({ ...pin, taskId: 'bd-3', seat: 'third' })
  expect(registry.revoke('node-one')).toBe(true)
  expect(registry.revoke('node-one')).toBe(false)
  expect(registry.revoke('node-other')).toBe(false)
  expect(registry.authenticate('node-one', token)).toBe(true)
  reject(403, () => registry.hello('node-one', ready))
  reject(403, () => registry.queue({ ...pin, taskId: 'bd-4' }))
  reject(409, () =>
    registry.appendEvents('node-one', {
      leaseId: active.leaseId,
      events: [{ seq: 1, event: { kind: 'command.done', commandId: 'late' } }],
    }),
  )
  expect(registry.poll('node-one', {})).toEqual({
    kind: 'cancel',
    leaseId: active.leaseId,
    reason: 'revoked',
  })
  expect(registry.seats.has(neverIssued.seat)).toBe(false)
  expect(registry.seats.has(active.seat)).toBe(true)
  registry.complete('node-one', { leaseId: active.leaseId, status: 'stopped' })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'revoked' })
  expect(registry.seats.has(active.seat)).toBe(false)
})

test('removing a node requires revocation and no live or quarantined leases, then clears history', () => {
  expect(registry.remove('node-missing')).toBe(false)
  register()
  registry.hello('node-one', ready)
  const active = registry.queue(pin)
  const cmdId = registry.sendCommand(active.leaseId, { kind: 'status' })
  expect(registry.poll('node-one', {})).toHaveProperty('kind', 'run')
  registry.poll('node-one', { leaseId: active.leaseId })
  registry.appendEvents('node-one', {
    leaseId: active.leaseId,
    events: [{ seq: 1, event: { kind: 'command.done', commandId: cmdId, value: 'ok' } }],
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

test('restart preserves authentication, issued and cancelled leases, cursor and accepted result', () => {
  const path = fileRegistry()
  const token = register()
  registry.hello('node-one', ready)
  const one = registry.queue(pin)
  const commandId = registry.sendCommand(one.leaseId, { kind: 'status' })
  registry.poll('node-one', {})
  const events = {
    leaseId: one.leaseId,
    events: [{ seq: 1, event: { kind: 'command.done' as const, commandId, value: 'observed' } }],
  }
  registry.poll('node-one', { leaseId: one.leaseId })
  registry.appendEvents('node-one', events)
  const two = registry.queue({ ...pin, taskId: 'bd-2', seat: 'other' })
  registry.poll('node-one', {})
  expect(registry.cancel(two.leaseId)).toBe(true)
  registry.close()
  registry = new NodeRegistry(path, () => now)
  expect(registry.authenticate('node-one', token)).toBe(true)
  expect(registry.seats.has(two.seat)).toBe(true)
  expect(registry.poll('node-one', {})).toEqual({
    kind: 'cancel',
    leaseId: two.leaseId,
    reason: 'cancelled',
  })
  registry.complete('node-one', { leaseId: two.leaseId, status: 'stopped' })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  reject(409, () => registry.queue({ ...pin, attempt: 2 }))
  expect(registry.appendEvents('node-one', events)).toEqual({ acknowledged: 1 })
  const releaseId = registry.sendCommand(one.leaseId, { kind: 'release' })
  registry.poll('node-one', { leaseId: one.leaseId })
  const final = { seq: 2, event: { kind: 'command.done' as const, commandId: releaseId } }
  registry.appendEvents('node-one', { leaseId: one.leaseId, events: [final] })
  registry.close()
  registry = new NodeRegistry(path, () => now)
  reject(409, () => registry.queue(pin))
  reject(409, () => registry.queue({ ...pin, taskId: 'bd-2', seat: 'other' }))
  const db = new Database(path, { readonly: true })
  try {
    expect(
      db.query('select state, result, event_cursor from node_leases where id = ?').get(one.leaseId),
    ).toEqual({ state: 'succeeded', result: 'null', event_cursor: 2 })
    expect(
      db.query('select seq, event from node_attempt_events where lease_id = ?').all(one.leaseId),
    ).toEqual(
      [...events.events, final].map(({ seq, event }) => ({ seq, event: JSON.stringify(event) })),
    )
  } finally {
    db.close()
  }
})

test('binds repo setup, base and worker kind to the offer and filters capability metadata', () => {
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
  reject(409, () => registry.queue({ ...pin, base: 'b'.repeat(40) }))
  reject(409, () => registry.queue({ ...pin, workerKind: 'claude' }))
  reject(409, () => registry.queue({ ...pin, setupDigest: null }))
  const lease = registry.queue({ ...pin, workerKind: 'codex', setupDigest })
  reject(409, () =>
    registry.sendCommand(lease.leaseId, {
      kind: 'prepare',
      branch: 'fix/edit',
      setupCommand: 'unapproved',
    }),
  )
  registry.sendCommand(lease.leaseId, { kind: 'prepare', branch: 'fix/edit', setupCommand: setup })
  registry.hello('node-one', {
    ...hello,
    workers: [{ id: 'worker-one', kind: 'claude', ready: true }],
  })
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
  expect(registry.readLease(lease.leaseId)?.state).toBe('stopped')
})

test('transfers a bounded typed edit and fences queued and issued work at server startup', () => {
  const path = fileRegistry()
  register()
  registry.hello('node-one', ready)
  const issued = registry.queue(pin)
  const queued = registry.queue({ ...pin, taskId: 'bd-2', seat: 'second' })
  const leaseId = issued.leaseId
  const commandId = registry.sendCommand(leaseId, { kind: 'delta', maxBytes: 68_000 })
  const queuedId = registry.sendCommand(queued.leaseId, { kind: 'status' })
  expect(workspaceCommand.safeParse({ kind: 'exec', command: 'ls' }).success).toBe(false)
  expect(
    workspaceCommand.safeParse({ kind: 'git', verb: 'commit', message: 'Apply edit' }).success,
  ).toBe(true)
  expect(
    workspaceCommand.safeParse({
      kind: 'attach',
      entries: [{ path: '../escape', content: 'eA==' }],
    }).success,
  ).toBe(false)
  registry.poll('node-one', {})
  registry.poll('node-one', { leaseId })
  reject(409, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [{ seq: 1, event: { kind: 'command.done', commandId: queuedId, value: '' } }],
    }),
  )
  const artifact = Buffer.from(JSON.stringify({ baseCommit: pin.base, patch: 'x'.repeat(67_000) }))
  const first = {
    seq: 1,
    event: {
      kind: 'command.chunk' as const,
      commandId,
      data: artifact.subarray(0, NODE_MAX_CHUNK_BYTES).toString('base64'),
    },
  }
  const second = {
    seq: 2,
    event: {
      kind: 'command.chunk' as const,
      commandId,
      data: artifact.subarray(NODE_MAX_CHUNK_BYTES).toString('base64'),
    },
  }
  const done = { seq: 3, event: { kind: 'command.done' as const, commandId } }
  reject(409, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [first, { ...done, seq: 2 }],
    }),
  )
  expect(registry.readEvents(leaseId, 0)).toEqual([])
  expect(registry.appendEvents('node-one', { leaseId, events: [first] })).toEqual({
    acknowledged: 1,
  })
  expect(registry.appendEvents('node-one', { leaseId, events: [second, done] })).toEqual({
    acknowledged: 3,
  })
  expect(registry.readEvents(leaseId, 1)).toEqual([second, done])
  const releaseId = registry.sendCommand(leaseId, { kind: 'release' })
  registry.poll('node-one', { leaseId })
  registry.close()
  registry = new NodeRegistry(path, () => now)
  registry.fenceOrphanedLeases()
  expect(registry.readLease(queued.leaseId)).toMatchObject({ state: 'stopped', terminal: true })
  expect(registry.readLease(leaseId)).toMatchObject({ state: 'quarantined', terminal: false })
  expect(registry.poll('node-one', { leaseId })).toEqual({
    kind: 'cancel',
    leaseId,
    reason: 'cancelled',
  })
  reject(409, () =>
    registry.appendEvents('node-one', {
      leaseId,
      events: [{ seq: 4, event: { kind: 'command.done', commandId: releaseId } }],
    }),
  )
  expect(registry.seats.has(issued.seatKey)).toBe(true)
  registry.complete('node-one', { leaseId, status: 'stopped' })
  expect(registry.seats.has(issued.seatKey)).toBe(false)
  registry.hello('node-one', ready)
  expect(registry.poll('node-one', {})).toEqual({ kind: 'idle', reason: 'ready' })
})
