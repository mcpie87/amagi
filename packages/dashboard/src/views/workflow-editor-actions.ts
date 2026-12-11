import type { TaskWorkflow } from '@amagi/core/workflow'
import type { WorkflowCustomStep, WorkflowRoute } from '@amagi/core/workflow-schema'
import { MAX_WORKFLOW_CUSTOM_STEPS } from '@amagi/core/workflow-schema'
import { copyWorkflowSteps } from './workflow-copy.ts'
import type { useWorkflowEditorState } from './workflow-editor-state.ts'
import {
  type CanvasNode,
  clampPosition,
  clampWidth,
  nodeHeight,
  nodeIds,
  nodes,
  nodeWidth,
  type Port,
  type Position,
  portsFor,
  readWorkflow,
  stepPorts,
  stepPosition,
  wiringOutcome,
} from './workflow-model.ts'
import { newTaskWorkflow, stepId } from './workflow-templates.ts'

export function useWorkflowEditorActions(state: ReturnType<typeof useWorkflowEditorState>) {
  const { workflow, graph, steps, routes, positions, widths, custom, builtIn, display } = state
  const { selectedItem, selectedPort, selection, showBuiltIns, sourceGroups } = state
  const { sandboxImages, connectionDrafts, editor, titleField, connectionFields } = state
  const { automaticStepTitles, insertOutcome, insertConnection, insertPort } = state
  const { insertRoute, insertAfter, useAsBase, choicesFor, targetFor, editWorkflow } = state
  const { changeGraph, updateStep, selectNode, setSelected, setInsertError } = state
  const { setConnectionDrafts, keepAutomaticTitle, nextStepTitle } = state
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

  return {
    addStep,
    removeStep,
    resetLayout,
    selectSource,
    insert,
    choices,
    canDisconnect,
    disconnect,
    changeTarget,
    addConnection,
    clearConnectionDraft,
    removeConnection,
    bounds,
    move,
    resize,
  }
}
