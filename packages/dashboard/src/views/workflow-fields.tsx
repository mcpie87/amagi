import { MAX_WORKFLOW_CUSTOM_STEPS } from '@amagi/core/workflow-schema'
import { type CSSProperties, useRef, useState } from 'react'
import type { SavedWorkflow } from '../workflows-api.ts'
import { secondary } from './settings-ui.tsx'
import { WorkflowCanvas } from './workflow-canvas.tsx'
import { useWorkflowEditorActions } from './workflow-editor-actions.ts'
import { useWorkflowEditorState } from './workflow-editor-state.ts'
import { WorkflowInspector } from './workflow-inspector.tsx'
import { type WorkflowDraft, widthRange } from './workflow-model.ts'
import { WorkflowViewport } from './workflow-viewport.tsx'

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
}: {
  workflow: WorkflowDraft
  library?: readonly SavedWorkflow[] | undefined
  workflowId?: string | undefined
  onChange: (workflow: WorkflowDraft) => void
  workspace?: boolean
  standaloneLaunch?: boolean
  taskRunner?: boolean
}) {
  const state = useWorkflowEditorState({ workflow, library, workflowId, taskRunner, onChange })
  const actions = useWorkflowEditorActions(state)
  const [inspectorWidth, setInspectorWidth] = useState(32)
  const inspectorDrag = useRef<{ x: number; width: number }>(null)
  const { previous, undo, marker, editor, steps, nodeById, setSelected } = state
  const { addStep, bounds, canDisconnect, changeTarget, disconnect, move, resetLayout, resize } =
    actions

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
            {[
              {
                label: '+ Add step',
                ariaLabel: 'Add step',
                disabled: steps.length >= MAX_WORKFLOW_CUSTOM_STEPS,
                onClick: () => {
                  addStep()
                  fit()
                },
              },
              { label: 'Delete connection', disabled: !canDisconnect, onClick: disconnect },
              { label: 'Undo', disabled: !previous, onClick: undo },
              {
                label: 'Reset layout',
                onClick: () => {
                  resetLayout()
                  fit()
                },
              },
            ].map((button) => (
              <button
                key={button.label}
                type="button"
                className={secondary}
                aria-label={button.ariaLabel}
                disabled={button.disabled}
                onClick={button.onClick}
              >
                {button.label}
              </button>
            ))}
          </>
        )}
      >
        {(preview, controls) => (
          <WorkflowCanvas
            state={state}
            actions={actions}
            preview={preview}
            controls={controls}
            marker={marker}
          />
        )}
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
            const widths: Record<string, number> = {
              ArrowLeft: Math.min(inspectorMax, inspectorWidth + 2),
              ArrowRight: Math.max(inspectorMin, inspectorWidth - 2),
              Home: inspectorMin,
              End: inspectorMax,
            }
            const width = widths[event.key]
            if (width === undefined) return
            event.preventDefault()
            setInspectorWidth(width)
          }}
        />
      )}
      <WorkflowInspector
        state={state}
        actions={actions}
        marker={marker}
        workspace={workspace}
        standaloneLaunch={standaloneLaunch}
        taskRunner={taskRunner}
      />
    </section>
  )
}
