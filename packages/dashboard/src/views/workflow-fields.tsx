import type { ProfileConfig, ProfileGroupConfig } from '@amagi/core/config'
import {
  DEFAULT_WORKFLOW_NODE_WIDTH,
  issueWorkflowSteps,
  MAX_WORKFLOW_COORDINATE,
  MAX_WORKFLOW_CUSTOM_STEPS,
  MAX_WORKFLOW_NODE_WIDTH,
  MAX_WORKFLOW_REVIEW_ROUNDS,
  MIN_WORKFLOW_NODE_WIDTH,
  supportsCustomSteps,
  TaskWorkflow,
  usesIssueWorkflowFeatures,
  WORKFLOW_ROLE_NODES,
  type WorkflowCustomStep,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowRoute,
  type WorkflowStepKind,
  workflowAtom,
  workflowBlock,
  workflowDemoStep,
  workflowNodeKinds,
  workflowRouteChoices,
  workflowRouteTarget,
  workflowStepChoices,
} from '@amagi/core/workflow'
import { Pencil } from 'lucide-react'
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { apiBase } from '../api.ts'
import type { SavedWorkflow } from '../workflows-api.ts'
import { input, secondary } from './settings-ui.tsx'
import { copyWorkflowSteps } from './workflow-copy.ts'
import { atomCatalog, newTaskWorkflow, stepId } from './workflow-templates.ts'
import { WorkflowViewport } from './workflow-viewport.tsx'

type PromptKey = Exclude<
  keyof TaskWorkflow,
  'graph' | 'inputs' | 'maxReviewRounds' | 'profileGroup' | 'roles'
>
export type WorkflowDraft = TaskWorkflow & {
  disconnectedRoutes?: readonly WorkflowRoute[] | undefined
}
type Position = WorkflowGraph['positions'][WorkflowNode]
const connectionKeys = ['next', 'failed'] as const
type ConnectionKey = (typeof connectionKeys)[number]
type Port = { label: string; tone: 'continue' | 'retry' | 'park'; direct?: true } & (
  | { route: WorkflowRoute }
  | { connection: string }
)
type Node = {
  title: string
  prompt?: PromptKey
  description?: string
  next?: WorkflowRoute
  ports?: readonly Port[]
}

const nodes: Record<WorkflowNode, Node> = {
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
  demo: {
    title: 'Record demo',
    prompt: 'demo',
    description: 'Runs after the runner commits the reviewed work.',
    next: 'demoDone',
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

const nodeIds = Object.keys(nodes) as WorkflowNode[]
const nodeWidth = DEFAULT_WORKFLOW_NODE_WIDTH
const widthRange = { min: MIN_WORKFLOW_NODE_WIDTH, max: MAX_WORKFLOW_NODE_WIDTH }
const stepSpacing = nodeWidth + 24
const portCenter = (index: number) => 51 + 24 * index
const inputCenter = 31
const hasPortRows = (ports: readonly Port[]) =>
  ports.length > 1 || (ports[0] !== undefined && 'connection' in ports[0] && !ports[0].direct)
const outputCenter = (ports: readonly Port[], index: number) =>
  hasPortRows(ports) ? portCenter(index) : inputCenter
const tone = { continue: 'stroke-sky-ink', retry: 'stroke-violet-ink', park: 'stroke-red-ink' }
const portColor = { continue: 'bg-sky-ink', retry: 'bg-violet-ink', park: 'bg-red-ink' }
const portKey = (port: Port) => ('route' in port ? port.route : port.connection)
const stepPorts = (step: WorkflowCustomStep): readonly Port[] => {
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

function wiringOutcome(step: WorkflowCustomStep, connection: string): ConnectionKey | undefined {
  if (connection === 'next' || connection === 'failed') return connection
  return connectionKeys.find(
    (key) => step[key] === undefined && step.connectionNames?.[key] === undefined,
  )
}
const portsFor = (node: Node): readonly Port[] =>
  node.ports ?? (node.next ? [{ label: 'Continue', tone: 'continue', route: node.next }] : [])

function workflowEditorMode(graph: WorkflowGraph, taskRunner = false) {
  const issueMode = !taskRunner && issueWorkflowSteps(graph) !== undefined
  const standaloneAction = !taskRunner && workflowDemoStep(graph) !== undefined
  return {
    issueMode,
    standaloneAction,
    showBuiltIns: !graph.customOnly && !issueMode && !standaloneAction,
  }
}

function builtInTarget(workflow: WorkflowDraft, route: WorkflowRoute) {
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

const kindLabel = {
  terminal: 'Terminal',
  human: 'Human',
  agent: 'Agent',
  workflow: 'Workflow',
  atom: 'Atom',
} as const
type EditableStepKind = keyof typeof kindLabel
const isEditableStepKind = (kind: string): kind is EditableStepKind =>
  Object.hasOwn(kindLabel, kind)

function normalizeDiscussion(step: WorkflowCustomStep, graph: WorkflowGraph) {
  if (step.kind !== 'agent') {
    delete step.profile
    delete step.role
  }
  if (step.kind !== 'agent' || step.discussion === undefined) delete step.discussion
  else if (step.discussion === 'workspace-write' && !graph.customOnly) step.discussion = 'read-only'
  return step
}

const moveKeys: Record<string, Position> = {
  ArrowUp: { x: 0, y: -16 },
  ArrowDown: { x: 0, y: 16 },
  ArrowLeft: { x: -16, y: 0 },
  ArrowRight: { x: 16, y: 0 },
}

type Selection = { id: string; index?: number; wire?: boolean }
type EditorSnapshot = { workflow: WorkflowDraft; selection: Selection }
type CanvasNode = {
  id: string
  builtIn?: WorkflowNode
  custom?: WorkflowCustomStep
  title: string
  kind: WorkflowStepKind
  ports: readonly Port[]
  position: Position
  width: number
}

const nodeHeight = (ports: readonly Port[]) => (hasPortRows(ports) ? 46 + 24 * ports.length : 62)
const clampPosition = ({ x, y }: Position): Position => ({
  x: Math.max(-MAX_WORKFLOW_COORDINATE, Math.min(MAX_WORKFLOW_COORDINATE, Math.round(x))),
  y: Math.max(-MAX_WORKFLOW_COORDINATE, Math.min(MAX_WORKFLOW_COORDINATE, Math.round(y))),
})
const clampWidth = (width: number) =>
  Math.max(MIN_WORKFLOW_NODE_WIDTH, Math.min(MAX_WORKFLOW_NODE_WIDTH, Math.round(width)))

function stepPosition(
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

const inlet = (node: Position): Position => ({ x: node.x, y: node.y + inputCenter })
const outlet = (node: Position, ports: readonly Port[], index: number, width: number) => ({
  x: node.x + width,
  y: node.y + outputCenter(ports, index),
})

function connectionWire(from: Position, to: Position): string {
  const bend = Math.max(28, (to.x - from.x) / 2)
  return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y} ${to.x - bend} ${to.y} ${to.x} ${to.y}`
}

const inspectorMin = 30
const inspectorMax = 70

export function WorkflowGraphEditor({
  workflow,
  library,
  workflowId,
  onChange,
  workspace = false,
  standaloneLaunch = false,
  taskRunner = false,
  children,
}: {
  workflow: WorkflowDraft
  library?: readonly SavedWorkflow[] | undefined
  workflowId?: string | undefined
  onChange: (workflow: WorkflowDraft) => void
  workspace?: boolean
  standaloneLaunch?: boolean
  taskRunner?: boolean
  children?: ReactNode
}) {
  const { issueMode, standaloneAction, showBuiltIns } = workflowEditorMode(
    workflow.graph,
    taskRunner,
  )
  const [selection, setSelected] = useState<Selection>({ id: showBuiltIns ? 'plan' : 'start' })
  const [history, setHistory] = useState<{ current: WorkflowDraft; past: EditorSnapshot[] }>()
  const past = history?.current === workflow ? history.past : []
  const previous = past.at(-1)
  const [insertError, setInsertError] = useState('')
  const [profiles, setProfiles] = useState<ProfileConfig[]>([])
  const [roles, setRoles] = useState<string[]>([])
  const [groups, setGroups] = useState<ProfileGroupConfig[]>([])
  useEffect(() => {
    let active = true
    fetch(`${apiBase}/api/profiles`)
      .then(async (res) => {
        if (!res.ok) return null
        return (await res.json()) as {
          profiles?: ProfileConfig[]
          roles?: string[]
          profileGroups?: ProfileGroupConfig[]
        }
      })
      .then((body) => {
        if (!active) return
        if (Array.isArray(body?.profiles)) setProfiles(body.profiles)
        if (Array.isArray(body?.roles)) setRoles(body.roles)
        if (Array.isArray(body?.profileGroups)) setGroups(body.profileGroups)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])
  const editor = useRef<HTMLElement>(null)
  const [inspectorWidth, setInspectorWidth] = useState(32)
  const inspectorDrag = useRef<{ x: number; width: number }>(null)
  const marker = useId()
  const titleField = useRef<HTMLInputElement>(null)
  const automaticStepTitles = useRef(new Map<string, boolean>())
  const connectionFields = useRef<Record<string, HTMLInputElement>>({})
  const [connectionDrafts, setConnectionDrafts] = useState<Record<string, Record<string, string>>>(
    {},
  )
  const { graph } = workflow
  const { positions, routes, steps = [], titles, widths } = graph
  const selectedId =
    !showBuiltIns && nodeIds.some((id) => id === selection.id) ? 'start' : selection.id
  const builtIn = nodeIds.find((id) => id === selectedId) ?? 'plan'
  const node = nodes[builtIn]
  const custom = steps.find((step) => step.id === selectedId)
  const canSandbox =
    custom?.kind === 'terminal' || custom?.block?.steps.every(({ kind }) => kind === 'terminal')
  const sandboxImages = [
    ...new Set(steps.flatMap(({ sandboxImage }) => (sandboxImage ? [sandboxImage] : []))),
  ]
  const sourceKind =
    custom?.kind === 'atom' || custom?.kind === 'workflow' ? custom.kind : undefined
  const sourceLabel = sourceKind === 'atom' ? 'atom' : 'workflow'
  const { customOnly } = graph
  const sourceGroups = useMemo(() => {
    if (sourceKind === undefined) return []
    const saved =
      library?.filter(
        ({ id, workflow }) =>
          id !== workflowId && workflowAtom(workflow.graph) === (sourceKind === 'atom'),
      ) ?? []
    const groups =
      sourceKind === 'atom'
        ? atomCatalog(saved).groups
        : [{ heading: '', entries: saved.map((atom) => ({ atom })) }]
    return groups.map(({ heading, entries }) => ({
      heading,
      options: entries.map(({ atom: { id, name, workflow } }) => {
        const block =
          taskRunner && usesIssueWorkflowFeatures(workflow)
            ? undefined
            : workflowBlock(name, workflow)
        return {
          id,
          name,
          inputs: workflow.inputs,
          block:
            !customOnly && block?.steps.some(({ discussion }) => discussion === 'workspace-write')
              ? undefined
              : block,
        }
      }),
    }))
  }, [sourceKind, customOnly, library, taskRunner, workflowId])
  const keepAutomaticTitle = (step: WorkflowCustomStep) => {
    const automatic = automaticStepTitles.current.get(step.id) ?? step.title === step.block?.name
    automaticStepTitles.current.set(step.id, automatic)
    return automatic
  }
  const selectedKind = custom?.kind ?? workflowNodeKinds[builtIn]
  const prompt = custom ? undefined : node.prompt
  const roleNode = WORKFLOW_ROLE_NODES.find((id) => !custom && id === builtIn)
  const group = groups.find(({ group_name }) => group_name === workflow.profileGroup)
  const roleField = (role: string | undefined, change: (role: string | undefined) => void) => (
    <div className="text-sm">
      <label htmlFor={`${marker}-role`}>Role</label>
      <select
        id={`${marker}-role`}
        className={input}
        value={role ?? ''}
        onChange={(event) => change(event.target.value || undefined)}
      >
        <option value="">None (repository harness)</option>
        {role !== undefined && !roles.includes(role) && (
          <option value={role}>{role} (missing)</option>
        )}
        {roles.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      <p
        className={
          group !== undefined && role !== undefined && group.roles[role] === undefined
            ? 'text-red-ink'
            : 'text-fg-muted'
        }
      >
        {group === undefined
          ? 'Roles apply once Start selects a profile group.'
          : role === undefined
            ? 'Runs on the repository harness.'
            : group.roles[role] === undefined
              ? `${group.group_name} has no profile for ${role}; the run will stop here.`
              : `Runs on ${group.roles[role]} in ${group.group_name}. Node runs use their Worker.`}
      </p>
    </div>
  )
  const titleFor = (id: WorkflowNode) => titles?.[id]?.trim() || nodes[id].title
  const editWorkflow = (next: WorkflowDraft) => {
    setHistory({ current: next, past: [...past.slice(-49), { workflow, selection }] })
    onChange(next)
  }
  const undo = () => {
    if (!previous) return
    setHistory({ current: previous.workflow, past: past.slice(0, -1) })
    setSelected(previous.selection)
    onChange(previous.workflow)
  }
  const changeGraph = (patch: Partial<WorkflowGraph>) =>
    editWorkflow({ ...workflow, graph: { ...graph, ...patch } })
  const selectNode = (item: CanvasNode) => {
    setInsertError('')
    setSelected({ id: item.id })
  }
  const updateStep = (id: string, patch: Partial<WorkflowCustomStep>) =>
    changeGraph({
      steps: steps.map((step) =>
        step.id === id ? normalizeDiscussion({ ...step, ...patch }, graph) : step,
      ),
    })
  const changeTitle = (title: string) => {
    if (custom) {
      automaticStepTitles.current.set(custom.id, false)
      updateStep(custom.id, { title })
      return
    }
    const updated = { ...titles }
    if (title.trim()) updated[builtIn] = title
    else delete updated[builtIn]
    changeGraph({ titles: updated })
  }
  const nextStepTitle = (kind: EditableStepKind) => {
    const titles = new Set(allNodes.map(({ title }) => title))
    const prefix = kindLabel[kind]
    let number = 1
    while (titles.has(`${prefix} #${number}`)) number++
    return `${prefix} #${number}`
  }
  const addStep = () => {
    if (steps.length >= MAX_WORKFLOW_CUSTOM_STEPS) return
    const anchor = custom?.position ?? positions[builtIn]
    const anchorWidth = custom?.width ?? widths?.[builtIn] ?? nodeWidth
    const origin = clampPosition({ x: anchor.x + anchorWidth + 24, y: anchor.y })
    const step: WorkflowCustomStep = {
      id: stepId(),
      kind: 'agent',
      position: stepPosition(origin, display, { preferRight: true }),
      title: nextStepTitle('agent'),
      prompt: '',
    }
    automaticStepTitles.current.set(step.id, true)
    changeGraph({ steps: [...steps, step] })
    setSelected({ id: step.id })
    requestAnimationFrame(() => titleField.current?.focus())
  }
  const removeStep = (step: WorkflowCustomStep) => {
    automaticStepTitles.current.delete(step.id)
    const updatedRoutes = { ...routes }
    for (const route of Object.keys(routes) as WorkflowRoute[]) {
      if (routes[route] === step.id) delete updatedRoutes[route]
    }
    changeGraph({
      routes: updatedRoutes,
      steps: steps
        .filter(({ id }) => id !== step.id)
        .map((item) => ({
          ...item,
          next: item.next === step.id ? undefined : item.next,
          continueOnFailure: item.next === step.id ? undefined : item.continueOnFailure,
          failed: item.failed === step.id ? undefined : item.failed,
        })),
    })
    setConnectionDrafts(({ [step.id]: _, ...drafts }) => drafts)
    setSelected({ id: 'start' })
    titleField.current?.focus()
  }
  const resetLayout = () => {
    const defaults = newTaskWorkflow.graph.positions
    const occupied: Pick<CanvasNode, 'position' | 'ports' | 'width'>[] = (
      showBuiltIns ? nodeIds : (['start'] as const)
    ).map((id) => ({
      position: defaults[id],
      ports: portsFor(nodes[id]),
      width: nodeWidth,
    }))
    const placed: WorkflowCustomStep[] = []
    for (const step of steps) {
      const ports = stepPorts(step)
      const position = stepPosition({ x: 24, y: 170 }, occupied, {
        height: nodeHeight(ports),
      })
      occupied.push({ position, ports, width: nodeWidth })
      placed.push({ ...step, position, width: undefined })
    }
    changeGraph(
      steps.length
        ? { positions: defaults, widths: undefined, steps: placed }
        : { positions: defaults, widths: undefined },
    )
  }

  const allNodes: CanvasNode[] = [
    ...nodeIds.map((id) => ({
      id,
      builtIn: id,
      title: titleFor(id),
      kind: workflowNodeKinds[id],
      ports: portsFor(nodes[id]),
      position: positions[id],
      width: widths?.[id] ?? nodeWidth,
    })),
    ...steps.map((step) => ({
      id: step.id,
      custom: step,
      kind: step.kind,
      title: step.title.trim() || 'Untitled step',
      ports: stepPorts(step),
      position: step.position,
      width: step.width ?? nodeWidth,
    })),
  ]
  const display = showBuiltIns
    ? allNodes
    : allNodes.filter((item) => item.id === 'start' || item.custom !== undefined)
  const nodeById = new Map(allNodes.map((item) => [item.id, item]))
  const selectedItem = nodeById.get(selectedId)
  const namedPorts = selectedItem?.ports.filter((port) => !port.direct)
  const selectedTitle = selectedItem?.title ?? node.title
  const selectedPort =
    selection.index === undefined ? undefined : selectedItem?.ports[selection.index]
  const choicesFor = (item: CanvasNode, port: Port): readonly string[] => {
    if ('route' in port) return workflowRouteChoices(graph, port.route)
    if (!item.custom) return []
    const outcome = wiringOutcome(item.custom, port.connection)
    return outcome ? workflowStepChoices(graph, item.custom, outcome === 'failed') : []
  }
  const targetFor = (item: CanvasNode, port: Port) => {
    if ('route' in port) return builtInTarget(workflow, port.route)
    if (port.connection === 'next' || port.connection === 'failed')
      return item.custom?.[port.connection]
  }
  const insertPort =
    selectedPort ?? (selectedItem?.ports.length === 1 ? selectedItem.ports[0] : undefined)
  const insertRoute = insertPort && 'route' in insertPort ? insertPort.route : undefined
  const insertConnection =
    insertPort && 'connection' in insertPort && custom ? insertPort.connection : undefined
  const insertOutcome =
    custom && insertConnection !== undefined ? wiringOutcome(custom, insertConnection) : undefined
  const insertAfter = selectedItem && insertPort ? targetFor(selectedItem, insertPort) : undefined
  const useAsBase = graph.customOnly && insertRoute === 'start' && steps.length === 0
  const insertDemo =
    insertRoute === 'clean' && (insertAfter === 'demo' || insertAfter === 'pullRequest')
  const insertSteps =
    !standaloneAction &&
    (insertOutcome !== undefined || (insertRoute !== undefined && supportsCustomSteps(insertRoute)))
  const blocks =
    !taskRunner && insertPort && (useAsBase || insertDemo || insertSteps)
      ? library?.filter(
          ({ id, workflow: block }) =>
            id !== workflowId &&
            ((insertDemo && workflowDemoStep(block.graph) !== undefined) ||
              (block.graph.steps?.every(({ kind }) => isEditableStepKind(kind)) !== false &&
                (useAsBase ||
                  (insertSteps &&
                    (issueMode || !usesIssueWorkflowFeatures(block)) &&
                    issueWorkflowSteps(block.graph) !== undefined)))),
        )
      : undefined
  const selectSource = (id: string) => {
    const source = sourceGroups.flatMap(({ options }) => options).find((source) => source.id === id)
    if (!custom || !source?.block) return
    const automaticTitle = keepAutomaticTitle(custom)
    const block = source.block
    editWorkflow({
      ...workflow,
      inputs: [
        ...new Set([
          ...(workflow.inputs?.map((name) => name.trim()) ?? []),
          ...(source.inputs ?? []),
        ]),
      ],
      graph: {
        ...graph,
        steps: steps.map((step) =>
          step.id === custom.id
            ? {
                ...step,
                block,
                sandboxImage: block.steps.every(({ kind }) => kind === 'terminal')
                  ? step.sandboxImage
                  : undefined,
                title: automaticTitle ? block.name : step.title,
              }
            : step,
        ),
      },
    })
  }
  const insert = (block: TaskWorkflow) => {
    if (useAsBase) {
      editWorkflow(block)
      return
    }
    const demo = insertDemo ? workflowDemoStep(block.graph) : undefined
    if (demo !== undefined) {
      editWorkflow({
        ...workflow,
        demo: demo.prompt,
        graph: { ...graph, routes: { ...routes, clean: 'demo' } },
      })
      return
    }
    if (!selectedItem) return
    const copied = copyWorkflowSteps(block, insertAfter, stepId)
    if (copied === undefined) return
    const placed = steps.map((step) => {
      if (step.id !== custom?.id || insertOutcome === undefined || insertConnection === undefined)
        return step
      const { [insertConnection]: label, ...names } = step.connectionNames ?? {}
      return {
        ...step,
        [insertOutcome]: copied.entry,
        continueOnFailure: insertPort?.direct,
        connectionNames: label?.trim() ? { ...names, [insertOutcome]: label } : names,
      }
    })
    const occupied: Pick<CanvasNode, 'position' | 'ports' | 'width'>[] = [...display]
    for (const step of copied.steps) {
      const ports = stepPorts(step)
      const width = step.width ?? nodeWidth
      const position = stepPosition(
        clampPosition({
          x: selectedItem.position.x + selectedItem.width + 24,
          y: selectedItem.position.y,
        }),
        occupied,
        { width, height: nodeHeight(ports) },
      )
      occupied.push({ position, ports, width })
      placed.push({ ...step, position })
    }
    const result = readWorkflow({
      ...workflow,
      disconnectedRoutes: undefined,
      inputs: [
        ...new Set([
          ...(workflow.inputs?.map((name) => name.trim()) ?? []),
          ...(block.inputs ?? []),
        ]),
      ],
      graph: {
        ...graph,
        steps: placed,
        routes: insertRoute === undefined ? routes : { ...routes, [insertRoute]: copied.entry },
      },
    })
    if (result.workflow === undefined) setInsertError(result.error)
    else
      editWorkflow({
        ...result.workflow,
        disconnectedRoutes: workflow.disconnectedRoutes?.filter((route) => route !== insertRoute),
      })
  }
  const choices =
    !selection.wire && selectedItem && selectedPort ? choicesFor(selectedItem, selectedPort) : []
  const canDisconnect =
    selectedItem !== undefined &&
    selectedPort !== undefined &&
    targetFor(selectedItem, selectedPort) !== undefined
  const disconnect = () => {
    if (!canDisconnect) return
    editor.current?.focus({ preventScroll: true })
    if ('route' in selectedPort) {
      if (graph.customOnly) {
        changeGraph({ routes: {} })
      } else {
        editWorkflow({
          ...workflow,
          disconnectedRoutes: [...(workflow.disconnectedRoutes ?? []), selectedPort.route],
        })
      }
    } else if (
      selectedItem.custom &&
      (selectedPort.connection === 'next' || selectedPort.connection === 'failed')
    ) {
      updateStep(selectedItem.id, {
        [selectedPort.connection]: undefined,
        ...(selectedPort.direct
          ? { continueOnFailure: undefined }
          : {
              connectionNames: {
                ...selectedItem.custom.connectionNames,
                [selectedPort.connection]: selectedPort.label,
              },
            }),
      })
    }
    setSelected({ id: selectedItem.id })
  }
  const changeTarget = (item: CanvasNode, port: Port, target: string) => {
    if (!choicesFor(item, port).includes(target)) return false
    if (targetFor(item, port) === target) return true
    if ('route' in port) {
      editWorkflow({
        ...workflow,
        graph: { ...graph, routes: { ...routes, [port.route]: target } },
        disconnectedRoutes: workflow.disconnectedRoutes?.filter((route) => route !== port.route),
      })
    } else if (item.custom) {
      const outcome = wiringOutcome(item.custom, port.connection)
      if (!outcome) return false
      const connectionNames =
        outcome === port.connection
          ? item.custom.connectionNames
          : Object.fromEntries(
              Object.entries(item.custom.connectionNames ?? {}).map(([key, name]) => [
                key === port.connection ? outcome : key,
                name,
              ]),
            )
      updateStep(item.id, { [outcome]: target, connectionNames, continueOnFailure: port.direct })
      const drafts = connectionDrafts[item.id]
      if (outcome !== port.connection && drafts) {
        const { [port.connection]: name, ...remaining } = drafts
        if (name !== undefined) {
          setConnectionDrafts({ ...connectionDrafts, [item.id]: { ...remaining, [outcome]: name } })
        }
      }
    }
    return true
  }
  const addConnection = (step: WorkflowCustomStep) => {
    const key = step.continueOnFailure ? 'next' : stepId()
    updateStep(step.id, {
      continueOnFailure: undefined,
      connectionNames: { ...step.connectionNames, [key]: '' },
    })
    setSelected({ id: step.id })
    requestAnimationFrame(() => connectionFields.current[key]?.focus())
  }
  const clearConnectionDraft = (id: string, key: string) => {
    if (connectionDrafts[id]?.[key] === undefined) return
    const { [key]: _, ...drafts } = connectionDrafts[id]
    setConnectionDrafts({ ...connectionDrafts, [id]: drafts })
  }
  const removeConnection = (step: WorkflowCustomStep, key: string) => {
    const names = { ...step.connectionNames }
    delete names[key]
    const patch: Partial<WorkflowCustomStep> = {
      connectionNames: Object.keys(names).length ? names : undefined,
    }
    if (key === 'next' || key === 'failed') patch[key] = undefined
    updateStep(step.id, patch)
    clearConnectionDraft(step.id, key)
    setSelected({ id: step.id })
  }
  const sandboxPad = sandboxImages.length ? 12 : 0
  const bounds = {
    left: Math.min(...display.map(({ position }) => position.x)) - sandboxPad,
    top: Math.min(...display.map(({ position }) => position.y)) - 2 * sandboxPad,
    right: Math.max(...display.map(({ position, width }) => position.x + width)) + 18,
    bottom:
      Math.max(...display.map(({ position, ports }) => position.y + nodeHeight(ports))) +
      sandboxPad,
  }
  const move = (id: string, point: Position) => {
    const item = display.find((item) => item.id === id)
    if (!item) return
    const position = clampPosition(point)
    selectNode(item)
    if (position.x === item.position.x && position.y === item.position.y) return
    if (item.builtIn === undefined) updateStep(id, { position })
    else changeGraph({ positions: { ...positions, [item.builtIn]: position } })
  }
  const resize = (id: string, width: number, point?: Position) => {
    const item = display.find((item) => item.id === id)
    if (!item) return
    const nextWidth = clampWidth(width)
    const nextPosition = point ? clampPosition(point) : item.position
    selectNode(item)
    if (
      nextWidth === item.width &&
      nextPosition.x === item.position.x &&
      nextPosition.y === item.position.y
    )
      return
    const storedWidth = nextWidth === nodeWidth ? undefined : nextWidth
    if (item.builtIn === undefined) {
      updateStep(id, { width: storedWidth, position: nextPosition })
    } else {
      const updatedWidths = { ...widths }
      if (storedWidth === undefined) delete updatedWidths[item.builtIn]
      else updatedWidths[item.builtIn] = storedWidth
      changeGraph({
        positions: { ...positions, [item.builtIn]: nextPosition },
        widths: Object.keys(updatedWidths).length ? updatedWidths : undefined,
      })
    }
  }

  return (
    <section
      ref={editor}
      tabIndex={-1}
      aria-label="Workflow editor"
      className={`grid min-w-0 bg-surface ${
        workspace
          ? 'min-h-0 flex-1 grid-rows-[minmax(0,1.3fr)_minmax(0,1fr)] @min-[48rem]:grid-cols-[minmax(0,1fr)_0.5rem_var(--inspector-width)] @min-[48rem]:grid-rows-1'
          : 'overflow-hidden rounded-lg border border-line'
      }`}
      style={
        workspace ? ({ '--inspector-width': `${inspectorWidth}%` } as CSSProperties) : undefined
      }
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.altKey ||
          event.shiftKey ||
          (event.target instanceof Element &&
            event.target.closest('input, textarea, select, [contenteditable="true"]'))
        )
          return
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && previous) {
          event.preventDefault()
          undo()
        } else if (
          !event.ctrlKey &&
          !event.metaKey &&
          (event.key === 'Delete' || event.key === 'Backspace') &&
          canDisconnect
        ) {
          event.preventDefault()
          disconnect()
        }
      }}
    >
      <WorkflowViewport
        bounds={bounds}
        onConnect={({ id, index }, target) => {
          const item = nodeById.get(id)
          const outcome = item?.ports[index]
          if (item && outcome && changeTarget(item, outcome, target)) {
            setSelected({ id })
          }
        }}
        onMove={move}
        onResize={resize}
        widthRange={widthRange}
        workspace={workspace}
        actions={(fit) => (
          <>
            <button
              type="button"
              className={secondary}
              aria-label="Add step"
              disabled={steps.length >= MAX_WORKFLOW_CUSTOM_STEPS}
              onClick={() => {
                addStep()
                fit()
              }}
            >
              + Add step
            </button>
            <button
              type="button"
              className={secondary}
              disabled={!canDisconnect}
              onClick={disconnect}
            >
              Delete connection
            </button>
            <button type="button" className={secondary} disabled={!previous} onClick={undo}>
              Undo
            </button>
            <button
              type="button"
              className={secondary}
              onClick={() => {
                resetLayout()
                fit()
              }}
            >
              Reset layout
            </button>
          </>
        )}
      >
        {(preview, { beginMove, beginResize, beginConnection, leaveFit }) => {
          const connection = preview?.kind === 'connect' ? preview : undefined
          const sourceNode = connection && nodeById.get(connection.id)
          const source = connection && sourceNode?.ports[connection.index]
          const allowed = sourceNode && source ? choicesFor(sourceNode, source) : []
          const hovered = allowed.find((id) => id === connection?.target)
          const positionById = new Map(
            display.map((item) => [
              item.id,
              (preview?.kind === 'move' || preview?.kind === 'resize') && preview.id === item.id
                ? clampPosition(preview.position)
                : item.position,
            ]),
          )
          const widthById = new Map(
            display.map((item) => [
              item.id,
              preview?.kind === 'resize' && preview.id === item.id
                ? clampWidth(preview.width)
                : item.width,
            ]),
          )
          const rectangles = sandboxImages.length
            ? display.map(({ id, position, ports, custom, width }) => {
                const { x, y } = positionById.get(id) ?? position
                return {
                  id,
                  image: custom?.sandboxImage,
                  left: x,
                  top: y,
                  right: x + (widthById.get(id) ?? width),
                  bottom: y + nodeHeight(ports),
                }
              })
            : []
          const frames = sandboxImages.flatMap((image) => {
            const members = rectangles.filter((item) => item.image === image)
            const box = {
              id: image,
              image,
              left: Math.min(...members.map(({ left }) => left)),
              top: Math.min(...members.map(({ top }) => top)),
              right: Math.max(...members.map(({ right }) => right)),
              bottom: Math.max(...members.map(({ bottom }) => bottom)),
            }
            return rectangles.some(
              (item) =>
                item.image !== image &&
                item.left < box.right + sandboxPad &&
                item.top < box.bottom + sandboxPad &&
                item.right > box.left - sandboxPad &&
                item.bottom > box.top - 2 * sandboxPad,
            )
              ? members
              : [box]
          })
          const from = connection && positionById.get(connection.id)
          const to = hovered && positionById.get(hovered)
          return (
            <>
              {frames.map(({ id, image, left, top, right, bottom }) => (
                <div
                  key={id}
                  className="absolute rounded-lg border border-sky-edge bg-sky-soft"
                  style={{
                    left: left - sandboxPad,
                    top: top - 2 * sandboxPad,
                    width: right - left + 2 * sandboxPad,
                    height: bottom - top + 3 * sandboxPad,
                  }}
                >
                  <span className="block truncate px-2 py-0.5 text-xs font-medium text-sky-ink">
                    Sandbox: {image}
                  </span>
                </div>
              ))}
              <svg width="1" height="1" className="absolute top-0 left-0 overflow-visible">
                <title>Workflow connections</title>
                <defs>
                  <marker
                    id={marker}
                    viewBox="0 0 8 8"
                    markerWidth="7"
                    markerHeight="7"
                    refX="8"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M 0 0 L 8 4 L 0 8 Z" fill="context-stroke" />
                  </marker>
                </defs>
                {display.flatMap((item) =>
                  item.ports.map((outcome, index) => {
                    const { id, ports } = item
                    const targetId = targetFor(item, outcome)
                    if (targetId === undefined) return null
                    const fromPosition = positionById.get(id)
                    const toPosition = positionById.get(targetId)
                    if (!fromPosition || !toPosition) return null
                    const wire = connectionWire(
                      outlet(fromPosition, ports, index, widthById.get(id) ?? item.width),
                      inlet(toPosition),
                    )
                    const selected = id === selectedId && selection.index === index
                    const wireSelection = { id, index, wire: true }
                    return (
                      <g key={`${id}:${portKey(outcome)}`}>
                        {/* biome-ignore lint/a11y/useSemanticElements: The curved SVG hit area cannot be a native button. */}
                        <path
                          d={wire}
                          role="button"
                          tabIndex={0}
                          aria-label={`Select connection from ${item.title} (${outcome.label}) to ${nodeById.get(targetId)?.title ?? targetId}`}
                          aria-pressed={selected}
                          className="peer cursor-pointer [pointer-events:stroke]"
                          fill="none"
                          stroke="transparent"
                          strokeWidth={14}
                          vectorEffect="non-scaling-stroke"
                          onClick={(event) => {
                            event.currentTarget.focus()
                            setSelected(wireSelection)
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== 'Enter' && event.key !== ' ') return
                            event.preventDefault()
                            setSelected(wireSelection)
                          }}
                        />
                        <path
                          d={wire}
                          className={`${tone[outcome.tone]} peer-hover:[stroke-width:3] peer-focus-visible:[stroke-width:3]`}
                          fill="none"
                          opacity={connection?.id === id && connection.index === index ? 0.3 : 1}
                          strokeWidth={selected ? 3 : 1.5}
                          markerEnd={`url(#${marker})`}
                        />
                      </g>
                    )
                  }),
                )}
                {connection && sourceNode && source && from && (
                  <path
                    d={connectionWire(
                      outlet(
                        from,
                        sourceNode.ports,
                        connection.index,
                        widthById.get(sourceNode.id) ?? sourceNode.width,
                      ),
                      to ? inlet(to) : connection.point,
                    )}
                    className={tone[source.tone]}
                    fill="none"
                    strokeWidth={2}
                    strokeDasharray={hovered === undefined ? '4 3' : undefined}
                    markerEnd={`url(#${marker})`}
                  />
                )}
              </svg>
              {display.map((item) => {
                const { id, kind, ports, title } = item
                const discussion = kind === 'agent' && item.custom?.discussion !== undefined
                const { x, y } = positionById.get(id) ?? item.position
                const width = widthById.get(id) ?? item.width
                const connectable = choices.includes(id)
                const acceptsDrop = allowed.includes(id)
                const portRows = hasPortRows(ports)
                const showKind =
                  !portRows ||
                  kind === 'workflow' ||
                  kind === 'atom' ||
                  (kind === 'agent' && item.custom)
                const pill = kind === 'entry' || (kind === 'terminal' && !portRows)
                const shape = pill ? 'rounded-full' : 'rounded-lg'
                const resizeBar = pill ? 'after:inset-y-3' : 'after:inset-y-1'
                return (
                  <div
                    key={id}
                    style={{
                      left: x,
                      top: y,
                      width,
                      zIndex:
                        (preview?.kind === 'move' || preview?.kind === 'resize') &&
                        preview.id === id
                          ? 1
                          : 0,
                    }}
                    className={`pointer-events-auto absolute border bg-raised shadow-sm ${shape} ${
                      (connection ? acceptsDrop : connectable)
                        ? 'border-sky-ink'
                        : selectedId === id
                          ? 'border-amber-ink'
                          : item.builtIn && portRows
                            ? 'border-amber-edge'
                            : 'border-line-strong'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      title="Drag to resize step"
                      className={`absolute inset-y-1 -left-1.5 z-[5] w-3 touch-none cursor-ew-resize after:pointer-events-none after:absolute ${resizeBar} after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:rounded-full after:bg-transparent hover:after:bg-amber-ink`}
                      onPointerDown={(event) => {
                        event.stopPropagation()
                        beginResize(event, id, item.position, item.width, 'left')
                      }}
                    />
                    <hr
                      tabIndex={0}
                      aria-label={`Resize ${title}`}
                      aria-orientation="vertical"
                      aria-valuemin={MIN_WORKFLOW_NODE_WIDTH}
                      aria-valuemax={MAX_WORKFLOW_NODE_WIDTH}
                      aria-valuenow={width}
                      title="Drag to resize step"
                      className={`absolute inset-y-1 -right-1.5 z-[5] m-0 h-auto w-3 touch-none cursor-ew-resize border-0 bg-transparent outline-none after:pointer-events-none after:absolute ${resizeBar} after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:rounded-full after:bg-transparent hover:after:bg-amber-ink focus-visible:after:bg-amber-ink`}
                      onPointerDown={(event) => {
                        event.stopPropagation()
                        beginResize(event, id, item.position, item.width, 'right')
                      }}
                      onKeyDown={(event) => {
                        if (event.altKey || event.ctrlKey || event.metaKey) return
                        let nextWidth: number
                        switch (event.key) {
                          case 'ArrowRight':
                            nextWidth = Math.min(MAX_WORKFLOW_NODE_WIDTH, width + 16)
                            break
                          case 'ArrowLeft':
                            nextWidth = Math.max(MIN_WORKFLOW_NODE_WIDTH, width - 16)
                            break
                          case 'Home':
                            nextWidth = nodeWidth
                            break
                          default:
                            return
                        }
                        event.preventDefault()
                        leaveFit()
                        resize(id, nextWidth)
                      }}
                    />
                    {kind !== 'entry' && (
                      <span
                        aria-hidden="true"
                        data-workflow-input={id}
                        style={{ top: inputCenter - 1 }}
                        className="absolute -left-px z-10 flex h-7 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center"
                      >
                        <span
                          className={`h-3.5 w-3.5 rounded-full border-2 ${
                            hovered === id
                              ? 'border-sky-ink bg-sky-ink'
                              : acceptsDrop
                                ? 'border-sky-ink bg-raised'
                                : 'border-fg-muted bg-raised'
                          }`}
                        />
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={
                        item.custom?.sandboxImage
                          ? `${title} (Runs in sandbox)`
                          : discussion
                            ? `${title} (Discussion)`
                            : title
                      }
                      aria-pressed={selectedId === id && selectedPort === undefined}
                      title={connectable ? `Connect ${selectedPort?.label} to ${title}` : title}
                      className={`flex w-full cursor-grab flex-col items-center justify-center ${shape} px-1 text-sm font-medium text-fg-strong hover:bg-raised-strong active:cursor-grabbing ${
                        portRows ? 'h-[38px]' : 'h-[60px]'
                      }`}
                      onPointerDown={(event) => beginMove(event, id, item.position)}
                      onClick={() => {
                        if (selectedItem && selectedPort && connectable) {
                          changeTarget(selectedItem, selectedPort, id)
                        }
                        selectNode(item)
                      }}
                      onKeyDown={(event) => {
                        const delta = moveKeys[event.key]
                        if (!delta) return
                        event.preventDefault()
                        leaveFit()
                        move(id, { x: x + delta.x, y: y + delta.y })
                      }}
                    >
                      <span className="w-full truncate">{title}</span>
                      {item.custom?.sandboxImage && (
                        <span className="font-mono text-[10px] uppercase text-sky-ink">
                          Sandbox
                        </span>
                      )}
                      {!item.custom?.sandboxImage && showKind && isEditableStepKind(kind) && (
                        <span className="font-mono text-[10px] uppercase text-fg-faint">
                          {discussion ? 'Discussion' : kindLabel[kind]}
                        </span>
                      )}
                    </button>
                    {ports.length > 0 && (
                      <div className={portRows ? 'space-y-1 px-2 pb-2 pt-0.5' : undefined}>
                        {ports.map((outcome, index) => {
                          const key = portKey(outcome)
                          const label =
                            (connectionDrafts[id]?.[key] ?? outcome.label).trim() ||
                            'Unnamed connection'
                          const canConnect = choicesFor(item, outcome).length > 0
                          const selected = selectedId === id && selection.index === index
                          const rename = () => {
                            selectNode(item)
                            requestAnimationFrame(() => {
                              const field = connectionFields.current[key]
                              field?.focus()
                              field?.select()
                            })
                          }
                          return (
                            <div
                              key={key}
                              className={
                                portRows || (!canConnect && kind !== 'entry' && !outcome.direct)
                                  ? `group flex h-5 items-center rounded border bg-sunken font-mono text-[10px] ${
                                      !canConnect
                                        ? 'border-line text-fg-muted'
                                        : selected
                                          ? 'border-amber-ink text-amber-ink'
                                          : 'border-amber-edge text-fg-muted hover:border-amber-ink'
                                    }`
                                  : undefined
                              }
                            >
                              {canConnect || item.custom || item.builtIn === 'start' ? (
                                <button
                                  type="button"
                                  aria-label={portRows ? label : `${title} output`}
                                  aria-pressed={canConnect ? selected : undefined}
                                  data-workflow-output={canConnect ? id : undefined}
                                  title={canConnect ? `Drag to connect: ${label}` : label}
                                  className={
                                    portRows
                                      ? `flex h-full min-w-0 flex-1 items-center px-1 text-left ${canConnect ? 'cursor-crosshair' : 'cursor-text'}`
                                      : 'absolute -right-px top-[30px] z-10 flex h-7 w-7 translate-x-1/2 -translate-y-1/2 cursor-crosshair items-center justify-center rounded-full'
                                  }
                                  onPointerDown={
                                    canConnect
                                      ? (event) => beginConnection(event, { id, index })
                                      : undefined
                                  }
                                  onClick={
                                    canConnect
                                      ? () => setSelected({ id, index })
                                      : item.custom && !outcome.direct
                                        ? rename
                                        : undefined
                                  }
                                  onDoubleClick={
                                    canConnect && item.custom && !outcome.direct
                                      ? rename
                                      : undefined
                                  }
                                >
                                  {portRows && <span className="truncate">{label}</span>}
                                  {(canConnect || !portRows) && (
                                    <span
                                      aria-hidden="true"
                                      style={
                                        portRows
                                          ? { top: outputCenter(ports, index) - 1 }
                                          : undefined
                                      }
                                      className={`h-3.5 w-3.5 rounded-full border-2 border-raised ring-1 ring-fg-muted ${
                                        portColor[outcome.tone]
                                      } ${
                                        portRows
                                          ? 'absolute -right-px z-10 translate-x-1/2 -translate-y-1/2'
                                          : ''
                                      }`}
                                    />
                                  )}
                                </button>
                              ) : (
                                <span className="flex-1 truncate px-1" title={label}>
                                  {label}
                                </span>
                              )}
                              {item.custom && !outcome.direct && (
                                <button
                                  type="button"
                                  aria-label={`Edit connection name: ${label}`}
                                  title="Edit connection name"
                                  className="mr-0.5 flex size-4 shrink-0 items-center justify-center rounded opacity-0 hover:bg-raised-strong group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                                  onClick={rename}
                                >
                                  <Pencil aria-hidden="true" className="size-3" />
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </>
          )
        }}
      </WorkflowViewport>
      {workspace && (
        <hr
          tabIndex={0}
          aria-label="Workflow inspector width"
          aria-controls={`${marker}-inspector`}
          aria-orientation="vertical"
          aria-valuemin={inspectorMin}
          aria-valuemax={inspectorMax}
          aria-valuenow={Math.round(inspectorWidth)}
          title="Drag to resize inspector"
          className="hidden h-full touch-none cursor-col-resize select-none border-t-0 border-l border-line hover:bg-raised-strong focus-visible:bg-raised-strong @min-[48rem]:block"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return
            inspectorDrag.current = { x: event.clientX, width: inspectorWidth }
            event.currentTarget.focus()
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            const drag = inspectorDrag.current
            const width = editor.current?.clientWidth
            if (!drag || !width || !event.currentTarget.hasPointerCapture(event.pointerId)) return
            const next = drag.width + ((drag.x - event.clientX) / width) * 100
            setInspectorWidth(Math.max(inspectorMin, Math.min(inspectorMax, next)))
          }}
          onLostPointerCapture={() => {
            inspectorDrag.current = null
          }}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return
            let width: number
            switch (event.key) {
              case 'ArrowLeft':
                width = Math.min(inspectorMax, inspectorWidth + 2)
                break
              case 'ArrowRight':
                width = Math.max(inspectorMin, inspectorWidth - 2)
                break
              case 'Home':
                width = inspectorMin
                break
              case 'End':
                width = inspectorMax
                break
              default:
                return
            }
            event.preventDefault()
            setInspectorWidth(width)
          }}
        />
      )}
      <section
        id={`${marker}-inspector`}
        aria-label="Workflow inspector"
        className={`flex min-w-0 flex-col gap-3 break-words border-t border-line px-4 py-3 ${
          workspace ? 'min-h-0 overflow-auto @min-[48rem]:border-t-0' : ''
        } ${selectedId === 'start' ? '[&>*:not(:first-child)]:hidden' : ''}`}
      >
        <div>
          {isEditableStepKind(selectedKind) && (
            <p className="font-mono text-xs uppercase text-fg-faint">{kindLabel[selectedKind]}</p>
          )}
          <h3 className="font-medium text-fg-strong">{selectedTitle}</h3>
          {selectedId === 'start' && (
            <p className="text-sm text-fg-muted">Add steps to build your workflow.</p>
          )}
          {selectedId === 'start' && (
            <label className="mt-2 block text-sm">
              Profile group
              <select
                className={input}
                value={workflow.profileGroup ?? ''}
                onChange={(event) =>
                  editWorkflow({ ...workflow, profileGroup: event.target.value || undefined })
                }
              >
                <option value="">None (repository harness)</option>
                {workflow.profileGroup !== undefined && group === undefined && (
                  <option value={workflow.profileGroup}>{workflow.profileGroup} (missing)</option>
                )}
                {groups.map(({ group_name }) => (
                  <option key={group_name} value={group_name}>
                    {group_name}
                  </option>
                ))}
              </select>
              <span className="text-fg-muted">
                Agent steps run on the profile their role maps to in this group.
              </span>
            </label>
          )}
          {standaloneLaunch && graph.customOnly && selectedId === 'start' && (
            <label className="mt-2 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={graph.createWorktree === true}
                onChange={(event) =>
                  changeGraph({ createWorktree: event.target.checked ? true : undefined })
                }
              />
              <span>
                Create a separate worktree
                <span className="block text-fg-muted">
                  Applies to runs from Tasks. Otherwise, steps run in the selected checkout.
                </span>
              </span>
            </label>
          )}
        </div>
        {custom ? (
          <fieldset className="space-y-2">
            {namedPorts?.length ? (
              <legend className="text-sm font-medium">Connections</legend>
            ) : null}
            {namedPorts?.map((port) => {
              const key = portKey(port)
              const fieldId = `${marker}-${key}`
              const draft = connectionDrafts[custom.id]?.[key] ?? port.label
              const name = draft.trim()
              const save = () => {
                if (!name || draft === port.label) return
                updateStep(custom.id, {
                  connectionNames: { ...custom.connectionNames, [key]: name },
                })
                clearConnectionDraft(custom.id, key)
              }
              return (
                <div key={key} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2">
                  <label htmlFor={fieldId} className="col-span-2 text-sm">
                    Connection name
                  </label>
                  <input
                    id={fieldId}
                    ref={(element) => {
                      if (element) connectionFields.current[key] = element
                      else delete connectionFields.current[key]
                    }}
                    className={input}
                    value={draft}
                    onChange={(event) =>
                      setConnectionDrafts({
                        ...connectionDrafts,
                        [custom.id]: {
                          ...connectionDrafts[custom.id],
                          [key]: event.target.value,
                        },
                      })
                    }
                    onBlur={save}
                  />
                  <button
                    type="button"
                    className={`${secondary} text-red-ink`}
                    aria-label={`Remove connection ${port.label}`}
                    onClick={() => removeConnection(custom, key)}
                  >
                    Remove
                  </button>
                </div>
              )
            })}
            {custom.kind !== 'recordDemo' && (
              <button type="button" className={secondary} onClick={() => addConnection(custom)}>
                Add connection
              </button>
            )}
          </fieldset>
        ) : selectedItem && selectedItem.ports.length > 0 ? (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Connections</legend>
            {selectedItem.ports.map((port, index) => (
              <label key={portKey(port)} className="block text-sm">
                {port.label}
                <select
                  className={input}
                  aria-label={port.label}
                  value={targetFor(selectedItem, port) ?? ''}
                  onFocus={() => setSelected({ id: selectedId, index })}
                  onChange={(event) => changeTarget(selectedItem, port, event.target.value)}
                >
                  {targetFor(selectedItem, port) === undefined && (
                    <option value="" disabled>
                      Not connected
                    </option>
                  )}
                  {choicesFor(selectedItem, port).map((id) => (
                    <option key={id} value={id}>
                      {nodeById.get(id)?.title ?? id}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
        ) : null}
        {!!blocks?.length && (
          <label className="block text-sm">
            Insert workflow
            <select
              className={input}
              value=""
              onChange={(event) => {
                const block = blocks.find(({ id }) => id === event.target.value)
                if (!block) return
                setInsertError('')
                insert(block.workflow)
              }}
            >
              <option value="">Choose a workflow to copy</option>
              {blocks.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        {insertError && (
          <p role="alert" className="text-sm text-red-ink">
            {insertError}
          </p>
        )}
        {custom && isEditableStepKind(custom.kind) && (
          <label className="block text-sm">
            Step type
            <select
              className={input}
              value={custom.kind}
              onChange={(event) => {
                const kind = event.target.value
                if (!isEditableStepKind(kind) || kind === custom.kind) return
                const automaticTitle = keepAutomaticTitle(custom)
                updateStep(custom.id, {
                  kind,
                  profile: kind === 'agent' ? custom.profile : undefined,
                  role: kind === 'agent' ? custom.role : undefined,
                  block: undefined,
                  sandboxImage: undefined,
                  continueOnFailure: undefined,
                  title: automaticTitle ? nextStepTitle(kind) : custom.title,
                })
              }}
            >
              {Object.entries(kindLabel).map(([kind, label]) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {sourceKind && custom && (
          <div className="text-sm">
            <label htmlFor={`${marker}-step-source`}>Source {sourceLabel}</label>
            <select
              id={`${marker}-step-source`}
              aria-describedby={`${marker}-step-source-help`}
              className={input}
              value={custom.block ? 'snapshot' : ''}
              onChange={(event) => selectSource(event.target.value)}
            >
              {custom.block ? (
                <option value="snapshot" disabled>
                  {custom.block.name}
                </option>
              ) : (
                <option value="" disabled>
                  {sourceKind === 'atom'
                    ? 'Choose an atom'
                    : sourceGroups[0]?.options.length
                      ? 'Choose a saved workflow'
                      : 'No saved workflows available'}
                </option>
              )}
              {sourceGroups.map(({ heading, options }) => {
                const items = options.map(({ id, name, block }) => (
                  <option key={id} value={id} disabled={block === undefined}>
                    {name}
                    {block === undefined && ' (unavailable)'}
                  </option>
                ))
                return heading ? (
                  <optgroup key={heading} label={heading}>
                    {items}
                  </optgroup>
                ) : (
                  items
                )
              })}
            </select>
            <p id={`${marker}-step-source-help`} className="text-fg-muted">
              This step uses a copy of the source as it was when selected.
            </p>
          </div>
        )}
        {custom?.kind === 'agent' && (
          <div className="text-sm">
            <label htmlFor={`${marker}-execution-mode`}>Execution mode</label>
            <select
              id={`${marker}-execution-mode`}
              className={input}
              aria-describedby={custom.discussion ? `${marker}-execution-mode-help` : undefined}
              value={custom.discussion ?? 'once'}
              onChange={(event) => {
                const mode = event.target.value
                updateStep(custom.id, {
                  continueOnFailure: undefined,
                  discussion:
                    mode === 'read-only' || (mode === 'workspace-write' && graph.customOnly)
                      ? mode
                      : undefined,
                })
              }}
            >
              <option value="once">One-shot Agent</option>
              <option value="read-only">Discussion (read-only)</option>
              {graph.customOnly && (
                <option value="workspace-write">Discussion (workspace write)</option>
              )}
            </select>
            {custom.discussion && (
              <p id={`${marker}-execution-mode-help`} className="text-fg-muted">
                The agent waits for an opening message in the task's Run tab.
              </p>
            )}
          </div>
        )}
        {custom?.kind === 'agent' &&
          roleField(custom.role, (role) => updateStep(custom.id, { role }))}
        {roleNode !== undefined &&
          roleField(workflow.roles?.[roleNode], (role) =>
            editWorkflow({ ...workflow, roles: { ...workflow.roles, [roleNode]: role } }),
          )}
        {custom?.kind === 'agent' && (
          <div className="text-sm">
            <label htmlFor={`${marker}-profile`}>Profile</label>
            <select
              id={`${marker}-profile`}
              className={input}
              value={custom.profile ?? ''}
              onChange={(event) => {
                const next = event.target.value
                updateStep(custom.id, { profile: next === '' ? undefined : next })
              }}
            >
              <option value="">
                {group === undefined ? 'Default (repository harness)' : 'From role'}
              </option>
              {custom.profile !== undefined &&
                !profiles.some(({ profile_name }) => profile_name === custom.profile) && (
                  <option value={custom.profile}>{custom.profile} (missing)</option>
                )}
              {profiles.map((profile) => (
                <option key={profile.profile_name} value={profile.profile_name}>
                  {profile.profile_name} ({profile.harness}, {profile.model})
                </option>
              ))}
            </select>
          </div>
        )}
        <label className="block text-sm">
          Step title
          <input
            ref={titleField}
            className={input}
            placeholder={custom ? undefined : node.title}
            value={custom?.title ?? titles?.[builtIn] ?? ''}
            onChange={(event) => changeTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault()
            }}
          />
        </label>
        {!custom && node.description && <p className="text-sm text-fg-muted">{node.description}</p>}
        {!taskRunner && !custom && builtIn === 'start' && (
          <label className="block text-sm">
            Required inputs (one name per line)
            <textarea
              className={input}
              rows={3}
              placeholder={'XYZ\nBRANCH'}
              value={workflow.inputs?.join('\n') ?? ''}
              onChange={(event) =>
                editWorkflow({ ...workflow, inputs: event.target.value.split('\n') })
              }
            />
            <span className="text-fg-muted">
              Use uppercase letters, digits and underscores, starting with a letter. System names
              such as PATH and AMAGI_ names are reserved. Use BRANCH for the merge request source
              branch.
            </span>
          </label>
        )}
        {custom?.kind === 'openMergeRequest' && (
          <p className="text-sm text-fg-muted">
            Open a merge request from BRANCH into the repository base branch. Declare BRANCH in
            Start. The step fails if there are no changes.
          </p>
        )}
        {custom?.kind === 'closeIssue' && (
          <p className="text-sm text-fg-muted">Close the Beads issue that started this workflow.</p>
        )}
        {custom?.kind === 'recordDemo' && (
          <p className="text-sm text-fg-muted">Record on a task with a clean worktree.</p>
        )}
        {(custom?.kind === 'agent' ||
          custom?.kind === 'human' ||
          custom?.kind === 'recordDemo' ||
          prompt !== undefined) && (
          <label className="flex grow flex-col text-sm">
            {custom?.kind === 'human' ? 'Instructions for operator' : 'Agent instructions'}
            <textarea
              placeholder={
                custom?.kind === 'agent' ? 'Describe what this step should do.' : undefined
              }
              className={`${input} min-h-32 grow`}
              rows={6}
              value={custom?.prompt ?? (prompt === undefined ? '' : workflow[prompt])}
              onChange={(event) => {
                const value = event.target.value
                if (custom) updateStep(custom.id, { prompt: value })
                else if (prompt !== undefined) editWorkflow({ ...workflow, [prompt]: value })
              }}
            />
          </label>
        )}
        {canSandbox && custom && (
          <label className="block text-sm">
            Sandbox image (optional)
            <input
              className={input}
              list={`${marker}-sandbox-images`}
              maxLength={255}
              placeholder="Local Podman image"
              value={custom.sandboxImage ?? ''}
              onChange={(event) =>
                updateStep(custom.id, { sandboxImage: event.target.value || undefined })
              }
            />
            <datalist id={`${marker}-sandbox-images`}>
              {sandboxImages.map((image) => (
                <option key={image} value={image} />
              ))}
            </datalist>
            <span className="text-fg-muted">
              Consecutive steps using the same image share a container. No network or host mounts.
            </span>
          </label>
        )}
        {custom?.kind === 'terminal' && (
          <>
            <label className="block text-sm">
              Description
              <textarea
                className={input}
                rows={3}
                placeholder="Explain what this command does or what to check."
                value={custom.description ?? ''}
                onChange={(event) => updateStep(custom.id, { description: event.target.value })}
              />
            </label>

            <label className="block text-sm">
              Shell command
              <textarea
                className={input}
                rows={4}
                value={custom.command ?? ''}
                onChange={(event) => updateStep(custom.id, { command: event.target.value })}
                aria-required
              />
            </label>
          </>
        )}
        {custom ? (
          <button
            type="button"
            className={`${secondary} self-start text-red-ink`}
            onClick={() => removeStep(custom)}
          >
            Remove step
          </button>
        ) : (
          builtIn === 'review' && (
            <label className="block text-sm">
              Maximum review rounds
              <input
                className={input}
                type="number"
                value={workflow.maxReviewRounds || ''}
                min={1}
                max={MAX_WORKFLOW_REVIEW_ROUNDS}
                onChange={(event) =>
                  editWorkflow({ ...workflow, maxReviewRounds: Number(event.target.value) })
                }
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.preventDefault()
                }}
              />
            </label>
          )
        )}
        {children}
      </section>
    </section>
  )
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
