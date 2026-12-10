import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { RequestTimings } from '@amagi/core'
import { NODE_MAX_POLL_MS, NODE_PROTOCOL_VERSION } from '@amagi/core/node-protocol'
import { NodeRegistry } from '@amagi/core/node-registry'
import { type AppType, createApp } from './app.ts'
import { loopbackNodeBindings } from './node-routes.ts'
import { type TestWorkspaces, testWorkspaces } from './test-util.ts'

const operatorSecret = 'operator-secret-for-tests'
const hello = {
  version: NODE_PROTOCOL_VERSION,
  repos: ['repo1'],
  workers: [{ id: 'worker-1', ready: true }],
  slots: 1,
}
let ws: TestWorkspaces
let nodes: NodeRegistry
let token: string
let timings: RequestTimings
let app: AppType

beforeEach(() => {
  ws = testWorkspaces([])
  nodes = new NodeRegistry(':memory:')
  nodes.register({ id: 'edge', repos: ['repo1'], workers: ['worker-1'] }, (issuedToken) => {
    token = issuedToken
  })
  timings = new RequestTimings()
  app = createApp({ workspaces: ws.workspaces, nodes, secret: operatorSecret, timings })
})

afterEach(() => {
  timings.close()
  nodes.close()
  ws.cleanup()
})

function deviceRequest(path: string, init?: RequestInit, origin = 'https://localhost'): Request {
  return new Request(`${origin}/api/node/${path}`, {
    method: 'POST',
    body: JSON.stringify(hello),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...init,
  })
}

test('requires the enrolled bearer before reading the body and never times device requests', async () => {
  let pulls = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulls++
      },
    },
    { highWaterMark: 0 },
  )
  const res = await app.fetch(
    deviceRequest(`v1/edge/hello?token=${token}`, {
      body,
      headers: { 'content-length': '2000000', referer: `https://localhost/?token=${token}` },
    }),
  )
  expect(res.status).toBe(401)
  expect(res.headers.get('www-authenticate')).toBe('Bearer')
  expect(pulls).toBe(0)
  expect((await app.fetch(deviceRequest('v1/other/hello'))).status).toBe(401)
  expect((await app.fetch(deviceRequest('v1/edge/hello'))).status).toBe(200)
  expect(timings.snapshot().total).toBe(0)
})

test('rejects unknown API paths and incompatible protocol versions', async () => {
  expect((await app.fetch(deviceRequest('v2/edge/hello'))).status).toBe(404)
  const version = NODE_PROTOCOL_VERSION + 1
  const req = deviceRequest('v1/edge/hello', { body: JSON.stringify({ ...hello, version }) })
  expect((await app.fetch(req)).status).toBe(426)
})

test('enforces the actual byte limit before decoding streamed JSON', async () => {
  let sent = 0
  let cancelled = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        sent++
        if (sent <= 2) controller.enqueue(new Uint8Array(600 * 1024).fill(0xff))
        else controller.close()
      },
      cancel() {
        cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  const streamed = deviceRequest('v1/edge/hello', {
    body,
    headers: { authorization: `Bearer ${token}`, 'content-length': '10' },
  })
  expect((await app.fetch(streamed)).status).toBe(413)
  expect(sent).toBe(2)
  expect(cancelled).toBe(true)
  const declared = deviceRequest('v1/edge/hello', {
    headers: { authorization: `Bearer ${token}`, 'content-length': '2000000' },
  })
  expect((await app.fetch(declared)).status).toBe(413)
})

test('accepts authenticated node requests over HTTP without bypassing the host guard', async () => {
  const origin = 'http://localhost'
  expect((await app.fetch(deviceRequest('v1/edge/hello', {}, origin))).status).toBe(200)
  expect((await app.fetch(deviceRequest('v1/edge/hello', { headers: {} }, origin))).status).toBe(
    401,
  )
  expect((await app.fetch(deviceRequest('v1/edge/hello', {}, 'http://other.invalid'))).status).toBe(
    403,
  )
})

test('trusts loopback forwarding only with explicit opt-in, a loopback listener and loopback peer', () => {
  const req = new Request('http://localhost', { headers: { 'x-forwarded-proto': 'https' } })
  const trusted = (listener: string, peer: string | undefined, trustProxy: boolean) =>
    loopbackNodeBindings(req, listener, peer, trustProxy).trustedProxyHttps
  expect(trusted('127.0.0.1', '127.0.0.1', false)).toBe(false)
  expect(trusted('127.0.0.1', undefined, true)).toBe(false)
  expect(trusted('127.0.0.1', '192.0.2.1', true)).toBe(false)
  expect(trusted('0.0.0.0', '127.0.0.1', true)).toBe(false)
  expect(trusted('127.0.0.1', '127.0.0.1', true)).toBe(true)
  expect(trusted('::1', '::1', true)).toBe(true)
  req.headers.set('x-forwarded-proto', 'http, https')
  expect(trusted('127.0.0.1', '127.0.0.1', true)).toBe(false)
  req.headers.delete('x-forwarded-proto')
  expect(trusted('127.0.0.1', '127.0.0.1', true)).toBe(false)
})

test('operator credentials cannot enroll or authenticate a device, and a device cannot mutate operator state', async () => {
  const headers = {
    cookie: `amagi_session=${operatorSecret}`,
    'X-Amagi-Secret': operatorSecret,
    origin: 'https://localhost',
  }
  expect((await app.fetch(deviceRequest('v1/edge/register', { headers }))).status).toBe(404)
  expect((await app.fetch(deviceRequest('v1/edge/hello', { headers }))).status).toBe(401)
  const denied = await app.request('/api/repos', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  })
  expect(denied.status).toBe(401)
  expect(await denied.json()).toEqual({ error: 'operator session required' })
})

test('preserves same-origin operator writes and requires a session for reads behind the proxy', async () => {
  const host = 'amagi.example:8443'
  const makeRequest = (method: string, origin?: string, authenticated = false) => {
    const headers = new Headers({ host, 'x-forwarded-proto': 'https' })
    if (origin !== undefined) headers.set('origin', origin)
    if (authenticated) headers.set('cookie', `amagi_session=${operatorSecret}`)
    if (method === 'POST') headers.set('content-type', 'application/json')
    return new Request('http://127.0.0.1/api/repos', {
      method,
      headers,
      ...(method === 'POST' ? { body: '{}' } : {}),
    })
  }
  const request = makeRequest('POST', `https://${host}`, true)
  const bindings = loopbackNodeBindings(request, '127.0.0.1', '127.0.0.1', true, host)
  expect((await app.fetch(request)).status).toBe(403)
  expect((await app.fetch(request, bindings)).status).toBe(400)
  const crossOrigin = makeRequest('POST', 'https://other.invalid', true)
  expect((await app.fetch(crossOrigin, bindings)).status).toBe(401)
  expect((await app.fetch(makeRequest('GET'), bindings)).status).toBe(401)
  expect((await app.fetch(makeRequest('HEAD'), bindings)).status).toBe(401)
  expect((await app.fetch(makeRequest('GET', undefined, true), bindings)).status).toBe(200)
  expect((await app.request('/api/repos')).status).toBe(200)
})

test('caps poll waits and aborts a pending poll without another registry tick', async () => {
  expect((await app.fetch(deviceRequest('v1/edge/hello'))).status).toBe(200)
  const registryPoll = nodes.poll.bind(nodes)
  const poll = spyOn(nodes, 'poll')
  try {
    const oversizedWait = deviceRequest('v1/edge/poll', {
      body: JSON.stringify({ waitMs: NODE_MAX_POLL_MS + 1 }),
    })
    expect((await app.fetch(oversizedWait)).status).toBe(400)
    expect(poll).toHaveBeenCalledTimes(0)
    const entered = Promise.withResolvers<void>()
    const controller = new AbortController()
    const request = deviceRequest('v1/edge/poll', {
      signal: controller.signal,
      body: JSON.stringify({ waitMs: NODE_MAX_POLL_MS }),
    })
    poll.mockImplementation((...args) => {
      const result = registryPoll(...args)
      entered.resolve()
      return result
    })
    const response = app.fetch(request)
    await entered.promise
    controller.abort()
    expect((await response).status).toBe(408)
    expect(poll).toHaveBeenCalledTimes(1)
  } finally {
    poll.mockRestore()
  }
})

test('enrolls a node with a randomized id and empty permissions when omitted', async () => {
  const create = () =>
    app.fetch(
      new Request('http://127.0.0.1/api/fleet/nodes', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-amagi-secret': operatorSecret,
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({}),
      }),
    )
  const first = await create()
  expect(first.status).toBe(201)
  const body1 = (await first.json()) as { id: string; token: string }
  expect(body1.id).toMatch(/^[a-z0-9]+-[a-z0-9-]+$/)
  expect(nodes.authenticate(body1.id, body1.token)).toBe(true)
  expect(nodes.readCapabilities(body1.id)).toMatchObject({
    id: body1.id,
    allowedRepos: [],
    allowedWorkers: [],
  })

  const second = await create()
  expect(second.status).toBe(201)
  const body2 = (await second.json()) as { id: string; token: string }
  expect(body2.id).not.toBe(body1.id)
})
