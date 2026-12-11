import { expect, test } from 'bun:test'
import { incompleteWorkflow, TaskWorkflow } from './workflow.ts'
import { WORKFLOW_ROLE_NODES, type WorkflowCustomStep } from './workflow-schema.ts'

// The check reads only kinds, roles and titles, so fixtures skip layout fields.
const graph = (fields: object) => fields as TaskWorkflow['graph']

const step = (id: string, kind: WorkflowCustomStep['kind'], role?: string): WorkflowCustomStep =>
  ({
    id,
    title: `Step ${id}`,
    kind,
    prompt: '',
    ...(role !== undefined && { role }),
  }) as WorkflowCustomStep
const custom = (...steps: WorkflowCustomStep[]) => ({
  graph: graph({ customOnly: true, routes: { start: steps[0]?.id }, steps }),
})
const roles = Object.fromEntries(WORKFLOW_ROLE_NODES.map((node) => [node, 'Implementer']))

test('a workflow without agent steps is never incomplete', () => {
  expect(incompleteWorkflow(custom(step('a', 'terminal')))).toBeNull()
})

test('names the missing group and the agent steps without a role, nested ones included', () => {
  const block = {
    ...step('b', 'workflow'),
    block: { name: 'Nested', start: 'inner', steps: [step('inner', 'agent')] },
  } as WorkflowCustomStep
  expect(
    incompleteWorkflow(custom(step('a', 'agent'), block, step('c', 'agent', 'Reviewer'))),
  ).toEqual({
    profileGroup: true,
    steps: ['a', 'b'],
    reason: 'Incomplete workflow: select a profile group and select a role for Step a, Step b',
  })
  expect(
    incompleteWorkflow({ ...custom(step('c', 'agent', 'Reviewer')), profileGroup: 'g' }),
  ).toBeNull()
})

test('requires a role for every built-in agent phase', () => {
  const builtIns = graph({ routes: {} })
  expect(incompleteWorkflow({ graph: builtIns, profileGroup: 'g', roles })).toBeNull()
  const { review: _, ...partial } = roles
  expect(incompleteWorkflow({ graph: builtIns, profileGroup: 'g', roles: partial })).toMatchObject({
    profileGroup: false,
    steps: ['review'],
    reason: 'Incomplete workflow: select a role for Review code',
  })
})

test('loads a workflow saved with demo recording by dropping it', () => {
  const base = TaskWorkflow.parse({
    plan: 'Plan',
    planReview: 'Review the plan',
    implement: 'Implement',
    review: 'Review',
    maxReviewRounds: 1,
    pullRequest: 'Open a pull request',
    roles: Object.fromEntries(WORKFLOW_ROLE_NODES.map((node) => [node, 'Implementer'])),
  })
  const parsed = TaskWorkflow.parse({
    ...base,
    demo: 'Record the change',
    roles: { ...base.roles, demo: 'Implementer' },
    graph: {
      ...base.graph,
      positions: { ...base.graph.positions, demo: { x: 1, y: 2 } },
      titles: { ...base.graph.titles, demo: 'Record demo' },
      widths: { ...base.graph.widths, demo: 144 },
      routes: { ...base.graph.routes, clean: 'demo', demoDone: 'pullRequest' },
    },
  })
  expect(parsed).not.toHaveProperty('demo')
  expect(parsed.roles).not.toHaveProperty('demo')
  expect(parsed.graph.routes.clean).toBe('pullRequest')
  expect(parsed.graph.routes).not.toHaveProperty('demoDone')
  expect(parsed.graph.positions).not.toHaveProperty('demo')
  expect(parsed.graph.titles).not.toHaveProperty('demo')
  expect(parsed.graph.widths).not.toHaveProperty('demo')

  const recordStep = {
    id: crypto.randomUUID(),
    kind: 'recordDemo',
    title: 'Record demo',
    prompt: 'Show it',
    position: { x: 0, y: 0 },
  }
  const standalone = TaskWorkflow.parse({
    ...base,
    graph: {
      ...base.graph,
      routes: { start: recordStep.id },
      steps: [recordStep],
    },
  })
  expect(standalone.graph.steps).toEqual([])
  expect(standalone.graph.routes.start).toBeUndefined()
})
