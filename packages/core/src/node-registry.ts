import { Database } from 'bun:sqlite'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import type { NodeReportedModels } from './models.ts'
import {
  NODE_PROTOCOL_VERSION,
  type NodeLease,
  type NodePollResult,
  NodeProtocolError,
  nodeAssignment,
  type nodeCancelReason,
  nodeCompletion,
  nodeEnrollment,
  nodeEvents,
  nodeHello,
  nodeId,
  nodePoll,
  nodeToken,
} from './node-protocol.ts'
import {
  NODE_MAX_COMMAND_BYTES,
  NODE_MAX_INLINE_BYTES,
  NODE_MAX_PENDING_COMMANDS,
  NODE_MAX_RESULT_BYTES,
  type NodeJson,
  type NodeObservation,
  type WorkspaceCommand,
  workspaceCommand,
  workspaceCommandResult,
} from './node-workspace-wire.ts'
import { stateHome } from './paths.ts'
import { MAX_WORKSPACE_DELTA_BYTES } from './task-workspace.ts'

export { type NodeLease, type NodePollResult, NodeProtocolError } from './node-protocol.ts'
export type PollResult = NodePollResult

export const NODE_HEARTBEAT_TTL_MS = 60_000
export const NODE_LEASE_TTL_MS = 60_000
export const nodeRegistryPath = (): string => join(stateHome(), 'amagi', 'nodes.db')

const holdsSeat = "state in ('offered', 'active', 'quarantined')"
const cancellable = "state in ('offered', 'active')"
const stopOrQuarantine = "case when state = 'offered' then 'stopped' else 'quarantined' end"
const MAX_COMMAND_OBSERVATIONS = 32_768
const MAX_COMMAND_OBSERVATION_BYTES = 64 * 1024 * 1024
const EVENT_READ_LIMIT = 128
const utf8 = new TextDecoder('utf-8', { fatal: true })

type Hello = z.infer<typeof nodeHello>
type Assignment = z.infer<typeof nodeAssignment>
type CancelReason = z.infer<typeof nodeCancelReason>
type LeaseState = 'offered' | 'active' | 'quarantined' | 'stopped' | 'succeeded' | 'failed'
type RepoCapabilities = Pick<Hello, 'repoBases' | 'repoSetup'>
type CapabilityMetadata = RepoCapabilities & {
  health?: NonNullable<Hello['health']> & { reportedAt: number }
  models?: Hello['models']
}
type OfferConstraints = Pick<Assignment, 'workerKind' | 'setupDigest'>

export type NodeLeaseStatus = NodeLease & {
  state: LeaseState
  terminal: boolean
  cancelReason: CancelReason | null
  eventCursor: number
  result: NodeJson | undefined
}

export type NodeAssignmentSummary = {
  nodeId: string
  repo: string
  taskId: string
  attempt: number
  workerId: string
  seat: string
  state: 'offered' | 'active' | 'quarantined'
}

export type NodeCapabilities = CapabilityMetadata & {
  id: string
  token: string | null
  allowedRepos: string[]
  allowedWorkers: string[]
  repos: Hello['repos']
  workers: Hello['workers']
  slots: number
  draining: boolean
  revoked: boolean
  presenceUntil: number
  lastHeartbeat: number | null
  protocolVersion: number
  online: boolean
}

type NodeRow = {
  id: string
  token: string | null
  allowed_repos: string
  allowed_workers: string
  repos: string
  workers: string
  capabilities: string
  slots: number
  draining: 0 | 1
  revoked: 0 | 1
  protocol_version: number
  presence_until: number
  last_seen_at: number | null
}

type LeaseRow = {
  id: string
  node_id: string
  repo: string
  task_id: string
  attempt: number
  worker_id: string
  seat: string
  seat_key: string
  base: string
  workspace_id: string
  constraints: string
  state: LeaseState
  cancel_reason: CancelReason | null
  expires_at: number
  event_cursor: number
  result: string | null
}

type CommandRow = {
  kind: WorkspaceCommand['kind']
  delivered: 0 | 1
  final_seq: number | null
  observations: number
  observed_bytes: number
  chunk_bytes: number
}

function pinnedLease(lease: LeaseRow, expiresAt = lease.expires_at): NodeLease {
  return {
    leaseId: lease.id,
    nodeId: lease.node_id,
    repo: lease.repo,
    taskId: lease.task_id,
    attempt: lease.attempt,
    workerId: lease.worker_id,
    ...(JSON.parse(lease.constraints) as OfferConstraints),
    seat: lease.seat,
    seatKey: lease.seat_key,
    base: lease.base,
    workspaceId: lease.workspace_id,
    expiresAt,
  }
}

function nodeCapabilities(node: NodeRow, now: number): NodeCapabilities {
  return {
    id: node.id,
    token: node.revoked ? null : node.token,
    allowedRepos: JSON.parse(node.allowed_repos) as string[],
    allowedWorkers: JSON.parse(node.allowed_workers) as string[],
    repos: JSON.parse(node.repos) as Hello['repos'],
    workers: JSON.parse(node.workers) as Hello['workers'],
    ...(JSON.parse(node.capabilities) as CapabilityMetadata),
    slots: node.slots,
    draining: Boolean(node.draining),
    revoked: Boolean(node.revoked),
    presenceUntil: node.presence_until,
    lastHeartbeat: node.last_seen_at,
    protocolVersion: node.protocol_version,
    online:
      !node.revoked && node.presence_until > now && node.protocol_version === NODE_PROTOCOL_VERSION,
  }
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new NodeProtocolError(400, 'invalid node protocol input')
  return parsed.data
}

class NodeSeats extends Map<string, string> {
  constructor(
    private readonly remoteOwner: (key: string, now: number) => string | undefined,
    private readonly now: () => number,
    private readonly checkLocalStart: (key: string) => void,
  ) {
    super()
  }

  availableAt(key: string, now: number): boolean {
    return !super.has(key) && this.remoteOwner(key, now) === undefined
  }

  override get(key: string): string | undefined {
    return super.get(key) ?? this.remoteOwner(key, this.now())
  }

  override has(key: string): boolean {
    return this.get(key) !== undefined
  }

  override set(key: string, holder: string): this {
    this.checkLocalStart(key)
    return super.set(key, holder)
  }
}

export class NodeRegistry {
  private readonly db: Database
  private readonly seatState: NodeSeats
  readonly seats: Pick<Map<string, string>, 'get' | 'has' | 'set' | 'delete'>

  constructor(
    path = nodeRegistryPath(),
    private readonly now: () => number = Date.now,
  ) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
      try {
        if (!fstatSync(fd).isFile()) throw new Error('node registry is not a regular file')
        fchmodSync(fd, 0o600)
      } finally {
        closeSync(fd)
      }
    }
    this.db = new Database(path)
    try {
      this.db.exec(
        'pragma busy_timeout = 5000; pragma journal_mode = WAL; pragma foreign_keys = ON',
      )
      this.db
        .transaction(() => {
          this.db.exec(`
        create table if not exists nodes (
          id text primary key not null,
          verifier blob not null,
          token text,
          allowed_repos text not null,
          allowed_workers text not null,
          repos text not null default '[]',
          workers text not null default '[]',
          capabilities text not null default '{}',
          slots integer not null default 0,
          draining integer not null default 0,
          revoked integer not null default 0,
          protocol_version integer not null default 0,
          presence_until integer not null default 0,
          last_seen_at integer
        );
        create table if not exists node_leases (
          id text primary key not null,
          node_id text not null references nodes(id),
          repo text not null,
          task_id text not null,
          attempt integer not null,
          worker_id text not null,
          seat text not null,
          seat_key text not null,
          base text not null,
          workspace_id text not null,
          constraints text not null default '{}',
          state text not null check (state in ('offered', 'active', 'quarantined', 'stopped', 'succeeded', 'failed')),
          cancel_reason text,
          expires_at integer not null,
          event_cursor integer not null default 0,
          result text,
          unique (repo, task_id, attempt)
        );
        create unique index if not exists node_live_seat on node_leases(seat_key) where ${holdsSeat};
        create unique index if not exists node_live_task on node_leases(repo, task_id) where ${holdsSeat};
        create index if not exists node_live_leases on node_leases(node_id, state) where ${holdsSeat};
        create index if not exists node_expiry on node_leases(expires_at) where ${cancellable};
        create table if not exists node_attempt_events (
          lease_id text not null references node_leases(id),
          seq integer not null,
          event text not null,
          primary key (lease_id, seq)
        );
        create index if not exists node_attempt_chunks
          on node_attempt_events (lease_id, json_extract(event, '$.commandId'), seq)
          where json_extract(event, '$.kind') = 'command.chunk';
        create table if not exists node_commands (
          id text primary key not null,
          lease_id text not null references node_leases(id),
          kind text not null,
          command text,
          wire_bytes integer not null,
          attachment_bytes integer not null,
          delivered integer not null default 0,
          final_seq integer,
          observations integer not null default 0,
          observed_bytes integer not null default 0,
          chunk_bytes integer not null default 0
        );
        create index if not exists node_commands_lease on node_commands(lease_id);
        create table if not exists node_interactions (
          agent_id text not null references node_commands(id) on delete cascade,
          request_id text not null,
          request text not null,
          answered integer not null default 0,
          primary key (agent_id, request_id)
        );
        create trigger if not exists retire_node_commands after update of state on node_leases
          when new.state not in ('offered', 'active')
          begin
            delete from node_commands where lease_id = new.id;
          end;
      `)
          for (const [table, column] of [
            ['nodes', 'capabilities'],
            ['node_leases', 'constraints'],
          ]) {
            const columns = this.db.query<{ name: string }, []>(`pragma table_info(${table})`).all()
            if (!columns.some(({ name }) => name === column)) {
              this.db.exec(`alter table ${table} add column ${column} text not null default '{}'`)
            }
          }
          const columns = this.db.query<{ name: string }, []>('pragma table_info(nodes)').all()
          if (!columns.some(({ name }) => name === 'last_seen_at')) {
            this.db.exec('alter table nodes add column last_seen_at integer')
            this.db
              .query('update nodes set last_seen_at = presence_until - ? where presence_until > 0')
              .run(NODE_HEARTBEAT_TTL_MS)
          }
          if (!columns.some(({ name }) => name === 'token')) {
            this.db.exec('alter table nodes add column token text')
          }
          if (!columns.some(({ name }) => name === 'protocol_version')) {
            this.db.exec('alter table nodes add column protocol_version integer not null default 0')
          }
        })
        .immediate()
    } catch (error) {
      this.db.close()
      throw error
    }
    const remoteSeat = this.db.query<{ node_id: string }, [string, number]>(`
      select node_id from node_leases where seat_key = ? and ${holdsSeat}
        and (state != 'offered' or expires_at > ?)
    `)
    this.seatState = new NodeSeats(
      (key, now) => {
        const row = remoteSeat.get(key, now)
        return row === null ? undefined : `node:${row.node_id}`
      },
      this.now,
      (key) =>
        this.update((now) => {
          if (remoteSeat.get(key, now) !== null) throw new NodeProtocolError(409, 'seat is busy')
        }),
    )
    this.seats = this.seatState
  }

  close(): void {
    this.db.close()
  }

  register(input: z.infer<typeof nodeEnrollment>, provision: (token: string) => void): void {
    const { id, repos, workers } = parse(nodeEnrollment, input)
    this.db
      .transaction(() => {
        if (this.db.query('select 1 from nodes where id = ?').get(id)) {
          throw new NodeProtocolError(409, 'node already registered')
        }
        const token = randomBytes(32).toString('base64url')
        const verifier = createHash('sha256').update(token).digest()
        this.db
          .query(`
        insert into nodes (id, verifier, token, allowed_repos, allowed_workers) values (?, ?, ?, ?, ?)
      `)
          .run(id, verifier, token, JSON.stringify(repos), JSON.stringify(workers))
        provision(token)
      })
      .immediate()
  }

  authenticate(id: string, token: string): boolean {
    if (!nodeId.safeParse(id).success || !nodeToken.safeParse(token).success) return false
    const row = this.db
      .query<{ verifier: Uint8Array }, [string]>('select verifier from nodes where id = ?')
      .get(id)
    return (
      row !== null && timingSafeEqual(row.verifier, createHash('sha256').update(token).digest())
    )
  }

  revoke(id: string): boolean {
    parse(nodeId, id)
    return this.update(() => {
      const { changes } = this.db
        .query('update nodes set revoked = 1, token = null where id = ? and revoked = 0')
        .run(id)
      if (changes === 0) return false
      this.db
        .query(`
        update node_leases set state = ${stopOrQuarantine}, cancel_reason = 'revoked'
        where node_id = ? and ${cancellable}
      `)
        .run(id)
      return true
    })
  }

  remove(id: string): boolean {
    parse(nodeId, id)
    return this.update(() => {
      const row = this.db
        .query<{ revoked: 0 | 1 }, [string]>('select revoked from nodes where id = ?')
        .get(id)
      if (row === null) return false
      if (!row.revoked) {
        throw new NodeProtocolError(409, 'Execution node must be revoked before deleting')
      }
      if (
        this.db
          .query(`select 1 from node_leases where node_id = ? and ${holdsSeat} limit 1`)
          .get(id) !== null
      ) {
        throw new NodeProtocolError(409, 'Execution node still has active or quarantined leases')
      }
      this.db
        .query(
          'delete from node_attempt_events where lease_id in (select id from node_leases where node_id = ?)',
        )
        .run(id)
      this.db
        .query(
          'delete from node_commands where lease_id in (select id from node_leases where node_id = ?)',
        )
        .run(id)
      this.db.query('delete from node_leases where node_id = ?').run(id)
      this.db.query('delete from nodes where id = ?').run(id)
      return true
    })
  }

  setPermissions(input: z.infer<typeof nodeEnrollment>): void {
    const { id, repos, workers } = parse(nodeEnrollment, input)
    this.update((now) => {
      const current = this.node(id)
      if (current.revoked) throw new NodeProtocolError(409, 'Execution node is revoked')
      const capabilities = nodeCapabilities(current, now)
      const allowedRepos = new Set(repos)
      const allowedWorkers = new Set(workers)
      const filterRepos = <T>(record: Record<string, T> | undefined) =>
        record === undefined
          ? undefined
          : Object.fromEntries(Object.entries(record).filter(([repo]) => allowedRepos.has(repo)))
      this.db
        .query(`
        update nodes set allowed_repos = ?, allowed_workers = ?, repos = ?, workers = ?, capabilities = ?
        where id = ?
      `)
        .run(
          JSON.stringify(repos),
          JSON.stringify(workers),
          JSON.stringify(capabilities.repos.filter((repo) => allowedRepos.has(repo))),
          JSON.stringify(
            capabilities.workers.filter(({ id: worker }) => allowedWorkers.has(worker)),
          ),
          JSON.stringify({
            repoBases: filterRepos(capabilities.repoBases),
            repoSetup: filterRepos(capabilities.repoSetup),
            health: capabilities.health,
            models: capabilities.models,
          }),
          id,
        )
      this.db
        .query(`
        update node_leases set state = ${stopOrQuarantine}, cancel_reason = 'permissions-changed'
        where node_id = ? and ${cancellable} and (
          repo not in (select value from json_each(?))
          or worker_id not in (select value from json_each(?))
        )
      `)
        .run(id, JSON.stringify(repos), JSON.stringify(workers))
    })
  }

  cancel(leaseId: string): boolean {
    parse(nodeToken, leaseId)
    return this.update(() => {
      const { changes } = this.db
        .query(`
        update node_leases set state = ${stopOrQuarantine}, cancel_reason = 'cancelled'
        where id = ? and ${cancellable}
      `)
        .run(leaseId)
      return changes !== 0
    })
  }

  fenceOrphanedLeases(): void {
    this.update(() => {
      this.db.exec(`
        update node_leases set state = ${stopOrQuarantine}, cancel_reason = 'cancelled'
          where ${cancellable};
        update nodes set presence_until = 0 where presence_until != 0;
      `)
    })
  }

  readCapabilities(id: string): NodeCapabilities | undefined {
    parse(nodeId, id)
    const node = this.db.query<NodeRow, [string]>('select * from nodes where id = ?').get(id)
    return node === null ? undefined : nodeCapabilities(node, this.now())
  }

  listCapabilities(): NodeCapabilities[] {
    const now = this.now()
    return this.db
      .query<NodeRow, []>('select * from nodes order by id')
      .all()
      .map((node) => nodeCapabilities(node, now))
  }

  /** Aggregates harness models reported by currently online nodes. */
  reportedModels(): NodeReportedModels {
    const merged = new Map<string, { models: Set<string>; nodeIds: string[] }>()
    for (const node of this.listCapabilities()) {
      if (!node.online || node.models === undefined) continue
      for (const [kind, list] of Object.entries(node.models)) {
        if (list === undefined || list.length === 0) continue
        const entry = merged.get(kind) ?? { models: new Set<string>(), nodeIds: [] }
        for (const model of list) entry.models.add(model)
        if (!entry.nodeIds.includes(node.id)) entry.nodeIds.push(node.id)
        merged.set(kind, entry)
      }
    }
    return Object.fromEntries(
      [...merged.entries()].map(([kind, entry]) => [
        kind,
        { models: [...entry.models], nodeIds: entry.nodeIds },
      ]),
    )
  }

  listAssignments(): NodeAssignmentSummary[] {
    return this.update(() =>
      this.db
        .query<NodeAssignmentSummary, []>(`
        select node_id as nodeId, repo, task_id as taskId, attempt,
          worker_id as workerId, seat_key as seat, state
        from node_leases where ${holdsSeat} order by node_id, rowid
      `)
        .all(),
    )
  }

  hello(id: string, input: Hello) {
    const hello = parse(nodeHello, input)
    return this.update((now) => {
      const node = this.node(id)
      if (node.revoked) throw new NodeProtocolError(403, 'node is revoked')
      if (hello.version !== NODE_PROTOCOL_VERSION) {
        this.db
          .query('update nodes set protocol_version = ?, presence_until = 0 where id = ?')
          .run(hello.version, id)
        throw new NodeProtocolError(426, `node protocol version ${NODE_PROTOCOL_VERSION} required`)
      }
      const allowedRepos = new Set(JSON.parse(node.allowed_repos) as string[])
      const allowedWorkers = new Set(JSON.parse(node.allowed_workers) as string[])
      const repos = hello.repos.filter((repo) => allowedRepos.has(repo))
      const workers = hello.workers.filter(({ id: worker }) => allowedWorkers.has(worker))
      const capabilities: RepoCapabilities = {}
      if (hello.repoBases !== undefined) {
        capabilities.repoBases = Object.fromEntries(
          Object.entries(hello.repoBases).filter(([repo]) => repos.includes(repo)),
        )
      }
      if (hello.repoSetup !== undefined) {
        capabilities.repoSetup = Object.fromEntries(
          Object.entries(hello.repoSetup).filter(([repo]) => repos.includes(repo)),
        )
      }
      const draining = hello.draining ?? false
      this.db
        .query(`
        update nodes set repos = ?, workers = ?, capabilities = ?, slots = ?, draining = ?,
          protocol_version = ?, presence_until = ?, last_seen_at = ?
        where id = ?
      `)
        .run(
          JSON.stringify(repos),
          JSON.stringify(workers),
          JSON.stringify({
            ...capabilities,
            health: hello.health === undefined ? undefined : { ...hello.health, reportedAt: now },
            ...(hello.models === undefined ? {} : { models: hello.models }),
          }),
          hello.slots,
          Number(draining),
          hello.version,
          now + NODE_HEARTBEAT_TTL_MS,
          now,
          id,
        )
      if (draining) {
        this.db
          .query(`
          update node_leases set state = 'stopped', cancel_reason = 'cancelled'
          where node_id = ? and state = 'offered'
        `)
          .run(id)
      }
      return {
        version: NODE_PROTOCOL_VERSION,
        repos,
        workers,
        ...capabilities,
        ...(hello.models === undefined ? {} : { models: hello.models }),
        slots: hello.slots,
        draining,
      }
    })
  }

  queue(input: Assignment): NodeLease {
    const { slotKeys, ...pin } = parse(nodeAssignment, input)
    return this.update((now) => {
      const node = this.node(pin.nodeId)
      if (
        node.revoked ||
        !(JSON.parse(node.allowed_repos) as string[]).includes(pin.repo) ||
        !(JSON.parse(node.allowed_workers) as string[]).includes(pin.workerId)
      ) {
        throw new NodeProtocolError(403, 'node is not allowed to run this assignment')
      }
      if (
        node.draining ||
        node.protocol_version !== NODE_PROTOCOL_VERSION ||
        node.presence_until <= now ||
        !this.advertises(node, pin)
      ) {
        throw new NodeProtocolError(409, 'node is not ready for this assignment')
      }
      if (
        this.db
          .query(`select 1 from node_leases where repo = ? and task_id = ?
        and (attempt = ? or ${holdsSeat}) limit 1`)
          .get(pin.repo, pin.taskId, pin.attempt)
      ) {
        throw new NodeProtocolError(409, 'task already has a lease for this or a live attempt')
      }
      if (this.occupancy(pin.nodeId, true) >= node.slots) {
        throw new NodeProtocolError(409, 'node slots are busy')
      }
      const leaseId = randomBytes(32).toString('base64url')
      const baseSeat = slotKeys?.[0] ?? pin.seat
      const seatKey = this.seatState.availableAt(baseSeat, now)
        ? baseSeat
        : `${baseSeat}-${pin.nodeId}-${leaseId.slice(0, 6)}`
      const expiresAt = now + NODE_LEASE_TTL_MS
      this.db
        .query(`
        insert into node_leases (id, node_id, repo, task_id, attempt, worker_id,
          seat, seat_key, base, workspace_id, constraints, state, expires_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered', ?)
      `)
        .run(
          leaseId,
          pin.nodeId,
          pin.repo,
          pin.taskId,
          pin.attempt,
          pin.workerId,
          pin.seat,
          seatKey,
          pin.base,
          pin.workspaceId,
          JSON.stringify({ workerKind: pin.workerKind, setupDigest: pin.setupDigest }),
          expiresAt,
        )
      return { ...pin, leaseId, seatKey, expiresAt }
    })
  }

  poll(id: string, input: z.infer<typeof nodePoll>): PollResult {
    const { leaseId } = parse(nodePoll, input)
    return this.update((now) => {
      const node = this.node(id)
      const lease =
        leaseId === undefined
          ? this.db
              .query<LeaseRow, [string]>(`
            select * from node_leases where node_id = ? and state = 'quarantined' order by rowid limit 1
          `)
              .get(id)
          : this.ownedLease(id, leaseId)
      if (lease !== null && lease.state !== 'active') {
        if (lease.state === 'offered') throw new NodeProtocolError(409, 'lease was not issued')
        return { kind: 'cancel', leaseId: lease.id, reason: lease.cancel_reason ?? 'finished' }
      }
      if (node.revoked) return { kind: 'idle', reason: 'revoked' }
      if (node.protocol_version !== NODE_PROTOCOL_VERSION || node.presence_until <= now) {
        return { kind: 'idle', reason: 'hello-required' }
      }
      this.db
        .query('update nodes set presence_until = ?, last_seen_at = ? where id = ?')
        .run(now + NODE_HEARTBEAT_TTL_MS, now, id)
      const expiresAt = now + NODE_LEASE_TTL_MS
      if (lease !== null) {
        this.db.query('update node_leases set expires_at = ? where id = ?').run(expiresAt, lease.id)
        const commands = this.db
          .query<{ id: string; command: string }, [string]>(`
          select id, command from node_commands where lease_id = ? and final_seq is null order by rowid
        `)
          .all(lease.id)
        this.db
          .query(`
          update node_commands set delivered = 1 where lease_id = ? and delivered = 0
        `)
          .run(lease.id)
        return {
          kind: 'heartbeat',
          leaseId: lease.id,
          expiresAt,
          commands: commands.map(({ id, command }) => ({
            id,
            command: JSON.parse(command) as WorkspaceCommand,
          })),
        }
      }
      if (node.draining) return { kind: 'idle', reason: 'draining' }
      if (this.occupancy(id, false) >= node.slots) return { kind: 'idle', reason: 'ready' }
      const offers = this.db
        .query<LeaseRow, [string]>(`
        select * from node_leases where node_id = ? and state = 'offered' order by rowid
      `)
        .all(id)
      for (const offer of offers) {
        const pin = pinnedLease(offer, expiresAt)
        if (!this.advertises(node, pin)) {
          this.db
            .query(
              "update node_leases set state = 'stopped', cancel_reason = 'cancelled' where id = ?",
            )
            .run(offer.id)
          continue
        }
        // Commit the active state before sending the offer. A lost response cannot be replayed as a run.
        this.db
          .query("update node_leases set state = 'active', expires_at = ? where id = ?")
          .run(expiresAt, offer.id)
        return { kind: 'run', lease: pin }
      }
      return { kind: 'idle', reason: 'ready' }
    })
  }

  sendCommand(leaseId: string, input: WorkspaceCommand): string {
    parse(nodeToken, leaseId)
    const command = parse(workspaceCommand, input)
    const encoded = JSON.stringify(command)
    const wireBytes = Buffer.byteLength(encoded) + 128
    let attachmentBytes = 0
    if (command.kind === 'attach') {
      for (const { content } of command.entries) {
        if (content !== null) attachmentBytes += Buffer.byteLength(content, 'base64')
      }
    }
    return this.update(() => {
      const lease = this.lease(leaseId)
      if (lease === null) throw new NodeProtocolError(404, 'unknown lease')
      if (lease.state !== 'offered' && lease.state !== 'active') {
        throw new NodeProtocolError(409, 'lease cannot accept commands')
      }
      if (command.kind === 'prepare') {
        const { setupDigest } = JSON.parse(lease.constraints) as OfferConstraints
        const digest =
          command.setupCommand === null
            ? null
            : createHash('sha256').update(command.setupCommand).digest('hex')
        if (setupDigest !== undefined && setupDigest !== digest) {
          throw new NodeProtocolError(409, 'setup command differs from the lease pin')
        }
      }
      if (
        command.kind === 'agent.kill' &&
        !this.db
          .query(`
        select 1 from node_commands where id = ? and lease_id = ? and kind = 'agent'
      `)
          .get(command.commandId, leaseId)
      ) {
        throw new NodeProtocolError(409, 'agent command does not belong to this lease')
      }
      if (command.kind === 'task.respond') {
        const row = this.db
          .query<{ request: string }, [string, string, string]>(`
          select i.request from node_interactions i join node_commands a on a.id = i.agent_id
          where a.lease_id = ? and a.id = ? and a.final_seq is null
            and i.request_id = ? and i.answered = 0
        `)
          .get(leaseId, command.commandId, command.requestId)
        if (row === null) throw new NodeProtocolError(409, 'node request is no longer pending')
        const request = JSON.parse(row.request) as
          | { kind: 'task.question' }
          | { kind: 'task.git'; verb: string; message?: string }
        const response = command.response
        if (
          request.kind === 'task.question'
            ? response.kind !== 'answer'
            : response.kind !== 'git' ||
              response.verb !== request.verb ||
              response.message !== request.message
        ) {
          throw new NodeProtocolError(409, 'response differs from the node request')
        }
      }
      const queued = this.db
        .query<
          {
            total: number
            pending: number
            wire: number
            attachments: number
            releasing: number
          },
          [string]
        >(`
        select count(*) as total, count(*) filter (where final_seq is null) as pending,
          coalesce(sum(wire_bytes) filter (where final_seq is null), 0) as wire,
          coalesce(sum(attachment_bytes), 0) as attachments,
          count(*) filter (where kind = 'release') as releasing
        from node_commands where lease_id = ?
      `)
        .get(leaseId)
      if (
        queued === null ||
        queued.total >= 4096 ||
        queued.pending >= NODE_MAX_PENDING_COMMANDS ||
        queued.wire + wireBytes > NODE_MAX_COMMAND_BYTES ||
        queued.attachments + attachmentBytes > MAX_WORKSPACE_DELTA_BYTES
      ) {
        throw new NodeProtocolError(409, 'lease command queue limit exceeded')
      }
      if (queued.releasing && command.kind !== 'agent.kill') {
        throw new NodeProtocolError(409, 'lease is releasing')
      }
      const id = randomBytes(32).toString('base64url')
      this.db
        .query(`
        insert into node_commands (id, lease_id, kind, command, wire_bytes, attachment_bytes)
        values (?, ?, ?, ?, ?, ?)
      `)
        .run(id, leaseId, command.kind, encoded, wireBytes, attachmentBytes)
      if (command.kind === 'task.respond') {
        this.db
          .query('update node_interactions set answered = 1 where agent_id = ? and request_id = ?')
          .run(command.commandId, command.requestId)
      }
      return id
    })
  }

  readLease(leaseId: string): NodeLeaseStatus | undefined {
    parse(nodeToken, leaseId)
    return this.update(() => {
      const lease = this.lease(leaseId)
      if (lease === null) return undefined
      return {
        ...pinnedLease(lease),
        state: lease.state,
        terminal:
          lease.state === 'stopped' || lease.state === 'succeeded' || lease.state === 'failed',
        cancelReason: lease.cancel_reason,
        eventCursor: lease.event_cursor,
        result: lease.result === null ? undefined : (JSON.parse(lease.result) as NodeJson),
      }
    })
  }

  readEvents(leaseId: string, after: number): { seq: number; event: NodeObservation }[] {
    parse(nodeToken, leaseId)
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new NodeProtocolError(400, 'invalid node event cursor')
    }
    return this.db
      .query<{ seq: number; event: string }, [string, number, number]>(`
      select seq, event from node_attempt_events where lease_id = ? and seq > ?
      order by seq limit ?
    `)
      .all(leaseId, after, EVENT_READ_LIMIT)
      .map(({ seq, event }) => ({ seq, event: JSON.parse(event) as NodeObservation }))
  }

  appendEvents(id: string, input: z.infer<typeof nodeEvents>): { acknowledged: number } {
    const { leaseId, events } = parse(nodeEvents, input)
    return this.update(() =>
      this.db.transaction(() => {
        const lease = this.ownedLease(id, leaseId)
        if (lease.state !== 'active' && lease.state !== 'succeeded' && lease.state !== 'failed') {
          throw new NodeProtocolError(409, 'lease cannot accept events')
        }
        const observed = this.db.query<{ event: string }, [string, number]>(`
          select event from node_attempt_events where lease_id = ? and seq = ?
        `)
        const insert = this.db.query(
          'insert into node_attempt_events (lease_id, seq, event) values (?, ?, ?)',
        )
        let cursor = lease.event_cursor
        let previous: number | undefined
        let released = false
        for (const { seq, event } of events) {
          if (previous !== undefined && seq !== previous + 1) {
            throw new NodeProtocolError(409, 'events are not consecutive')
          }
          previous = seq
          const encoded = JSON.stringify(event)
          if (seq <= lease.event_cursor) {
            const saved = observed.get(leaseId, seq)
            if (
              saved === null ||
              (saved.event !== encoded &&
                !isDeepStrictEqual(JSON.parse(saved.event), JSON.parse(encoded)))
            ) {
              throw new NodeProtocolError(409, 'event differs from the accepted sequence')
            }
            continue
          }
          if (released || lease.state !== 'active' || seq !== cursor + 1) {
            throw new NodeProtocolError(409, 'event does not follow the accepted sequence')
          }
          released = this.recordCommandEvent(lease, seq, event, Buffer.byteLength(encoded))
          insert.run(leaseId, seq, encoded)
          cursor = seq
        }
        if (cursor !== lease.event_cursor) {
          this.db.query('update node_leases set event_cursor = ? where id = ?').run(cursor, leaseId)
        }
        if (released) {
          this.db
            .query("update node_leases set state = 'succeeded', result = 'null' where id = ?")
            .run(leaseId)
        }
        return { acknowledged: cursor }
      })(),
    )
  }

  private recordCommandEvent(
    lease: LeaseRow,
    seq: number,
    event: NodeObservation,
    bytes: number,
  ): boolean {
    const command = this.db
      .query<CommandRow, [string, string]>(`
      select kind, delivered, final_seq, observations, observed_bytes, chunk_bytes
      from node_commands where lease_id = ? and id = ?
    `)
      .get(lease.id, event.commandId)
    if (command === null || !command.delivered || command.final_seq !== null) {
      throw new NodeProtocolError(409, 'command is not pending on this lease')
    }
    const terminal = event.kind === 'command.done' || event.kind === 'command.failed'
    let chunkBytes = command.chunk_bytes
    if (event.kind === 'command.event') {
      const matches =
        'kind' in event.value
          ? command.kind === 'agent'
          : command.kind === 'check' || command.kind === 'prepare'
      if (!matches || chunkBytes !== 0) {
        throw new NodeProtocolError(409, 'observation does not match the command')
      }
      if (
        'kind' in event.value &&
        (event.value.kind === 'task.question' || event.value.kind === 'task.git')
      ) {
        const result = this.db
          .query(
            'insert or ignore into node_interactions (agent_id,request_id,request) values (?,?,?)',
          )
          .run(event.commandId, event.value.requestId, JSON.stringify(event.value))
        if (result.changes === 0)
          throw new NodeProtocolError(409, 'node request was already registered')
      }
    } else if (event.kind === 'command.chunk') {
      chunkBytes += Buffer.byteLength(event.data, 'base64')
      if (
        !['attachments', 'status', 'check', 'review', 'replies.read', 'agent', 'delta'].includes(
          command.kind,
        )
      ) {
        throw new NodeProtocolError(409, 'command does not support a chunked result')
      }
    } else if (event.kind === 'command.done') {
      if (chunkBytes !== 0 && (event.value !== undefined || chunkBytes <= NODE_MAX_INLINE_BYTES)) {
        throw new NodeProtocolError(409, 'invalid chunked command completion')
      }
      const value =
        chunkBytes === 0 ? event.value : this.commandResult(lease.id, event.commandId, chunkBytes)
      const descriptor =
        command.kind === 'delta'
          ? {
              kind: 'delta' as const,
              maxBytes:
                this.db
                  .query<{ maxBytes: number }, [string]>(
                    "select json_extract(command, '$.maxBytes') as maxBytes from node_commands where id = ?",
                  )
                  .get(event.commandId)?.maxBytes ?? 0,
            }
          : { kind: command.kind }
      if (!workspaceCommandResult(descriptor, value, lease.base)) {
        throw new NodeProtocolError(409, 'result does not match the command')
      }
    }
    // Keep room for a final failure report after the stream hits its budget.
    if (
      !terminal &&
      (command.observations >= MAX_COMMAND_OBSERVATIONS ||
        command.observed_bytes + bytes > MAX_COMMAND_OBSERVATION_BYTES ||
        chunkBytes > NODE_MAX_RESULT_BYTES)
    ) {
      throw new NodeProtocolError(409, 'command observation limit exceeded')
    }
    this.db
      .query(`
      update node_commands set observations = observations + 1, observed_bytes = observed_bytes + ?,
        chunk_bytes = ?, final_seq = ?, command = case when ? then null else command end
      where id = ?
    `)
      .run(bytes, chunkBytes, terminal ? seq : null, Number(terminal), event.commandId)
    return event.kind === 'command.done' && command.kind === 'release'
  }

  private commandResult(leaseId: string, commandId: string, bytes: number): unknown {
    const body = Buffer.allocUnsafe(bytes)
    let written = 0
    for (const { data } of this.db
      .query<{ data: string }, [string, string]>(`
      select json_extract(event, '$.data') as data from node_attempt_events
      where lease_id = ? and json_extract(event, '$.commandId') = ?
        and json_extract(event, '$.kind') = 'command.chunk' order by seq
    `)
      .iterate(leaseId, commandId)) {
      written += body.write(data, written, bytes - written, 'base64')
    }
    try {
      if (written === bytes) return JSON.parse(utf8.decode(body)) as unknown
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error
    }
    throw new NodeProtocolError(409, 'invalid chunked command result')
  }

  complete(id: string, input: z.infer<typeof nodeCompletion>): { status: typeof input.status } {
    const completion = parse(nodeCompletion, input)
    return this.update(() => {
      const node = this.node(id)
      const lease = this.ownedLease(id, completion.leaseId)
      if (completion.status === 'stopped') {
        if (lease.state === 'quarantined') {
          this.db.query("update node_leases set state = 'stopped' where id = ?").run(lease.id)
        } else if (lease.state === 'offered' || lease.state === 'active') {
          throw new NodeProtocolError(409, 'lease is not awaiting stop')
        }
      } else {
        if (
          node.revoked ||
          lease.state !== 'active' ||
          this.db.query('select 1 from node_commands where lease_id = ? limit 1').get(lease.id)
        ) {
          throw new NodeProtocolError(409, 'lease cannot accept a result')
        }
        this.db
          .query('update node_leases set state = ?, result = ? where id = ?')
          .run(completion.status, JSON.stringify(completion.result), lease.id)
      }
      return { status: completion.status }
    })
  }

  private update<T>(change: (now: number) => T): T {
    const result = this.db
      .transaction(() => {
        const now = this.now()
        this.db
          .query(`
        update node_leases set state = ${stopOrQuarantine}, cancel_reason = 'expired'
        where ${cancellable} and expires_at <= ?
      `)
          .run(now)
        try {
          return change(now)
        } catch (error) {
          // Keep expiry and incompatible hello invalidation even when the request is rejected.
          if (error instanceof NodeProtocolError) return error
          throw error
        }
      })
      .immediate()
    if (result instanceof NodeProtocolError) throw result
    return result
  }

  private node(id: string): NodeRow {
    const node = this.db.query<NodeRow, [string]>('select * from nodes where id = ?').get(id)
    if (node === null) throw new NodeProtocolError(404, 'node is not registered')
    return node
  }

  activeLease(id: string, leaseId: string): NodeLease {
    parse(nodeId, id)
    parse(nodeToken, leaseId)
    return this.update(() => {
      const lease = this.ownedLease(id, leaseId)
      if (lease.state !== 'active') throw new NodeProtocolError(409, 'lease is not active')
      return pinnedLease(lease)
    })
  }

  private lease(leaseId: string): LeaseRow | null {
    return this.db.query<LeaseRow, [string]>('select * from node_leases where id = ?').get(leaseId)
  }

  private ownedLease(id: string, leaseId: string): LeaseRow {
    const lease = this.db
      .query<LeaseRow, [string, string]>('select * from node_leases where id = ? and node_id = ?')
      .get(leaseId, id)
    if (lease === null) throw new NodeProtocolError(404, 'lease does not belong to this node')
    return lease
  }

  private advertises(
    node: NodeRow,
    pin: Pick<NodeLease, 'repo' | 'workerId' | 'workerKind' | 'base' | 'setupDigest'>,
  ): boolean {
    const { repoBases, repoSetup } = JSON.parse(node.capabilities) as RepoCapabilities
    return (
      (JSON.parse(node.repos) as Hello['repos']).includes(pin.repo) &&
      (repoBases === undefined ||
        !Object.hasOwn(repoBases, pin.repo) ||
        repoBases[pin.repo]?.includes(pin.base) === true) &&
      (pin.setupDigest === undefined || repoSetup?.[pin.repo] === pin.setupDigest) &&
      (JSON.parse(node.workers) as Hello['workers']).some(
        ({ id, ready, kind }) =>
          id === pin.workerId && ready && (pin.workerKind === undefined || kind === pin.workerKind),
      )
    )
  }

  private occupancy(id: string, includeOffers: boolean): number {
    const row = this.db
      .query<{ count: number }, [string]>(`
      select count(*) as count from node_leases where node_id = ? and ${holdsSeat}
        ${includeOffers ? '' : "and state != 'offered'"}
    `)
      .get(id)
    return row?.count ?? 0
  }
}
