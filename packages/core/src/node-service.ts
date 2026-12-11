import { setTimeout as delay } from 'node:timers/promises'
import type { z } from 'zod'
import type { EventBody } from './events.ts'
import { hostSlots, type NodeConfig, readNodeToken } from './node-config.ts'
import { sampleNodeHealth } from './node-health-linux.ts'
import type {
  NodePublish,
  NodeTaskSpec,
  NodeTrackerCall,
  NodeUpload,
  NodeUploaded,
} from './node-protocol.ts'
import {
  NODE_MAX_POLL_MS,
  NODE_PROTOCOL_VERSION,
  nodeHello,
  nodePollResult,
  nodePublished,
  nodeTaskSpec,
  nodeUploaded,
} from './node-protocol.ts'
import { NODE_LEASE_TTL_MS, type NodeLease } from './node-registry.ts'
import {
  controllerClient,
  Disconnected,
  eventDelivery,
  LeaseConflict,
  NodeFailure,
  openNodeState,
  type Post,
  RETRY_MS,
  retrying,
} from './node-service-client.ts'
import type { WorkflowAgentStep, WorkflowIntervention } from './workflow.ts'

type NodeCapabilities = Pick<
  z.infer<typeof nodeHello>,
  'repos' | 'workers' | 'repoBases' | 'repoSetup'
>

/** The controller side of a running lease, as the executor reaches it. */
export type NodeTaskHost = {
  spec(signal: AbortSignal): Promise<NodeTaskSpec>
  /** Resolves once the controller acknowledged this event and every earlier one. */
  emit(event: EventBody): Promise<void>
  /** Frees the lease's slot until the controller records an answer. */
  park(signal: AbortSignal): Promise<void>
  publish(
    request: Omit<NodePublish, 'leaseId'>,
    signal: AbortSignal,
  ): Promise<{ number: number; url: string }>
  /** Applies a tracker call through the controller, which owns the tracker. */
  tracker(call: NodeTrackerCall, signal: AbortSignal): Promise<unknown>
  upload(request: Omit<NodeUpload, 'leaseId'>, signal: AbortSignal): Promise<NodeUploaded>
}

export type NodeExecutor = {
  hello(): Promise<NodeCapabilities>
  /** Runs the lease's whole task. Aborting `signal` cancels the run; it still unwinds and resolves. */
  run(lease: NodeLease, host: NodeTaskHost, signal: AbortSignal): Promise<void>
  /** Continues a parked lease once the controller answered its question. */
  resume(lease: NodeLease, signal: AbortSignal): Promise<void>
  stop(lease: NodeLease): Promise<void>
  reconcile(): Promise<void>
  /** The workflow agent step the lease's run is on, reported with every lease renewal. */
  step?(lease: NodeLease): WorkflowAgentStep | null
  /** Applies an operator intervention the controller relayed for the lease's run. */
  intervene?(lease: NodeLease, request: WorkflowIntervention): void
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
  const slots = hostSlots(config)
  if (slots < config.slots) log?.(`Host CPU and RAM cap node slots at ${slots} of ${config.slots}`)
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, shutdown])
  const active = new Map<
    string,
    {
      finished: Promise<void>
      cancel: AbortController
      parked: boolean
      resuming?: Promise<void> | undefined
    }
  >()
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
      slots,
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
    nextHello = performance.now() + 30_000
    if (!wasConnected && log !== undefined) {
      loggedDisconnect = false
      const missingRepos = Object.keys(config.repos).filter(
        (repo) => !capabilities.repos.includes(repo),
      )
      log(
        `Connected node ${config.id} to ${config.controller} | ${capabilities.repos.length}/${Object.keys(config.repos).length} repos | ${capabilities.workers.filter((worker) => worker.ready).length}/${capabilities.workers.length} workers ready`,
      )
      if (missingRepos.length > 0) {
        log(`Missing bare Git mirror for: ${missingRepos.join(', ')}`)
      }
      for (const worker of capabilities.workers.filter((worker) => !worker.ready))
        log(`Worker not ready: ${worker.id}${worker.reason ? ` (${worker.reason})` : ''}`)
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
        const parked = [...active.values()].filter((run) => run.parked).length
        // A full set of parked workspaces stops new work: parked ones are never discarded.
        if (active.size - parked >= slots || parked >= config.maxParked) {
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
        if ((reply.kind === 'idle' || reply.kind === 'cancel') && reply.reason === 'revoked')
          throw new NodeFailure('Node credential rejected or revoked')
        if (reply.kind === 'idle') {
          if (reply.reason === 'hello-required') await hello()
        } else if (reply.kind === 'cancel') {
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
          const current = active.get(lease.leaseId)
          if (current?.parked && current.resuming === undefined) {
            current.parked = false
            current.resuming = executor
              .resume(lease, AbortSignal.any([signal, current.cancel.signal]))
              .catch((error: unknown) => {
                if (!signal.aborted) {
                  log?.(`Lease ${lease.leaseId} could not resume`)
                  current.cancel.abort()
                }
                if (error instanceof NodeFailure) fail(error)
              })
              .finally(() => {
                current.resuming = undefined
              })
            log?.(`Lease ${lease.leaseId} resumed`)
            continue
          }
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
          const run = { cancel, parked: false } as {
            finished: Promise<void>
            cancel: AbortController
            parked: boolean
          }
          const finished = runLease(
            lease,
            started,
            executor,
            client.post,
            hello,
            signal,
            cancel.signal,
            fail,
            (value) => {
              run.parked = value
              if (value) log?.(`Lease ${lease.leaseId} parked`)
            },
          )
            .then((released) => {
              if (released) forget.run(lease.leaseId)
              else stopped.add(lease.leaseId)
              log?.(`Lease ${lease.leaseId} ${released ? 'finished' : 'stopped'}`)
            })
            .catch(fail)
            .finally(() => active.delete(lease.leaseId))
          run.finished = finished
          active.set(lease.leaseId, run)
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
          .post('hello', { ...advertised, slots, draining: true }, stopSignal)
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

export const POLL_INTERVAL_MS = 500

/** Runs one lease to its end. Returns whether the controller accepted it as finished. */
export async function runLease(
  lease: NodeLease,
  issued: number,
  executor: NodeExecutor,
  post: Post,
  hello: () => Promise<void>,
  shutdown: AbortSignal,
  cancel: AbortSignal,
  fail: (error: unknown) => void,
  parked: (value: boolean) => void,
): Promise<boolean> {
  const { leaseId } = lease
  // Cancel, lease loss, expiry and shutdown all reach the run through this one signal.
  const abort = new AbortController()
  const signal = AbortSignal.any([shutdown, cancel, abort.signal])
  const ended = new AbortController()
  const polling = AbortSignal.any([signal, ended.signal])
  let deadline = 0
  let expiry: ReturnType<typeof setTimeout> | undefined
  let delivered: Promise<void> = Promise.resolve()

  function renew(started: number) {
    clearTimeout(expiry)
    deadline = started + NODE_LEASE_TTL_MS
    const remaining = deadline - performance.now()
    if (remaining <= 0) abort.abort()
    else expiry = setTimeout(() => abort.abort(), remaining)
  }

  // Delivery outlives a cancel, so the controller still sees how the run unwound.
  const send = eventDelivery(post, leaseId, shutdown, (error) => {
    if (error instanceof NodeFailure) fail(error)
    abort.abort()
  })
  const host: NodeTaskHost = {
    async spec(callSignal) {
      const response = await retrying(() => post('spec', { leaseId }, callSignal, true), callSignal)
      const parsed = nodeTaskSpec.safeParse(response)
      if (!parsed.success) throw new NodeFailure('Invalid node task spec')
      return parsed.data
    },
    emit(event) {
      delivered = send(event)
      return delivered
    },
    async park(callSignal) {
      // Counted as parked before the controller answers: an answer can resume it before the reply lands.
      parked(true)
      try {
        await retrying(() => post('park', { leaseId }, callSignal, true), callSignal)
      } catch (error) {
        // An unparked run waits on an answer it can never receive.
        abort.abort()
        throw error
      }
    },
    async publish(request, callSignal) {
      const parsed = nodePublished.safeParse(
        await post('publish', { ...request, leaseId }, callSignal, true),
      )
      if (!parsed.success) throw new NodeFailure('Invalid node publish response')
      return parsed.data
    },
    async upload(request, callSignal) {
      const parsed = nodeUploaded.safeParse(
        await post('upload', { ...request, leaseId }, callSignal, true),
      )
      if (!parsed.success) throw new NodeFailure('Invalid node upload response')
      return parsed.data
    },
    async tracker(call, callSignal) {
      const response = await post('tracker', { leaseId, call }, callSignal, true)
      return (response as { result?: unknown } | null)?.result ?? null
    },
  }

  async function heartbeat() {
    while (!polling.aborted && performance.now() < deadline) {
      const started = performance.now()
      let response: unknown
      try {
        response = await post(
          'poll',
          { leaseId, step: executor.step?.(lease) ?? null },
          polling,
          true,
        )
      } catch (error) {
        if (!(error instanceof Disconnected)) throw error
        await delay(RETRY_MS, undefined, { signal: polling })
        continue
      }
      if (polling.aborted || performance.now() >= deadline) break
      const parsed = nodePollResult.safeParse(response)
      if (!parsed.success) throw new NodeFailure('Invalid node poll response')
      const reply = parsed.data
      if ((reply.kind === 'idle' || reply.kind === 'cancel') && reply.reason === 'revoked')
        throw new NodeFailure('Node credential rejected or revoked')
      if (reply.kind === 'idle' && reply.reason === 'hello-required') {
        void hello().catch((error: unknown) => {
          if (!polling.aborted && !(error instanceof Disconnected)) fail(error)
        })
      } else if (reply.kind === 'cancel' && reply.leaseId === leaseId) {
        break
      } else if (reply.kind === 'heartbeat' && reply.leaseId === leaseId) {
        renew(started)
        for (const request of reply.interventions ?? []) executor.intervene?.(lease, request)
      } else {
        throw new NodeFailure('Node poll response did not match the live lease')
      }
      await delay(POLL_INTERVAL_MS, undefined, { signal: polling })
    }
  }

  renew(issued)
  const beating = heartbeat()
    .catch((error: unknown) => {
      if (!polling.aborted && !(error instanceof LeaseConflict)) fail(error)
    })
    .finally(() => {
      if (!ended.signal.aborted) abort.abort()
    })
  let finished = false
  try {
    await executor.run(lease, host, signal)
    finished = !signal.aborted
  } catch (error) {
    if (error instanceof NodeFailure) fail(error)
  } finally {
    ended.abort()
    clearTimeout(expiry)
    await beating
    await delivered.catch(() => undefined)
    try {
      await executor.stop(lease)
    } catch {
      fail(new NodeFailure('Cannot clean node lease resources'))
    }
  }
  if (!finished || shutdown.aborted) return false
  try {
    const result = await retrying(
      () => post('complete', { leaseId, status: 'finished' }, shutdown, true),
      shutdown,
    )
    return (result as { status?: unknown } | null)?.status === 'finished'
  } catch (error) {
    if (!(error instanceof LeaseConflict) && !shutdown.aborted) fail(error)
    return false
  }
}
