import * as z from 'zod'

export const MAX_WORKFLOW_REVIEW_ROUNDS = 20
export const WORKFLOW_PLAN_QUESTION_PREFIX = 'workflow-plan-'
export const WORKFLOW_HUMAN_QUESTION_PREFIX = 'workflow-human-'

export const MAX_WORKFLOW_COORDINATE = 4000
export const MAX_WORKFLOW_CUSTOM_STEPS = 20
export const DEFAULT_WORKFLOW_NODE_WIDTH = 144
export const MIN_WORKFLOW_NODE_WIDTH = 112
export const MAX_WORKFLOW_NODE_WIDTH = 560

export const WorkflowNode = z.enum([
  'start',
  'plan',
  'planReview',
  'approval',
  'implement',
  'checks',
  'review',
  'fix',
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
  'pullRequest',
] as const
export type WorkflowRoleNode = (typeof WORKFLOW_ROLE_NODES)[number]

export const workflowTitles: Record<WorkflowNode, string> = {
  start: 'Start',
  plan: 'Draft plan',
  planReview: 'Review plan',
  approval: 'Approve plan?',
  implement: 'Implement',
  checks: 'Worktree safety',
  review: 'Review code',
  fix: 'Fix findings',
  pullRequest: 'Prepare PR',
  publish: 'Publish PR',
  parkPlan: 'Park plan',
  parkChecks: 'Park worktree',
  parkReview: 'Park review',
}

export const workflowNodeKinds = {
  start: 'entry',
  plan: 'agent',
  planReview: 'agent',
  approval: 'human',
  implement: 'agent',
  checks: 'terminal',
  review: 'agent',
  fix: 'agent',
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
  'workflow',
  'atom',
])
export const WorkflowStepKind = z.enum(['entry', ...WorkflowCustomStepKind.options])
export type WorkflowStepKind = z.infer<typeof WorkflowStepKind>

const coordinate = z.number().int().min(-MAX_WORKFLOW_COORDINATE).max(MAX_WORKFLOW_COORDINATE)
const nodeWidth = z.number().int().min(MIN_WORKFLOW_NODE_WIDTH).max(MAX_WORKFLOW_NODE_WIDTH)
const WorkflowPosition = z.strictObject({ x: coordinate, y: coordinate })
const Destination = WorkflowNode.or(z.uuid())
export const Park = z.enum(['parkPlan', 'parkChecks', 'parkReview'])
export const prompt = z.string().trim().min(1)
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
  kind: WorkflowCustomStepKind.exclude(['workflow', 'atom']).default('agent'),
})
export const maxBlockSteps = MAX_WORKFLOW_CUSTOM_STEPS ** 2
export const WorkflowBlock = z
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

export const defaultPositions = {
  start: { x: 24, y: 58 },
  plan: { x: 185, y: 58 },
  planReview: { x: 346, y: 58 },
  approval: { x: 507, y: 40 },
  implement: { x: 668, y: 58 },
  checks: { x: 668, y: 193 },
  review: { x: 507, y: 335 },
  fix: { x: 346, y: 242 },
  pullRequest: { x: 185, y: 365 },
  publish: { x: 24, y: 365 },
  parkPlan: { x: 507, y: 172 },
  parkChecks: { x: 668, y: 345 },
  parkReview: { x: 507, y: 503 },
} satisfies Record<WorkflowNode, z.infer<typeof WorkflowPosition>>

export const defaultTargets = {
  start: 'plan',
  planned: 'planReview',
  planReviewed: 'approval',
  approved: 'implement',
  rejected: 'parkPlan',
  implemented: 'checks',
  checksPassed: 'review',
  checksFailed: 'parkChecks',
  clean: 'pullRequest',
  canRetry: 'fix',
  reviewBlocked: 'parkReview',
  fixed: 'checks',
  prPrepared: 'publish',
} as const satisfies Record<string, WorkflowNode>
export type WorkflowRoute = keyof typeof defaultTargets
export const routeIds = Object.keys(defaultTargets) as WorkflowRoute[]
const WorkflowRoutes = z.partialRecord(z.enum(routeIds), Destination)

const legacyRoutes = {
  beforeApproval: 'planReviewed',
  beforeChecks: 'implemented',
  beforePublish: 'prPrepared',
} as const
export const customRoutes = [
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
export const WorkflowGraph = z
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
