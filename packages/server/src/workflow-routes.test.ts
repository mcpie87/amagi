import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskWorkflow, workflowBlock } from '@amagi/core/workflow'
import {
  MAX_WORKFLOW_COORDINATE,
  MAX_WORKFLOW_CUSTOM_STEPS,
  WORKFLOW_ROLE_NODES,
} from '@amagi/core/workflow-schema'
import type { Hono } from 'hono'
import { createWorkflowAutomation, type WorkflowIssue } from './workflow-automation.ts'
import type { SavedWorkflow } from './workflow-library.ts'
import { createWorkflowRoutes } from './workflow-routes.ts'

const endpoint = '/api/workflows'
const workflow = {
  plan: 'Plan the change',
  planReview: 'Review the plan',
  implement: 'Implement the plan',
  review: 'Review the change',
  maxReviewRounds: 2,
  pullRequest: 'Open a pull request',
}
const input = { name: 'Release', workflow }
const step = {
  id: '98bd9c84-f7b5-4326-987e-a615cb4b744c',
  next: 'checks',
  kind: 'agent' as const,
  title: 'Verify greeting',
  prompt: 'Check the greeting format.',
  position: { x: -340, y: -170 },
}
const json = (method: string, body: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})
const list = async (app: Hono): Promise<SavedWorkflow[]> => (await app.request(endpoint)).json()
let root: string
let path: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'amagi-workflows-'))
  path = join(root, 'workflows.json')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('creates, persists, edits, and deletes a workflow by its stable ID', async () => {
  const app = createWorkflowRoutes(path)
  expect(await list(app)).toEqual([])

  const created = await app.request(endpoint, json('POST', { ...input, name: '  Release  ' }))
  expect(created.status).toBe(201)
  const saved = await created.json()
  const converted = TaskWorkflow.parse(workflow)
  expect(saved).toEqual({
    id: expect.any(String),
    name: input.name,
    category: 'task',
    workflow: converted,
  })
  expect(saved.id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  expect(statSync(path).mode & 0o777).toBe(0o600)

  const reopened = createWorkflowRoutes(path)
  expect(await list(reopened)).toEqual([saved])
  const item = `${endpoint}/${saved.id}`
  const updated = {
    name: 'Ship',
    category: 'chore' as const,
    workflow: {
      ...converted,
      maxReviewRounds: 3,
      graph: {
        positions: { ...converted.graph.positions, start: { x: -288, y: -145 } },
        routes: {
          ...converted.graph.routes,
          clean: 'pullRequest',
          implemented: step.id,
          checksPassed: 'parkReview',
        },
        steps: [{ ...step, failed: 'parkChecks' }],
        titles: { checks: 'Run project checks' },
      },
    },
  }
  const edited = await reopened.request(item, json('PUT', updated))
  expect(edited.status).toBe(200)
  expect(await edited.json()).toEqual({ id: saved.id, ...updated })
  expect(await list(app)).toEqual([{ id: saved.id, ...updated }])

  const deleted = await app.request(item, { method: 'DELETE' })
  expect(deleted.status).toBe(204)
  expect(await deleted.text()).toBe('')
  expect(await list(reopened)).toEqual([])
  expect((await reopened.request(item, { method: 'DELETE' })).status).toBe(404)
  expect((await reopened.request(item, json('PUT', input))).status).toBe(404)
})

test('persists an unconnected Start', async () => {
  const app = createWorkflowRoutes(path)
  const base = TaskWorkflow.parse(workflow)
  const graph = { positions: base.graph.positions, customOnly: true as const, routes: {} }
  const created = await app.request(
    endpoint,
    json('POST', { name: 'Blank', workflow: { ...base, graph } }),
  )
  expect(created.status).toBe(201)
  const saved = await created.json()

  const reopened = createWorkflowRoutes(path)
  expect(await list(reopened)).toEqual([
    { id: saved.id, name: 'Blank', category: 'task', workflow: { ...base, graph } },
  ])
})

test('reads a legacy library without rewriting it and persists deletions', async () => {
  const id = crypto.randomUUID()
  const legacy = JSON.stringify([{ ...input, id }])
  writeFileSync(path, legacy)
  const app = createWorkflowRoutes(path)
  const first = await list(app)
  expect(first[0]?.category).toBe('task')
  expect(first[0]?.workflow.graph.routes).toEqual({
    approved: 'implement',
    clean: 'pullRequest',
    canRetry: 'fix',
  })
  expect(await list(app)).toEqual(first)
  expect(readFileSync(path, 'utf8')).toBe(legacy)

  expect((await app.request(`${endpoint}/${id}`, { method: 'DELETE' })).status).toBe(204)
  expect(await list(createWorkflowRoutes(path))).toEqual([])
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, workflows: [] })
})

test('upgrades saved slot order to explicit wires without rewriting the library', async () => {
  const parsed = TaskWorkflow.parse(workflow)
  const second = { ...step, id: crypto.randomUUID(), title: 'Summarize checks' }
  const legacy = JSON.stringify([
    {
      ...input,
      id: crypto.randomUUID(),
      workflow: {
        ...parsed,
        graph: {
          ...parsed.graph,
          steps: [
            { ...step, slot: 'beforeChecks', next: undefined },
            { ...second, slot: 'beforeChecks', next: undefined },
          ],
        },
      },
    },
  ])
  writeFileSync(path, legacy)
  const app = createWorkflowRoutes(path)
  const saved = await list(app)
  expect(saved[0]?.workflow.graph.routes.implemented).toBe(step.id)
  expect(saved[0]?.workflow.graph.steps).toEqual([
    { ...step, next: second.id },
    { ...second, next: 'checks' },
  ])
  expect(readFileSync(path, 'utf8')).toBe(legacy)
})

test('rejects graph edges that bypass runner gates and invalid node positions', async () => {
  const app = createWorkflowRoutes(path)
  const parsed = TaskWorkflow.parse(workflow)
  const { graph } = parsed
  for (const invalid of [
    { ...graph, routes: { ...graph.routes, approved: 'publish' } },
    { ...graph, routes: { ...graph.routes, clean: 'publish' } },
    { ...graph, routes: { ...graph.routes, canRetry: 'pullRequest' } },
    { ...graph, routes: { ...graph.routes, rejected: 'implement' } },
    { ...graph, routes: { ...graph.routes, checksPassed: 'publish' } },
    { ...graph, routes: { ...graph.routes, planReviewed: step.id }, steps: [step] },
    {
      ...graph,
      routes: { ...graph.routes, approved: step.id },
      steps: [{ ...step, next: 'publish' }],
    },
    {
      ...graph,
      routes: { ...graph.routes, implemented: step.id },
      steps: [{ ...step, next: undefined }],
    },
    { ...graph, steps: [{ ...step, failed: step.id }] },
    { ...graph, positions: { ...graph.positions, plan: undefined } },
    {
      ...graph,
      positions: { ...graph.positions, plan: { x: -MAX_WORKFLOW_COORDINATE - 1, y: 0 } },
    },
  ]) {
    const response = await app.request(
      endpoint,
      json('POST', { name: input.name, workflow: { ...parsed, graph: invalid } }),
    )
    expect(response.status).toBe(400)
  }
  expect(await list(app)).toEqual([])
})

test('rejects invalid custom steps and built-in title overrides', async () => {
  const app = createWorkflowRoutes(path)
  const parsed = TaskWorkflow.parse(workflow)
  const { graph } = parsed
  for (const invalid of [
    { steps: [{ ...step, id: 'checks' }] },
    { steps: [step, { ...step, id: step.id.toUpperCase() }] },
    { steps: [{ ...step, slot: 'afterPublish' }] },
    { steps: [{ ...step, position: { x: 2.5, y: 0 } }] },
    { steps: [{ ...step, title: ' ' }] },
    { steps: [{ ...step, prompt: ' ' }] },
    {
      steps: Array.from({ length: MAX_WORKFLOW_CUSTOM_STEPS + 1 }, () => ({
        ...step,
        id: crypto.randomUUID(),
      })),
    },
    { titles: { checks: ' ' } },
    { titles: { skipChecks: 'Skip checks' } },
  ]) {
    const response = await app.request(
      endpoint,
      json('POST', { name: input.name, workflow: { ...parsed, graph: { ...graph, ...invalid } } }),
    )
    expect(response.status).toBe(400)
  }
  expect(await list(app)).toEqual([])
})

test.each(['workflow', 'atom'] as const)(
  'saves a %s block with its parent outcome wiring',
  async (kind) => {
    const app = createWorkflowRoutes(path)
    const base = TaskWorkflow.parse(workflow)
    const command = {
      id: crypto.randomUUID(),
      kind: 'terminal' as const,
      title: 'Print start',
      prompt: '',
      command: "printf 'inside\\n'",
      position: { x: 0, y: 0 },
    }
    const next = { ...command, id: crypto.randomUUID(), command: 'test "$PASS" = yes' }
    const graph = { ...base.graph, customOnly: true as const }
    const block = workflowBlock('Checks', {
      ...base,
      inputs: ['PASS'],
      graph: {
        ...graph,
        routes: { start: command.id },
        steps:
          kind === 'atom'
            ? [{ ...command, command: `${command.command}; ${next.command}` }]
            : [{ ...command, next: next.id }, next],
      },
    })
    const wrapper = {
      ...step,
      kind,
      block,
      next: next.id,
      failed: command.id,
    }
    const created = await app.request(
      endpoint,
      json('POST', {
        name: 'Wrapped checks',
        workflow: {
          ...base,
          inputs: ['PASS'],
          graph: {
            ...graph,
            routes: { start: wrapper.id },
            steps: [
              wrapper,
              { ...next, command: "printf 'completed\\n'" },
              { ...command, command: "printf 'recovered\\n'" },
            ],
          },
        },
      }),
    )
    expect(created.status).toBe(201)
    const reopened = createWorkflowRoutes(path)
    const [saved] = await list(reopened)
    expect(saved?.workflow.graph.steps?.map(({ kind }) => kind)).toEqual([
      kind,
      'terminal',
      'terminal',
    ])
  },
)

test('rejects invalid names, workflows, and malformed JSON without creating anything', async () => {
  const app = createWorkflowRoutes(path)
  for (const body of [
    { ...input, name: '   ' },
    { ...input, name: 'a'.repeat(101) },
    { ...input, workflow: { ...workflow, plan: ' ' } },
    { ...input, workflow: { ...workflow, maxReviewRounds: 0 } },
    { ...input, command: 'exit 0' },
    { name: 'No workflow graph', command: 'exit 0' },
  ]) {
    const response = await app.request(endpoint, json('POST', body))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: expect.any(String) })
  }
  const malformed = await app.request(endpoint, { ...json('POST', input), body: '{' })
  expect(malformed.status).toBe(400)
  expect(await malformed.json()).toEqual({ error: expect.any(String) })
  expect(await list(app)).toEqual([])
})

test('reports invalid stored data without replacing the file', async () => {
  const app = createWorkflowRoutes(path)
  const corrupted = '[{"name":"saved but invalid"}]'
  writeFileSync(path, corrupted)
  const response = await app.request(endpoint, json('POST', input))
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({ error: expect.any(String) })
  expect(readFileSync(path, 'utf8')).toBe(corrupted)
})

test('a trigger starts each labelled ready issue once on the task queue', async () => {
  const issue = (id: string, labels: string[]): WorkflowIssue => ({
    id,
    title: id,
    description: '',
    inputs: {},
    labels,
  })
  const started: string[] = []
  const worker = createWorkflowAutomation({
    path: join(root, 'triggers.json'),
    workflowPath: path,
    repositories: () => [
      {
        key: 'demo',
        name: 'Demo',
        ready: async () => [
          issue('other', ['skip']),
          issue('first', ['run']),
          issue('second', ['run']),
        ],
        async startTask(id) {
          started.push(id)
          return { ok: true, taskId: id }
        },
      },
    ],
  })
  const app = createWorkflowRoutes(path, worker)
  const roles = Object.fromEntries(WORKFLOW_ROLE_NODES.map((node) => [node, 'Coder']))
  const created = await app.request(
    endpoint,
    json('POST', { name: 'Code', workflow: { ...workflow, profileGroup: 'group', roles } }),
  )
  expect(created.status).toBe(201)
  const { id } = await created.json()
  worker.enable('demo', { workflowId: id, label: 'run' })

  await worker.tick()
  await worker.tick()
  await worker.tick()
  expect(started).toEqual(['first', 'second'])
  expect(worker.state().runs).toMatchObject([
    { issueId: 'second', status: 'started' },
    { issueId: 'first', status: 'started' },
  ])
})
