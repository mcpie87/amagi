import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadNodeConfig, readNodeToken } from './node-config.ts'
import { NODE_PROTOCOL_VERSION, type NodeLease, nodeEvents } from './node-protocol.ts'
import { type NodeExecutor, runNodeService } from './node-service.ts'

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
  epoch: 1,
}
const idle = () => Response.json({ kind: 'idle', reason: 'ready' })
const cancel = (reason: 'finished' | 'cancelled' = 'cancelled', id = lease.leaseId) =>
  Response.json({ kind: 'cancel', leaseId: id, reason })
function heartbeat(id = lease.leaseId) {
  // The controller clock does not affect the node's local lease deadline.
  return Response.json({ kind: 'heartbeat', leaseId: id, expiresAt: 1 })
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
    async resume() {},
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

const spec = { task: { id: lease.taskId }, workflow: {}, config: {}, events: [] }

test('reconnects, delivers events in order through lost replies and reports the finished run', async () => {
  const observed = new Map<number, unknown>()
  const large = 'é'.repeat(50_000)
  let handshakes = 0
  let scopedPolls = 0
  let accepted = 0
  let replayed = 0
  let batched = false
  let dropped = false
  let stops = 0
  const completions: unknown[] = []
  const origin = endpoint((name, input) => {
    if (name === 'hello') {
      handshakes++
      if (handshakes === 1) return new Response(null, { status: 503 })
      return Response.json(hello)
    }
    if (name === 'poll') {
      if (input.leaseId === undefined)
        return scopedPolls === 0 && completions.length === 0
          ? Response.json({ kind: 'run', lease })
          : idle()
      if (++scopedPolls === 2) return new Response(null, { status: 503 })
      return heartbeat()
    }
    if (name === 'spec') return Response.json(spec)
    if (name === 'events') {
      const { events } = nodeEvents.parse(input)
      batched ||= events.length > 1
      for (const { seq, event } of events) {
        if (seq <= accepted) {
          replayed++
          expect(event).toEqual(observed.get(seq) as typeof event)
        } else {
          expect(seq).toBe(++accepted)
          observed.set(seq, event)
        }
      }
      if (!dropped) {
        dropped = true
        return new Response(null, { status: 503 })
      }
      return Response.json({ acknowledged: accepted })
    }
    if (name === 'complete') {
      completions.push(input)
      return Response.json({ status: 'finished' })
    }
    return new Response(null, { status: 400 })
  })
  const { path } = localConfig(origin)
  const stop = new AbortController()
  const service = runNodeService(
    loadNodeConfig(path),
    fakeExecutor({
      async run(_lease, host, signal) {
        expect(await host.spec(signal)).toEqual(spec)
        await Promise.all(
          ['one', large, 'three'].map((message) =>
            host.emit({ type: 'error', message, fatal: false }),
          ),
        )
      },
      async stop() {
        stops++
      },
    }),
    stop.signal,
  )
  try {
    await until(() => completions.length > 0)
  } finally {
    stop.abort()
    await service
  }
  expect(handshakes).toBeGreaterThanOrEqual(2)
  expect(replayed).toBeGreaterThan(0)
  expect(batched).toBe(true)
  expect([...observed.values()].map((event) => (event as { message: string }).message)).toEqual([
    'one',
    large,
    'three',
  ])
  expect(completions).toEqual([{ leaseId: lease.leaseId, status: 'finished' }])
  expect(stops).toBe(1)
}, 10_000)

test('a parked lease frees its slot, resumes on its answer, and cancel or lease loss abort runs', async () => {
  const second = { ...lease, leaseId: 'M'.repeat(43), workspaceId: 'attempt-2', taskId: 'issue-2' }
  const gate = Promise.withResolvers<void>()
  const entered: string[] = []
  const aborted = new Set<string>()
  const acknowledged = new Set<string>()
  const resumed: string[] = []
  let parked = false
  let answered = false
  let loseSecond = false
  let cancelFirst = false
  const origin = endpoint((name, input) => {
    if (name === 'hello') return Response.json(hello)
    if (name === 'park') {
      parked = true
      return Response.json({ parked: true })
    }
    if (name === 'complete') {
      expect(input.status).toBe('stopped')
      acknowledged.add(String(input.leaseId))
      return Response.json({ status: 'stopped' })
    }
    if (name !== 'poll') return new Response(null, { status: 400 })
    const id = input.leaseId
    if (id === undefined) {
      if (entered.length === 0) return Response.json({ kind: 'run', lease })
      if (answered) {
        answered = false
        return Response.json({ kind: 'run', lease })
      }
      if (parked && !entered.includes(second.leaseId))
        return Response.json({ kind: 'run', lease: second })
      return idle()
    }
    if (id === lease.leaseId && cancelFirst) return cancel()
    // The controller no longer knows the lease: the node lost it.
    if (id === second.leaseId && loseSecond) return new Response(null, { status: 409 })
    return heartbeat(String(id))
  })
  const { path } = localConfig(origin)
  const shutdown = new AbortController()
  const service = runNodeService(
    loadNodeConfig(path),
    fakeExecutor({
      async run(pin, host, signal) {
        entered.push(pin.leaseId)
        if (pin.leaseId === lease.leaseId) await host.park(signal)
        const ended = Promise.withResolvers<void>()
        signal.addEventListener('abort', () => ended.resolve(), { once: true })
        await ended.promise
        aborted.add(pin.leaseId)
      },
      async resume(pin) {
        resumed.push(pin.leaseId)
      },
      async stop(pin) {
        if (pin.leaseId === lease.leaseId) await gate.promise
      },
    }),
    shutdown.signal,
  )
  try {
    // The parked lease no longer holds the only slot.
    await until(() => entered.includes(second.leaseId))
    answered = true
    loseSecond = true
    await until(() => resumed.length > 0)
    expect(aborted.has(second.leaseId)).toBe(true)
    expect(resumed).toEqual([lease.leaseId])
    expect(aborted.has(lease.leaseId)).toBe(false)
    cancelFirst = true
    await until(() => aborted.has(lease.leaseId))
    expect(acknowledged.has(lease.leaseId)).toBe(false)
    gate.resolve()
    await until(() => acknowledged.has(lease.leaseId))
  } finally {
    gate.resolve()
    shutdown.abort()
    await service
  }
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
    return heartbeat()
  })
  const { path, root } = localConfig(origin)
  marker = join(root, 'owned-resource')
  const config = loadNodeConfig(path)
  const shutdown = new AbortController()
  const broken = runNodeService(
    config,
    fakeExecutor({
      async run(_lease, _host, signal) {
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
