import * as z from 'zod'
import { stripRemovedDemo } from './workflow-legacy.ts'
import {
  customRoutes,
  defaultPositions,
  defaultTargets,
  MAX_WORKFLOW_REVIEW_ROUNDS,
  maxBlockSteps,
  Park,
  prompt,
  routeIds,
  supportsCustomSteps,
  WORKFLOW_ROLE_NODES,
  WorkflowBlock,
  type WorkflowCustomStep,
  WorkflowGraph,
  WorkflowNode,
  type WorkflowRoute,
  workflowRouteDefault,
  workflowTitles,
} from './workflow-schema.ts'

function routeExits(route: WorkflowRoute): readonly string[] {
  const normal = defaultTargets[route]
  if (isWorkflowPark(normal)) return Park.options
  return [normal, ...Park.options]
}

export function workflowRouteChoices(
  graph: WorkflowGraph,
  route: WorkflowRoute,
): readonly string[] {
  if (graph.customOnly && route !== 'start') return []
  return [
    ...(graph.customOnly ? [] : routeExits(route)),
    ...(supportsCustomSteps(route) ? (graph.steps?.map(({ id }) => id) ?? []) : []),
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
  const steps = reachableSteps(graph, () => true)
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
  return [
    ...(graph.steps?.filter(({ id }) => !reaches(graph, id, step.id)).map(({ id }) => id) ?? []),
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
  routes: { approved: 'implement', clean: 'pullRequest', canRetry: 'fix' },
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

const taskWorkflow = workflowFields.superRefine(({ graph, inputs }, ctx) => {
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

export type TaskWorkflow = z.infer<typeof taskWorkflow>
// The cast keeps the public input type the clean output type; at runtime the
// preprocess above still strips the removed demo fields from older saves.
export const TaskWorkflow = z.preprocess(stripRemovedDemo, taskWorkflow) as unknown as z.ZodType<
  TaskWorkflow,
  TaskWorkflow
>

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

/**
 * Why a workflow with agent steps cannot start: no profile group, or agent steps without a role
 * (built-in node ids or top-level step ids; a nested workflow stands for its own agent steps).
 * Null when it can start. Derived from the workflow, never stored.
 */
export function incompleteWorkflow(
  workflow: Pick<TaskWorkflow, 'graph' | 'profileGroup' | 'roles'>,
): { profileGroup: boolean; steps: string[]; reason: string } | null {
  const { graph, profileGroup, roles } = workflow
  const builtIns = !graph.customOnly && issueWorkflowSteps(graph) === undefined
  const steps = graph.steps ?? []
  const agents = (step: Pick<WorkflowCustomStep, 'kind'>) => step.kind === 'agent'
  if (!builtIns && !steps.some((step) => agents(step) || step.block?.steps.some(agents)))
    return null
  const roleless = (step: Pick<WorkflowCustomStep, 'kind' | 'role'>) =>
    agents(step) && step.role === undefined
  const missing = [
    ...(builtIns
      ? WORKFLOW_ROLE_NODES.filter((node) => roles?.[node] === undefined).map((id) => ({
          id,
          title: graph.titles?.[id] ?? workflowTitles[id],
        }))
      : []),
    ...steps.filter((step) => roleless(step) || step.block?.steps.some(roleless)),
  ]
  if (profileGroup !== undefined && missing.length === 0) return null
  const reason = [
    profileGroup === undefined ? 'select a profile group' : '',
    missing.length > 0 ? `select a role for ${missing.map(({ title }) => title).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' and ')
  return {
    profileGroup: profileGroup === undefined,
    steps: missing.map(({ id }) => id),
    reason: `Incomplete workflow: ${reason}`,
  }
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
