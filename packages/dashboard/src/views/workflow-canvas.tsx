import { MAX_WORKFLOW_NODE_WIDTH, MIN_WORKFLOW_NODE_WIDTH } from '@amagi/core/workflow-schema'
import { Pencil } from 'lucide-react'
import type { useWorkflowEditorActions } from './workflow-editor-actions.ts'
import type { useWorkflowEditorState } from './workflow-editor-state.ts'
import {
  clampPosition,
  clampWidth,
  connectionWire,
  hasPortRows,
  inlet,
  inputCenter,
  isEditableStepKind,
  kindLabel,
  moveKeys,
  nodeHeight,
  nodeWidth,
  outlet,
  outputCenter,
  portColor,
  portKey,
  tone,
} from './workflow-model.ts'
import type { Preview, WorkflowControls } from './workflow-viewport.tsx'

export function WorkflowCanvas({
  state,
  actions,
  preview,
  controls,
  marker,
}: {
  state: ReturnType<typeof useWorkflowEditorState>
  actions: ReturnType<typeof useWorkflowEditorActions>
  preview: Preview | undefined
  controls: WorkflowControls
  marker: string
}) {
  const { display, nodeById, sandboxImages, selectedId, selection, selectedItem } = state
  const { selectedPort, incomplete, choicesFor, targetFor, setSelected, selectNode } = state
  const { connectionDrafts, connectionFields } = state
  const { choices, changeTarget, move, resize } = actions
  const { beginMove, beginResize, beginConnection, leaveFit } = controls
  const sandboxPad = sandboxImages.length ? 12 : 0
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
      preview?.kind === 'resize' && preview.id === item.id ? clampWidth(preview.width) : item.width,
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
          !portRows || kind === 'workflow' || kind === 'atom' || (kind === 'agent' && item.custom)
        const pill = kind === 'entry' || (kind === 'terminal' && !portRows)
        const shape = pill ? 'rounded-full' : 'rounded-lg'
        const resizeBar = pill ? 'after:inset-y-3' : 'after:inset-y-1'
        const needs =
          id === 'start'
            ? incomplete?.profileGroup && 'Needs a profile group'
            : incomplete?.steps.includes(id) && 'Needs a role'
        return (
          <div
            key={id}
            style={{
              left: x,
              top: y,
              width,
              zIndex:
                (preview?.kind === 'move' || preview?.kind === 'resize') && preview.id === id
                  ? 1
                  : 0,
            }}
            className={`pointer-events-auto absolute border bg-raised shadow-sm ${shape} ${
              (connection ? acceptsDrop : connectable)
                ? 'border-sky-ink'
                : selectedId === id
                  ? 'border-amber-ink'
                  : needs
                    ? 'border-red-ink'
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
                const nextWidths: Record<string, number> = {
                  ArrowRight: Math.min(MAX_WORKFLOW_NODE_WIDTH, width + 16),
                  ArrowLeft: Math.max(MIN_WORKFLOW_NODE_WIDTH, width - 16),
                  Home: nodeWidth,
                }
                const nextWidth = nextWidths[event.key]
                if (nextWidth === undefined) return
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
              aria-label={`${
                item.custom?.sandboxImage
                  ? `${title} (Runs in sandbox)`
                  : discussion
                    ? `${title} (Discussion)`
                    : title
              }${needs ? ` (${needs})` : ''}`}
              aria-pressed={selectedId === id && selectedPort === undefined}
              title={
                connectable
                  ? `Connect ${selectedPort?.label} to ${title}`
                  : needs
                    ? `${title} (${needs})`
                    : title
              }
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
                <span className="font-mono text-[10px] uppercase text-sky-ink">Sandbox</span>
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
                    (connectionDrafts[id]?.[key] ?? outcome.label).trim() || 'Unnamed connection'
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
                            canConnect && item.custom && !outcome.direct ? rename : undefined
                          }
                        >
                          {portRows && <span className="truncate">{label}</span>}
                          {(canConnect || !portRows) && (
                            <span
                              aria-hidden="true"
                              style={portRows ? { top: outputCenter(ports, index) - 1 } : undefined}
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
}
