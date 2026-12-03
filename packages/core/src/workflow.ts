import * as z from 'zod'

export const MAX_WORKFLOW_REVIEW_ROUNDS = 20
export const WORKFLOW_PLAN_QUESTION_PREFIX = 'workflow-plan-'
export const WORKFLOW_HUMAN_QUESTION_PREFIX = 'workflow-human-'

export const MAX_WORKFLOW_COORDINATE = 4000
export const MAX_WORKFLOW_CUSTOM_STEPS = 20

const WorkflowNode = z.enum([
  'start',
  'plan',
  'planReview',
  'approval',
  'implement',
  'checks',
  'review',
  'fix',
  'demo',
  'pullRequest',
  'publish',
  'parkPlan',
  'parkChecks',
  'parkReview',
])
export type WorkflowNode = z.infer<typeof WorkflowNode>

const coordinate = z.number().int().min(-MAX_WORKFLOW_COORDINATE).max(MAX_WORKFLOW_COORDINATE)
const WorkflowPosition = z.strictObject({ x: coordinate, y: coordinate })
const Destination = WorkflowNode.or(z.uuid())
const Park = z.enum(['parkPlan', 'parkChecks', 'parkReview'])
const prompt = z.string().trim().min(1)
const stepPrompt = z.union([z.literal(''), prompt]).default('')

const WorkflowCustomStep = z
  .strictObject({
    id: z.uuid(),
    slot: z.enum(['beforeApproval', 'beforeChecks', 'beforePublish']).optional(),
    kind: z
      .enum(['human', 'agent', 'terminal', 'openMergeRequest', 'closeIssue', 'recordDemo'])
      .default('agent'),
    title: prompt,
    prompt: stepPrompt,
    command: prompt.refine((value) => !value.includes('\0'), 'Invalid shell command').optional(),
    description: prompt.optional(),
    position: WorkflowPosition,
    next: Destination.optional(),
    failed: Destination.optional(),
    connectionNames: z.partialRecord(z.enum(['next', 'failed']).or(z.uuid()), prompt).optional(),
  })
  .refine((step) => step.kind !== 'terminal' || step.command !== undefined, {
    path: ['command'],
    message: 'A terminal step needs a command',
  })
export type WorkflowCustomStep = Omit<z.infer<typeof WorkflowCustomStep>, 'slot'>
const isStartAction = (kind: WorkflowCustomStep['kind']) => kind === 'recordDemo'

const defaultPositions = {
  start: { x: 24, y: 58 },
  plan: { x: 185, y: 58 },
  planReview: { x: 346, y: 58 },
  approval: { x: 507, y: 40 },
  implement: { x: 668, y: 58 },
  checks: { x: 668, y: 193 },
  review: { x: 507, y: 335 },
  fix: { x: 346, y: 242 },
  demo: { x: 346, y: 458 },
  pullRequest: { x: 185, y: 365 },
  publish: { x: 24, y: 365 },
  parkPlan: { x: 507, y: 172 },
  parkChecks: { x: 668, y: 345 },
  parkReview: { x: 507, y: 503 },
} satisfies Record<WorkflowNode, z.infer<typeof WorkflowPosition>>

const defaultTargets = {
  start: 'plan',
  planned: 'planReview',
  planReviewed: 'approval',
  approved: 'implement',
  rejected: 'parkPlan',
  implemented: 'checks',
  checksPassed: 'review',
  checksFailed: 'parkChecks',
  clean: 'demo',
  canRetry: 'fix',
  reviewBlocked: 'parkReview',
  fixed: 'checks',
  demoDone: 'pullRequest',
  prPrepared: 'publish',
} as const satisfies Record<string, WorkflowNode>
export type WorkflowRoute = keyof typeof defaultTargets
const routeIds = Object.keys(defaultTargets) as WorkflowRoute[]
const WorkflowRoutes = z.partialRecord(z.enum(routeIds), Destination)

const legacyRoutes = {
  beforeApproval: 'planReviewed',
  beforeChecks: 'implemented',
  beforePublish: 'prPrepared',
} as const
const customRoutes = [
  'start',
  'planReviewed',
  'approved',
  'rejected',
  'implemented',
  'fixed',
  'prPrepared',
] as const
export type WorkflowCustomRoute = (typeof customRoutes)[number]
export const supportsCustomSteps = (route: WorkflowRoute) =>
  customRoutes.some((item) => item === route)
export const workflowRouteDefault = (route: WorkflowRoute) => defaultTargets[route]
const WorkflowGraph = z
  .strictObject({
    customOnly: z.literal(true).optional(),
    positions: z.record(WorkflowNode, WorkflowPosition),
    routes: WorkflowRoutes,
    steps: z
      .array(WorkflowCustomStep)
      .max(MAX_WORKFLOW_CUSTOM_STEPS)
      .refine((steps) => new Set(steps.map(({ id }) => id.toLowerCase())).size === steps.length, {
        message: 'Workflow step IDs must be unique',
      })
      .optional(),
    titles: z.partialRecord(WorkflowNode, prompt).optional(),
  })
  .transform(({ steps, routes, ...graph }) => {
    const updatedRoutes = { ...routes }
    const updatedSteps = steps?.map(({ slot, ...step }, index) => {
      if (slot === undefined) return step
      const route = legacyRoutes[slot]
      updatedRoutes[route] ??= step.id
      return {
        ...step,
        next:
          step.next ??
          steps?.find((candidate, i) => i > index && candidate.slot === slot)?.id ??
          defaultTargets[route],
      }
    })
    return { ...graph, routes: updatedRoutes, ...(updatedSteps && { steps: updatedSteps }) }
  })
export type WorkflowGraph = z.infer<typeof WorkflowGraph>

function routeExits(route: WorkflowRoute): readonly string[] {
  const normal = defaultTargets[route]
  if (isWorkflowPark(normal)) return Park.options
  return [normal, ...(route === 'clean' ? ['pullRequest'] : []), ...Park.options]
}

export function workflowRouteChoices(
  graph: WorkflowGraph,
  route: WorkflowRoute,
): readonly string[] {
  if (graph.customOnly && route !== 'start') return []
  return [
    ...(graph.customOnly ? [] : routeExits(route)),
    ...(supportsCustomSteps(route)
      ? (graph.steps
          ?.filter(({ kind }) => route === 'start' || !isStartAction(kind))
          .map(({ id }) => id) ?? [])
      : []),
  ]
}

export function workflowRouteTarget(graph: WorkflowGraph, route: WorkflowRoute): string {
  return graph.routes[route] ?? defaultTargets[route]
}

export function issueWorkflowSteps(graph: WorkflowGraph) {
  const start = graph.routes.start
  if (start === undefined) return undefined
  const steps = new Map<string, WorkflowCustomStep>()
  const visit = (id: string): boolean => {
    if (steps.has(id)) return true
    const step = graph.steps?.find((item) => item.id === id)
    if (
      step === undefined ||
      (step.kind !== 'terminal' &&
        step.kind !== 'openMergeRequest' &&
        step.kind !== 'closeIssue') ||
      (step.kind === 'terminal' && !step.command?.trim())
    ) {
      return false
    }
    steps.set(id, step)
    if (step.next !== undefined && !visit(step.next)) return false
    if (step.failed !== undefined && !visit(step.failed)) return false
    return true
  }
  return visit(start) ? steps : undefined
}

export function directWorkflowSteps(graph: WorkflowGraph) {
  const steps = issueWorkflowSteps(graph)
  return steps && [...steps.values()].every((step) => step.kind === 'terminal') ? steps : undefined
}

export function workflowDemoStep(graph: WorkflowGraph) {
  const start = graph.routes.start
  return graph.steps?.find(({ id, kind }) => id === start && kind === 'recordDemo')
}

function reaches(
  graph: WorkflowGraph,
  from: string,
  to: string,
  seen = new Set<string>(),
): boolean {
  if (from === to) return true
  if (seen.has(from)) return false
  seen.add(from)
  const step = graph.steps?.find(({ id }) => id === from)
  return (
    (step?.next !== undefined && reaches(graph, step.next, to, seen)) ||
    (step?.failed !== undefined && reaches(graph, step.failed, to, seen))
  )
}

export function workflowStepChoices(
  graph: WorkflowGraph,
  step: WorkflowCustomStep,
  failed: boolean,
): readonly string[] {
  if (isStartAction(step.kind)) return []
  return [
    ...(graph.steps
      ?.filter(({ id, kind }) => !isStartAction(kind) && !reaches(graph, id, step.id))
      .map(({ id }) => id) ?? []),
    ...(failed || graph.customOnly
      ? []
      : [...new Set(customRoutes.map(workflowRouteDefault).filter((id) => !isWorkflowPark(id)))]),
    ...(graph.customOnly ? [] : Park.options),
  ]
}

export function isWorkflowPark(target: string): target is z.infer<typeof Park> {
  return Park.options.some((option) => option === target)
}

const defaultGraph: WorkflowGraph = {
  positions: defaultPositions,
  routes: { approved: 'implement', clean: 'demo', canRetry: 'fix' },
}

const reservedInput =
  /^(?:AMAGI_|BASH|BUN_|DYLD_|GIT_|LD_|NODE_|PYTHON|RUBY|XDG_)|^(?:CDPATH|ENV|HOME|IFS|PATH|SHELLOPTS|SHELL|ZDOTDIR)$/
const workflowInputName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Use uppercase letters, digits and underscores')
  .refine(
    (value) => !reservedInput.test(value),
    'This name is reserved by the execution environment',
  )

const workflowFields = z.strictObject({
  plan: prompt,
  planReview: prompt,
  implement: prompt,
  review: prompt,
  maxReviewRounds: z.number().int().min(1).max(MAX_WORKFLOW_REVIEW_ROUNDS),
  demo: prompt,
  pullRequest: prompt,
  inputs: z
    .array(workflowInputName)
    .max(20)
    .refine(
      (inputs) => new Set(inputs).size === inputs.length,
      'Workflow input names must be unique',
    )
    .optional(),
  graph: WorkflowGraph.superRefine((graph, ctx) => {
    for (const route of routeIds) {
      const target = graph.routes[route]
      if (target !== undefined && !workflowRouteChoices(graph, route).includes(target)) {
        ctx.addIssue({
          code: 'custom',
          path: ['routes', route],
          message: 'Invalid outcome destination',
        })
      }
      if (graph.customOnly || target === undefined || !supportsCustomSteps(route)) continue
      const visited = new Set<string>()
      const checkExit = (id: string) => {
        if (visited.has(id)) return
        visited.add(id)
        const index = graph.steps?.findIndex((step) => step.id === id) ?? -1
        const step = graph.steps?.[index]
        if (step === undefined) return
        if (
          step.next === undefined &&
          (route !== 'start' || step.kind === 'human' || step.kind === 'agent')
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['steps', index, 'next'],
            message: 'Connect the completed or answered outcome',
          })
        }
        if (route !== 'start' && (step.kind === 'openMergeRequest' || step.kind === 'closeIssue')) {
          ctx.addIssue({
            code: 'custom',
            path: ['steps', index, 'kind'],
            message: 'Issue actions belong to workflows without task runner steps',
          })
        }
        for (const key of ['next', 'failed'] as const) {
          const exit = step[key]
          if (exit === undefined) continue
          if (WorkflowNode.safeParse(exit).success && !routeExits(route).includes(exit)) {
            ctx.addIssue({
              code: 'custom',
              path: ['steps', index, key],
              message: `Destination bypasses ${defaultTargets[route]}`,
            })
          } else checkExit(exit)
        }
      }
      checkExit(target)
    }
    graph.steps?.forEach((step, index) => {
      for (const key of ['next', 'failed'] as const) {
        const target = step[key]
        if (
          target !== undefined &&
          !workflowStepChoices(graph, step, key === 'failed').includes(target)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['steps', index, key],
            message: 'Invalid outcome destination',
          })
        }
      }
    })
  }).default(defaultGraph),
})

export const TaskWorkflow = workflowFields.superRefine(({ graph, inputs }, ctx) => {
  const action = graph.steps?.find(({ kind }) => kind === 'recordDemo')
  if (action !== undefined) {
    if (
      action.id !== graph.routes.start ||
      graph.steps?.length !== 1 ||
      action.next !== undefined ||
      action.failed !== undefined ||
      Object.keys(action.connectionNames ?? {}).length > 0 ||
      (inputs?.length ?? 0) > 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['graph', 'routes', 'start'],
        message:
          'A demo recording must be the only step, connected directly to Start, without inputs or outcomes',
      })
    }
  }
  const steps = issueWorkflowSteps(graph)
  if (!graph.customOnly && steps === undefined && usesIssueWorkflowFeatures({ graph, inputs })) {
    ctx.addIssue({
      code: 'custom',
      path: ['graph', 'routes', 'start'],
      message: 'Inputs and issue actions require a workflow with only terminal or issue steps',
    })
  }
  if (
    steps &&
    [...steps.values()].some(({ kind }) => kind === 'openMergeRequest') &&
    !inputs?.includes('BRANCH')
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['inputs'],
      message: 'Open merge request requires a BRANCH input on Start',
    })
  }
})
export type TaskWorkflow = z.infer<typeof TaskWorkflow>

export function usesIssueWorkflowFeatures({
  graph,
  inputs,
}: {
  graph: WorkflowGraph
  inputs?: readonly string[] | undefined
}) {
  return (
    (inputs?.length ?? 0) > 0 ||
    graph.steps?.some(({ kind }) => kind === 'openMergeRequest' || kind === 'closeIssue') === true
  )
}

export const WorkflowIntervention = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pause'), stepId: z.uuid() }),
  z.strictObject({
    action: z.literal('resume'),
    stepId: z.uuid(),
    guidance: z.string().trim().min(1).max(8000),
  }),
])
export type WorkflowIntervention = z.infer<typeof WorkflowIntervention>

export type WorkflowAgentStep = {
  id: string
  phase: string
  state: 'running' | 'pausing' | 'paused'
}
