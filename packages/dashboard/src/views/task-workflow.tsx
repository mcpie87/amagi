import { Link } from '@tanstack/react-router'
import { type FormEvent, useEffect, useId, useState } from 'react'
import { useRunner } from '../store.tsx'
import { getWorkflows, type SavedWorkflow } from '../workflows-api.ts'
import { readWorkflow, type WorkflowDraft, WorkflowGraphEditor } from './workflow-fields.tsx'
import { newTaskWorkflow } from './workflow-templates.ts'

const field = 'block w-full rounded border border-line-strong bg-sunken px-3 py-1 text-sm'

export function TaskWorkflowForm({
  taskId,
  initialWorkflowId,
  onStarted,
}: {
  taskId: string
  initialWorkflowId?: string
  onStarted?: () => void
}) {
  const { start } = useRunner()
  const formId = useId()
  const [open, setOpen] = useState(initialWorkflowId !== undefined)
  const [workflowId, setWorkflowId] = useState(initialWorkflowId ?? '')
  const [draft, setDraft] = useState<WorkflowDraft>(newTaskWorkflow)
  const [library, setLibrary] = useState<SavedWorkflow[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const workflows = library?.filter(({ category }) => category === 'task')
  const savedWorkflow = workflows?.find((workflow) => workflow.id === workflowId)
  const oneOff = workflowId === 'one-off'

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
    const parsed = oneOff ? readWorkflow(draft) : undefined
    // Blank fields fall back to the inputs filed on the tracker issue.
    const inputs = Object.fromEntries(
      (savedWorkflow?.workflow.inputs ?? [])
        .map((name) => [name, String(data.get(name) ?? '')])
        .filter(([, value]) => value !== ''),
    )
    const launch =
      parsed?.workflow !== undefined
        ? { workflow: parsed.workflow }
        : savedWorkflow !== undefined
          ? { workflowId: savedWorkflow.id, inputs }
          : null
    if (launch === null) {
      setError(parsed?.error ?? 'Select a workflow.')
      return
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
            {!oneOff && savedWorkflow?.workflow.inputs?.length ? (
              <div key={savedWorkflow.id} className="grid gap-3 sm:grid-cols-2">
                {savedWorkflow.workflow.inputs.map((name) => (
                  <label key={name} className="text-sm">
                    {name}
                    <input name={name} className={field} maxLength={8192} />
                  </label>
                ))}
              </div>
            ) : null}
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
              disabled={busy || started || (savedWorkflow === undefined && !oneOff)}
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
