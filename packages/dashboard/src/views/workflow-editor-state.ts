import type { ProfileConfig, ProfileGroupConfig } from '@amagi/core/config'
import {
  incompleteWorkflow,
  issueWorkflowSteps,
  usesIssueWorkflowFeatures,
  workflowAtom,
  workflowBlock,
  workflowRouteChoices,
  workflowStepChoices,
} from '@amagi/core/workflow'
import {
  supportsCustomSteps,
  WORKFLOW_ROLE_NODES,
  type WorkflowCustomStep,
  type WorkflowGraph,
  type WorkflowNode,
  workflowNodeKinds,
} from '@amagi/core/workflow-schema'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import type { SavedWorkflow } from '../workflows-api.ts'
import {
  builtInTarget,
  type CanvasNode,
  type EditableStepKind,
  isEditableStepKind,
  kindLabel,
  nodeIds,
  nodes,
  nodeWidth,
  normalizeDiscussion,
  type Port,
  portsFor,
  type Selection,
  stepPorts,
  type WorkflowDraft,
  wiringOutcome,
  workflowEditorMode,
} from './workflow-model.ts'
import { atomCatalog } from './workflow-templates.ts'

type EditorSnapshot = { workflow: WorkflowDraft; selection: Selection }

export function useWorkflowEditorState({
  workflow,
  library,
  workflowId,
  taskRunner = false,
  onChange,
}: {
  workflow: WorkflowDraft
  library?: readonly SavedWorkflow[] | undefined
  workflowId?: string | undefined
  taskRunner?: boolean
  onChange: (workflow: WorkflowDraft) => void
}) {
  const { issueMode, showBuiltIns } = workflowEditorMode(workflow.graph, taskRunner)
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
  const incomplete = incompleteWorkflow(workflow)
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
  const insertSteps =
    insertOutcome !== undefined || (insertRoute !== undefined && supportsCustomSteps(insertRoute))
  const blocks =
    !taskRunner && insertPort && (useAsBase || insertSteps)
      ? library?.filter(
          ({ id, workflow: block }) =>
            id !== workflowId &&
            block.graph.steps?.every(({ kind }) => isEditableStepKind(kind)) !== false &&
            (useAsBase ||
              (insertSteps &&
                (issueMode || !usesIssueWorkflowFeatures(block)) &&
                issueWorkflowSteps(block.graph) !== undefined)),
        )
      : undefined

  return {
    workflow,
    issueMode,
    showBuiltIns,
    selection,
    setSelected,
    previous,
    undo,
    insertError,
    setInsertError,
    profiles,
    roles,
    groups,
    editor,
    marker,
    titleField,
    automaticStepTitles,
    connectionFields,
    connectionDrafts,
    setConnectionDrafts,
    graph,
    positions,
    routes,
    steps,
    titles,
    widths,
    selectedId,
    builtIn,
    node,
    custom,
    canSandbox,
    sandboxImages,
    sourceKind,
    sourceLabel,
    sourceGroups,
    keepAutomaticTitle,
    selectedKind,
    prompt,
    roleNode,
    group,
    incomplete,
    titleFor,
    editWorkflow,
    changeGraph,
    selectNode,
    updateStep,
    changeTitle,
    nextStepTitle,
    allNodes,
    display,
    nodeById,
    selectedItem,
    namedPorts,
    selectedTitle,
    selectedPort,
    choicesFor,
    targetFor,
    insertRoute,
    insertConnection,
    insertOutcome,
    insertPort,
    insertAfter,
    useAsBase,
    blocks,
  }
}
