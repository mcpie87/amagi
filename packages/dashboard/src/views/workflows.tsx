import type { ExecResult } from '@amagi/core'
import { directWorkflowSteps, workflowDemoStep } from '@amagi/core/workflow'
import { Link, useBlocker, useNavigate, useSearch } from '@tanstack/react-router'
import { CircleCheck, Pencil, Plus, Trash2 } from 'lucide-react'

import { type FormEvent, useEffect, useEffectEvent, useId, useState } from 'react'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { Button } from '../components/ui/button.tsx'
import { useDashboard } from '../store.tsx'
import {
  deleteWorkflow,
  getWorkflows,
  recordWorkflowDemo,
  runWorkflow,
  type SavedWorkflow,
  saveWorkflow,
} from '../workflows-api.ts'
import { input, secondary } from './settings-ui.tsx'
import {
  newTaskWorkflow,
  readWorkflow,
  type WorkflowDraft,
  WorkflowGraphEditor,
  workflowCounts,
} from './workflow-fields.tsx'

const discardChanges = {
  title: 'Discard unsaved workflow changes?',
  description: 'Changes since the last save will be lost.',
  action: 'Discard changes',
  destructive: true,
}
const tabClass = 'border-b-2 px-3 py-2 text-sm'
const activeTab = { className: 'border-accent text-fg-strong' }
const inactiveTab = { className: 'border-transparent text-fg-muted hover:text-fg' }
const countColumns = [
  ['nodes', 'Nodes'],
  ['terminal', 'Terminal'],
  ['agent', 'Agent'],
  ['human', 'Human'],
  ['maxSteps', 'Max steps'],
] as const
const newLibraryWorkflow: WorkflowDraft = {
  ...newTaskWorkflow,
  graph: { positions: newTaskWorkflow.graph.positions, routes: {}, customOnly: true },
}

export function validateWorkflowSearch(search: Record<string, unknown>): {
  tab?: 'editor'
  workflow?: string
} {
  if (typeof search.workflow === 'string') return { tab: 'editor', workflow: search.workflow }
  return search.tab === 'editor' ? { tab: 'editor' } : {}
}

export function WorkflowsView() {
  const runForm = useId()
  const navigate = useNavigate()
  const { confirm } = useAlertDialog()
  const { tab, workflow: linkedId } = useSearch({ strict: false })
  const editing = tab === 'editor'
  const { repos, selected: selectedRepo } = useDashboard()
  const [actionRepo, setActionRepo] = useState<string>()
  const [demoTaskId, setDemoTaskId] = useState('')
  const [workflows, setWorkflows] = useState<SavedWorkflow[] | null>(null)
  const [checked, setChecked] = useState(new Set<string>())
  const [selectedId, setSelectedId] = useState<string>()
  const [editorVersion, setEditorVersion] = useState(0)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [name, setName] = useState('')
  const [category, setCategory] = useState<SavedWorkflow['category']>('task')
  const [draft, setDraft] = useState<WorkflowDraft>(newLibraryWorkflow)
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<{ message: string; exiting: boolean } | null>(null)
  const [runResult, setRunResult] = useState<{
    workflow: SavedWorkflow
    output?: ExecResult
    error?: string
  }>()
  const selected = workflows?.find((workflow) => workflow.id === selectedId)
  const linked = workflows?.find((workflow) => workflow.id === linkedId)
  const dirty =
    name !== (selected?.name ?? '') ||
    category !== (selected?.category ?? 'task') ||
    draft !== (selected?.workflow ?? newLibraryWorkflow)
  const canRun =
    selected !== undefined && directWorkflowSteps(selected.workflow.graph) !== undefined
  const canDemo = selected !== undefined && workflowDemoStep(selected.workflow.graph) !== undefined
  const repo = actionRepo ?? selectedRepo ?? ''
  const execution = runResult?.workflow === selected ? runResult : undefined
  const output = execution?.output
  const runError =
    execution?.error ??
    (output && output.exitCode !== 0 ? `Workflow exited with code ${output.exitCode}.` : undefined)
  const runStatus = output?.exitCode === 0 ? 'Workflow finished.' : undefined
  useBlocker({
    disabled: !dirty && !busy,
    enableBeforeUnload: dirty,
    shouldBlockFn: async ({ current, next }) => {
      if (current.pathname !== next.pathname) return dirty && !(await confirm(discardChanges))
      const from = validateWorkflowSearch(current.search)
      const to = validateWorkflowSearch(next.search)
      if (from.tab === to.tab && from.workflow === to.workflow) return false
      return busy || (dirty && !(await confirm(discardChanges)))
    },
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry reloads the workflow library.
  useEffect(() => {
    const controller = new AbortController()
    void getWorkflows(controller.signal)
      .then((entries) => {
        if (!controller.signal.aborted) setWorkflows(entries)
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : 'Could not load workflows.')
        }
      })
    return () => controller.abort()
  }, [loadAttempt])
  useEffect(() => {
    if (status === null) return
    const timer = window.setTimeout(
      () => setStatus(status.exiting ? null : { ...status, exiting: true }),
      status.exiting ? 200 : 3800,
    )
    return () => window.clearTimeout(timer)
  }, [status])

  const select = (entry?: SavedWorkflow) => {
    setName(entry?.name ?? '')
    setCategory(entry?.category ?? 'task')
    setDraft(entry?.workflow ?? newLibraryWorkflow)
    setSelectedId(entry?.id)
    setDemoTaskId('')
    setEditorVersion((version) => version + 1)
    setRunResult(undefined)
    edit()
  }

  const syncSelection = useEffectEvent((entry: SavedWorkflow | undefined, editing: boolean) => {
    if (entry?.id !== selectedId || (!editing && dirty)) select(entry)
  })

  useEffect(() => {
    syncSelection(linked, editing)
  }, [linked, editing])

  const setWorkflowInUrl = (id: string | undefined, replace = false) =>
    navigate({
      to: '.',
      search: { tab: 'editor', workflow: id },
      replace,
      ignoreBlocker: replace,
    })

  const switchWorkflow = async (id?: string) => {
    if (id !== linkedId) {
      await setWorkflowInUrl(id)
    } else if (!busy && (!dirty || (await confirm(discardChanges)))) {
      select(linked)
    }
  }

  const edit = () => {
    setError(null)
    setStatus(null)
  }

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || workflows === null) return
    setStatus(null)
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('Enter a workflow name.')
      return
    }
    const result = readWorkflow(draft)
    if (result.workflow === undefined) {
      setError(result.error)
      return
    }
    setError(null)
    setBusy(true)
    try {
      const saved = await saveWorkflow(
        { name: trimmedName, category, workflow: result.workflow },
        selectedId,
      )
      setWorkflows(
        selected === undefined
          ? [...workflows, saved]
          : workflows.map((workflow) => (workflow.id === saved.id ? saved : workflow)),
      )
      setSelectedId(saved.id)
      setName((current) => (current === name ? saved.name : current))
      setCategory((current) => (current === category ? saved.category : current))
      setDraft((current) => (current === draft ? saved.workflow : current))
      if (saved.id !== linkedId) await setWorkflowInUrl(saved.id, true)
      setStatus({ message: `Saved ${saved.name}.`, exiting: false })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save workflow.')
    } finally {
      setBusy(false)
    }
  }

  const run = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (running || busy || dirty || selected === undefined || !canRun) return
    const data = new FormData(event.currentTarget)
    const inputs = Object.fromEntries(
      (selected.workflow.inputs ?? []).map((name) => [name, String(data.get(name) ?? '')]),
    )
    edit()
    setRunResult(undefined)
    setRunning(true)
    try {
      const output = await runWorkflow(selected.id, inputs)
      setRunResult({ workflow: selected, output })
    } catch (cause) {
      setRunResult({
        workflow: selected,
        error: cause instanceof Error ? cause.message : 'Could not run workflow.',
      })
    } finally {
      setRunning(false)
    }
  }

  const demo = async () => {
    const id = demoTaskId.trim()
    if (!canDemo || busy || dirty || !repo || !id) return
    edit()
    setBusy(true)
    try {
      await recordWorkflowDemo(repo, id, selected.id)
      await navigate({ to: '/tasks/$id', params: { id }, search: { repo } })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not start demo recording.')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (entries: SavedWorkflow[]) => {
    const [first] = entries
    if (busy || first === undefined) return
    const target = entries.length === 1 ? `workflow "${first.name}"` : `${entries.length} workflows`
    if (
      !(await confirm({
        title: `Remove ${target}?`,
        description: 'This permanently removes the selected workflows from the library.',
        action: 'Remove',
        destructive: true,
      }))
    )
      return
    edit()
    setBusy(true)
    const removed = new Set<string>()
    const failures: string[] = []
    try {
      for (const { id, name } of entries) {
        try {
          await deleteWorkflow(id)
          removed.add(id)
        } catch (cause) {
          failures.push(`${name}: ${cause instanceof Error ? cause.message : 'Could not remove.'}`)
        }
      }
      setWorkflows((current) => current?.filter(({ id }) => !removed.has(id)) ?? null)
      setChecked((current) => new Set([...current].filter((id) => !removed.has(id))))
      if (selected !== undefined && removed.has(selected.id)) {
        setSelectedId(undefined)
        setName((current) => (current === name ? '' : current))
        setCategory('task')
        setDraft((current) => (current === draft ? newLibraryWorkflow : current))
        setEditorVersion((version) => version + 1)
        await setWorkflowInUrl(undefined, true)
      }
      if (removed.size > 0) {
        const label =
          entries.length === 1
            ? first.name
            : `${removed.size} ${removed.size === 1 ? 'workflow' : 'workflows'}`
        setStatus({ message: `Removed ${label}.`, exiting: false })
      }
      if (failures.length > 0) setError(`Could not remove:\n${failures.join('\n')}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <nav
        aria-label="Workflow views"
        className="flex shrink-0 items-center gap-2 border-b border-line pr-3 pl-14 md:pl-3"
      >
        <Link
          to="."
          search={{}}
          activeOptions={{ exact: true }}
          className={tabClass}
          activeProps={activeTab}
          inactiveProps={inactiveTab}
        >
          All workflows
        </Link>
        <Link
          to="."
          search={{ tab: 'editor', workflow: linkedId }}
          activeOptions={{ exact: true }}
          className={tabClass}
          activeProps={activeTab}
          inactiveProps={inactiveTab}
        >
          Workflow editor
        </Link>
      </nav>
      {(error !== null || (editing && runError !== undefined)) && (
        <p
          role="alert"
          className="shrink-0 py-1 pr-4 pl-14 text-sm whitespace-pre-line text-red-ink md:pl-4"
        >
          {error ?? runError}
        </p>
      )}
      {editing && runStatus !== undefined && (
        <p role="status" className="shrink-0 py-1 pr-4 pl-14 text-sm text-emerald-ink md:pl-4">
          {runStatus}
        </p>
      )}
      {status !== null && (
        <div
          role="status"
          aria-atomic="true"
          className={`fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] items-center gap-3 rounded-lg border border-emerald-edge bg-raised-strong px-4 py-3 text-sm font-medium text-fg-strong shadow-2xl ring-1 ring-black/10 transition-[opacity,transform] motion-safe:duration-200 ${
            status.exiting
              ? 'motion-safe:translate-y-2 motion-safe:opacity-0'
              : 'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200'
          }`}
        >
          <CircleCheck aria-hidden="true" className="size-5 shrink-0 text-emerald-ink" />
          <span>{status.message}</span>
        </div>
      )}
      {editing && canRun && (
        <form id={runForm} key={selected.id} onSubmit={(event) => void run(event)}>
          {!!selected.workflow.inputs?.length && (
            <fieldset
              aria-label="Standalone run inputs"
              className="flex flex-wrap gap-2 border-b border-line py-2 pr-3 pl-14 text-sm md:pl-3"
              disabled={busy || dirty || running}
            >
              {selected.workflow.inputs.map((name) => (
                <label key={name}>
                  {name}
                  <input className={input} name={name} required />
                </label>
              ))}
            </fieldset>
          )}
        </form>
      )}
      {workflows === null ? (
        error === null ? (
          <p role="status" className="py-4 pr-4 pl-14 text-sm text-fg-muted md:pl-4">
            Loading workflows...
          </p>
        ) : (
          <div className="py-2 pr-4 pl-14 md:pl-4">
            <button
              type="button"
              className={secondary}
              onClick={() => {
                setError(null)
                setLoadAttempt((attempt) => attempt + 1)
              }}
            >
              Retry loading workflows
            </button>
          </div>
        )
      ) : !editing ? (
        <section
          aria-labelledby="saved-workflows"
          className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6"
        >
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h1 id="saved-workflows" className="text-lg font-semibold text-fg-strong">
              Saved workflows
            </h1>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="border border-line text-red-ink hover:text-red-ink"
                disabled={busy || checked.size === 0}
                onClick={() => void remove(workflows.filter(({ id }) => checked.has(id)))}
              >
                <Trash2 aria-hidden />
                {busy
                  ? 'Removing...'
                  : `Remove selected${checked.size ? ` (${checked.size})` : ''}`}
              </Button>
              <Button asChild size="sm">
                <Link to="." search={{ tab: 'editor' }}>
                  <Plus aria-hidden />
                  New workflow
                </Link>
              </Button>
            </div>
          </div>
          <div className="overflow-x-auto rounded-lg border border-line-strong bg-surface">
            <table className="w-full min-w-xl text-left text-sm">
              <thead className="border-b border-line-strong bg-raised/60 text-xs text-fg-muted">
                <tr>
                  <th scope="col" className="w-8 px-2 py-3 text-center sm:w-12 sm:px-4">
                    <input
                      type="checkbox"
                      aria-label="Select all workflows"
                      className="size-4 align-middle accent-accent"
                      checked={workflows.length > 0 && checked.size === workflows.length}
                      disabled={busy || workflows.length === 0}
                      ref={(element) => {
                        if (element)
                          element.indeterminate =
                            checked.size > 0 && checked.size < workflows.length
                      }}
                      onChange={(event) =>
                        setChecked(
                          new Set(event.target.checked ? workflows.map(({ id }) => id) : []),
                        )
                      }
                    />
                  </th>
                  <th scope="col" className="px-2 py-3 font-medium sm:px-4">
                    Name
                  </th>
                  <th scope="col" className="px-2 py-3 font-medium sm:px-4">
                    Category
                  </th>
                  {countColumns.map(([key, label]) => (
                    <th key={key} scope="col" className="px-2 py-3 text-right font-medium sm:px-4">
                      {label}
                    </th>
                  ))}
                  <th scope="col" className="w-px px-2 py-3 text-right font-medium sm:px-4">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {workflows.length === 0 && (
                  <tr>
                    <td
                      colSpan={countColumns.length + 4}
                      className="px-4 py-10 text-center text-fg-muted"
                    >
                      No saved workflows.
                    </td>
                  </tr>
                )}
                {workflows.map((entry) => {
                  const { id, name, category, workflow } = entry
                  const counts = workflowCounts(workflow)
                  return (
                    <tr key={id} className={checked.has(id) ? 'bg-raised' : 'hover:bg-raised/40'}>
                      <td className="px-2 py-3 text-center sm:px-4">
                        <input
                          type="checkbox"
                          aria-label={`Select ${name}`}
                          className="size-4 align-middle accent-accent"
                          checked={checked.has(id)}
                          disabled={busy}
                          onChange={(event) =>
                            setChecked(
                              new Set(
                                event.target.checked
                                  ? [...checked, id]
                                  : [...checked].filter((value) => value !== id),
                              ),
                            )
                          }
                        />
                      </td>
                      <th scope="row" className="font-medium">
                        <Link
                          to="."
                          search={{ tab: 'editor', workflow: id }}
                          className="block px-2 py-3 wrap-anywhere text-fg-strong hover:underline sm:px-4"
                        >
                          {name}
                        </Link>
                      </th>
                      <td className="px-2 py-3 text-fg-muted sm:px-4">
                        {category === 'task' ? 'Task' : 'Chore'}
                      </td>
                      {countColumns.map(([key]) => (
                        <td
                          key={key}
                          className="px-2 py-3 text-right text-fg-muted tabular-nums sm:px-4"
                        >
                          {counts[key]}
                        </td>
                      ))}
                      <td className="px-1.5 py-1.5 sm:px-3">
                        <div className="flex justify-end gap-1">
                          <Button asChild size="sm" variant="ghost">
                            <Link
                              to="."
                              search={{ tab: 'editor', workflow: id }}
                              aria-label={`Edit ${name}`}
                            >
                              <Pencil aria-hidden />
                              <span className="hidden sm:inline">Edit</span>
                            </Link>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="text-red-ink hover:text-red-ink"
                            aria-label={`Delete ${name}`}
                            disabled={busy}
                            onClick={() => void remove([entry])}
                          >
                            <Trash2 aria-hidden />
                            <span className="hidden sm:inline">Delete</span>
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <form onSubmit={(event) => void save(event)} className="flex min-h-0 flex-1 flex-col">
          <fieldset
            className="@container flex min-h-0 min-w-0 flex-1 flex-col"
            aria-label={selected === undefined ? 'New workflow' : 'Edit workflow'}
          >
            <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line py-2 pr-3 pl-14 md:pl-3">
              <h1 className="sr-only">Workflow editor</h1>
              <label>
                <span className="sr-only">Saved workflows</span>
                <select
                  className={input}
                  value={selectedId ?? ''}
                  disabled={busy}
                  onChange={(event) => void switchWorkflow(event.target.value || undefined)}
                >
                  <option value="">New workflow</option>
                  {workflows.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className={secondary}
                disabled={busy}
                onClick={() => void switchWorkflow()}
              >
                New workflow
              </button>
              <label className="min-w-36 flex-1">
                <span className="sr-only">Workflow name</span>
                <input
                  className={input}
                  name="name"
                  placeholder="Workflow name"
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value)
                    edit()
                  }}
                  maxLength={100}
                  required
                />
              </label>
              <label>
                <span className="sr-only">Workflow category</span>
                <select
                  className={input}
                  value={category}
                  disabled={busy}
                  onChange={(event) => {
                    setCategory(event.target.value as SavedWorkflow['category'])
                    edit()
                  }}
                >
                  <option value="task">Task</option>
                  <option value="chore">Chore</option>
                </select>
              </label>
              <button className={secondary} type="submit" disabled={busy}>
                {selected === undefined ? 'Save workflow' : 'Save changes'}
              </button>
              {canRun && (
                <button
                  type="submit"
                  form={runForm}
                  className={secondary}
                  disabled={busy || dirty || running}
                >
                  {running ? 'Running...' : 'Run workflow'}
                </button>
              )}
              {canDemo && (
                <>
                  <label className="text-sm">
                    Task repository
                    <select
                      className={input}
                      value={repo}
                      disabled={busy || dirty}
                      onChange={(event) => {
                        setActionRepo(event.target.value)
                        setDemoTaskId('')
                      }}
                    >
                      <option value="">Select a repository</option>
                      {repos?.map(({ key, name }) => (
                        <option key={key} value={key}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-sm">
                    Task ID
                    <input
                      className={input}
                      value={demoTaskId}
                      disabled={busy || dirty}
                      onChange={(event) => setDemoTaskId(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                        event.preventDefault()
                        void demo()
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className={secondary}
                    disabled={busy || dirty || !repo || !demoTaskId.trim()}
                    onClick={() => void demo()}
                  >
                    Record demo
                  </button>
                </>
              )}
              {selected !== undefined && (
                <button
                  className={`${secondary} text-red-ink`}
                  type="button"
                  disabled={busy}
                  onClick={() => void remove([selected])}
                >
                  Remove workflow
                </button>
              )}
            </header>
            <WorkflowGraphEditor
              key={editorVersion}
              workflow={draft}
              library={workflows.filter(({ id }) => id !== selectedId)}
              onChange={(workflow) => {
                setDraft(workflow)
                edit()
              }}
              workspace
            >
              {output !== undefined && (
                <div className="text-sm" aria-live="polite">
                  {output.stdout && (
                    <pre className="whitespace-pre-wrap break-words">{output.stdout}</pre>
                  )}
                  {output.stderr && (
                    <pre className="whitespace-pre-wrap break-words text-red-ink">
                      {output.stderr}
                    </pre>
                  )}
                </div>
              )}
            </WorkflowGraphEditor>
          </fieldset>
        </form>
      )}
    </div>
  )
}
