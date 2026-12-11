import { issueWorkflowSteps, TaskWorkflow, workflowRouteTarget } from '@amagi/core/workflow'
import {
  DEFAULT_WORKFLOW_NODE_WIDTH,
  MAX_WORKFLOW_COORDINATE,
  MAX_WORKFLOW_NODE_WIDTH,
  MIN_WORKFLOW_NODE_WIDTH,
  type WorkflowCustomStep,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowRoute,
  type WorkflowStepKind,
  workflowNodeKinds,
} from '@amagi/core/workflow-schema'

export type PromptKey = Exclude<
  keyof TaskWorkflow,
  'graph' | 'inputs' | 'maxReviewRounds' | 'profileGroup' | 'roles'
>
export type WorkflowDraft = TaskWorkflow & {
  disconnectedRoutes?: readonly WorkflowRoute[] | undefined
}
export type Position = WorkflowGraph['positions'][WorkflowNode]
const connectionKeys = ['next', 'failed'] as const
export type ConnectionKey = (typeof connectionKeys)[number]
export type Port = { label: string; tone: 'continue' | 'retry' | 'park'; direct?: true } & (
  | { route: WorkflowRoute }
  | { connection: string }
)
export type Node = {
  title: string
  prompt?: PromptKey
  description?: string
  next?: WorkflowRoute
  ports?: readonly Port[]
}

export const nodes: Record<WorkflowNode, Node> = {
  start: { title: 'Start', next: 'start' },
  plan: { title: 'Draft plan', prompt: 'plan', next: 'planned' },
  planReview: { title: 'Review plan', prompt: 'planReview', next: 'planReviewed' },
  approval: {
    title: 'Approve plan?',
    description: 'Only the operator can approve the proposed plan.',
    ports: [
      { label: 'Approved', tone: 'continue', route: 'approved' },
      { label: 'Rejected / timed out', tone: 'park', route: 'rejected' },
    ],
  },
  implement: { title: 'Implement', prompt: 'implement', next: 'implemented' },
  checks: {
    title: 'Worktree safety',
    description: 'The runner refuses changes to check tooling. Add Terminal steps to run tests.',
    ports: [
      { label: 'Passed', tone: 'continue', route: 'checksPassed' },
      { label: 'Tooling changed or unreadable', tone: 'park', route: 'checksFailed' },
    ],
  },
  review: {
    title: 'Review code',
    prompt: 'review',
    description:
      'The runner determines blockers and applies review limits and any configured final pass before taking an outcome.',
    ports: [
      { label: 'No blockers', tone: 'continue', route: 'clean' },
      { label: 'Can retry', tone: 'retry', route: 'canRetry' },
      { label: 'Cannot continue', tone: 'park', route: 'reviewBlocked' },
    ],
  },
  fix: {
    title: 'Fix findings',
    prompt: 'implement',
    description: 'The fixer uses the implementation prompt plus the current review findings.',
    next: 'fixed',
  },
  pullRequest: {
    title: 'Prepare PR',
    prompt: 'pullRequest',
    description: 'The agent writes notes. Only the runner opens the pull request.',
    next: 'prPrepared',
  },
  publish: { title: 'Publish PR' },
  parkPlan: { title: 'Park plan' },
  parkChecks: { title: 'Park worktree' },
  parkReview: { title: 'Park review' },
}

export const nodeIds = Object.keys(nodes) as WorkflowNode[]
export const nodeWidth = DEFAULT_WORKFLOW_NODE_WIDTH
export const widthRange = { min: MIN_WORKFLOW_NODE_WIDTH, max: MAX_WORKFLOW_NODE_WIDTH }
const stepSpacing = nodeWidth + 24
const portCenter = (index: number) => 51 + 24 * index
export const inputCenter = 31
export const hasPortRows = (ports: readonly Port[]) =>
  ports.length > 1 || (ports[0] !== undefined && 'connection' in ports[0] && !ports[0].direct)
export const outputCenter = (ports: readonly Port[], index: number) =>
  hasPortRows(ports) ? portCenter(index) : inputCenter
export const tone = {
  continue: 'stroke-sky-ink',
  retry: 'stroke-violet-ink',
  park: 'stroke-red-ink',
}
export const portColor = { continue: 'bg-sky-ink', retry: 'bg-violet-ink', park: 'bg-red-ink' }
export const portKey = (port: Port) => ('route' in port ? port.route : port.connection)
export const stepPorts = (step: WorkflowCustomStep): readonly Port[] => {
  if (
    step.kind === 'agent' &&
    step.discussion === undefined &&
    (step.continueOnFailure ||
      (step.next === undefined &&
        step.failed === undefined &&
        Object.keys(step.connectionNames ?? {}).length === 0))
  ) {
    return [
      {
        connection: 'next',
        label: 'Continue on success or failure',
        tone: 'continue',
        direct: true,
      },
    ]
  }
  const names = { ...step.connectionNames }
  if (step.next !== undefined) names.next ??= step.kind === 'human' ? 'Answered' : 'Completed'
  if (step.failed !== undefined) names.failed ??= step.kind === 'human' ? 'Timed out' : 'Failed'
  return Object.entries(names).map(([connection, label]) => ({
    connection,
    label: label ?? '',
    tone: connection === 'failed' ? 'park' : 'continue',
  }))
}

export function wiringOutcome(
  step: WorkflowCustomStep,
  connection: string,
): ConnectionKey | undefined {
  if (connection === 'next' || connection === 'failed') return connection
  return connectionKeys.find(
    (key) => step[key] === undefined && step.connectionNames?.[key] === undefined,
  )
}
export const portsFor = (node: Node): readonly Port[] =>
  node.ports ?? (node.next ? [{ label: 'Continue', tone: 'continue', route: node.next }] : [])

export function workflowEditorMode(graph: WorkflowGraph, taskRunner = false) {
  const issueMode = !taskRunner && issueWorkflowSteps(graph) !== undefined
  return {
    issueMode,
    showBuiltIns: !graph.customOnly && !issueMode,
  }
}

export function builtInTarget(workflow: WorkflowDraft, route: WorkflowRoute) {
  if (workflow.disconnectedRoutes?.includes(route)) return undefined
  const { graph } = workflow
  return graph.customOnly ? graph.routes[route] : workflowRouteTarget(graph, route)
}

export function workflowCounts(workflow: TaskWorkflow) {
  const counts = { nodes: 0, terminal: 0, human: 0, agent: 0, workflow: 0, atom: 0, maxSteps: 0 }
  const outgoing = new Map<string, readonly (string | undefined)[]>()
  const { showBuiltIns } = workflowEditorMode(workflow.graph)
  for (const id of showBuiltIns ? nodeIds : (['start'] as const)) {
    const node = nodes[id]
    outgoing.set(
      id,
      portsFor(node).map((port) =>
        'route' in port ? builtInTarget(workflow, port.route) : undefined,
      ),
    )
    const kind = workflowNodeKinds[id]
    if (kind !== 'entry') {
      counts.nodes++
      counts[kind]++
    }
  }
  for (const { id, kind, next, failed } of workflow.graph.steps ?? []) {
    outgoing.set(id, [next, failed])
    counts.nodes++
    if (isEditableStepKind(kind)) counts[kind]++
  }

  const path = new Set<string>()
  const visit = (id: string, steps: number) => {
    const targets = outgoing.get(id)
    if (targets === undefined || path.has(id)) return
    counts.maxSteps = Math.max(counts.maxSteps, steps)
    path.add(id)
    for (const target of targets) {
      if (target !== undefined) visit(target, steps + 1)
    }
    path.delete(id)
  }
  visit('start', 0)
  return counts
}

export const kindLabel = {
  terminal: 'Terminal',
  human: 'Human',
  agent: 'Agent',
  workflow: 'Workflow',
  atom: 'Atom',
} as const
export type EditableStepKind = keyof typeof kindLabel
export const isEditableStepKind = (kind: string): kind is EditableStepKind =>
  Object.hasOwn(kindLabel, kind)

export function normalizeDiscussion(step: WorkflowCustomStep, graph: WorkflowGraph) {
  if (step.kind !== 'agent') {
    delete step.profile
    delete step.role
  }
  if (step.kind !== 'agent' || step.discussion === undefined) delete step.discussion
  else if (step.discussion === 'workspace-write' && !graph.customOnly) step.discussion = 'read-only'
  return step
}

export const moveKeys: Record<string, Position> = {
  ArrowUp: { x: 0, y: -16 },
  ArrowDown: { x: 0, y: 16 },
  ArrowLeft: { x: -16, y: 0 },
  ArrowRight: { x: 16, y: 0 },
}

export type Selection = { id: string; index?: number; wire?: boolean }

export type CanvasNode = {
  id: string
  builtIn?: WorkflowNode
  custom?: WorkflowCustomStep
  title: string
  kind: WorkflowStepKind
  ports: readonly Port[]
  position: Position
  width: number
}

export const nodeHeight = (ports: readonly Port[]) =>
  hasPortRows(ports) ? 46 + 24 * ports.length : 62
export const clampPosition = ({ x, y }: Position): Position => ({
  x: Math.max(-MAX_WORKFLOW_COORDINATE, Math.min(MAX_WORKFLOW_COORDINATE, Math.round(x))),
  y: Math.max(-MAX_WORKFLOW_COORDINATE, Math.min(MAX_WORKFLOW_COORDINATE, Math.round(y))),
})
export const clampWidth = (width: number) =>
  Math.max(MIN_WORKFLOW_NODE_WIDTH, Math.min(MAX_WORKFLOW_NODE_WIDTH, Math.round(width)))

export function stepPosition(
  origin: Position,
  items: readonly Pick<CanvasNode, 'position' | 'ports' | 'width'>[],
  { width = nodeWidth, height = nodeHeight([]), preferRight = false } = {},
): Position {
  const occupied = items.map(({ position, ports, width }) => ({
    ...position,
    width,
    height: nodeHeight(ports),
  }))
  const free = ({ x, y }: Position) =>
    occupied.every(
      (item) =>
        item.x >= x + width + 8 ||
        x >= item.x + item.width + 8 ||
        item.y >= y + height + 8 ||
        y >= item.y + item.height + 8,
    )
  if (free(origin)) return origin
  if (preferRight) {
    for (let x = origin.x + stepSpacing; x <= MAX_WORKFLOW_COORDINATE; x += stepSpacing) {
      const point = { x, y: origin.y }
      if (free(point)) return point
    }
  }

  let closest: Position | undefined
  let distance = Infinity
  for (let y = -MAX_WORKFLOW_COORDINATE; y <= MAX_WORKFLOW_COORDINATE; y += 80) {
    for (let x = -MAX_WORKFLOW_COORDINATE; x <= MAX_WORKFLOW_COORDINATE; x += 160) {
      const gap = (x - origin.x) ** 2 + (y - origin.y) ** 2
      if (gap >= distance || !free({ x, y })) continue
      closest = { x, y }
      distance = gap
    }
  }
  if (closest === undefined) throw new Error('No space for an agent step.')
  return closest
}

export const inlet = (node: Position): Position => ({ x: node.x, y: node.y + inputCenter })
export const outlet = (node: Position, ports: readonly Port[], index: number, width: number) => ({
  x: node.x + width,
  y: node.y + outputCenter(ports, index),
})

export function connectionWire(from: Position, to: Position): string {
  const bend = Math.max(28, (to.x - from.x) / 2)
  return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y} ${to.x - bend} ${to.y} ${to.x} ${to.y}`
}

export function readWorkflow(
  draft: WorkflowDraft,
): { workflow: TaskWorkflow; error?: never } | { workflow?: never; error: string } {
  const { graph, disconnectedRoutes, ...fields } = draft
  const disconnected = disconnectedRoutes?.[0]
  if (disconnected !== undefined) {
    const source = nodeIds.find((id) =>
      portsFor(nodes[id]).some((port) => 'route' in port && port.route === disconnected),
    )
    const title =
      source === undefined ? 'Workflow graph' : (graph.titles?.[source] ?? nodes[source].title)
    return {
      error: `${title}: Reconnect the required outcome before saving or running the workflow.`,
    }
  }
  const inputs = draft.inputs?.map((name) => name.trim()).filter(Boolean)
  const result = TaskWorkflow.safeParse({
    ...fields,
    inputs: inputs?.length ? inputs : undefined,
    graph: {
      ...graph,
      steps: graph.steps?.map((step) =>
        normalizeDiscussion(
          {
            ...step,
            command: step.kind === 'terminal' ? step.command : undefined,
            prompt: step.prompt?.trim() ?? '',
          },
          graph,
        ),
      ),
    },
  })
  if (result.success) return { workflow: result.data }
  const issue = result.error.issues[0]
  const key = issue?.path[0]
  const id = key === undefined ? undefined : nodeIds.find((id) => nodes[id].prompt === key)
  const customField = key === 'graph' && issue?.path[1] === 'steps' && issue.path[3]
  let label = id === undefined ? 'Workflow graph' : nodes[id].title
  if (key === 'maxReviewRounds') label = 'Maximum review rounds'
  if (key === 'inputs') label = 'Required inputs'
  if (key === 'graph' && issue?.path[1] === 'steps' && typeof issue.path[2] === 'number') {
    const step = graph.steps?.[issue.path[2]]
    const title = step?.title.trim() || `Step ${issue.path[2] + 1}`
    if (customField === 'title') label = `${title}: Step title`
    if (customField === 'prompt') label = `${title}: Step instructions`
    if (customField === 'command') label = `${title}: Shell command`
    if (customField === 'sandboxImage') label = `${title}: Sandbox image`
    if (customField === 'block')
      label = `${title}: Source ${step?.kind === 'atom' ? 'atom' : 'workflow'}`
    if (customField === 'next' || customField === 'failed' || customField === 'continueOnFailure')
      label = title
    if (customField === 'connectionNames') label = `${title}: Connection name`
  }
  return { error: `${label}: ${issue?.message ?? 'Invalid workflow input.'}` }
}
