import { type FormEvent, useEffect, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { getIssueFilingTarget, type IssueFilingTarget } from '../workflows-api.ts'
import type { Issue } from './issue-model.ts'
import { secondary } from './settings-ui.tsx'

type IssueFormProps = {
  repo: string
  mode: 'create' | 'edit'
  initial: Partial<Issue> | null
  planSessionId?: string
  heading?: string
  onClose: () => void
  onSaved: (id: string) => void
}

export function IssueFormModal(props: IssueFormProps) {
  return <IssueForm {...props} modal />
}

export function IssueForm({
  repo,
  mode,
  initial,
  planSessionId,
  heading = mode === 'create' ? 'New task' : `Edit ${initial?.id ?? ''}`,
  modal = false,
  onClose,
  onSaved,
}: IssueFormProps & { modal?: boolean }) {
  const titleRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(initial?.title ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [acceptance, setAcceptance] = useState(initial?.acceptanceCriteria ?? '')
  const [priority, setPriority] = useState(
    initial?.priority === undefined || initial?.priority === null ? '' : String(initial.priority),
  )
  const [labels, setLabels] = useState((initial?.labels ?? []).join(', '))
  const [dependencies, setDependencies] = useState(
    (initial?.dependencies ?? []).map((d) => d.id).join(', '),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filingTarget, setFilingTarget] = useState<IssueFilingTarget | null>(null)
  const [triggerRefresh, setTriggerRefresh] = useState(0)
  const queueTarget = mode === 'create' && planSessionId === undefined ? filingTarget : null

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload after a rejected queue request.
  useEffect(() => {
    if (mode !== 'create' || planSessionId !== undefined) return
    const controller = new AbortController()
    void getIssueFilingTarget(repo, controller.signal).then(
      (target) => {
        if (!controller.signal.aborted) setFilingTarget(target)
      },
      () => {
        if (!controller.signal.aborted) setFilingTarget(null)
      },
    )
    return () => controller.abort()
  }, [mode, repo, triggerRefresh, planSessionId])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || title.trim() === '') return
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    const wantsQueue = submitter instanceof HTMLButtonElement && submitter.value === 'queue'
    if (wantsQueue && queueTarget === null) return
    let queue = null
    if (wantsQueue && queueTarget) {
      const form = new FormData(event.currentTarget)
      queue = {
        workflowId: queueTarget.workflowId,
        label: queueTarget.label,
        inputs: Object.fromEntries(
          queueTarget.inputs.map((name) => [name, form.get(`workflow-${name}`)]),
        ),
      }
    }
    setBusy(true)
    setError(null)
    const payload = {
      title: title.trim(),
      description,
      acceptanceCriteria: acceptance.trim() === '' ? null : acceptance,
      priority: priority === '' ? null : Number(priority),
      labels: labels
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
      dependencies: dependencies
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    }
    try {
      const url =
        mode === 'create'
          ? `${apiBase}/api/repos/${repo}/issues`
          : `${apiBase}/api/repos/${repo}/issues/${initial?.id}`
      const res = await fetch(url, {
        method: mode === 'create' ? 'POST' : 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(mode === 'create' ? { ...payload, queue, planSessionId } : payload),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        setError(body?.error ?? `HTTP ${res.status}`)
        if (wantsQueue && res.status === 409) setTriggerRefresh((current) => current + 1)
        return
      }
      const { id } = (await res.json()) as { id: string }
      onSaved(id)
    } catch {
      setError('could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  const input =
    'w-full rounded border border-line-strong bg-sunken px-3 py-1 text-sm text-fg-strong'
  const label = 'mb-1 block text-sm text-fg-muted'

  return (
    <div
      className={modal ? 'fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4' : ''}
    >
      <form
        onSubmit={submit}
        className={
          modal
            ? 'max-h-full w-full max-w-lg overflow-y-auto rounded-lg border border-line-strong bg-surface p-4'
            : 'mx-auto w-full max-w-lg'
        }
      >
        <h2 className="mb-3 text-lg font-semibold">{heading}</h2>
        <div className="space-y-3">
          <div>
            <label className={label} htmlFor="issue-title">
              Title
            </label>
            <input
              id="issue-title"
              ref={titleRef}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className={input}
            />
          </div>
          <div>
            <label className={label} htmlFor="issue-description">
              Description
            </label>
            <textarea
              id="issue-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              className={input}
            />
          </div>
          <div>
            <label className={label} htmlFor="issue-acceptance">
              Acceptance criteria
            </label>
            <textarea
              id="issue-acceptance"
              value={acceptance}
              onChange={(e) => setAcceptance(e.target.value)}
              rows={3}
              className={input}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="issue-priority">
                Priority
              </label>
              <select
                id="issue-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className={input}
              >
                <option value="">None</option>
                <option value="0">P0</option>
                <option value="1">P1</option>
                <option value="2">P2</option>
                <option value="3">P3</option>
                <option value="4">P4</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="issue-labels">
                Labels (comma separated)
              </label>
              <input
                id="issue-labels"
                value={labels}
                onChange={(e) => setLabels(e.target.value)}
                className={input}
              />
            </div>
          </div>
          <div>
            <label className={label} htmlFor="issue-dependencies">
              Blocked by issue ids (comma separated)
            </label>
            <input
              id="issue-dependencies"
              value={dependencies}
              onChange={(e) => setDependencies(e.target.value)}
              className={input}
              placeholder="am-abc, am-123"
            />
            <p className={label}>The task waits on these issues before it can run.</p>
          </div>
        </div>
        {queueTarget && (
          <p className="mt-3 text-sm text-fg-muted">
            File and queue adds <code>{queueTarget.label}</code>. The worker starts{' '}
            <strong>{queueTarget.workflowName}</strong> when the issue is ready.
          </p>
        )}
        {queueTarget && queueTarget.inputs.length > 0 && (
          <fieldset
            key={JSON.stringify([
              repo,
              queueTarget.workflowId,
              queueTarget.label,
              queueTarget.inputs,
            ])}
            className="mt-3 space-y-2"
          >
            <legend className="text-sm font-medium">Workflow inputs (File and queue only)</legend>
            {queueTarget.inputs.map((name) => (
              <label key={name} className={label}>
                {name}
                <textarea
                  className={input}
                  name={`workflow-${name}`}
                  rows={1}
                  maxLength={8192}
                  required
                />
              </label>
            ))}
          </fieldset>
        )}
        {error !== null && (
          <p role="alert" className="mt-3 text-sm text-red-ink">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised"
          >
            Cancel
          </button>
          <button
            type="submit"
            formNoValidate
            disabled={busy || title.trim() === ''}
            className="rounded bg-accent px-3 py-1 text-sm font-medium text-on-solid hover:bg-accent/90 disabled:opacity-50"
          >
            {mode === 'create' ? 'File issue' : 'Save changes'}
          </button>
          {queueTarget && (
            <button
              type="submit"
              value="queue"
              disabled={busy || title.trim() === ''}
              className={secondary}
            >
              File and queue
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
