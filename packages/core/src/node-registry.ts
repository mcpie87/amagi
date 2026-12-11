import { Database } from 'bun:sqlite'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { z } from 'zod'
import type { EventBody } from './events.ts'
import type { NodeReportedModels } from './models.ts'
import {
  NODE_PROTOCOL_VERSION,
  type NodeLease,
  type NodePollResult,
  NodeProtocolError,
  type NodePublish,
  type NodeTaskSpec,
  type NodeTrackerCall,
  type NodeUpload,
  type NodeUploaded,
  type nodeCancelReason,
  nodeCompletion,
  nodeEnrollment,
  nodeEvents,
  nodeHello,
  nodeId,
  nodePoll,
  nodePublish,
  nodeQueuedTask,
  nodeToken,
  nodeTrackerCall,
  nodeUpload,
} from './node-protocol.ts'
import { stateHome } from './paths.ts'
import type { WorkflowAgentStep, WorkflowIntervention } from './workflow.ts'

export { type NodeLease, type NodePollResult, NodeProtocolError } from './node-protocol.ts'
export type PollResult = NodePollResult

export const NODE_HEARTBEAT_TTL_MS = 60_000
export const NODE_LEASE_TTL_MS = 60_000
export const nodeRegistryPath = (): string => join(stateHome(), 'amagi', 'nodes.db')

const holdsSeat = "state in ('active', 'quarantined')"

type Hello = z.infer<typeof nodeHello>
type QueuedTask = z.infer<typeof nodeQueuedTask>
type CancelReason = z.infer<typeof nodeCancelReason>
type LeaseState = 'active' | 'quarantined' | 'stopped' | 'succeeded' | 'failed'
type RepoCapabilities = Pick<Hello, 'repoBases' | 'repoSetup'>
type CapabilityMetadata = RepoCapabilities & {
  health?: NonNullable<Hello['health']> & { reportedAt: number }
  models?: Hello['models']
}
/** The controller side of a claimed lease: what the node fetches, reports and asks to publish. */
export type NodeAttemptHost = {
  spec(): NodeTaskSpec
  events(events: EventBody[]): void
  publish(request: NodePublish, signal: AbortSignal): Promise<{ number: number; url: string }>
  upload(request: NodeUpload, signal: AbortSignal): Promise<NodeUploaded>
  /** A stored file of the snapshot the lease resumes from; see `NodeTaskSpec.snapshot`. */
  snapshot(name: string): Uint8Array
  /** The node parked the lease; an answer recorded before the park must resume it. */
  parked(): void
  /** The run renewed its lease on `step`; returns the interventions to deliver to it. */
  heartbeat(step: WorkflowAgentStep | null): WorkflowIntervention[]
  /** Applies a tracker call of the run; the host decides which issues the run may touch. */
  tracker(call: NodeTrackerCall, signal: AbortSignal): Promise<unknown>
  /** The lease ended; `lost` unless the node reported its run finished. */
  ended(lost: boolean): void
}

/** Hosts a claimed queued task of one repository, from the payload it was queued with. */
export type QueueClaimant = (lease: NodeLease, payload: unknown) => NodeAttemptHost

export type QueuedTaskStatus = {
  taskId: string
  queuedAt: number
  payload: unknown
  /** Why no node has taken the task yet. */
  waiting: string
}

type OfferConstraints = Pick<QueuedTask, 'workerKind' | 'setupDigest'>

export type NodeLeaseStatus = NodeLease & {
  state: LeaseState
  terminal: boolean
  cancelReason: CancelReason | null
}

export type NodeAssignmentSummary = {
  nodeId: string
  repo: string
  taskId: string
  attempt: number
  workerId: string
  seat: string
  state: 'active' | 'quarantined'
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
  epoch: number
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
    epoch: lease.epoch,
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
    private readonly remoteOwner: (key: string) => string | undefined,
    private readonly checkLocalStart: (key: string) => void,
  ) {
    super()
  }

  available(key: string): boolean {
    return !super.has(key) && this.remoteOwner(key) === undefined
  }

  override get(key: string): string | undefined {
    return super.get(key) ?? this.remoteOwner(key)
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
  private readonly claimants = new Map<string, QueueClaimant>()
  private readonly hosts = new Map<string, NodeAttemptHost>()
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
          parked text check (parked in ('waiting', 'answered')),
          epoch integer not null default 1,
          cancel_reason text,
          expires_at integer not null,
          event_cursor integer not null default 0,
          result text,
          unique (repo, task_id, attempt)
        );
        create table if not exists node_queue (
          repo text not null,
          task_id text not null,
          task text not null,
          payload text not null,
          queued_at integer not null,
          primary key (repo, task_id)
        );
        create unique index if not exists node_live_seat on node_leases(seat_key) where ${holdsSeat};
        create unique index if not exists node_live_task on node_leases(repo, task_id) where ${holdsSeat};
        create index if not exists node_live_leases on node_leases(node_id, state) where ${holdsSeat};
        create index if not exists node_expiry on node_leases(expires_at) where state = 'active';
        drop trigger if exists retire_node_commands;
        drop table if exists node_interactions;
        drop table if exists node_commands;
        drop table if exists node_attempt_events;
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
          const leaseColumns = this.db
            .query<{ name: string }, []>('pragma table_info(node_leases)')
            .all()
          const queueColumns = this.db
            .query<{ name: string }, []>('pragma table_info(node_queue)')
            .all()
          if (!queueColumns.some(({ name }) => name === 'epoch')) {
            this.db.exec('alter table node_queue add column epoch integer not null default 0')
          }
          if (!leaseColumns.some(({ name }) => name === 'epoch')) {
            this.db.exec(`
              alter table node_leases add column parked text check (parked in ('waiting', 'answered'));
              alter table node_leases add column epoch integer not null default 1;
            `)
          }
          // Offers pinned to a node before the task queue were never delivered.
          this.db.exec(
            "update node_leases set state = 'stopped', cancel_reason = 'cancelled' where state = 'offered'",
          )
        })
        .immediate()
    } catch (error) {
      this.db.close()
      throw error
    }
    const remoteSeat = this.db.query<{ node_id: string }, [string]>(`
      select node_id from node_leases where seat_key = ? and ${holdsSeat}
    `)
    this.seatState = new NodeSeats(
      (key) => {
        const row = remoteSeat.get(key)
        return row === null ? undefined : `node:${row.node_id}`
      },
      (key) =>
        this.update(() => {
          if (remoteSeat.get(key) !== null) throw new NodeProtocolError(409, 'seat is busy')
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
        update node_leases set state = 'quarantined', cancel_reason = 'revoked'
        where node_id = ? and state = 'active'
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
        update node_leases set state = 'quarantined', cancel_reason = 'permissions-changed'
        where node_id = ? and state = 'active' and (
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
        update node_leases set state = 'quarantined', cancel_reason = 'cancelled'
        where id = ? and state = 'active'
      `)
        .run(leaseId)
      return changes !== 0
    })
  }

  fenceOrphanedLeases(): void {
    this.update(() => {
      this.db.exec(`
        update node_leases set state = 'quarantined', cancel_reason = 'cancelled'
          where state = 'active';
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

  /**
   * Sets who hosts the claimed queued tasks of `repo` until the returned function unsets it.
   * Nodes are offered a repository's tasks only while it has a claimant; the claimant runs once
   * per claim, after it commits, inside the claiming node's poll.
   */
  claimQueued(repo: string, claimant: QueueClaimant): () => void {
    this.claimants.set(repo, claimant)
    return () => {
      if (this.claimants.get(repo) === claimant) this.claimants.delete(repo)
    }
  }

  /** Holds a task, persisted with its JSON `payload`, until a polling node qualified for it claims it. */
  enqueue(input: QueuedTask, payload: unknown): void {
    const task = parse(nodeQueuedTask, input)
    this.update((now) => {
      if (
        this.db
          .query('select 1 from node_queue where repo = ? and task_id = ?')
          .get(task.repo, task.taskId) ||
        this.db
          .query(`select 1 from node_leases where repo = ? and task_id = ?
        and (attempt = ? or ${holdsSeat}) limit 1`)
          .get(task.repo, task.taskId, task.attempt)
      ) {
        throw new NodeProtocolError(409, 'task is queued or has a lease for this or a live attempt')
      }
      this.db
        .query(
          'insert into node_queue (repo, task_id, task, payload, queued_at) values (?, ?, ?, ?, ?)',
        )
        .run(task.repo, task.taskId, JSON.stringify(task), JSON.stringify(payload ?? null), now)
    })
  }

  /**
   * Queues a lost lease's task again for any qualified node, under the next epoch. Deleting the
   * lease answers its node with 404, so the lost node stops and cannot write to the new attempt.
   */
  requeue(leaseId: string, profiles: QueuedTask['profiles'], payload: unknown): void {
    parse(nodeToken, leaseId)
    this.update((now) => {
      const row = this.lease(leaseId)
      // A reconnected lost node acknowledges its stop before expiry ends the run, leaving the
      // lease stopped rather than quarantined; both are the same lost attempt to requeue.
      if (
        row?.state !== 'quarantined' &&
        !(row?.state === 'stopped' && row.cancel_reason === 'expired')
      )
        throw new NodeProtocolError(409, 'lease is not lost')
      const {
        leaseId: _,
        nodeId: __,
        seatKey: ___,
        expiresAt: ____,
        epoch,
        ...pin
      } = pinnedLease(row)
      const task = parse(nodeQueuedTask, {
        ...pin,
        profiles,
        workspaceId: randomBytes(16).toString('hex'),
      })
      // shortcut: this frees the seat while the lost node may still be running in it, hold it until the node reports back if seats get oversubscribed.
      this.db.query('delete from node_leases where id = ?').run(leaseId)
      this.db
        .query(
          'insert into node_queue (repo, task_id, task, payload, queued_at, epoch) values (?, ?, ?, ?, ?, ?)',
        )
        .run(
          task.repo,
          task.taskId,
          JSON.stringify(task),
          JSON.stringify(payload ?? null),
          now,
          epoch + 1,
        )
    })
  }

  /** Removes a task no node has claimed yet. False once a node claimed it. */
  dequeue(repo: string, taskId: string): boolean {
    return this.update(
      () =>
        this.db.query('delete from node_queue where repo = ? and task_id = ?').run(repo, taskId)
          .changes !== 0,
    )
  }

  /** The repository's unclaimed tasks, oldest first, with why each is still waiting. */
  queuedTasks(repo: string): QueuedTaskStatus[] {
    return this.update((now) => {
      const nodes = this.db
        .query<NodeRow, []>('select * from nodes order by id')
        .all()
        .filter((node) => nodeCapabilities(node, now).online && !node.draining)
      return this.db
        .query<{ task: string; payload: string; queued_at: number }, [string]>(
          'select task, payload, queued_at from node_queue where repo = ? order by rowid',
        )
        .all(repo)
        .map((row) => {
          const task = JSON.parse(row.task) as QueuedTask
          const reasons = nodes.map((node) => [node, this.unqualified(node, task)] as const)
          const free = reasons.some(
            ([node, reason]) => reason === null && this.occupancy(node.id) < node.slots,
          )
          const waiting =
            nodes.length === 0
              ? 'No execution node is online'
              : reasons.every(([, reason]) => reason !== null)
                ? `No online execution node is qualified: ${reasons.map(([node, reason]) => `${node.id} ${reason}`).join('; ')}`
                : free
                  ? 'Waiting for a qualified node to poll'
                  : 'Waiting for a free slot on a qualified node'
          return {
            taskId: task.taskId,
            queuedAt: row.queued_at,
            payload: JSON.parse(row.payload) as unknown,
            waiting,
          }
        })
    })
  }

  /** Parks an active lease on a human: it frees its slot, and its node keeps renewing it until answered. */
  park(leaseId: string): boolean {
    parse(nodeToken, leaseId)
    return this.update(
      () =>
        this.db
          .query("update node_leases set parked = 'waiting' where id = ? and state = 'active'")
          .run(leaseId).changes !== 0,
    )
  }

  /** Marks a parked lease answered, so its node resumes it before claiming queued tasks. */
  answerParked(leaseId: string): boolean {
    parse(nodeToken, leaseId)
    return this.update(
      () =>
        this.db
          .query(
            "update node_leases set parked = 'answered' where id = ? and state = 'active' and parked = 'waiting'",
          )
          .run(leaseId).changes !== 0,
    )
  }

  poll(id: string, input: z.infer<typeof nodePoll>): PollResult {
    const { leaseId, step } = parse(nodePoll, input)
    let claimed: (() => void) | undefined
    const result = this.update((now): PollResult => {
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
        return { kind: 'heartbeat', leaseId: lease.id, expiresAt }
      }
      if (node.draining) return { kind: 'idle', reason: 'draining' }
      if (this.occupancy(id) >= node.slots) return { kind: 'idle', reason: 'ready' }
      const answered = this.db
        .query<LeaseRow, [string]>(`
        select * from node_leases where node_id = ? and state = 'active' and parked = 'answered'
        order by rowid limit 1
      `)
        .get(id)
      if (answered !== null) {
        this.db
          .query('update node_leases set parked = null, expires_at = ? where id = ?')
          .run(expiresAt, answered.id)
        return { kind: 'run', lease: pinnedLease(answered, expiresAt) }
      }
      for (const row of this.db
        .query<{ task: string; payload: string; epoch: number }, []>(
          'select task, payload, epoch from node_queue order by rowid',
        )
        .all()) {
        const task = JSON.parse(row.task) as QueuedTask
        const claimant = this.claimants.get(task.repo)
        if (claimant === undefined || this.unqualified(node, task) !== null) continue
        const leaseId = randomBytes(32).toString('base64url')
        const seatKey = this.seatState.available(task.seat)
          ? task.seat
          : `${task.seat}-${id}-${leaseId.slice(0, 6)}`
        const epoch = Math.max(
          row.epoch,
          this.db
            .query<{ epoch: number }, [string, string]>(
              'select coalesce(max(epoch), 0) + 1 as epoch from node_leases where repo = ? and task_id = ?',
            )
            .get(task.repo, task.taskId)?.epoch ?? 1,
        )
        // Commit the active state before sending the lease. A lost response cannot be replayed as a run.
        this.db
          .query(`
          insert into node_leases (id, node_id, repo, task_id, attempt, worker_id,
            seat, seat_key, base, workspace_id, constraints, state, expires_at, epoch)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `)
          .run(
            leaseId,
            id,
            task.repo,
            task.taskId,
            task.attempt,
            task.workerId,
            task.seat,
            seatKey,
            task.base,
            task.workspaceId,
            JSON.stringify({ workerKind: task.workerKind, setupDigest: task.setupDigest }),
            expiresAt,
            epoch,
          )
        this.db
          .query('delete from node_queue where repo = ? and task_id = ?')
          .run(task.repo, task.taskId)
        const { profiles: _, ...pin } = task
        const lease = { ...pin, nodeId: id, leaseId, seatKey, expiresAt, epoch }
        claimed = () => {
          try {
            this.hosts.set(leaseId, claimant(lease, JSON.parse(row.payload)))
          } catch (error) {
            this.cancel(leaseId)
            throw error
          }
        }
        return { kind: 'run', lease }
      }
      return { kind: 'idle', reason: 'ready' }
    })
    claimed?.()
    if (result.kind === 'heartbeat') {
      const interventions = this.hosts.get(result.leaseId)?.heartbeat(step ?? null) ?? []
      if (interventions.length > 0) return { ...result, interventions }
    }
    return result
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
      }
    })
  }

  /** The task spec for an active lease of this node. */
  spec(id: string, leaseId: string): NodeTaskSpec {
    this.activeLease(id, leaseId)
    return this.host(leaseId).spec()
  }

  /** Parks an active lease of this node; see `park`. */
  parkOwned(id: string, leaseId: string): { parked: boolean } {
    this.activeLease(id, leaseId)
    const parked = this.park(leaseId)
    if (parked) this.hosts.get(leaseId)?.parked()
    return { parked }
  }

  async publish(
    id: string,
    input: NodePublish,
    signal: AbortSignal,
  ): Promise<{ number: number; url: string }> {
    const request = parse(nodePublish, input)
    this.assertCurrentEpoch(this.activeLease(id, request.leaseId))
    return this.host(request.leaseId).publish(request, signal)
  }

  async upload(id: string, input: unknown, signal: AbortSignal): Promise<NodeUploaded> {
    const request = parse(nodeUpload, input)
    this.assertCurrentEpoch(this.activeLease(id, request.leaseId))
    return this.host(request.leaseId).upload(request, signal)
  }

  /** A file of the snapshot an active lease of this node resumes from. */
  snapshot(id: string, leaseId: string, name: string): Uint8Array {
    this.assertCurrentEpoch(this.activeLease(id, leaseId))
    return this.host(leaseId).snapshot(name)
  }

  /** Rejects a lease whose epoch a newer lease or the requeue behind it has superseded. */
  private assertCurrentEpoch(lease: NodeLease): void {
    const newest = Math.max(
      this.db
        .query<{ epoch: number }, [string, string]>(
          'select coalesce(max(epoch), 0) as epoch from node_leases where repo = ? and task_id = ?',
        )
        .get(lease.repo, lease.taskId)?.epoch ?? 0,
      this.db
        .query<{ epoch: number }, [string, string]>(
          'select epoch from node_queue where repo = ? and task_id = ?',
        )
        .get(lease.repo, lease.taskId)?.epoch ?? 0,
    )
    if (lease.epoch < newest) throw new NodeProtocolError(409, 'stale lease epoch')
  }

  async tracker(
    id: string,
    input: unknown,
    signal = new AbortController().signal,
  ): Promise<unknown> {
    const { leaseId, call } = parse(nodeTrackerCall, input)
    this.activeLease(id, leaseId)
    return { result: (await this.host(leaseId).tracker(call, signal)) ?? null }
  }

  /**
   * Accepts the next events of a lease in sequence. A replayed batch is acknowledged
   * again without reaching the host, so a lost acknowledgement cannot duplicate events.
   */
  appendEvents(id: string, input: z.infer<typeof nodeEvents>): { acknowledged: number } {
    const { leaseId, events } = parse(nodeEvents, input)
    const fresh: EventBody[] = []
    const result = this.update(() => {
      const lease = this.ownedLease(id, leaseId)
      // A cancelled lease still reports how its run unwound until the node acknowledges the stop.
      if (lease.state !== 'active' && lease.state !== 'quarantined') {
        throw new NodeProtocolError(409, 'lease cannot accept events')
      }
      this.assertCurrentEpoch(pinnedLease(lease))
      let cursor = lease.event_cursor
      for (const { seq, event } of events) {
        if (seq <= lease.event_cursor) continue
        if (seq !== cursor + 1) throw new NodeProtocolError(409, 'events are not consecutive')
        fresh.push(event)
        cursor = seq
      }
      this.db.query('update node_leases set event_cursor = ? where id = ?').run(cursor, leaseId)
      return { acknowledged: cursor }
    })
    if (fresh.length > 0) this.hosts.get(leaseId)?.events(fresh)
    return result
  }

  complete(id: string, input: z.infer<typeof nodeCompletion>): { status: typeof input.status } {
    const completion = parse(nodeCompletion, input)
    const result = this.update(() => {
      const lease = this.ownedLease(id, completion.leaseId)
      if (completion.status === 'stopped') {
        if (lease.state === 'quarantined') {
          this.db.query("update node_leases set state = 'stopped' where id = ?").run(lease.id)
        } else if (lease.state === 'active') {
          throw new NodeProtocolError(409, 'lease is not awaiting stop')
        }
      } else if (lease.state === 'active') {
        this.db.query("update node_leases set state = 'succeeded' where id = ?").run(lease.id)
      } else if (lease.state !== 'succeeded') {
        throw new NodeProtocolError(409, 'lease cannot finish')
      }
      return { status: completion.status }
    })
    this.end(completion.leaseId, completion.status !== 'finished')
    return result
  }

  private host(leaseId: string): NodeAttemptHost {
    const host = this.hosts.get(leaseId)
    if (host === undefined) throw new NodeProtocolError(404, 'lease has no controller run')
    return host
  }

  private end(leaseId: string, lost: boolean): void {
    const host = this.hosts.get(leaseId)
    this.hosts.delete(leaseId)
    host?.ended(lost)
  }

  private update<T>(change: (now: number) => T): T {
    const expired: string[] = []
    const result = this.db
      .transaction(() => {
        const now = this.now()
        for (const { id } of this.db
          .query<{ id: string }, [number]>(`
        update node_leases set state = 'quarantined', cancel_reason = 'expired'
        where state = 'active' and expires_at <= ? returning id
      `)
          .all(now))
          expired.push(id)
        try {
          return change(now)
        } catch (error) {
          // Keep expiry and incompatible hello invalidation even when the request is rejected.
          if (error instanceof NodeProtocolError) return error
          throw error
        }
      })
      .immediate()
    // A lost node never acknowledges the stop, so its controller run ends at expiry.
    for (const id of expired) this.end(id, true)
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

  /** Why the node cannot take the task, or null when it is qualified. */
  private unqualified(node: NodeRow, task: QueuedTask): string | null {
    const { repoBases, repoSetup } = JSON.parse(node.capabilities) as RepoCapabilities
    const workers = JSON.parse(node.workers) as Hello['workers']
    if (!(JSON.parse(node.repos) as Hello['repos']).includes(task.repo))
      return `does not serve ${task.repo}`
    if (
      repoBases !== undefined &&
      Object.hasOwn(repoBases, task.repo) &&
      repoBases[task.repo]?.includes(task.base) !== true
    )
      return `lacks base commit ${task.base.slice(0, 12)}`
    if (task.setupDigest !== undefined && repoSetup?.[task.repo] !== task.setupDigest)
      return 'has not run the current setup command'
    const missing = [{ id: task.workerId, kind: task.workerKind }, ...task.profiles].find(
      ({ id, kind }) =>
        !workers.some(
          (worker) =>
            worker.id === id && worker.ready && (kind === undefined || worker.kind === kind),
        ),
    )
    return missing === undefined ? null : `has no ready profile ${missing.id}`
  }

  private occupancy(id: string): number {
    const row = this.db
      .query<{ count: number }, [string]>(`
      select count(*) as count from node_leases where node_id = ? and ${holdsSeat}
        and (parked is null or state != 'active')
    `)
      .get(id)
    return row?.count ?? 0
  }
}
