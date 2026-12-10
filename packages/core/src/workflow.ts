import * as z from 'zod'

export const MAX_WORKFLOW_REVIEW_ROUNDS = 20
export const WORKFLOW_PLAN_QUESTION_PREFIX = 'workflow-plan-'
export const WORKFLOW_HUMAN_QUESTION_PREFIX = 'workflow-human-'

export const MAX_WORKFLOW_COORDINATE = 4000
export const MAX_WORKFLOW_CUSTOM_STEPS = 20
export const DEFAULT_WORKFLOW_NODE_WIDTH = 144
export const MIN_WORKFLOW_NODE_WIDTH = 112
export const MAX_WORKFLOW_NODE_WIDTH = 560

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

/** Built-in agent nodes that can carry a role. */
export const WORKFLOW_ROLE_NODES = [
  'plan',
  'planReview',
  'implement',
  'review',
  'fix',
  'demo',
  'pullRequest',
] as const
export type WorkflowRoleNode = (typeof WORKFLOW_ROLE_NODES)[number]

export const workflowNodeKinds = {
  start: 'entry',
  plan: 'agent',
  planReview: 'agent',
  approval: 'human',
  implement: 'agent',
  checks: 'terminal',
  review: 'agent',
  fix: 'agent',
  demo: 'agent',
  pullRequest: 'agent',
  publish: 'terminal',
  parkPlan: 'terminal',
  parkChecks: 'terminal',
  parkReview: 'terminal',
} as const satisfies Record<WorkflowNode, 'entry' | 'agent' | 'human' | 'terminal'>

const WorkflowCustomStepKind = z.enum([
  'human',
  'agent',
  'terminal',
  'openMergeRequest',
  'closeIssue',
  'recordDemo',
  'workflow',
  'atom',
])
export const WorkflowStepKind = z.enum(['entry', ...WorkflowCustomStepKind.options])
export type WorkflowStepKind = z.infer<typeof WorkflowStepKind>

const coordinate = z.number().int().min(-MAX_WORKFLOW_COORDINATE).max(MAX_WORKFLOW_COORDINATE)
const nodeWidth = z.number().int().min(MIN_WORKFLOW_NODE_WIDTH).max(MAX_WORKFLOW_NODE_WIDTH)
const WorkflowPosition = z.strictObject({ x: coordinate, y: coordinate })
const Destination = WorkflowNode.or(z.uuid())
const Park = z.enum(['parkPlan', 'parkChecks', 'parkReview'])
const prompt = z.string().trim().min(1)
const stepPrompt = z.union([z.literal(''), prompt]).default('')

const WorkflowStepFields = z
  .strictObject({
    id: z.uuid(),
    kind: WorkflowCustomStepKind.default('agent'),
    profile: prompt.optional(),
    role: prompt.optional(),
    discussion: z.enum(['read-only', 'workspace-write']).optional(),
    title: prompt,
    prompt: stepPrompt,
    command: prompt.refine((value) => !value.includes('\0'), 'Invalid shell command').optional(),
    sandboxImage: z
      .string()
      .trim()
      .max(255)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9./_:@-]*$/, 'Enter a local Podman image name')
      .optional(),
    description: prompt.optional(),
    position: WorkflowPosition,
    width: nodeWidth.optional(),
    next: Destination.optional(),
    failed: Destination.optional(),
    continueOnFailure: z.literal(true).optional(),
    connectionNames: z.partialRecord(z.enum(['next', 'failed']).or(z.uuid()), prompt).optional(),
  })
  .refine((step) => step.kind !== 'terminal' || step.command !== undefined, {
    path: ['command'],
    message: 'A terminal step needs a command',
  })
  .refine((step) => step.profile === undefined || step.kind === 'agent', {
    path: ['profile'],
    message: 'Only Agent steps can select a profile',
  })
  .refine((step) => step.role === undefined || step.kind === 'agent', {
    path: ['role'],
    message: 'Only Agent steps can select a role',
  })
  .refine((step) => step.discussion === undefined || step.kind === 'agent', {
    path: ['discussion'],
    message: 'Only Agent steps can run a discussion',
  })
  .refine(
    (step) =>
      step.sandboxImage === undefined ||
      step.kind === 'terminal' ||
      step.kind === 'workflow' ||
      step.kind === 'atom',
    { path: ['sandboxImage'], message: 'Only Terminal steps can run in a sandbox' },
  )
  .refine(
    (step) =>
      step.continueOnFailure === undefined ||
      (step.kind === 'agent' &&
        step.discussion === undefined &&
        step.next !== undefined &&
        step.failed === undefined &&
        Object.keys(step.connectionNames ?? {}).length === 0),
    {
      path: ['continueOnFailure'],
      message: 'A direct continuation requires a one-shot Agent with no named outcomes',
    },
  )

const WorkflowBlockStep = WorkflowStepFields.safeExtend({
  kind: WorkflowCustomStepKind.exclude(['workflow', 'atom', 'recordDemo']).default('agent'),
})
const maxBlockSteps = MAX_WORKFLOW_CUSTOM_STEPS ** 2
const WorkflowBlock = z
  .strictObject({
    name: prompt,
    start: z.uuid(),
    steps: z.array(WorkflowBlockStep).min(1).max(maxBlockSteps),
  })
  .refine(
    ({ start, steps }) => {
      const ids = new Set(steps.map(({ id }) => id))
      return (
        ids.size === steps.length &&
        ids.has(start) &&
        steps.every(
          ({ next, failed }) =>
            (next === undefined || ids.has(next)) && (failed === undefined || ids.has(failed)),
        )
      )
    },
    { path: ['steps'], message: 'Workflow block outcomes must stay inside the block' },
  )

const WorkflowCustomStep = WorkflowStepFields.safeExtend({
  slot: z.enum(['beforeApproval', 'beforeChecks', 'beforePublish']).optional(),
  block: WorkflowBlock.optional(),
})
  .refine(
    (step) => (step.kind === 'workflow' || step.kind === 'atom') === (step.block !== undefined),
    {
      path: ['block'],
      message: 'Select a source for the step',
    },
  )
  .refine(
    ({ kind, block }) => {
      if (kind !== 'atom' || block === undefined) return true
      const step = block.steps[0]
      return (
        block.steps.length === 1 &&
        step?.kind === 'terminal' &&
        step.next === undefined &&
        step.failed === undefined
      )
    },
    { path: ['block'], message: 'An Atom must contain one Terminal step without outcomes' },
  )
  .refine(
    (step) =>
      step.sandboxImage === undefined ||
      step.block === undefined ||
      step.block.steps.every(({ kind }) => kind === 'terminal'),
    {
      path: ['sandboxImage'],
      message: 'A sandboxed block must contain only Terminal steps',
    },
  )
export type WorkflowBlock = z.infer<typeof WorkflowBlock>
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
    createWorktree: z.literal(true).optional(),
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
    widths: z.partialRecord(WorkflowNode, nodeWidth).optional(),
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

export function expandWorkflowGraph(graph: WorkflowGraph): WorkflowGraph {
  if (!graph.steps?.some(({ block }) => block !== undefined)) return graph
  const used = new Set(graph.steps.map(({ id }) => id))
  let serial = 0
  const allocate = () => {
    let id: string
    do {
      id = `00000000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`
    } while (used.has(id))
    used.add(id)
    return id
  }
  const steps: WorkflowCustomStep[] = []
  for (const step of graph.steps) {
    const { block } = step
    if (block === undefined) {
      steps.push(step)
      continue
    }
    const ids = new Map(
      block.steps.map(({ id }) => [id, id === block.start ? step.id : allocate()]),
    )
    for (const child of block.steps) {
      steps.push({
        ...child,
        ...(step.sandboxImage && { sandboxImage: step.sandboxImage }),
        id: ids.get(child.id) as string,
        ...(child.id === block.start && { title: step.title, position: step.position }),
        next: child.next === undefined ? step.next : ids.get(child.next),
        failed: child.continueOnFailure
          ? undefined
          : child.failed === undefined
            ? step.failed
            : ids.get(child.failed),
      })
    }
  }
  return { ...graph, steps }
}

export function workflowBlock(name: string, workflow: TaskWorkflow): WorkflowBlock | undefined {
  const graph = expandWorkflowGraph(workflow.graph)
  const steps = reachableSteps(graph, (step) => step.kind !== 'recordDemo')
  if (steps === undefined || graph.routes.start === undefined || steps.size > maxBlockSteps)
    return undefined
  const result = WorkflowBlock.safeParse({
    name,
    start: graph.routes.start,
    steps: [...steps.values()].map(({ block: _, ...step }) => step),
  })
  return result.success ? result.data : undefined
}

export function workflowAtom(graph: WorkflowGraph): boolean {
  const step = graph.steps?.[0]
  return (
    graph.steps?.length === 1 &&
    step?.kind === 'terminal' &&
    graph.routes.start === step.id &&
    step.next === undefined &&
    step.failed === undefined
  )
}

function reachableSteps(graph: WorkflowGraph, accepts: (step: WorkflowCustomStep) => boolean) {
  const start = graph.routes.start
  if (start === undefined) return undefined
  const available = new Map(graph.steps?.map((step) => [step.id, step]))
  const steps = new Map<string, WorkflowCustomStep>()
  const pending = [start]
  while (pending.length > 0) {
    const id = pending.pop()
    if (id === undefined || steps.has(id)) continue
    const step = available.get(id)
    if (step === undefined || !accepts(step)) return undefined
    steps.set(id, step)
    if (step.failed !== undefined) pending.push(step.failed)
    if (step.next !== undefined) pending.push(step.next)
  }
  return steps
}

export function issueWorkflowSteps(graph: WorkflowGraph) {
  return reachableSteps(
    expandWorkflowGraph(graph),
    (step) =>
      (step.kind === 'terminal' && Boolean(step.command?.trim())) ||
      step.kind === 'openMergeRequest' ||
      step.kind === 'closeIssue',
  )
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
  /** Global profile group every agent in a local run resolves its profile from. */
  profileGroup: prompt.optional(),
  roles: z.partialRecord(z.enum(WORKFLOW_ROLE_NODES), prompt).optional(),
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
      if (
        !graph.customOnly &&
        (step.discussion === 'workspace-write' ||
          step.block?.steps.some(({ discussion }) => discussion === 'workspace-write'))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', index, 'discussion'],
          message: 'Only standalone workflows can use a writable discussion',
        })
      }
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
    graph.steps?.some(
      ({ kind, block }) =>
        kind === 'openMergeRequest' ||
        kind === 'closeIssue' ||
        block?.steps.some(({ kind }) => kind === 'openMergeRequest' || kind === 'closeIssue'),
    ) === true
  )
}

export const WorkflowIntervention = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pause'), stepId: z.uuid() }),
  z.strictObject({
    action: z.literal('resume'),
    stepId: z.uuid(),
    guidance: z.string().trim().min(1).max(8000),
  }),
  z.strictObject({
    action: z.enum(['reply', 'finishDiscussion']),
    stepId: z.uuid(),
    message: z.string().trim().min(1).max(8000),
  }),
])
export type WorkflowIntervention = z.infer<typeof WorkflowIntervention>

export type WorkflowAgentStep = {
  id: string
  phase: string
} & (
  | { state: 'running' | 'pausing' | 'paused' }
  | { state: 'discussing' | 'waitingForOpening' | 'waitingForReply'; stepSeq: number }
)
