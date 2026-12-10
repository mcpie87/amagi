import { afterEach, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadNodeConfig, readNodeToken } from './node-config.ts'
import { NODE_PROTOCOL_VERSION, type NodeLease, nodeEvents } from './node-protocol.ts'
import { type NodeExecutor, runNodeService } from './node-service.ts'
import type { NodeObservation, WorkspaceCommand } from './node-workspace-wire.ts'

const token = 'T'.repeat(43)
const fixtureCleanup: Array<() => void | Promise<void>> = []
const hello = {
  version: NODE_PROTOCOL_VERSION,
  repos: ['repo'],
  workers: [{ id: 'worker', ready: true }],
  slots: 1,
}
const lease: NodeLease = {
  leaseId: 'L'.repeat(43),
  nodeId: 'edge',
  repo: 'repo',
  taskId: 'issue-1',
  attempt: 1,
  workerId: 'worker',
  seat: 'native',
  seatKey: 'native',
  base: 'a'.repeat(40),
  workspaceId: 'attempt-1',
  expiresAt: 1,
}
const idle = () => Response.json({ kind: 'idle', reason: 'ready' })
const cancel = (reason: 'finished' | 'cancelled' = 'cancelled', id = lease.leaseId) =>
  Response.json({ kind: 'cancel', leaseId: id, reason })
function heartbeat(commands: Array<{ id: string; command: WorkspaceCommand }>, id = lease.leaseId) {
  // The controller clock does not affect the node's local lease deadline.
  return Response.json({ kind: 'heartbeat', leaseId: id, expiresAt: 1, commands })
}

function endpoint(
  handler: (name: string, value: Record<string, unknown>, request: Request) => Response,
) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      expect(request.method).toBe('POST')
      expect(request.headers.get('authorization')).toBe(`Bearer ${token}`)
      const path = new URL(request.url).pathname
      expect(path.startsWith('/api/node/v1/edge/')).toBe(true)
      return handler(
        path.slice('/api/node/v1/edge/'.length),
        (await request.json()) as Record<string, unknown>,
        request,
      )
    },
    error(error) {
      return new Response(String(error), { status: 418 })
    },
  })
  fixtureCleanup.push(() => server.stop(true))
  return server.url.origin
}

function localConfig(origin: string, allowHttp?: boolean, slots = 1) {
  const root = mkdtempSync(join(tmpdir(), 'amagi-node-service-'))
  fixtureCleanup.push(() => rmSync(root, { force: true, recursive: true }))
  const path = join(root, 'node.yaml')
  const tokenPath = join(root, 'token')
  writeFileSync(tokenPath, token, { mode: 0o600 })
  const yaml = `id: edge
controller: ${JSON.stringify(origin)}
${allowHttp === undefined ? '' : `allow_http: ${allowHttp}\n`}token_file: token
state_dir: state
image: localhost/workspace:fixture
slots: ${slots}
limits:
  cpu: 1.5
  memory_mib: 1024
  pids: 64
repos:
  repo: mirror
workers:
  worker: native
profiles:
  native:
    kind: codex
    image: localhost/harness:fixture
    login_dir: login
`
  writeFileSync(path, yaml)
  return { path, root, yaml, tokenPath }
}

function fakeExecutor(overrides: Partial<NodeExecutor> = {}): NodeExecutor {
  return {
    async hello() {
      return { repos: hello.repos, workers: hello.workers }
    },
    async run() {},
    async stop() {},
    async reconcile() {},
    ...overrides,
  }
}

afterEach(async () => {
  for (const cleanup of fixtureCleanup.splice(0).reverse()) await cleanup()
})

async function until(condition: () => boolean) {
  const deadline = performance.now() + 6_000
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error('Node fixture did not reach expected state')
    await delay(10)
  }
}

test('loads strict node YAML and accepts HTTP(S) origins without ambiguous URL components', () => {
  const { path, root, yaml } = localConfig('https://controller.example:9443/')
  const config = loadNodeConfig(path)
  expect(config.controller).toBe('https://controller.example:9443')
  expect(config.tokenFile).toBe(join(root, 'token'))
  expect(config.repos.repo).toBe(join(root, 'mirror'))
  expect(config.profiles.native).toMatchObject({ kind: 'codex', loginDir: join(root, 'login') })
  expect(config.limits).toEqual({ cpu: 1.5, memoryMiB: 1024, pids: 64 })
  expect(Object.keys(config.projects)).toEqual([])
  for (const origin of [
    'https://name:password@controller.example',
    'https://controller.example/path',
    'https://controller.example?',
    'https://controller.example#',
    'https:\\controller.example',
  ]) {
    writeFileSync(
      path,
      yaml.replace(JSON.stringify('https://controller.example:9443/'), JSON.stringify(origin)),
    )
    expect(() => loadNodeConfig(path)).toThrow('HTTP(S) origin')
  }
  const remote = localConfig('http://controller.example:5000')
  expect(loadNodeConfig(remote.path).controller).toBe('http://controller.example:5000')
  const tlsOnly = localConfig('http://127.0.0.1:5000', false)
  expect(() => loadNodeConfig(tlsOnly.path)).toThrow('HTTPS origin')
  const ip6 = localConfig('http://[::1]:5000', true)
  expect(loadNodeConfig(ip6.path).controller).toBe('http://[::1]:5000')
  writeFileSync(path, `unknown: true\n${yaml}`)
  expect(() => loadNodeConfig(path)).toThrow('Invalid node configuration')
  writeFileSync(path, yaml.replace('worker: native', 'worker: missing'))
  expect(() => loadNodeConfig(path)).toThrow('configured profiles')
})

test('reads only a private owned regular token file without following symlinks', () => {
  const { root, tokenPath } = localConfig('https://controller.example')
  chmodSync(tokenPath, 0o400)
  expect(readNodeToken(tokenPath)).toBe(token)
  const link = join(root, 'link')
  symlinkSync(tokenPath, link)
  expect(() => readNodeToken(link)).toThrow('regular, owned 0400 or 0600')
  expect(() => readNodeToken(root)).toThrow('regular, owned 0400 or 0600')
  chmodSync(tokenPath, 0o644)
  expect(() => readNodeToken(tokenPath)).toThrow('regular, owned 0400 or 0600')
  chmodSync(tokenPath, 0o600)
  writeFileSync(tokenPath, `${token}\nextra`)
  expect(() => readNodeToken(tokenPath)).toThrow('one valid token')
})

test('invalid local credentials prevent both controller contact and executor startup', async () => {
  let requests = 0
  let started = false
  const origin = endpoint(() => {
    requests++
    return Response.json(hello)
  })
  const { path, tokenPath } = localConfig(origin)
  chmodSync(tokenPath, 0o644)
  const executor = fakeExecutor({
    async reconcile() {
      started = true
    },
  })
  await expect(
    runNodeService(loadNodeConfig(path), executor, AbortSignal.timeout(1_000)),
  ).rejects.toThrow('regular, owned 0400 or 0600')
  expect(requests).toBe(0)
  expect(started).toBe(false)
})

test('preserves the cause of node resource reconciliation failures', async () => {
  const { path } = localConfig(endpoint(() => Response.json(hello)))
  const cause = new Error('Node sandbox image is missing')
  const error = await runNodeService(
    loadNodeConfig(path),
    fakeExecutor({
      async reconcile() {
        throw cause
      },
    }),
    AbortSignal.timeout(1_000),
  ).catch((error: unknown) => error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toBe('Cannot reconcile owned node resources')
  expect(error.cause).toBe(cause)
})

test.each([
  [401, 'credential rejected'],
  [403, 'credential rejected'],
  [426, 'Incompatible node protocol'],
  [307, 'redirects are not allowed'],
] as const)(
  'treats HTTP %i as permanent without forwarding or exposing the bearer',
  async (status, reason) => {
    const requests: string[] = []
    const origin = endpoint((name) => {
      requests.push(name)
      return new Response(token, { status, headers: { location: '/api/node/v1/edge/redirected' } })
    })
    const { path } = localConfig(origin)
    const error = await runNodeService(
      loadNodeConfig(path),
      fakeExecutor(),
      AbortSignal.timeout(3_000),
    ).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain(reason)
    expect(String(error)).not.toContain(token)
    expect(requests).toEqual(['hello'])
  },
)

test('reconnects, retries bounded event delivery, never replays commands and acknowledges release', async () => {
  const observed = new Map<number, NodeObservation>()
  const status = { id: 'status', command: { kind: 'status' } } as const
  const release = { id: 'release', command: { kind: 'release' } } as const
  const artifact = 'é'.repeat(50_000)
  const ran: string[] = []
  let handshakes = 0
  let scopedPolls = 0
  let accepted = 0
  let completions = 0
  let terminal = false
  let finished = false
  let cleaned = false
  let droppedEventReply = false
  let droppedReleaseReply = false
  let replayed = 0
  let batched = false
  const origin = endpoint((name, input) => {
    if (name === 'hello') {
      handshakes++
      if (handshakes === 1) return new Response(null, { status: 503 })
      return Response.json(hello)
    }
    if (name === 'poll') {
      if (input.leaseId === undefined) {
        if (scopedPolls === 0) return Response.json({ kind: 'run', lease })
        if (terminal) finished = true
        return idle()
      }
      scopedPolls++
      if (scopedPolls === 2) return new Response(null, { status: 503 })
      if (terminal) return cancel('finished')
      return heartbeat(
        [...observed.values()].some((event) => event.kind === 'command.done')
          ? [status, release]
          : [status],
      )
    }
    if (name === 'events') {
      const { events } = nodeEvents.parse(input)
      batched ||= events.length > 1
      expect(events.length).toBeLessThanOrEqual(32)
      expect(Buffer.byteLength(JSON.stringify(events))).toBeLessThanOrEqual(96 * 1024)
      for (const { seq, event } of events) {
        if (seq <= accepted) {
          replayed++
          const previous = observed.get(seq)
          assert(previous !== undefined)
          expect(event).toEqual(previous)
        } else {
          expect(seq).toBe(++accepted)
          observed.set(seq, event)
        }
      }
      if (!droppedEventReply) {
        droppedEventReply = true
        return new Response(null, { status: 503 })
      }
      if (
        events.some(({ event }) => event.kind === 'command.done' && event.commandId === 'release')
      ) {
        expect(cleaned).toBe(true)
        terminal = true
        if (!droppedReleaseReply) {
          droppedReleaseReply = true
          return new Response(null, { status: 503 })
        }
      }
      return Response.json({ acknowledged: accepted })
    }
    if (name === 'complete') completions++
    return new Response(null, { status: 400 })
  })
  const { path } = localConfig(origin)
  const stop = new AbortController()
  const service = runNodeService(
    loadNodeConfig(path),
    fakeExecutor({
      async run(_lease, _id, command, emit) {
        ran.push(command.kind)
        if (command.kind === 'status') {
          await Promise.all(['one', 'two', 'three'].map((text) => emit({ kind: 'text', text })))
          return artifact
        }
        cleaned = true
      },
      async stop() {
        throw new Error('Released resources must not be stopped twice')
      },
    }),
    stop.signal,
  )
  try {
    await until(() => finished)
  } finally {
    stop.abort()
    await service
  }
  expect(ran).toEqual(['status', 'release'])
  expect(handshakes).toBeGreaterThanOrEqual(2)
  expect(replayed).toBeGreaterThan(1)
  expect(batched).toBe(true)
  expect(completions).toBe(0)
  const chunks = [...observed.values()].filter((event) => event.kind === 'command.chunk')
  expect(chunks.length).toBeGreaterThan(1)
  expect(
    JSON.parse(Buffer.concat(chunks.map(({ data }) => Buffer.from(data, 'base64'))).toString()),
  ).toBe(artifact)
}, 10_000)

test('fences occupied slots and waits for canceled resources before acknowledging stopped', async () => {
  const second = {
    ...lease,
    leaseId: 'M'.repeat(43),
    workspaceId: 'attempt-2',
    taskId: 'issue-2',
    seatKey: 'other',
  }
  const third = {
    ...second,
    leaseId: 'N'.repeat(43),
    workspaceId: 'attempt-3',
    taskId: 'issue-3',
    seatKey: 'last',
  }
  const leases = [lease, second, third]
  const gates = Promise.withResolvers<void>()
  const entered = new Set<string>()
  const aborted = new Set<string>()
  const stopped = new Set<string>()
  const acknowledged = new Set<string>()
  let issued = 0
  let cancelFirst = false
  let killed = false
  let ranWhileBusy = false
  const origin = endpoint((name, input) => {
    if (name === 'hello') return Response.json({ ...hello, slots: 2 })
    if (name === 'events') {
      const { events } = nodeEvents.parse(input)
      return Response.json({ acknowledged: events.at(-1)?.seq })
    }
    if (name === 'complete') {
      const id = String(input.leaseId)
      expect(stopped.has(id)).toBe(true)
      acknowledged.add(id)
      return Response.json({ status: 'stopped' })
    }
    if (input.leaseId === undefined) {
      const next = leases[issued]
      if (!next) return idle()
      issued++
      return Response.json({ kind: 'run', lease: next })
    }
    const id = String(input.leaseId)
    if (id === lease.leaseId && cancelFirst) return cancel()
    if (id === second.leaseId) {
      return heartbeat(
        [
          {
            id: 'agent',
            command: {
              kind: 'agent',
              sessionId: null,
              request: {
                prompt: 'fixture',
                role: 'implement',
                phase: 'work',
                permissions: 'workspace-write',
              },
            },
          },
          { id: 'status', command: { kind: 'status' } },
          { id: 'kill', command: { kind: 'agent.kill', commandId: 'agent' } },
        ],
        id,
      )
    }
    return heartbeat(
      [{ id: 'prepare', command: { kind: 'prepare', branch: 'amagi/issue', setupCommand: null } }],
      id,
    )
  })
  const { path } = localConfig(origin, true, 2)
  const shutdown = new AbortController()
  const service = runNodeService(
    loadNodeConfig(path),
    fakeExecutor({
      async run(pin, _id, command, _emit, signal) {
        if (command.kind === 'agent.kill') {
          expect(command.commandId).toBe('agent')
          expect(entered.has(pin.leaseId)).toBe(true)
          killed = true
          return
        }
        if (command.kind === 'status') {
          ranWhileBusy = true
          return ''
        }
        entered.add(pin.leaseId)
        const ended = Promise.withResolvers<void>()
        signal.addEventListener(
          'abort',
          () => {
            aborted.add(pin.leaseId)
            ended.resolve()
          },
          { once: true },
        )
        await ended.promise
      },
      async stop(pin) {
        if (pin.leaseId === lease.leaseId) await gates.promise
        stopped.add(pin.leaseId)
      },
    }),
    shutdown.signal,
  )
  try {
    await until(() => entered.size === 2 && killed)
    expect(ranWhileBusy).toBe(false)
    cancelFirst = true
    await until(() => aborted.has(lease.leaseId))
    expect(issued).toBe(2)
    expect(acknowledged.size).toBe(0)
    gates.resolve()
    await until(() => acknowledged.has(lease.leaseId) && entered.has(third.leaseId))
  } finally {
    gates.resolve()
    shutdown.abort()
    await service
  }
  expect(aborted.size).toBe(3)
  expect(stopped.size).toBe(3)
}, 10_000)

test('locks local ownership, then reconciles stale owned process state before acknowledging it', async () => {
  let first = true
  let issued = false
  let attempted = false
  let reconciled = false
  let acknowledged = false
  let restarts = 0
  let stopRequests = 0
  let marker: string
  const origin = endpoint((name, input) => {
    if (name === 'hello') return Response.json(hello)
    if (name === 'complete') {
      expect(first).toBe(false)
      expect(input.leaseId).toBe(lease.leaseId)
      expect(reconciled).toBe(true)
      expect(existsSync(marker)).toBe(false)
      if (++stopRequests === 1) return new Response(null, { status: 409 })
      acknowledged = true
      return Response.json({ status: 'stopped' })
    }
    if (!first) {
      expect(input.leaseId).toBeUndefined()
      if (restarts++ === 0) return Response.json({ kind: 'run', lease })
      return idle()
    }
    if (!issued) {
      issued = true
      return Response.json({ kind: 'run', lease })
    }
    return heartbeat([
      { id: 'prepare', command: { kind: 'prepare', branch: 'work', setupCommand: null } },
    ])
  })
  const { path, root } = localConfig(origin)
  marker = join(root, 'owned-resource')
  const config = loadNodeConfig(path)
  const shutdown = new AbortController()
  const broken = runNodeService(
    config,
    fakeExecutor({
      async run(_lease, _id, _command, _emit, signal) {
        writeFileSync(marker, '')
        attempted = true
        const ended = Promise.withResolvers<void>()
        signal.addEventListener('abort', () => ended.resolve(), { once: true })
        await ended.promise
      },
      async stop() {
        throw new Error('simulated incomplete cleanup')
      },
    }),
    shutdown.signal,
  ).catch((error: unknown) => error)
  try {
    await until(() => attempted)
    await expect(
      runNodeService(
        config,
        fakeExecutor({
          async reconcile() {
            throw new Error('second instance touched owned resources')
          },
        }),
        AbortSignal.timeout(2_000),
      ),
    ).rejects.toThrow('already locked')
  } finally {
    shutdown.abort()
    expect(String(await broken)).toContain('Cannot clean node lease resources')
  }
  expect(existsSync(marker)).toBe(true)
  expect(acknowledged).toBe(false)
  first = false
  let reran = false
  const restart = new AbortController()
  const recovered = runNodeService(
    config,
    fakeExecutor({
      async reconcile() {
        rmSync(marker)
        reconciled = true
      },
      async run() {
        reran = true
      },
    }),
    restart.signal,
  )
  try {
    await until(() => acknowledged && restarts > 0)
  } finally {
    restart.abort()
    await recovered
  }
  expect(reran).toBe(false)
}, 10_000)
