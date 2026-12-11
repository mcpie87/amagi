import { Database } from 'bun:sqlite'
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs'
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { EventBody } from './events.ts'
import type { NodeConfig } from './node-config.ts'
import { NODE_MAX_POLL_MS, nodeEvents, nodeId } from './node-protocol.ts'

export const RETRY_MS = 1_000
const MAX_BATCH_BYTES = 768 * 1024
const MAX_BATCH_EVENTS = 32

export class Disconnected extends Error {}
export class LeaseConflict extends Error {}
export class NodeFailure extends Error {}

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

export function openNodeState(config: NodeConfig) {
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

export type Post = (
  endpoint:
    | 'hello'
    | 'poll'
    | 'events'
    | 'complete'
    | 'spec'
    | 'park'
    | 'publish'
    | 'tracker'
    | 'upload',
  value: object,
  signal: AbortSignal,
  leaseScoped?: boolean,
) => Promise<unknown>

export function controllerClient(config: NodeConfig, token: string) {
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
          signal: AbortSignal.any([signal, AbortSignal.timeout(NODE_MAX_POLL_MS + 5_000)]),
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
      const limit = endpoint === 'spec' ? 32 * 1024 * 1024 : 2 * 1024 * 1024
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
  record: { seq: number; event: EventBody }
  bytes: number
  ack: PromiseWithResolvers<void>
}

export function eventDelivery(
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

  // shortcut: the queue is unbounded while the controller is unreachable, bound it if nodes run out of memory.
  return (event: EventBody): Promise<void> => {
    signal.throwIfAborted()
    const record = { seq: sequence + 1, event }
    let checked = nodeEvents.safeParse({ leaseId, events: [record] })
    if (!checked.success) {
      const message = `Node event ${event.type} exceeds the delivery limit`
      checked = nodeEvents.safeParse({
        leaseId,
        events: [{ ...record, event: { type: 'error', message, fatal: false } }],
      })
    }
    const accepted = checked.success ? checked.data.events[0] : undefined
    if (accepted === undefined) throw new Error('Node event exceeds delivery bounds')
    const ack = Promise.withResolvers<void>()
    void ack.promise.catch(() => undefined)
    pending.push({ record: accepted, bytes: Buffer.byteLength(JSON.stringify(accepted)) + 1, ack })
    sequence = record.seq
    if (!flushing) {
      flushing = true
      queueMicrotask(() => void flush())
    }
    return ack.promise
  }
}

export async function retrying<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (;;) {
    try {
      return await call()
    } catch (error) {
      if (!(error instanceof Disconnected)) throw error
      await delay(RETRY_MS, undefined, { signal })
    }
  }
}
