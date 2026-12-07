import { nodeWorkerChoices } from '@amagi/core/node-operator-api'
import type { NodeAssignment } from '@amagi/core/run-service'
import { usesIssueWorkflowFeatures } from '@amagi/core/workflow'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useEffect, useId, useState } from 'react'
import { apiBase } from '../api.ts'
import { pollOk, usePoll } from '../hub-client.ts'
import { useRunner } from '../store.tsx'
import { getWorkflows, type SavedWorkflow } from '../workflows-api.ts'
import { readWorkflow, type WorkflowDraft, WorkflowGraphEditor } from './workflow-fields.tsx'
import { newTaskWorkflow } from './workflow-templates.ts'

const field = 'block w-full rounded border border-line-strong bg-sunken px-3 py-1 text-sm'
const choiceId = ({ nodeId, workerId }: NodeAssignment) => `${nodeId}/${workerId}`

export function TaskWorkflowForm({
  taskId,
  repo,
  initialWorkflowId,
  onStarted,
}: {
  taskId: string
  repo: string
  initialWorkflowId?: string
  onStarted?: () => void
}) {
  const { options, start } = useRunner()
  const formId = useId()
  const [open, setOpen] = useState(initialWorkflowId !== undefined)
  const [workflowId, setWorkflowId] = useState(initialWorkflowId ?? '')
  const [draft, setDraft] = useState<WorkflowDraft>(newTaskWorkflow)
  const [library, setLibrary] = useState<SavedWorkflow[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [kind, setKind] = useState('')
  const [nodeSelection, setNodeSelection] = useState('')
  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const harness = options?.harnesses.find((option) => option.kind === kind)?.kind
  const models = options?.models[kind] ?? []
  const efforts = options?.efforts[kind] ?? []
  const workflows = library?.filter(({ category }) => category === 'task')
  const savedWorkflow = workflows?.find((workflow) => workflow.id === workflowId)
  const oneOff = workflowId === 'one-off'
  const issueWorkflow =
    savedWorkflow !== undefined && usesIssueWorkflowFeatures(savedWorkflow.workflow)
  const nodePoll = usePoll(
    open && savedWorkflow !== undefined
      ? `${apiBase}/api/repos/${encodeURIComponent(repo)}/node-workers?workflowId=${encodeURIComponent(savedWorkflow.id)}`
      : null,
    4000,
  )
  const choices = pollOk(nodePoll)
    ? (nodeWorkerChoices.safeParse(nodePoll.body).data?.choices ?? [])
    : []
  const selectedNode = choices.find((choice) => choiceId(choice) === nodeSelection)
  const nodeProblem =
    nodeSelection === ''
      ? null
      : selectedNode === undefined
        ? 'The selected execution node is no longer available.'
        : selectedNode.reason

  useEffect(() => {
    if (!open) return
    const request = new AbortController()
    setListError(null)
    getWorkflows(request.signal)
      .then((list) => {
        if (request.signal.aborted) return
        setLibrary(list)
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) {
          setLibrary(null)
          setListError(error instanceof Error ? error.message : 'Could not load workflows.')
        }
      })
    return () => request.abort()
  }, [open])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || started) return
    const data = new FormData(event.currentTarget)
    let launch: Parameters<typeof start>[1]
    if (nodeSelection !== '') {
      if (savedWorkflow === undefined || selectedNode === undefined || nodeProblem !== null) return
      const { nodeId, workerId } = selectedNode
      launch = { workflowId: savedWorkflow.id, assignment: { nodeId, workerId } }
    } else if (issueWorkflow) {
      launch = {
        workflowId: savedWorkflow.id,
        inputs: Object.fromEntries(
          (savedWorkflow.workflow.inputs ?? []).map((name) => [name, String(data.get(name) ?? '')]),
        ),
      }
    } else {
      const model = String(data.get('model') ?? '').trim()
      if (harness === undefined || model === '') {
        setError(harness === undefined ? 'Select a harness.' : 'Enter a model ID.')
        return
      }
      const parsed = oneOff ? readWorkflow(draft) : undefined
      const selection =
        parsed?.workflow !== undefined
          ? { workflow: parsed.workflow }
          : savedWorkflow !== undefined
            ? { workflowId: savedWorkflow.id }
            : null
      if (selection === null) {
        setError(parsed?.error ?? 'Select a workflow.')
        return
      }
      const effort = String(data.get('effort') ?? '').trim()
      launch = { harness, model, ...(effort === '' ? {} : { effort }), ...selection }
    }
    setError(null)
    setBusy(true)
    const result = await start(taskId, launch)
    setBusy(false)
    if (result.ok) {
      setStarted(true)
      onStarted?.()
    } else setError(result.error ?? 'Could not start the task.')
  }

  return (
    <details
      open={open}
      className="mt-4 rounded-lg border border-line bg-surface px-4 py-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm font-medium" id={`${formId}-title`}>
        Start task {taskId}
      </summary>
      {open && (
        <form aria-labelledby={`${formId}-title`} onSubmit={(event) => void submit(event)}>
          <fieldset className="mt-3 space-y-3">
            <label className="block text-sm">
              Workflow
              <select
                className={field}
                value={savedWorkflow || oneOff ? workflowId : ''}
                onChange={(event) => {
                  setWorkflowId(event.target.value)
                  setNodeSelection('')
                }}
                required
              >
                <option value="">Select a workflow</option>
                {workflows?.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflow.name}
                  </option>
                ))}
                <option value="one-off">Customize a workflow for this run only</option>
              </select>
            </label>
            <p className="text-sm text-fg-muted">
              {listError !== null
                ? `Could not load saved workflows: ${listError} `
                : workflows === undefined
                  ? 'Loading saved workflows. '
                  : workflows.length === 0
                    ? 'No saved workflows. '
                    : ''}
              <Link to="/workflows" className="underline">
                Manage workflows
              </Link>
            </p>
            {(choices.length > 0 || nodeSelection !== '') && (
              <>
                <label className="block text-sm">
                  Execution location
                  <select
                    className={field}
                    value={nodeSelection}
                    onChange={(event) => setNodeSelection(event.target.value)}
                  >
                    <option value="">This controller (local)</option>
                    {nodeSelection !== '' && selectedNode === undefined && (
                      <option value={nodeSelection}>{nodeSelection} (unavailable)</option>
                    )}
                    {choices.map((choice) => (
                      <option
                        key={choiceId(choice)}
                        value={choiceId(choice)}
                        disabled={choice.reason !== null}
                      >
                        {choice.name} on {choice.nodeId}
                        {choice.seat === null ? '' : ` (${choice.seat})`}
                      </option>
                    ))}
                  </select>
                </label>
                {choices.some((choice) => choice.reason !== null) && (
                  <details className="text-sm text-fg-muted">
                    <summary className="cursor-pointer">Unavailable node Workers</summary>
                    <ul>
                      {choices
                        .filter((choice) => choice.reason !== null)
                        .map((choice) => (
                          <li key={choiceId(choice)}>
                            {choice.name} on {choice.nodeId}: {choice.reason}
                          </li>
                        ))}
                    </ul>
                  </details>
                )}
                {nodeProblem !== null && (
                  <p role="status" className="text-sm text-red-ink">
                    {nodeProblem}
                  </p>
                )}
              </>
            )}
            {nodeSelection === '' &&
              (issueWorkflow ? (
                <div key={savedWorkflow.id} className="grid gap-3 sm:grid-cols-2">
                  {savedWorkflow.workflow.inputs?.map((name) => (
                    <label key={name} className="text-sm">
                      {name}
                      <input name={name} className={field} maxLength={8192} />
                    </label>
                  ))}
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-3">
                  <label className="text-sm">
                    Harness
                    <select
                      required
                      className={field}
                      value={kind}
                      onChange={(event) => setKind(event.target.value)}
                    >
                      <option value="">Select a harness</option>
                      {options?.harnesses.map((option) => (
                        <option key={option.kind} value={option.kind}>
                          {option.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label key={`model-${kind}`} className="text-sm">
                    Model ID
                    <input
                      name="model"
                      className={field}
                      list={models.length === 0 ? undefined : `${formId}-models`}
                      required
                    />
                    <datalist id={`${formId}-models`}>
                      {models.map((model) => (
                        <option key={model} value={model} />
                      ))}
                    </datalist>
                  </label>
                  <label key={`effort-${kind}`} className="text-sm">
                    Effort (optional)
                    <input
                      name="effort"
                      className={field}
                      list={efforts.length === 0 ? undefined : `${formId}-efforts`}
                    />
                    <datalist id={`${formId}-efforts`}>
                      {efforts.map((effort) => (
                        <option key={effort} value={effort} />
                      ))}
                    </datalist>
                  </label>
                </div>
              ))}
            {oneOff && (
              <WorkflowGraphEditor
                workflow={draft}
                library={library ?? undefined}
                onChange={setDraft}
                taskRunner
              />
            )}
            <button
              type="submit"
              disabled={
                busy || started || nodeProblem !== null || (savedWorkflow === undefined && !oneOff)
              }
              className="rounded border border-line-strong bg-raised px-3 py-1 text-sm font-medium hover:bg-raised-strong disabled:opacity-50"
            >
              {busy ? 'Starting...' : 'Start task'}
            </button>
          </fieldset>
          {started && (
            <p role="status" className="mt-2 text-sm text-emerald-ink">
              Task started.
            </p>
          )}
          {error !== null && (
            <p role="alert" className="mt-2 text-sm text-red-ink">
              {error}
            </p>
          )}
        </form>
      )}
    </details>
  )
}
