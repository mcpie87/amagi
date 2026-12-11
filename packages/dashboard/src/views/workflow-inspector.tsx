import type { ProfileGroupConfig } from '@amagi/core/config'
import { MAX_WORKFLOW_REVIEW_ROUNDS } from '@amagi/core/workflow-schema'
import { input, secondary } from './settings-ui.tsx'
import type { useWorkflowEditorActions } from './workflow-editor-actions.ts'
import type { useWorkflowEditorState } from './workflow-editor-state.ts'
import { isEditableStepKind, kindLabel, portKey } from './workflow-model.ts'

function WorkflowRoleField({
  marker,
  role,
  roles,
  group,
  onChange,
}: {
  marker: string
  role: string | undefined
  roles: string[]
  group: ProfileGroupConfig | undefined
  onChange: (role: string | undefined) => void
}) {
  return (
    <div className="text-sm">
      <label htmlFor={`${marker}-role`}>Role</label>
      <select
        id={`${marker}-role`}
        className={input}
        value={role ?? ''}
        onChange={(event) => onChange(event.target.value || undefined)}
      >
        <option value="">None</option>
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
          role === undefined || (group !== undefined && group.roles[role] === undefined)
            ? 'text-red-ink'
            : 'text-fg-muted'
        }
      >
        {role === undefined
          ? 'Select a role; the workflow cannot start without one.'
          : group === undefined
            ? 'Roles apply once Start selects a profile group.'
            : group.roles[role] === undefined
              ? `${group.group_name} has no profile for ${role}; the run will stop here.`
              : `Runs on ${group.roles[role]} in ${group.group_name}. Node runs use their Worker.`}
      </p>
    </div>
  )
}

export function WorkflowInspector({
  state,
  actions,
  marker,
  workspace,
  standaloneLaunch,
  taskRunner,
}: {
  state: ReturnType<typeof useWorkflowEditorState>
  actions: ReturnType<typeof useWorkflowEditorActions>
  marker: string
  workspace: boolean
  standaloneLaunch: boolean
  taskRunner: boolean
}) {
  const { workflow, custom, builtIn, node, prompt, selectedId, selectedKind } = state
  const { selectedTitle, selectedItem, namedPorts, nodeById, groups, group, profiles } = state
  const { incomplete, connectionDrafts, connectionFields, titleField, sourceKind } = state
  const { sourceLabel, sourceGroups, blocks, insertError, editWorkflow, changeGraph } = state
  const { updateStep, changeTitle, targetFor, choicesFor, setSelected, roles } = state
  const { roleNode, titles, canSandbox, sandboxImages, graph, setConnectionDrafts } = state
  const { setInsertError, keepAutomaticTitle, nextStepTitle } = state
  const {
    removeStep,
    removeConnection,
    addConnection,
    clearConnectionDraft,
    selectSource,
    insert,
    changeTarget,
  } = actions
  return (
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
              <option value="">None</option>
              {workflow.profileGroup !== undefined && group === undefined && (
                <option value={workflow.profileGroup}>{workflow.profileGroup} (missing)</option>
              )}
              {groups.map(({ group_name }) => (
                <option key={group_name} value={group_name}>
                  {group_name}
                </option>
              ))}
            </select>
            <span className={incomplete?.profileGroup ? 'text-red-ink' : 'text-fg-muted'}>
              Agent steps run on the profile their role maps to in this group.
              {incomplete?.profileGroup && ' The workflow cannot start without one.'}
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
          {namedPorts?.length ? <legend className="text-sm font-medium">Connections</legend> : null}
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
                  onChange={(event) => {
                    const value = event.target.value
                    setConnectionDrafts((prev) => ({
                      ...prev,
                      [custom.id]: { ...prev[custom.id], [key]: value },
                    }))
                  }}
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
          <button type="button" className={secondary} onClick={() => addConnection(custom)}>
            Add connection
          </button>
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
      {custom?.kind === 'agent' && (
        <WorkflowRoleField
          marker={marker}
          role={custom.role}
          roles={roles}
          group={group}
          onChange={(role) => updateStep(custom.id, { role })}
        />
      )}
      {roleNode !== undefined && (
        <WorkflowRoleField
          marker={marker}
          role={workflow.roles?.[roleNode]}
          roles={roles}
          group={group}
          onChange={(role) =>
            editWorkflow({
              ...workflow,
              roles: { ...workflow.roles, [roleNode]: role },
            })
          }
        />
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
            <option value="">From role</option>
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
            Use uppercase letters, digits and underscores, starting with a letter. System names such
            as PATH and AMAGI_ names are reserved. Use BRANCH for the merge request source branch.
          </span>
        </label>
      )}
      {custom?.kind === 'openMergeRequest' && (
        <p className="text-sm text-fg-muted">
          Open a merge request from BRANCH into the repository base branch. Declare BRANCH in Start.
          The step fails if there are no changes.
        </p>
      )}
      {custom?.kind === 'closeIssue' && (
        <p className="text-sm text-fg-muted">Close the Beads issue that started this workflow.</p>
      )}
      {(custom?.kind === 'agent' || custom?.kind === 'human' || prompt !== undefined) && (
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
    </section>
  )
}
