import type { ProfileConfig } from '../packages/core/src/config.ts'
import { randomNodeId } from '../packages/core/src/node-protocol.ts'
import { TaskWorkflow } from '../packages/core/src/workflow.ts'
import {
  append,
  assignment,
  enrolled,
  events,
  index,
  intervene,
  nodeRun,
  nodeRuns,
  nodeTitle,
  nodeWorkflowId,
  planId,
  ready,
  replay,
  repo,
  runnerStatus,
  seedRun,
  stream,
  worker,
} from './dashboard-fixture-state.ts'

let profiles: ProfileConfig[] = []

const dist = new URL('../packages/dashboard/dist/', import.meta.url)

Bun.serve({
  hostname: '127.0.0.1',
  port: 4174,
  idleTimeout: 0,
  routes: {
    '/tasks/:id': {
      GET: ({ params }) => {
        if (params.id.startsWith('node-')) {
          if (!nodeRuns.has(params.id) && !ready.some(({ id }) => id === params.id)) {
            ready.push({
              id: params.id,
              title: 'Update the node fixture',
              description: 'Node implementation',
              status: 'open',
              type: 'task',
              priority: null,
              url: null,
            })
          }
        } else seedRun(params.id)
        return new Response(index)
      },
    },
    '/workflows': { GET: () => new Response(index) },
    '/settings': { GET: () => new Response(index) },
    '/worker-nodes': { GET: () => new Response(index) },
    '/worker-profiles': { GET: () => new Response(index) },
    '/api/auth-status': { GET: () => Response.json({ authenticated: true }) },
    '/api/repos': {
      GET: (request) =>
        Response.json(request.headers.get('cookie')?.includes('fixture-no-repos=1') ? [] : [repo]),
    },
    '/api/repos/readiness': {
      GET: () => Response.json({ sandbox: { path: repo.path, ready: [] } }),
    },
    '/api/seats': { GET: () => Response.json({ seats: [] }) },
    '/api/diagnostics/interactions': { POST: () => new Response(null, { status: 204 }) },
    '/api/profiles': {
      GET: () =>
        Response.json({
          profiles,
          models: { codex: ['gpt-5-codex'] },
          efforts: { codex: ['high'] },
        }),
      PUT: async (request) => {
        const body = (await request.json()) as { profiles: ProfileConfig[] }
        profiles = body.profiles
        return Response.json({ ok: true })
      },
    },
    '/api/repos/sandbox/ready-queue': { GET: () => Response.json(ready) },
    '/api/workflows': {
      GET: () =>
        Response.json([
          {
            id: nodeWorkflowId,
            name: nodeTitle,
            category: 'task',
            workflow: TaskWorkflow.parse({
              pullRequest: 'Open a merge request',
              maxReviewRounds: 1,
              plan: 'Plan',
              planReview: 'Review the plan',
              implement: 'Implement',
              review: 'Review',
            }),
          },
        ]),
    },
    '/api/fleet/nodes': {
      GET: (request) =>
        Response.json({
          repos: [repo],
          workers: [
            worker,
            ...(request.headers.get('cookie')?.includes('fixture-node-profiles=1')
              ? profiles.map((profile) => ({
                  id: profile.profile_name,
                  name: profile.profile_name,
                  kind: profile.harness,
                  model: profile.model,
                  effort: profile.effort,
                  seat: '',
                  repos: [repo.key],
                }))
              : []),
          ],
          nodes: [...enrolled.values()].map(({ revoked, token, ...node }) => ({
            ...node,
            token: revoked ? null : token,
            status: revoked ? 'Revoked' : node.lastHeartbeat === null ? 'Offline' : 'Ready',
            slots: node.lastHeartbeat === null ? 0 : 1,
            health:
              node.lastHeartbeat === null
                ? null
                : {
                    hostname: 'edge-host',
                    addresses: ['192.0.2.12', '2001:db8::12'],
                    reportedAt: node.lastHeartbeat,
                    cpu: { cores: 8, usedCores: 1.5 },
                    memory: { totalBytes: 16 * 1024 ** 3, usedBytes: 6 * 1024 ** 3 },
                    storage: {
                      totalBytes: 100 * 1024 ** 3,
                      usedBytes: 28 * 1024 ** 3,
                      availableBytes: 72 * 1024 ** 3,
                    },
                    cgroupCpu: { cores: 1, usedCores: 0.25 },
                    cgroupMemory: { totalBytes: 4 * 1024 ** 3, usedBytes: 1 * 1024 ** 3 },
                  },
            workers:
              node.lastHeartbeat === null
                ? []
                : [{ id: worker.id, kind: worker.kind, ready: true }],
            assignments: [],
          })),
        }),
      POST: async (request) => {
        const body = (await request.json().catch(() => ({}))) as {
          id?: string
          repos?: string[]
          workers?: string[]
        }
        const id = body.id ?? randomNodeId(new Set(enrolled.keys()))
        enrolled.set(id, {
          id,
          token: 'fixture-node-token',
          lastHeartbeat: null,
          revoked: false,
          allowedRepos: body.repos ?? [],
          allowedWorkers: body.workers ?? [],
        })
        return Response.json({ id, token: 'fixture-node-token' }, { status: 201 })
      },
    },
    '/api/fleet/nodes/:id/permissions': {
      PUT: async (request) => {
        const node = enrolled.get(request.params.id)
        if (!node || node.revoked) return new Response(null, { status: 404 })
        const { repos, workers } = (await request.json()) as { repos: string[]; workers: string[] }
        node.allowedRepos = repos
        node.allowedWorkers = workers
        return new Response(null, { status: 204 })
      },
    },
    '/api/fleet/nodes/:id': {
      DELETE: ({ params }) => {
        const node = enrolled.get(params.id)
        if (!node || node.revoked) return new Response(null, { status: 404 })
        node.revoked = true
        node.token = null
        return new Response(null, { status: 204 })
      },
    },
    '/fixture/node-online/:id': {
      POST: ({ params }) => {
        const node = enrolled.get(params.id)
        if (!node) return new Response(null, { status: 404 })
        node.lastHeartbeat = Date.now()
        return new Response(null, { status: 204 })
      },
    },
    '/api/repos/sandbox/node-workers': {
      GET: () =>
        Response.json({
          choices: [
            { ...assignment, name: worker.name, seat: worker.seat, reason: null },
            {
              ...assignment,
              nodeId: 'offline',
              name: worker.name,
              seat: worker.seat,
              reason: 'Execution node is offline',
            },
            {
              ...assignment,
              nodeId: 'revoked',
              name: worker.name,
              seat: worker.seat,
              reason: 'Execution node has been revoked',
            },
            {
              ...assignment,
              nodeId: 'sign-in',
              name: worker.name,
              seat: worker.seat,
              reason: 'Native sign-in required',
            },
            {
              ...assignment,
              nodeId: 'wrong-profile',
              name: worker.name,
              seat: worker.seat,
              reason: 'The node profile does not match the Worker harness',
            },
          ],
        }),
    },
    '/api/repos/sandbox/runs': {
      POST: async (request) => {
        const launch = (await request.json()) as {
          taskId: string
          workflowId: string
          assignment?: typeof assignment
        }
        if (
          !ready.some(({ id }) => id === launch.taskId) ||
          launch.workflowId !== nodeWorkflowId ||
          launch.assignment?.nodeId !== assignment.nodeId ||
          launch.assignment.workerId !== assignment.workerId
        )
          return Response.json({ error: 'Incorrect node assignment' }, { status: 409 })
        nodeRun(launch.taskId)
        return Response.json({ taskId: launch.taskId }, { status: 201 })
      },
    },
    '/api/repos/sandbox/tasks/:id/questions/:question/answer': {
      POST: async (request) => {
        const { id, question } = request.params
        const { answer } = (await request.json()) as { answer: string }
        const runSeq = nodeRuns.get(id)
        if (question !== planId || answer !== 'Approve' || runSeq === undefined)
          return Response.json({ error: 'Incorrect approval' }, { status: 409 })
        append(id, { type: 'question.answered', questionId: question, answer, via: 'web' })
        append(id, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })
        append(id, {
          type: 'workflow.step.started',
          runSeq,
          nodeId: 'implement',
          title: 'Implement on node',
          kind: 'agent',
        })
        append(id, {
          type: 'agent.stream',
          role: 'implement',
          event: { kind: 'text', text: 'Node implementation progress.' },
        })
        return Response.json({ ok: true })
      },
    },
    '/fixture/node-loss/:id': {
      POST: ({ params: { id } }) => {
        const runSeq = nodeRuns.get(id)
        if (runSeq === undefined) return new Response(null, { status: 404 })
        append(id, { type: 'workflow.finished', runSeq, status: 'interrupted' })
        append(id, {
          type: 'task.state',
          from: 'implementing',
          to: 'needs_human',
          reason: 'Execution node lease lost',
        })
        return new Response(null, { status: 204 })
      },
    },
    '/api/repos/sandbox/runner': { GET: () => Response.json(runnerStatus()) },
    '/api/repos/sandbox/runner/options': {
      GET: () =>
        Response.json({
          harnesses: [],
          models: {},
          efforts: {},
          default: null,
          workflowDefault: { harness: 'codex' },
        }),
    },
    '/api/repos/sandbox/issues/:id': {
      GET: () => Response.json({ error: 'No tracker in the fixture.' }, { status: 501 }),
    },
    '/api/repos/sandbox/events': {
      GET: (request) => {
        const query = new URL(request.url).searchParams
        const sinceSeq = Number(query.get('sinceSeq'))
        const compact = query.get('compact') === '1'
        const limit = Number(query.get('limit') ?? 500)
        const page = replay(query.get('taskId'), sinceSeq, compact).slice(0, limit)
        const next = page.length < limit ? events.length : (page.at(-1)?.seq ?? sinceSeq)
        return Response.json(page, { headers: { 'x-amagi-next-seq': String(next) } })
      },
    },
    '/api/repos/sandbox/stream': { GET: stream },
    '/api/repos/sandbox/runs/:id/intervention': {
      POST: (request) => intervene(request.params.id, request),
    },
  },
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && /^\/assets\/[\w.-]+$/.test(pathname)) {
      const file = Bun.file(new URL(pathname.slice(1), dist))
      if (await file.exists()) return new Response(file)
    }
    return Response.json({ error: 'Route not found in the fixture.' }, { status: 404 })
  },
})
