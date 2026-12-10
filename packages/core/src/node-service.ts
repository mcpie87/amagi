import { Database } from 'bun:sqlite'
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs'
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { z } from 'zod'
import type { AgentEvent } from './events.ts'
import { type NodeConfig, readNodeToken } from './node-config.ts'
import { sampleNodeHealth } from './node-health-linux.ts'
import {
  NODE_MAX_POLL_MS,
  NODE_PROTOCOL_VERSION,
  nodeEvents,
  nodeHello,
  nodeId,
  nodePollResult,
} from './node-protocol.ts'
import { NODE_LEASE_TTL_MS, type NodeLease } from './node-registry.ts'
import {
  NODE_MAX_COMMAND_BYTES,
  NODE_MAX_INLINE_BYTES,
  NODE_MAX_RESULT_BYTES,
  type NodeInteraction,
  type NodeJson,
  type NodeObservation,
  type WorkspaceCommand,
} from './node-workspace-wire.ts'
import type { SetupReport } from './worktree.ts'

type NodeCapabilities = Pick<
  z.infer<typeof nodeHello>,
  'repos' | 'workers' | 'repoBases' | 'repoSetup'
>

export type NodeExecutor = {
  hello(): Promise<NodeCapabilities>
  run(
    lease: NodeLease,
    id: string,
    command: WorkspaceCommand,
    emit: (event: AgentEvent | SetupReport | NodeInteraction) => Promise<void>,
    signal: AbortSignal,
  ): Promise<unknown>
  stop(lease: NodeLease): Promise<void>
  reconcile(): Promise<void>
}

const POLL_INTERVAL_MS = 500
const HELLO_REFRESH_MS = 30_000
const RETRY_MS = 1_000
const RPC_TIMEOUT_MS = NODE_MAX_POLL_MS + 5_000
const MAX_BATCH_BYTES = 96 * 1024
const MAX_BATCH_EVENTS = 32
const CHUNK_BYTES = 48 * 1024

class Disconnected extends Error {}
class LeaseConflict extends Error {}
class NodeFailure extends Error {}

function openStateDatabase(path: string): Database {
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  )
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
      throw new NodeFailure('Unsafe node state database')
    }
  } finally {
    closeSync(fd)
  }
  return new Database(path)
}

function openNodeState(config: NodeConfig) {
  let lock: Database | undefined
  let journal: Database | undefined
  try {
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
    const dir = openSync(
      config.stateDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    try {
      const stat = fstatSync(dir)
      if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
        throw new NodeFailure('Node state directory must be owned and mode 0700')
      }
    } finally {
      closeSync(dir)
    }
    lock = openStateDatabase(join(config.stateDir, 'node.lock'))
    lock.exec('pragma busy_timeout = 0')
    try {
      // A kernel-released SQLite write lock cannot be stranded by SIGKILL or PID reuse.
      lock.exec('begin immediate')
    } catch {
      throw new NodeFailure('Node state is already locked or unavailable')
    }
    journal = openStateDatabase(join(config.stateDir, 'leases.db'))
    journal.exec(`
      pragma synchronous = full;
      create table if not exists node_owner (singleton integer primary key check (singleton = 1), id text not null);
      create table if not exists node_leases (id text primary key not null);
    `)
    journal.query('insert or ignore into node_owner values (1, ?)').run(config.id)
    if (journal.query<{ id: string }, []>('select id from node_owner').get()?.id !== config.id) {
      throw new NodeFailure('Node state directory belongs to another node')
    }
    return { lock, journal }
  } catch (error) {
    journal?.close()
    lock?.close()
    if (error instanceof NodeFailure) throw error
    throw new NodeFailure('Cannot open private node state')
  }
}

type Post = (
  endpoint: 'hello' | 'poll' | 'events' | 'complete',
  value: object,
  signal: AbortSignal,
  leaseScoped?: boolean,
) => Promise<unknown>

function controllerClient(config: NodeConfig, token: string) {
  const origin = URL.parse(config.controller)
  if (
    !origin ||
    (origin.protocol !== 'http:' && origin.protocol !== 'https:') ||
    origin.origin !== config.controller ||
    !nodeId.safeParse(config.id).success
  ) {
    throw new NodeFailure('Invalid node controller origin or node ID')
  }
  const secure = origin.protocol === 'https:'
  const agent = secure
    ? new HttpsAgent({ keepAlive: true, rejectUnauthorized: true })
    : new HttpAgent({ keepAlive: true })
  const request = secure ? httpsRequest : httpRequest
  const base = new URL(`/api/node/v1/${config.id}/`, origin)

  const post: Post = async (endpoint, value, signal, leaseScoped = false) => {
    signal.throwIfAborted()
    const body = JSON.stringify(value)
    try {
      const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>()
      const call = request(
        new URL(endpoint, base),
        {
          agent,
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]),
        },
        resolve,
      )
      call.once('error', reject)
      call.end(body)
      const response = await promise
      const status = response.statusCode ?? 0
      if (status !== 200) {
        response.destroy()
        if (status === 401 || status === 403)
          throw new NodeFailure('Node credential rejected or revoked')
        if (status === 426) throw new NodeFailure('Incompatible node protocol')
        if (status >= 300 && status < 400)
          throw new NodeFailure('Node controller redirects are not allowed')
        if (leaseScoped && (status === 404 || status === 409)) throw new LeaseConflict()
        if (status === 408 || status === 429 || status >= 500)
          throw new Disconnected(`HTTP ${status}`)
        throw new NodeFailure(`Node controller rejected ${endpoint} (HTTP ${status})`)
      }
      const chunks: Buffer[] = []
      const limit = endpoint === 'poll' ? NODE_MAX_COMMAND_BYTES + 1024 : 2 * 1024 * 1024
      let bytes = 0
      for await (const chunk of response) {
        const data = chunk as Buffer
        bytes += data.length
        if (bytes > limit) throw new NodeFailure('Node controller response exceeded the size limit')
        chunks.push(data)
      }
      try {
        return JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)),
        ) as unknown
      } catch {
        throw new NodeFailure('Invalid node controller response')
      }
    } catch (error) {
      if (error instanceof NodeFailure || error instanceof LeaseConflict) throw error
      signal.throwIfAborted()
      throw new Disconnected(error instanceof Error ? error.message : undefined)
    }
  }
  return { post, close: () => agent.destroy() }
}

type QueuedEvent = {
  record: { seq: number; event: NodeObservation }
  bytes: number
  ack: PromiseWithResolvers<void>
}

function eventDelivery(
  post: Post,
  leaseId: string,
  signal: AbortSignal,
  fail: (error: unknown) => void,
) {
  const pending: QueuedEvent[] = []
  let sequence = 0
  let flushing = false

  async function flush() {
    try {
      while (pending.length > 0) {
        signal.throwIfAborted()
        const batch: QueuedEvent[] = []
        let bytes = 1
        for (const entry of pending) {
          if (batch.length >= MAX_BATCH_EVENTS || bytes + entry.bytes > MAX_BATCH_BYTES) break
          batch.push(entry)
          bytes += entry.bytes
        }
        const events = batch.map(({ record }) => record)
        try {
          const response = await post('events', { leaseId, events }, signal, true)
          if (
            (response as { acknowledged?: unknown } | null)?.acknowledged !== events.at(-1)?.seq
          ) {
            throw new NodeFailure('Invalid node event acknowledgement')
          }
        } catch (error) {
          if (!(error instanceof Disconnected)) throw error
          await delay(RETRY_MS, undefined, { signal })
          continue
        }
        pending.splice(0, batch.length)
        for (const entry of batch) entry.ack.resolve()
      }
    } catch (error) {
      fail(error)
      for (const entry of pending.splice(0)) entry.ack.reject(error)
    } finally {
      flushing = false
    }
  }

  return (event: NodeObservation): Promise<void> => {
    signal.throwIfAborted()
    const record = { seq: sequence + 1, event }
    const checked = nodeEvents.safeParse({ leaseId, events: [record] })
    const accepted = checked.success ? checked.data.events[0] : undefined
    if (accepted === undefined || pending.length >= MAX_BATCH_EVENTS * 2) {
      throw new Error('Node command event exceeds delivery bounds')
    }
    const ack = Promise.withResolvers<void>()
    pending.push({ record: accepted, bytes: Buffer.byteLength(JSON.stringify(accepted)) + 1, ack })
    sequence = record.seq
    if (!flushing) {
      flushing = true
      queueMicrotask(() => void flush())
    }
    return ack.promise
  }
}

async function runLease(
  lease: NodeLease,
  issued: number,
  executor: NodeExecutor,
  post: Post,
  hello: () => Promise<void>,
  shutdown: AbortSignal,
  fail: (error: unknown) => void,
): Promise<boolean> {
  const abort = new AbortController()
  const signal = AbortSignal.any([shutdown, abort.signal])
  const seen = new Set<string>()
  const running = new Set<Promise<void>>()
  let ordinary: Promise<void> | undefined
  let releasing = false
  let releaseQueued = false
  let released = false
  let cleaned = false
  let cleanup: Promise<void> | undefined
  let cleanupError: NodeFailure | undefined
  let deadline = 0
  let expiry: ReturnType<typeof setTimeout> | undefined

  function startCleanup() {
    if (cleaned || cleanup !== undefined) return
    cleanup = executor.stop(lease).catch(() => {
      cleanupError = new NodeFailure('Cannot clean node lease resources')
      fail(cleanupError)
    })
  }
  signal.addEventListener('abort', startCleanup, { once: true })

  function renew(started: number) {
    clearTimeout(expiry)
    deadline = started + NODE_LEASE_TTL_MS
    const remaining = deadline - performance.now()
    if (remaining <= 0) abort.abort()
    else expiry = setTimeout(() => abort.abort(), remaining)
  }

  const send = eventDelivery(post, lease.leaseId, signal, (error) => {
    if (error instanceof NodeFailure) fail(error)
    abort.abort()
  })

  async function execute(id: string, command: WorkspaceCommand) {
    try {
      const result = await executor.run(
        lease,
        id,
        command,
        async (value) => {
          const source =
            'kind' in value && value.kind === 'tool_use'
              ? { ...value, input: value.input ?? null }
              : value
          const normalized = JSON.parse(JSON.stringify(source)) as
            | AgentEvent
            | SetupReport
            | NodeInteraction
          await send({ kind: 'command.event', commandId: id, value: normalized })
        },
        signal,
      )
      if (command.kind === 'release') {
        cleaned = true
        releaseQueued = true
        await send({ kind: 'command.done', commandId: id })
        released = true
        abort.abort()
        return
      }
      const encoded = result === undefined ? undefined : JSON.stringify(result)
      if (encoded === undefined) {
        await send({ kind: 'command.done', commandId: id })
        return
      }
      const bytes = Buffer.byteLength(encoded)
      if (bytes > NODE_MAX_RESULT_BYTES) throw new Error('Node artifact exceeds delivery bounds')
      if (bytes <= NODE_MAX_INLINE_BYTES) {
        await send({ kind: 'command.done', commandId: id, value: JSON.parse(encoded) as NodeJson })
        return
      }
      const data = Buffer.from(encoded)
      for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
        await send({
          kind: 'command.chunk',
          commandId: id,
          data: data.subarray(offset, offset + CHUNK_BYTES).toString('base64'),
        })
      }
      await send({ kind: 'command.done', commandId: id })
    } catch {
      if (!signal.aborted) {
        await send({
          kind: 'command.failed',
          commandId: id,
          message: `Node workspace ${command.kind} failed`,
        })
      }
    }
  }

  renew(issued)
  try {
    while (!signal.aborted && performance.now() < deadline) {
      const started = performance.now()
      let response: unknown
      try {
        response = await post('poll', { leaseId: lease.leaseId }, signal, true)
      } catch (error) {
        if (!(error instanceof Disconnected)) throw error
        await delay(RETRY_MS, undefined, { signal })
        continue
      }
      if (signal.aborted || performance.now() >= deadline) break
      const parsed = nodePollResult.safeParse(response)
      if (!parsed.success) throw new NodeFailure('Invalid node poll response')
      const reply = parsed.data
      if (reply.kind === 'idle' && reply.reason === 'hello-required') {
        void hello().catch((error: unknown) => {
          if (!signal.aborted && !(error instanceof Disconnected)) fail(error)
        })
      } else if (reply.kind === 'idle' && reply.reason === 'revoked') {
        throw new NodeFailure('Node credential rejected or revoked')
      } else if (reply.kind === 'cancel' && reply.leaseId === lease.leaseId) {
        if (reply.reason === 'revoked') throw new NodeFailure('Node credential rejected or revoked')
        // Release can become terminal at the controller before its event response reaches us.
        if (reply.reason === 'finished' && releaseQueued) await ordinary
        break
      } else if (reply.kind === 'heartbeat' && reply.leaseId === lease.leaseId) {
        renew(started)
        for (const { id, command } of reply.commands) {
          if (signal.aborted || releasing || seen.has(id)) continue
          const priority = command.kind === 'agent.kill' || command.kind === 'task.respond'
          if (!priority && ordinary !== undefined) continue
          if (command.kind === 'release' && running.size > 0) continue
          seen.add(id)
          if (command.kind === 'release') releasing = true
          const task = execute(id, command)
            .catch((error: unknown) => {
              if (!signal.aborted) fail(error)
            })
            .finally(() => {
              running.delete(task)
              if (ordinary === task) ordinary = undefined
            })
          running.add(task)
          if (!priority) ordinary = task
        }
      } else {
        throw new NodeFailure('Node poll response did not match the live lease')
      }
      await delay(POLL_INTERVAL_MS, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted && !(error instanceof LeaseConflict)) fail(error)
  } finally {
    clearTimeout(expiry)
    abort.abort()
    startCleanup()
    await cleanup
    await Promise.all(running)
    signal.removeEventListener('abort', startCleanup)
  }
  if (cleanupError) throw cleanupError
  return released
}

export async function runNodeService(
  config: NodeConfig,
  executor: NodeExecutor,
  shutdown: AbortSignal,
  log?: (message: string) => void,
): Promise<void> {
  if (process.platform !== 'linux') throw new NodeFailure('Node service requires Linux')
  const token = readNodeToken(config.tokenFile)
  const client = controllerClient(config, token)
  const state = openNodeState(config)
  const sampleHealth = sampleNodeHealth(config.stateDir)
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, shutdown])
  const active = new Map<string, { finished: Promise<void>; cancel: AbortController }>()
  let failure: NodeFailure | undefined
  let helloInFlight: Promise<void> | undefined
  let advertised: z.infer<typeof nodeHello> | undefined
  let nextHello = 0
  let loggedDisconnect = false
  const stopped = new Set(
    state.journal
      .query<{ id: string }, []>('select id from node_leases')
      .all()
      .map(({ id }) => id),
  )
  const seen = new Set(stopped)
  const record = state.journal.query('insert or ignore into node_leases values (?)')
  const forget = state.journal.query('delete from node_leases where id = ?')

  function fail(error: unknown) {
    failure ??= error instanceof NodeFailure ? error : new NodeFailure('Node service failed')
    abort.abort()
  }

  async function helloRequest() {
    let capabilities: NodeCapabilities
    try {
      capabilities = await executor.hello()
    } catch {
      throw new NodeFailure('Cannot determine node readiness')
    }
    const checked = nodeHello.safeParse({
      ...capabilities,
      version: NODE_PROTOCOL_VERSION,
      slots: config.slots,
      health: sampleHealth(),
    })
    if (!checked.success) throw new NodeFailure('Invalid local node capabilities')
    const response = await client.post('hello', checked.data, signal)
    const parsed = nodeHello.safeParse(response)
    if (!parsed.success || parsed.data.version !== NODE_PROTOCOL_VERSION) {
      throw new NodeFailure('Incompatible node controller hello')
    }
    const wasConnected = advertised !== undefined
    advertised = parsed.data
    nextHello = performance.now() + HELLO_REFRESH_MS
    if (!wasConnected && log !== undefined) {
      loggedDisconnect = false
      const readyWorkers = capabilities.workers.filter((worker) => worker.ready).length
      const missingRepos = Object.keys(config.repos).filter(
        (repo) => !capabilities.repos.includes(repo),
      )
      const parts = [
        `Connected node ${config.id} to ${config.controller}`,
        `${capabilities.repos.length}/${Object.keys(config.repos).length} repos`,
        `${readyWorkers}/${capabilities.workers.length} workers ready`,
      ]
      log(parts.join(' | '))
      if (missingRepos.length > 0) {
        log(`Missing bare Git mirror for: ${missingRepos.join(', ')}`)
      }
      for (const worker of capabilities.workers) {
        if (!worker.ready) {
          log(`Worker not ready: ${worker.id}${worker.reason ? ` (${worker.reason})` : ''}`)
        }
      }
    }
  }

  function hello() {
    helloInFlight ??= helloRequest().finally(() => {
      helloInFlight = undefined
    })
    return helloInFlight
  }

  async function acknowledgeStop(id: string, stopSignal: AbortSignal) {
    try {
      const result = await client.post(
        'complete',
        { leaseId: id, status: 'stopped' },
        stopSignal,
        true,
      )
      if ((result as { status?: unknown } | null)?.status !== 'stopped') {
        throw new NodeFailure('Invalid node stop acknowledgement')
      }
      forget.run(id)
      stopped.delete(id)
    } catch (error) {
      if (
        !(error instanceof LeaseConflict) &&
        !(error instanceof Disconnected) &&
        !stopSignal.aborted
      )
        throw error
    }
  }

  try {
    try {
      await executor.reconcile()
    } catch (error) {
      throw new NodeFailure('Cannot reconcile owned node resources', { cause: error })
    }
    while (!signal.aborted) {
      try {
        if (advertised === undefined) {
          for (const id of stopped) await acknowledgeStop(id, signal)
          await hello()
        } else if (performance.now() >= nextHello && helloInFlight === undefined) {
          nextHello = performance.now() + RETRY_MS
          void hello().catch((error: unknown) => {
            if (!signal.aborted && !(error instanceof Disconnected)) fail(error)
          })
        }
        // A scoped poll would renew a stale active lease. Only retry stop until it is quarantined.
        for (const id of stopped) await acknowledgeStop(id, signal)
        if (active.size >= config.slots) {
          await delay(POLL_INTERVAL_MS, undefined, { signal })
          continue
        }
        const started = performance.now()
        const result = await client.post(
          'poll',
          { waitMs: stopped.size === 0 ? NODE_MAX_POLL_MS : 0 },
          signal,
        )
        const parsed = nodePollResult.safeParse(result)
        if (!parsed.success) throw new NodeFailure('Invalid node poll response')
        const reply = parsed.data
        if (reply.kind === 'idle') {
          if (reply.reason === 'revoked')
            throw new NodeFailure('Node credential rejected or revoked')
          if (reply.reason === 'hello-required') await hello()
        } else if (reply.kind === 'cancel') {
          if (reply.reason === 'revoked')
            throw new NodeFailure('Node credential rejected or revoked')
          const current = active.get(reply.leaseId)
          if (current) {
            if (reply.reason !== 'finished') current.cancel.abort()
          } else {
            record.run(reply.leaseId)
            seen.add(reply.leaseId)
            stopped.add(reply.leaseId)
            await acknowledgeStop(reply.leaseId, signal)
          }
        } else if (reply.kind === 'run') {
          const lease = reply.lease
          if (seen.has(lease.leaseId)) {
            await delay(POLL_INTERVAL_MS, undefined, { signal })
            continue
          }
          if (
            lease.nodeId !== config.id ||
            !Object.hasOwn(config.repos, lease.repo) ||
            !Object.hasOwn(config.workers, lease.workerId) ||
            !advertised?.repos.includes(lease.repo) ||
            !advertised.workers.some(({ id, ready }) => id === lease.workerId && ready)
          ) {
            throw new NodeFailure('Node assignment does not match local capabilities')
          }
          record.run(lease.leaseId)
          seen.add(lease.leaseId)
          log?.(`Lease ${lease.leaseId} started (${lease.repo}, ${lease.workerId})`)
          const cancel = new AbortController()
          const leaseSignal = AbortSignal.any([signal, cancel.signal])
          const finished = runLease(lease, started, executor, client.post, hello, leaseSignal, fail)
            .then((released) => {
              if (released) forget.run(lease.leaseId)
              else stopped.add(lease.leaseId)
              log?.(`Lease ${lease.leaseId} ${released ? 'finished' : 'stopped'}`)
            })
            .catch(fail)
            .finally(() => active.delete(lease.leaseId))
          active.set(lease.leaseId, { finished, cancel })
          continue
        } else {
          throw new NodeFailure('Unexpected node poll response without a lease')
        }
        await delay(POLL_INTERVAL_MS, undefined, { signal })
      } catch (error) {
        if (!(error instanceof Disconnected)) throw error
        advertised = undefined
        if (!loggedDisconnect) {
          loggedDisconnect = true
          const detail = error.message ? ` (${error.message})` : ''
          log?.(`Disconnected from ${config.controller}${detail}, retrying...`)
        }
        await delay(RETRY_MS, undefined, { signal })
      }
    }
  } catch (error) {
    if (!signal.aborted) fail(error)
  } finally {
    abort.abort()
    await Promise.all([...active.values()].map(({ finished }) => finished))
    try {
      const stopSignal = AbortSignal.timeout(1_000)
      if (!failure && advertised && shutdown.aborted) {
        await client
          .post('hello', { ...advertised, slots: config.slots, draining: true }, stopSignal)
          .catch((error: unknown) => {
            if (error instanceof NodeFailure) fail(error)
          })
      }
      await Promise.all([...stopped].map((id) => acknowledgeStop(id, stopSignal)))
    } catch (error) {
      fail(error)
    } finally {
      client.close()
      state.journal.close()
      state.lock.close()
    }
  }
  if (failure) throw failure
}
