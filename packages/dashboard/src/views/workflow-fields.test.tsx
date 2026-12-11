import { expect, test } from 'bun:test'
import { TaskWorkflow } from '@amagi/core/workflow'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { copyWorkflowSteps } from './workflow-copy.ts'
import { readWorkflow, WorkflowGraphEditor, workflowCounts } from './workflow-fields.tsx'
import { newTaskWorkflow } from './workflow-templates.ts'

test('a saved custom graph shows only Start and authored steps, flagged until complete', () => {
  const result = readWorkflow({
    ...newTaskWorkflow,
    graph: {
      positions: newTaskWorkflow.graph.positions,
      customOnly: true,
      routes: {},
      steps: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          title: 'Verify greeting',
          kind: 'agent',
          prompt: 'Check the greeting format.',
          position: { x: 0, y: 0 },
        },
      ],
    },
  })
  if (!result.workflow) throw new Error(result.error)
  const workflow = TaskWorkflow.parse(JSON.parse(JSON.stringify(result.workflow)))
  const saved = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow, onChange: () => {} }),
  )
  expect(saved).toContain('aria-label="Start (Needs a profile group)"')
  expect(saved).toContain('aria-label="Verify greeting (Needs a role)"')
  expect(saved).toContain('Workflow inspector')
  expect(saved.match(/<h3[^>]*>Start<\/h3>/g)).toHaveLength(1)
  expect(saved).toContain('Add steps to build your workflow.')
  expect(saved).toContain(':not(:first-child)')
  expect(saved).not.toContain('Draft plan')
})

test('a start-only workflow shows its output port without a connection label', () => {
  const workflow = TaskWorkflow.parse({
    ...newTaskWorkflow,
    graph: { ...newTaskWorkflow.graph, routes: {}, customOnly: true },
  })
  const saved = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow, onChange: () => {} }),
  )

  expect(saved).toMatch(/aria-label="Start"[^>]*h-\[60px\]/)
  expect(saved).toContain('top-[30px]')
  expect(saved).not.toContain('h-5 items-center rounded border bg-sunken')
  expect(saved).toContain('Workflow inspector')
  expect(saved).toContain('Add steps to build your workflow.')
  expect(saved).toContain(':not(:first-child)')
})

test('a saved task runner workflow still shows its pipeline', () => {
  const saved = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow: newTaskWorkflow, onChange: () => {} }),
  )
  expect(saved).toContain('aria-label="Worktree safety"')
})

test('counts disconnected nodes but takes max steps only along paths from Start', () => {
  const terminal = '00000000-0000-4000-8000-000000000001'
  const human = '00000000-0000-4000-8000-000000000002'
  const agent = '00000000-0000-4000-8000-000000000003'
  const disconnected = '00000000-0000-4000-8000-000000000004'
  const base = { prompt: '', position: { x: 0, y: 0 } }
  const graph = {
    positions: newTaskWorkflow.graph.positions,
    customOnly: true,
    routes: { start: terminal },
    steps: [
      {
        ...base,
        id: terminal,
        title: 'Run',
        kind: 'terminal',
        command: 'true',
        next: agent,
        failed: human,
      },
      { ...base, id: human, title: 'Retry?', kind: 'human', next: agent },
      { ...base, id: agent, title: 'Summarize', kind: 'agent' },
      { ...base, id: disconnected, title: 'Unwired', kind: 'agent' },
    ],
  }
  const workflow = TaskWorkflow.parse({ ...newTaskWorkflow, graph })
  expect(workflowCounts(workflow)).toEqual({
    nodes: 4,
    terminal: 1,
    agent: 2,
    human: 1,
    workflow: 0,
    atom: 0,
    maxSteps: 3,
  })
  expect(
    workflowCounts({ ...workflow, graph: { ...workflow.graph, routes: {}, steps: [] } }),
  ).toEqual({ nodes: 0, terminal: 0, agent: 0, human: 0, workflow: 0, atom: 0, maxSteps: 0 })
})

test('counts runner nodes and stops a review retry path before revisiting a step', () => {
  expect(workflowCounts(newTaskWorkflow)).toEqual({
    nodes: 12,
    terminal: 5,
    agent: 6,
    human: 1,
    workflow: 0,
    atom: 0,
    maxSteps: 8,
  })
})

test('a disconnected required route cannot silently run its default destination', () => {
  const draft = { ...newTaskWorkflow, disconnectedRoutes: ['start'] as const }

  expect(readWorkflow(draft).error).toContain('Start: Reconnect the required outcome')
})

test('workflow steps preserve their selected kind and require terminal commands', () => {
  const step = {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Run checks',
    prompt: 'Check the work.',
    position: { x: 0, y: 0 },
  }
  const agent = TaskWorkflow.parse({
    ...newTaskWorkflow,
    graph: { ...newTaskWorkflow.graph, steps: [step] },
  })
  expect(agent.graph.steps?.[0]?.kind).toBe('agent')

  const described = TaskWorkflow.parse({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      steps: [{ ...step, kind: 'terminal', description: 'Check the output', command: 'printf ok' }],
    },
  })
  expect(described.graph.steps?.[0]?.description).toBe('Check the output')

  const terminal = readWorkflow({
    ...newTaskWorkflow,
    graph: { ...newTaskWorkflow.graph, steps: [{ ...step, kind: 'terminal' }] },
  })
  expect(terminal.error).toContain('Shell command')
})

test('a blank field from a previous step type does not block saving', () => {
  const step = {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Verify greeting',
    position: { x: 0, y: 0 },
  }
  const result = readWorkflow({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      steps: [
        { ...step, kind: 'terminal', command: 'printf ok', prompt: '' },
        {
          ...step,
          id: '00000000-0000-4000-8000-000000000002',
          kind: 'human',
          command: '',
          prompt: 'Check the greeting format.',
        },
        { ...step, id: '00000000-0000-4000-8000-000000000003', kind: 'agent', prompt: '' },
      ],
    },
  })
  expect(result.workflow?.graph.steps).toEqual([
    expect.objectContaining({ kind: 'terminal', command: 'printf ok' }),
    expect.objectContaining({ kind: 'human', prompt: 'Check the greeting format.' }),
    expect.objectContaining({ kind: 'agent', prompt: '' }),
  ])
  expect(result.workflow?.graph.steps?.[1]?.command).toBeUndefined()
})

test('named connections survive saving and appear on the step', () => {
  const result = readWorkflow({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      steps: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          kind: 'agent',
          title: 'Verify greeting',
          prompt: 'Check the greeting format.',
          position: { x: 0, y: 0 },
          next: 'plan',
          connectionNames: {
            next: 'Greeting verified',
            failed: 'Needs attention',
            '00000000-0000-4000-8000-000000000002': 'Ready for review',
          },
        },
      ],
    },
  })
  expect(result.error).toBeUndefined()
  if (!result.workflow) throw new Error(result.error)
  expect(result.workflow.graph.steps?.[0]?.next).toBe('plan')
  const html = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow: result.workflow, onChange: () => {} }),
  )
  expect(html).toContain('aria-label="Greeting verified"')
  expect(html).toContain('aria-label="Needs attention"')
  expect(html).toContain('>Ready for review</span>')
})

test('a renamed Discussion remains an Agent with a visible mode after reload', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const next = '00000000-0000-4000-8000-000000000002'
  const step = {
    id,
    kind: 'agent',
    title: 'Review the options',
    prompt: 'Discuss the design.',
    role: 'Implementer',
    discussion: 'workspace-write',
    next,
    failed: next,
    position: { x: 250, y: 0 },
  } as const
  const successor = {
    id: next,
    kind: 'agent',
    title: 'Use the summary',
    prompt: 'Use the agreed decisions.',
    role: 'Implementer',
    position: { x: 500, y: 0 },
  } as const
  const result = readWorkflow({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      customOnly: true,
      routes: { start: id },
      steps: [step, successor],
    },
  })
  if (!result.workflow) throw new Error(result.error)
  const workflow = TaskWorkflow.parse(JSON.parse(JSON.stringify(result.workflow)))
  expect(workflow.graph.steps?.[0]).toMatchObject({
    kind: 'agent',
    discussion: 'workspace-write',
    next,
  })
  const html = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow, onChange: () => {} }),
  )
  expect(html).toContain('aria-label="Review the options (Discussion)"')
  expect(html).toContain('>Discussion</span>')
  expect(html).toContain('>Agent</span>')

  const incompatible = readWorkflow({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      steps: [
        { ...step, kind: 'human' },
        { ...successor, discussion: 'workspace-write' },
      ],
    },
  })
  if (!incompatible.workflow) throw new Error(incompatible.error)
  expect(incompatible.workflow.graph.steps?.[0]).not.toHaveProperty('discussion')
  expect(incompatible.workflow.graph.steps?.[1]?.discussion).toBe('read-only')
})

test('issue workflows keep Start inputs and hide runner-only nodes', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const result = readWorkflow({
    ...newTaskWorkflow,
    inputs: [' BRANCH  ', '', 'XYZ'],
    graph: {
      ...newTaskWorkflow.graph,
      routes: { start: id },
      steps: [
        {
          id,
          kind: 'openMergeRequest',
          title: 'Propose changes',
          prompt: '',
          position: { x: 200, y: 58 },
        },
      ],
    },
  })
  expect(result.error).toBeUndefined()
  if (!result.workflow) throw new Error(result.error)
  expect(result.workflow.inputs).toEqual(['BRANCH', 'XYZ'])
  const html = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow: result.workflow, onChange: () => {} }),
  )
  expect(html).toContain('Add steps to build your workflow.')
  expect(html).toContain(':not(:first-child)')
  expect(html).toContain('aria-label="Propose changes"')
  expect(html).not.toContain('aria-label="Draft plan"')
})

test('a copied workflow keeps internal branches and resumes the destination on success', () => {
  const begin = 'd64632be-d40f-4f69-be91-7dbd6ada2946'
  const pass = '036dfac2-5d52-4ea6-825a-7b6fdb1dcbb3'
  const recover = 'ef9aad89-2e5e-46df-99ee-38d54fdcde58'
  const terminal = {
    kind: 'terminal',
    title: 'Run check',
    prompt: 'Run check',
    command: 'true',
    position: { x: 0, y: 0 },
  }
  const block = TaskWorkflow.parse({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      routes: { start: begin },
      steps: [
        { ...terminal, id: begin, next: pass, failed: recover },
        { ...terminal, id: pass },
        { ...terminal, id: recover },
      ],
    },
  })
  const continuation = 'checks'
  let counter = 0
  const copy = copyWorkflowSteps(block, continuation, () => `copied-${++counter}`)
  if (copy === undefined) throw new Error('Expected to copy the terminal workflow')
  const [first, success, fallback] = copy.steps
  expect(copy.entry).not.toBe(begin)
  expect(first).toMatchObject({ id: copy.entry, next: success?.id, failed: fallback?.id })
  expect(success).toMatchObject({ next: continuation, failed: undefined })
  expect(fallback).toMatchObject({ next: continuation, failed: undefined })
  expect(block.graph.steps?.[0]).toMatchObject({ id: begin, next: pass, failed: recover })
})

test('resized step and built-in node widths survive saving and shift outgoing wires', () => {
  const step = '00000000-0000-4000-8000-000000000001'
  const result = readWorkflow({
    ...newTaskWorkflow,
    graph: {
      ...newTaskWorkflow.graph,
      customOnly: true,
      positions: { ...newTaskWorkflow.graph.positions, start: { x: 24, y: 58 } },
      widths: { start: 200 },
      routes: { start: step },
      steps: [
        {
          id: step,
          kind: 'agent',
          title: 'Start Podman container',
          prompt: '',
          position: { x: 300, y: 58 },
          width: 260,
        },
      ],
    },
  })
  expect(result.error).toBeUndefined()
  if (!result.workflow) throw new Error(result.error)
  const workflow = TaskWorkflow.parse(JSON.parse(JSON.stringify(result.workflow)))
  expect(workflow.graph.widths).toEqual({ start: 200 })
  expect(workflow.graph.steps?.[0]?.width).toBe(260)

  const html = renderToStaticMarkup(
    createElement(WorkflowGraphEditor, { workflow, onChange: () => {} }),
  )
  expect(html).toContain('width:200px')
  expect(html).toContain('width:260px')
  expect(html).toContain('aria-label="Resize Start Podman container"')
  expect(html).toContain('aria-valuenow="260"')
  expect(html).toContain('d="M 224 89 C')
})
