import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_WORKFLOW_COORDINATE,
  MAX_WORKFLOW_CUSTOM_STEPS,
  TaskWorkflow,
  workflowBlock,
} from '@amagi/core/workflow'
import type { Hono } from 'hono'
import {
  createWorkflowAutomation,
  runWorkflowCommand,
  type WorkflowIssue,
  type WorkflowRepository,
} from './workflow-automation.ts'
import type { SavedWorkflow } from './workflow-library.ts'
import { createWorkflowRoutes } from './workflow-routes.ts'

const endpoint = '/api/workflows'
const workflow = {
  plan: 'Plan the change',
  planReview: 'Review the plan',
  implement: 'Implement the plan',
  review: 'Review the change',
  maxReviewRounds: 2,
  demo: 'Demo the change',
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

test('persists an unconnected Start without creating a runnable pipeline', async () => {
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
  const run = await reopened.request(`${endpoint}/${saved.id}/run`, { method: 'POST' })
  expect(run.status).toBe(409)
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
    clean: 'demo',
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
    { ...graph, routes: { ...graph.routes, canRetry: 'demo' } },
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

test('runs the saved Terminal graph in wire order and ignores the request body', async () => {
  const app = createWorkflowRoutes(path)
  const parsed = TaskWorkflow.parse(workflow)
  const terminal = { ...step, kind: 'terminal', command: "echo 'hello world'" }
  const success = {
    ...terminal,
    id: crypto.randomUUID(),
    next: undefined,
    command: "echo 'success'",
  }
  const failure = {
    ...success,
    id: crypto.randomUUID(),
    command: "echo 'failed' >&2; exit 7",
  }
  const graph = {
    ...parsed.graph,
    customOnly: true,
    routes: { start: terminal.id },
    steps: [{ ...terminal, next: success.id, failed: failure.id }, success, failure],
  }
  const hello = { name: 'Hello World', workflow: { ...parsed, graph } }
  const created = await app.request(endpoint, json('POST', hello))
  expect(created.status).toBe(201)
  const saved = await created.json()

  const reopened = createWorkflowRoutes(path)
  const url = `${endpoint}/${saved.id}`
  const run = await reopened.request(`${url}/run`, json('POST', { command: 'exit 9' }))
  expect(run.status).toBe(200)
  expect(await run.json()).toEqual({ exitCode: 0, stdout: 'hello world\nsuccess\n', stderr: '' })

  graph.steps[0] = { ...terminal, next: success.id, failed: failure.id, command: 'exit 8' }
  expect((await reopened.request(url, json('PUT', hello))).status).toBe(200)
  const failed = await reopened.request(`${url}/run`, { method: 'POST' })
  expect(await failed.json()).toEqual({ exitCode: 7, stdout: '', stderr: 'failed\n' })
})

test.each(['workflow', 'atom'] as const)('saved %s follows parent outcomes', async (kind) => {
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
  for (const [PASS, result] of [
    ['yes', 'completed'],
    ['no', 'recovered'],
  ]) {
    const response = await reopened.request(
      `${endpoint}/${saved?.id}/run`,
      json('POST', { inputs: { PASS } }),
    )
    expect(await response.json()).toEqual({
      exitCode: 0,
      stdout: `inside\n${result}\n`,
      stderr: '',
    })
  }
})

test('rejects direct runs that need the task runner and caps direct run output', async () => {
  const app = createWorkflowRoutes(path)
  const parsed = TaskWorkflow.parse(workflow)
  const terminal = {
    ...step,
    kind: 'terminal',
    next: undefined,
    command: "printf '%*s' 65537 ''",
  }
  const graph = { ...parsed.graph, routes: { start: terminal.id }, steps: [terminal] }
  const command = { name: 'Too much output', workflow: { ...parsed, graph } }
  const task = {
    name: 'Needs a task',
    workflow: { ...parsed, graph: { ...graph, steps: [{ ...terminal, next: 'plan' }] } },
  }
  const taskEntry = await (await app.request(endpoint, json('POST', task))).json()
  expect((await app.request(`${endpoint}/${taskEntry.id}/run`, { method: 'POST' })).status).toBe(
    409,
  )

  const saved = await (await app.request(endpoint, json('POST', command))).json()
  expect((await app.request(`${endpoint}/${saved.id}/run`, { method: 'POST' })).status).toBe(422)
})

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

test('passes declared terminal inputs literally and refuses missing inputs', async () => {
  const parsed = TaskWorkflow.parse(workflow)
  const terminal = { ...step, kind: 'terminal', next: undefined, command: `printf '%s\\n' "$XYZ"` }
  const app = createWorkflowRoutes(path)
  const saved = await (
    await app.request(
      endpoint,
      json('POST', {
        name: 'Print',
        workflow: {
          ...parsed,
          inputs: ['XYZ'],
          graph: { ...parsed.graph, routes: { start: terminal.id }, steps: [terminal] },
        },
      }),
    )
  ).json()
  const run = `${endpoint}/${saved.id}/run`
  expect((await app.request(run, json('POST', { inputs: {} }))).status).toBe(422)
  const value = ' a $(echo injected) '
  const result = await app.request(run, json('POST', { inputs: { XYZ: value } }))
  expect(await result.json()).toEqual({ exitCode: 0, stdout: `${value}\n`, stderr: '' })
})

test('a trigger leaves incomplete issues ready and runs them once their inputs are fixed', async () => {
  const label = 'print'
  const pending: WorkflowIssue = {
    id: 'pending',
    title: 'Needs an input',
    description: '',
    inputs: {},
    labels: [label],
  }
  const ready: WorkflowIssue = {
    ...pending,
    id: 'ready',
    inputs: { XYZ: 'already supplied' },
  }
  const issues = new Map([
    [pending.id, pending],
    [ready.id, ready],
  ])
  const claimed = new Set<string>()
  const worker = createWorkflowAutomation({
    path: join(root, 'triggers.json'),
    workflowPath: path,
    repositories: () => [
      {
        key: 'demo',
        name: 'Demo',
        ready: async () => [...issues.values()].filter(({ id }) => !claimed.has(id)),
        async claim(id) {
          const issue = issues.get(id)
          if (issue === undefined || claimed.has(id)) return null
          claimed.add(id)
          return issue
        },
        async release(id) {
          claimed.delete(id)
        },
        runCommand: runWorkflowCommand,
        async openMergeRequest() {
          throw new Error('Unexpected merge request')
        },
        async closeIssue() {
          throw new Error('Unexpected issue close')
        },
      },
    ],
  })
  const app = createWorkflowRoutes(path, worker)
  const parsed = TaskWorkflow.parse(workflow)
  const terminal = { ...step, kind: 'terminal', next: undefined, command: `printf '%s' "$XYZ"` }
  const created = await app.request(
    endpoint,
    json('POST', {
      name: 'Print',
      workflow: {
        ...parsed,
        inputs: ['XYZ'],
        graph: { ...parsed.graph, routes: { start: terminal.id }, steps: [terminal] },
      },
    }),
  )
  expect(created.status).toBe(201)
  const { id } = await created.json()
  const triggers = `${endpoint}/triggers`
  expect(
    (await app.request(`${triggers}/demo`, json('PUT', { workflowId: id, label }))).status,
  ).toBe(204)

  await worker.tick()
  expect([...claimed]).toEqual([])
  expect(await (await app.request(triggers)).json()).toMatchObject({
    triggers: [{ error: 'Issue pending is waiting: Missing input XYZ' }],
    runs: [{ issueId: ready.id, status: 'succeeded', stdout: 'already supplied' }],
  })

  pending.inputs.XYZ = 'invalid\0value'
  await worker.tick()
  expect([...claimed]).toEqual([])
  expect(await (await app.request(triggers)).json()).toMatchObject({
    triggers: [{ error: 'Issue pending is waiting: Invalid input XYZ' }],
  })

  pending.inputs.XYZ = 'now supplied'
  await worker.tick()
  await worker.tick()
  expect([...claimed]).toEqual([])
  const state = await (await app.request(triggers)).json()
  expect(state.triggers[0].error).toBeUndefined()
  expect(state.runs).toMatchObject([
    { issueId: pending.id, status: 'succeeded', stdout: 'now supplied' },
    { issueId: ready.id, status: 'succeeded' },
  ])
})

test('disabling a trigger during a claim releases it without starting the workflow', async () => {
  const issue = { id: 'demo-1', title: 'Run checks', description: '', inputs: {}, labels: ['run'] }
  const claiming = Promise.withResolvers<void>()
  const claimed = Promise.withResolvers<WorkflowIssue>()
  let released = false
  const worker = createWorkflowAutomation({
    path: join(root, 'triggers.json'),
    workflowPath: path,
    repositories: () => [
      {
        key: 'demo',
        name: 'Demo',
        ready: async () => [issue],
        async claim() {
          claiming.resolve()
          return claimed.promise
        },
        async release(id) {
          released = id === issue.id
        },
        runCommand: runWorkflowCommand,
        async openMergeRequest() {
          throw new Error('Unexpected merge request')
        },
        async closeIssue() {
          throw new Error('Unexpected issue close')
        },
      },
    ],
  })
  const parsed = TaskWorkflow.parse(workflow)
  const terminal = { ...step, kind: 'terminal', next: undefined, command: 'echo ran' }
  const app = createWorkflowRoutes(path, worker)
  const created = await app.request(
    endpoint,
    json('POST', {
      name: 'Check',
      workflow: {
        ...parsed,
        graph: { ...parsed.graph, routes: { start: terminal.id }, steps: [terminal] },
      },
    }),
  )
  expect(created.status).toBe(201)
  const { id } = await created.json()
  worker.enable('demo', { workflowId: id, label: 'run' })
  const ticking = worker.tick()
  await claiming.promise
  worker.disable('demo')
  claimed.resolve(issue)
  await ticking

  expect(released).toBe(true)
  expect(worker.state().runs).toEqual([])
})

test('a trigger claims each ready issue once and closes it only after opening an MR', async () => {
  const issues: WorkflowIssue[] = [
    { id: 'existing', title: 'Unlabeled backlog issue', description: '', inputs: {}, labels: [] },
    {
      id: 'other-label',
      title: 'Similar label',
      description: '',
      inputs: {},
      labels: ['release:preview'],
    },
  ]
  const actions: string[] = []
  const repo: WorkflowRepository = {
    key: 'demo',
    name: 'Mock repo',
    ready: async () => issues,
    async claim(id) {
      actions.push(`claim ${id}`)
      return issues.find((issue) => issue.id === id) ?? null
    },
    async release(id) {
      actions.push(`release ${id}`)
    },
    runCommand: runWorkflowCommand,
    async openMergeRequest(issue, branch) {
      actions.push(`open ${issue.id}`)
      if (branch === 'main') throw new Error('No changes')
      const number = branch === 'demo/change' ? 1 : 2
      return { number, url: `http://localhost/mr/${number}` }
    },
    async closeIssue(issue, url) {
      actions.push(`close ${issue.id} ${url}`)
      if (url?.endsWith('/2')) throw new Error('Tracker unavailable')
    },
    enqueue({ title, inputs, label }) {
      const id = `demo-${issues.length + 1}`
      issues.push({ id, title, description: '', inputs, labels: label ? [label] : [] })
      return id
    },
  }
  const options = {
    path: join(root, 'triggers.json'),
    workflowPath: path,
    lab: true,
    repositories: () => [repo],
  }
  const worker = createWorkflowAutomation(options)
  const app = createWorkflowRoutes(path, worker)
  const parsed = TaskWorkflow.parse(workflow)
  const close = { ...step, id: crypto.randomUUID(), kind: 'closeIssue', next: undefined }
  const open = { ...step, kind: 'openMergeRequest', next: close.id, failed: close.id }
  const saved = await (
    await app.request(
      endpoint,
      json('POST', {
        name: 'Publish an MR',
        workflow: {
          ...parsed,
          inputs: ['BRANCH'],
          graph: { ...parsed.graph, routes: { start: open.id }, steps: [open, close] },
        },
      }),
    )
  ).json()
  const trigger = `${endpoint}/triggers/demo`
  const label = 'release'
  writeFileSync(
    options.path,
    JSON.stringify({ triggers: [{ repo: repo.key, workflowId: saved.id }], runs: [] }),
  )
  await worker.tick()
  expect(actions).toEqual([])
  expect((await app.request(trigger, json('PUT', { workflowId: saved.id, label }))).status).toBe(
    204,
  )
  for (const BRANCH of ['demo/change', 'main', 'demo/unclosed']) {
    expect(
      (
        await app.request(
          `${trigger}/test`,
          json('POST', { title: 'Release', label, inputs: { BRANCH } }),
        )
      ).status,
    ).toBe(201)
  }
  await worker.tick()
  await worker.tick()
  await worker.tick()
  const reopened = createWorkflowAutomation(options)
  await reopened.tick()
  expect(actions).toEqual([
    'claim demo-3',
    'open demo-3',
    'close demo-3 http://localhost/mr/1',
    'claim demo-4',
    'open demo-4',
    'release demo-4',
    'claim demo-5',
    'open demo-5',
    'close demo-5 http://localhost/mr/2',
  ])
  expect(reopened.state().runs).toMatchObject([
    { issueId: 'demo-5', status: 'failed', mergeRequestUrl: 'http://localhost/mr/2' },
    { issueId: 'demo-4', status: 'failed' },
    {
      issueId: 'demo-3',
      status: 'succeeded',
      mergeRequestUrl: 'http://localhost/mr/1',
      issueClosed: true,
    },
  ])
  expect(reopened.state().runs[1]?.stderr).toContain('No changes')
  expect(reopened.holdsClaim(repo.key, 'demo-4')).toBe(false)
  expect(reopened.holdsClaim(repo.key, 'demo-5')).toBe(true)
})
