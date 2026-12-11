import { isIPv4 } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createCommitBundle } from '@amagi/core/node-checkout'
import {
  NodeProtocolError,
  nodeCompletion,
  nodeEvents,
  nodeHello,
  nodeId,
  nodeLeaseRequest,
  nodePoll,
  nodePublish,
  nodeSnapshotFile,
  nodeToken,
  nodeTrackerCall,
  nodeUpload,
} from '@amagi/core/node-protocol'
import type { NodeRegistry } from '@amagi/core/node-registry'
import { type Context, Hono } from 'hono'
import { type output, type ZodType, z } from 'zod'

export type NodeRouteEnv = {
  Bindings: {
    trustedProxyHttps?: boolean
    trustedProxyHost?: string
  }
}

const MAX_BODY_BYTES = 1024 * 1024
const MAX_PUBLISH_BYTES = 18 * 1024 * 1024
const POLL_TICK_MS = 250
const BEARER = /^Bearer (\S+)$/i
const utf8 = new TextDecoder('utf-8', { fatal: true })

const isLoopback = (ip: string | undefined) =>
  ip === '::1' || (ip?.startsWith('127.') === true && isIPv4(ip))

export function loopbackNodeBindings(
  req: Request,
  listenerHost: string | undefined,
  peerAddress: string | undefined,
  trustProxy: boolean,
  proxyHost?: string,
): NodeRouteEnv['Bindings'] {
  const loopback = (listenerHost === '[::1]' || isLoopback(listenerHost)) && isLoopback(peerAddress)
  // The trusted proxy must replace this header rather than append to it.
  const trustedProxyHttps =
    loopback && trustProxy && req.headers.get('x-forwarded-proto') === 'https'
  const bindings: NodeRouteEnv['Bindings'] = {
    trustedProxyHttps,
  }
  if (trustedProxyHttps && proxyHost && req.headers.get('host')?.toLowerCase() === proxyHost) {
    bindings.trustedProxyHost = proxyHost
  }
  return bindings
}

async function jsonBody(req: Request, maxBytes: number): Promise<unknown> {
  if (Number(req.headers.get('content-length')) > maxBytes) {
    throw new BodyTooLarge()
  }
  if (req.body === null) throw new SyntaxError('missing body')
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => undefined)
        throw new BodyTooLarge()
      }
      if (value.byteLength !== 0) chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 1) return JSON.parse(utf8.decode(chunks[0])) as unknown
  const body = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(utf8.decode(body)) as unknown
}

class BodyTooLarge extends Error {}

const nodeBundleRequest = z.strictObject({
  leaseId: nodeToken,
  snapshot: nodeSnapshotFile.optional(),
})

export function createNodeRoutes(
  nodes: NodeRegistry | undefined,
  repoPathFor?: (repo: string) => string | undefined,
) {
  type NodeContext = Context<NodeRouteEnv>
  const post =
    <S extends ZodType>(
      schema: S,
      run: (
        registry: NodeRegistry,
        id: string,
        input: output<S>,
        c: NodeContext,
      ) => Response | Promise<Response>,
      maxBytes = MAX_BODY_BYTES,
    ) =>
    async (c: NodeContext) => {
      c.header('Cache-Control', 'no-store')
      if (nodes === undefined) return c.json({ error: 'node API unavailable' }, 404)
      const id = nodeId.safeParse(c.req.param('node'))
      const token = nodeToken.safeParse(BEARER.exec(c.req.header('authorization') ?? '')?.[1])
      if (!id.success || !token.success || !nodes.authenticate(id.data, token.data)) {
        c.header('WWW-Authenticate', 'Bearer')
        return c.json({ error: 'node bearer token required' }, 401)
      }
      let body: unknown
      try {
        body = await jsonBody(c.req.raw, maxBytes)
      } catch (err) {
        if (err instanceof BodyTooLarge) return c.json({ error: 'node request too large' }, 413)
        return c.json({ error: 'invalid node JSON' }, 400)
      }
      const parsed = schema.safeParse(body)
      if (!parsed.success) return c.json({ error: 'invalid node request' }, 400)
      return run(nodes, id.data, parsed.data, c)
    }

  return new Hono<NodeRouteEnv>()
    .post(
      '/v1/:node/hello',
      post(nodeHello, (registry, id, input, c) => c.json(registry.hello(id, input))),
    )
    .post(
      '/v1/:node/poll',
      post(nodePoll, async (registry, id, input, c) => {
        const { signal } = c.req.raw
        const deadline = performance.now() + (input.waitMs ?? 0)
        if (signal.aborted) return c.json({ error: 'node poll aborted' }, 408)
        let result = registry.poll(id, input)
        while (input.leaseId === undefined && result.kind === 'idle' && result.reason === 'ready') {
          const remaining = deadline - performance.now()
          if (remaining <= 0) break
          try {
            await delay(Math.min(remaining, POLL_TICK_MS), undefined, { signal })
          } catch (err) {
            if (!signal.aborted) throw err
          }
          if (signal.aborted) return c.json({ error: 'node poll aborted' }, 408)
          if (performance.now() >= deadline) break
          result = registry.poll(id, input)
        }
        return c.json(result)
      }),
    )
    .post(
      '/v1/:node/events',
      post(nodeEvents, (registry, id, input, c) => c.json(registry.appendEvents(id, input))),
    )
    .post(
      '/v1/:node/complete',
      post(nodeCompletion, (registry, id, input, c) => c.json(registry.complete(id, input))),
    )
    .post(
      '/v1/:node/spec',
      post(nodeLeaseRequest, (registry, id, input, c) => c.json(registry.spec(id, input.leaseId))),
    )
    .post(
      '/v1/:node/park',
      post(nodeLeaseRequest, (registry, id, input, c) =>
        c.json(registry.parkOwned(id, input.leaseId)),
      ),
    )
    .post(
      '/v1/:node/publish',
      post(
        nodePublish,
        async (registry, id, input, c) =>
          c.json(await registry.publish(id, input, c.req.raw.signal)),
        MAX_PUBLISH_BYTES,
      ),
    )
    .post(
      '/v1/:node/upload',
      post(
        nodeUpload,
        async (registry, id, input, c) =>
          c.json(await registry.upload(id, input, c.req.raw.signal)),
        MAX_PUBLISH_BYTES,
      ),
    )
    .post(
      '/v1/:node/tracker',
      post(
        nodeTrackerCall,
        async (registry, id, input, c) =>
          c.json(await registry.tracker(id, input, c.req.raw.signal)),
        // An openMergeRequest call carries the node's patch.
        MAX_PUBLISH_BYTES,
      ),
    )
    .post(
      '/v1/:node/bundle',
      post(nodeBundleRequest, async (registry, id, input, c) => {
        const lease = registry.activeLease(id, input.leaseId)
        const repoPath = repoPathFor?.(lease.repo)
        let bundle: Uint8Array
        if (input.snapshot !== undefined) {
          bundle = registry.snapshot(id, input.leaseId, input.snapshot)
        } else if (repoPath === undefined) {
          return c.json({ error: 'repository not available on controller' }, 404)
        } else {
          bundle = await createCommitBundle(repoPath, lease.base, c.req.raw.signal)
        }
        return new Response(Buffer.from(bundle), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store',
          },
        })
      }),
    )
    .all('*', (c) => c.json({ error: 'unknown node route' }, 404))
    .onError((err, c) => {
      if (err instanceof NodeProtocolError) return c.json({ error: err.message }, err.status)
      console.error('node route error:', err)
      return c.json({ error: 'node request failed' }, 500)
    })
}
