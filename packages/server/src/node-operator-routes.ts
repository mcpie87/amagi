import { loadGlobalConfig, type Workspaces } from '@amagi/core'
import { NodeProtocolError, nodeEnrollment, nodeId, randomNodeId } from '@amagi/core/node-protocol'
import type { NodeRegistry } from '@amagi/core/node-registry'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import * as z from 'zod'
import { valid } from './route-utils.ts'

const nodeParam = z.object({ id: nodeId })
const permissions = nodeEnrollment.omit({ id: true })
const nodeCreate = z.strictObject({
  id: nodeId.optional(),
  repos: nodeEnrollment.shape.repos.default([]),
  workers: nodeEnrollment.shape.workers.default([]),
})

type Options = {
  nodes: NodeRegistry | undefined
  workspaces: Workspaces
  operatorAuthorized: (context: Context) => boolean
}

export function createNodeOperatorRoutes({ nodes, workspaces, operatorAuthorized }: Options) {
  function listedWorkers(keys: readonly string[]) {
    const repoKeys = [...keys]
    return loadGlobalConfig()
      .profiles.map((profile) => ({
        id: profile.profile_name,
        name: profile.profile_name,
        kind: profile.harness,
        model: profile.model,
        effort: profile.effort,
        seat: '',
        repos: repoKeys,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }
  function validatePermissions({ repos, workers }: z.infer<typeof permissions>) {
    const entries = workspaces.list()
    const unknownRepo = repos.find((key) => !entries.some((entry) => entry.key === key))
    if (unknownRepo !== undefined)
      throw new NodeProtocolError(400, `Unknown repository ${unknownRepo}`)
    const known = listedWorkers(repos)
    const unknownWorker = workers.find((id) => !known.some((worker) => worker.id === id))
    if (unknownWorker !== undefined)
      throw new NodeProtocolError(400, `Unknown profile ${unknownWorker}`)
  }
  const authorize: MiddlewareHandler = async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (!operatorAuthorized(c)) return c.json({ error: 'operator session required' }, 401)
    await next()
  }
  return new Hono()
    .use('/api/fleet/nodes', authorize)
    .use('/api/fleet/nodes/*', authorize)
    .use('/api/repos/:repo/node-workers', authorize)
    .onError((error, c) => {
      if (error instanceof NodeProtocolError) return c.json({ error: error.message }, error.status)
      throw error
    })
    .get('/api/fleet/nodes', (c) => {
      const repos = workspaces.list().map(({ key, name }) => ({ key, name }))
      const workers = listedWorkers(repos.map(({ key }) => key))
      const assigned = nodes?.listAssignments() ?? []
      const enrolled =
        nodes?.listCapabilities().map((node) => {
          const assignments = assigned.filter(({ nodeId }) => nodeId === node.id)
          const ready = node.workers.some((worker) => worker.ready)
          const needsLogin = node.workers.some((worker) =>
            /sign.?in|login|authentication/i.test(worker.reason ?? ''),
          )
          const status = node.revoked
            ? 'Revoked'
            : !node.online
              ? 'Offline'
              : node.draining
                ? 'Draining'
                : node.slots > 0 && assignments.length >= node.slots
                  ? 'Busy'
                  : ready
                    ? 'Ready'
                    : needsLogin
                      ? 'Sign-in required'
                      : 'Not ready'
          return {
            id: node.id,
            token: node.revoked ? null : node.token,
            status,
            lastHeartbeat: node.lastHeartbeat,
            health: node.health ?? null,
            slots: node.slots,
            allowedRepos: node.allowedRepos,
            allowedWorkers: node.allowedWorkers,
            workers: node.workers,
            assignments,
          }
        }) ?? []
      return c.json({ nodes: enrolled, repos, workers })
    })
    .post('/api/fleet/nodes', valid('json', nodeCreate), (c) => {
      if (!nodes) return c.json({ error: 'Execution nodes are unavailable' }, 501)
      const body = c.req.valid('json')
      validatePermissions(body)
      const id = body.id ?? randomNodeId(new Set(nodes.listCapabilities().map((node) => node.id)))
      let issued = ''
      nodes.register({ id, repos: body.repos, workers: body.workers }, (token) => {
        issued = token
      })
      return c.json({ id, token: issued }, 201)
    })
    .put(
      '/api/fleet/nodes/:id/permissions',
      valid('param', nodeParam),
      valid('json', permissions),
      (c) => {
        if (!nodes) return c.json({ error: 'Execution nodes are unavailable' }, 501)
        const body = c.req.valid('json')
        validatePermissions(body)
        nodes.setPermissions({ ...c.req.valid('param'), ...body })
        return c.body(null, 204)
      },
    )
    .delete('/api/fleet/nodes/:id', valid('param', nodeParam), (c) => {
      if (!nodes) return c.json({ error: 'Execution nodes are unavailable' }, 501)
      const { id } = c.req.valid('param')
      if (c.req.query('purge') === '1') {
        if (!nodes.remove(id)) return c.json({ error: 'Execution node is unknown' }, 404)
        return c.body(null, 204)
      }
      if (!nodes.revoke(id))
        return c.json({ error: 'Execution node is unknown or already revoked' }, 404)
      return c.body(null, 204)
    })
}
