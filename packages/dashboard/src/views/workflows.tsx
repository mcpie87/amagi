import type { ExecResult } from '@amagi/core'
import { directWorkflowSteps, workflowAtom, workflowDemoStep } from '@amagi/core/workflow'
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
  readWorkflow,
  type WorkflowDraft,
  WorkflowGraphEditor,
  workflowCounts,
} from './workflow-fields.tsx'
import {
  atomCatalog,
  atomOrigins,
  builtInAtoms,
  newLibraryWorkflow,
  stepId,
} from './workflow-templates.ts'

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
  ['workflow', 'Workflow'],
  ['atom', 'Atom'],
  ['maxSteps', 'Max steps'],
] as const

export function validateWorkflowSearch(search: Record<string, unknown>): {
  tab?: 'editor' | 'atoms'
  workflow?: string
} {
  if (search.tab === 'atoms') {
    return typeof search.workflow === 'string'
      ? { tab: 'atoms', workflow: search.workflow }
      : { tab: 'atoms' }
  }
  if (typeof search.workflow === 'string') return { tab: 'editor', workflow: search.workflow }
  return search.tab === 'editor' ? { tab: 'editor' } : {}
}

export function WorkflowsView() {
  const runForm = useId()
  const atomCategoryList = useId()
  const navigate = useNavigate()
  const { confirm } = useAlertDialog()
  const { tab, workflow: linkedId } = useSearch({ strict: false })
  const editing = tab === 'editor'
  const atoms = tab === 'atoms'
  const { repos, selected: selectedRepo } = useDashboard()
  const [actionRepo, setActionRepo] = useState<string>()
  const [demoTaskId, setDemoTaskId] = useState('')
  const [workflows, setWorkflows] = useState<SavedWorkflow[] | null>(null)
  const [checked, setChecked] = useState(new Set<string>())
  const [selectedId, setSelectedId] = useState<string>()
  const [editorTab, setEditorTab] = useState(tab)
  const [editorVersion, setEditorVersion] = useState(0)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState<SavedWorkflow['category']>('task')
  const [atomCategory, setAtomCategory] = useState('')
  const [atomSearch, setAtomSearch] = useState('')
  const [atomSource, setAtomSource] = useState('')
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
  const savedAtoms = atoms
    ? workflows?.filter(({ workflow }) => workflowAtom(workflow.graph))
    : undefined
  const catalog = atoms ? atomCatalog(savedAtoms ?? [], atomSource, atomSearch) : null
  const selected = workflows?.find((workflow) => workflow.id === selectedId)
  const template = atoms ? builtInAtoms.find(({ id }) => id === linkedId) : undefined
  const linked =
    template ?? (atoms ? savedAtoms : workflows)?.find((workflow) => workflow.id === linkedId)
  const original = selected ?? builtInAtoms.find(({ id }) => id === selectedId)
  const atomStep = draft.graph.steps?.[0]
  const dirty =
    name !== (original?.name ?? '') ||
    description !== (original?.description ?? '') ||
    category !== (original?.category ?? 'task') ||
    atomCategory !== (original?.atomCategory ?? '') ||
    draft !== (original?.workflow ?? newLibraryWorkflow)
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
          setLoadError(cause instanceof Error ? cause.message : 'Could not load workflows.')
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
    setDescription(entry?.description ?? '')
    setCategory(entry?.category ?? 'task')
    setAtomCategory(entry?.atomCategory ?? '')
    setDraft(entry?.workflow ?? newLibraryWorkflow)
    setSelectedId(entry?.id)
    setDemoTaskId('')
    setEditorVersion((version) => version + 1)
    setRunResult(undefined)
    edit()
  }

  const syncSelection = useEffectEvent((entry: SavedWorkflow | undefined, nextTab: typeof tab) => {
    if (entry?.id !== selectedId || (nextTab !== editorTab && dirty)) select(entry)
    setEditorTab(nextTab)
  })

  useEffect(() => {
    syncSelection(linked, tab)
  }, [linked, tab])

  const setWorkflowInUrl = (id: string | undefined, replace = false) =>
    navigate({
      to: '.',
      search: { tab: atoms ? 'atoms' : 'editor', workflow: id },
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
      setError(atoms ? 'Enter an atom name.' : 'Enter a workflow name.')
      return
    }
    if (atoms && !workflowAtom(draft.graph)) {
      setError('Enter an atom command.')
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
        {
          name: trimmedName,
          description: description.trim() || undefined,
          category: atoms && selected === undefined ? 'chore' : category,
          atomCategory: atoms ? atomCategory.trim() || undefined : selected?.atomCategory,
          workflow: result.workflow,
        },
        selected?.id,
      )
      setWorkflows(
        selected === undefined
          ? [...workflows, saved]
          : workflows.map((workflow) => (workflow.id === saved.id ? saved : workflow)),
      )
      setSelectedId(saved.id)
      setName((current) => (current === name ? saved.name : current))
      setDescription((current) => (current === description ? (saved.description ?? '') : current))
      setCategory((current) => (current === category ? saved.category : current))
      setAtomCategory((current) =>
        current === atomCategory ? (saved.atomCategory ?? '') : current,
      )
      setDraft((current) => (current === draft ? saved.workflow : current))
      if (atoms && selected === undefined && atomSource === 'Built-in') setAtomSource('')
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
        setDescription((current) => (current === description ? '' : current))
        setCategory('task')
        setAtomCategory('')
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
        className="flex shrink-0 flex-wrap items-center gap-x-2 border-b border-line pr-3 pl-14 md:pl-3"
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
          search={{ tab: 'editor', workflow: template ? undefined : linkedId }}
          activeOptions={{ exact: true }}
          className={tabClass}
          activeProps={activeTab}
          inactiveProps={inactiveTab}
        >
          Workflow editor
        </Link>
        <Link
          to="."
          search={{ tab: 'atoms', workflow: atoms ? linkedId : undefined }}
          activeOptions={{ exact: true }}
          className={tabClass}
          activeProps={activeTab}
          inactiveProps={inactiveTab}
        >
          Atoms
        </Link>
      </nav>
      {(loadError !== null || error !== null || (editing && runError !== undefined)) && (
        <p
          role="alert"
          className="shrink-0 py-1 pr-4 pl-14 text-sm whitespace-pre-line text-red-ink md:pl-4"
        >
          {loadError ?? error ?? runError}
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
      {catalog !== null ? (
        <section
          aria-labelledby="workflow-atoms"
          className="grid min-h-0 flex-1 content-start items-start gap-4 overflow-auto px-4 py-5 sm:px-6 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]"
        >
          <header className="flex flex-wrap items-start justify-between gap-3 md:col-span-2">
            <div>
              <h1 id="workflow-atoms" className="text-lg font-semibold text-fg-strong">
                Workflow atoms
              </h1>
              <p className="mt-1 text-sm text-fg-muted">
                An atom is one shell command. Save a built-in template as an atom to reuse it from a
                Workflow step. Saving does not run the command.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={busy || workflows === null}
              onClick={() => void switchWorkflow()}
            >
              <Plus aria-hidden />
              New blank atom
            </Button>
          </header>
          <div className="flex flex-wrap gap-2 md:col-span-2">
            <input
              type="search"
              className={`${input} min-w-0 flex-[1_1_12rem]`}
              aria-label="Search atoms"
              placeholder="Search atoms by name or purpose"
              value={atomSearch}
              onChange={(event) => setAtomSearch(event.target.value)}
            />
            <label>
              <span className="sr-only">Atom source</span>
              <select
                className={input}
                value={atomSource}
                onChange={(event) => setAtomSource(event.target.value)}
              >
                <option value="">All sources</option>
                {atomOrigins.map((origin) => (
                  <option key={origin}>{origin}</option>
                ))}
              </select>
            </label>
          </div>
          <nav aria-label="Atom library" className="grid min-w-0 gap-3">
            {catalog.groups.map(({ heading, entries }) => (
              <section
                key={heading}
                aria-label={heading}
                className="overflow-hidden rounded-lg border border-line-strong bg-surface"
              >
                <div className="flex items-center justify-between gap-2 border-b border-line bg-sunken px-4 py-2">
                  <h2 className="text-sm font-medium wrap-anywhere text-fg-strong">{heading}</h2>
                  <span className="text-xs text-fg-muted tabular-nums">{entries.length}</span>
                </div>
                <ul className="divide-y divide-line">
                  {entries.map(({ atom: { id, name, description }, origin }) => (
                    <li key={id}>
                      <Link
                        to="."
                        search={{ tab: 'atoms', workflow: id }}
                        activeOptions={{ exact: true }}
                        activeProps={{ 'aria-current': 'true', className: 'bg-raised-strong' }}
                        className="block px-4 py-3 text-sm wrap-anywhere text-fg-strong hover:underline"
                      >
                        <span className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                          <span className="min-w-0 font-medium">{name}</span>
                          <span
                            className={`rounded border px-1.5 text-xs ${
                              origin === 'Saved'
                                ? 'border-emerald-edge text-emerald-ink'
                                : 'border-line-strong text-fg-muted'
                            }`}
                          >
                            {origin}
                          </span>
                        </span>
                        {description && (
                          <span className="mt-1 block text-xs whitespace-pre-line text-fg-muted">
                            {description}
                          </span>
                        )}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {workflows === null && loadError === null && atomSource !== 'Built-in' && (
              <p role="status" className="text-sm text-fg-muted">
                Loading atoms...
              </p>
            )}
            {catalog.groups.length === 0 && (workflows !== null || atomSource === 'Built-in') && (
              <p className="rounded-lg border border-dashed border-line p-4 text-sm text-fg-muted">
                No atoms match this view.
              </p>
            )}
          </nav>
          {(workflows !== null || template !== undefined) && (
            <div className="min-w-0 rounded-lg border border-line-strong bg-surface p-4">
              <h2 className="mb-2 text-sm font-medium text-fg-strong">Atom editor</h2>
              {linkedId !== undefined && linked === undefined ? (
                <p className="text-sm text-fg-muted">Atom not found.</p>
              ) : (
                <form onSubmit={(event) => void save(event)}>
                  <fieldset disabled={busy} className="space-y-3">
                    <label className="block text-sm">
                      Atom name
                      <input
                        className={input}
                        value={name}
                        onChange={(event) => {
                          setName(event.target.value)
                          edit()
                        }}
                        maxLength={100}
                        required
                      />
                    </label>
                    <label className="block text-sm">
                      Atom category (optional)
                      <input
                        className={input}
                        list={atomCategoryList}
                        maxLength={40}
                        placeholder="Uncategorized"
                        value={atomCategory}
                        onChange={(event) => {
                          setAtomCategory(event.target.value)
                          edit()
                        }}
                      />
                    </label>
                    <datalist id={atomCategoryList}>
                      {catalog.categories.map((category) => (
                        <option key={category} value={category} />
                      ))}
                    </datalist>
                    <label className="block text-sm">
                      Description (optional)
                      <textarea
                        className={input}
                        rows={2}
                        maxLength={500}
                        value={description}
                        onChange={(event) => {
                          setDescription(event.target.value)
                          edit()
                        }}
                      />
                    </label>
                    <label className="block text-sm">
                      Shell command
                      <textarea
                        className={`${input} font-mono`}
                        rows={4}
                        value={atomStep?.command ?? ''}
                        onChange={(event) => {
                          const step = {
                            ...(atomStep ?? {
                              id: stepId(),
                              kind: 'terminal' as const,
                              title: 'Terminal #1',
                              prompt: '',
                              position: draft.graph.positions.plan,
                            }),
                            command: event.target.value,
                          }
                          setDraft({
                            ...draft,
                            graph: {
                              ...draft.graph,
                              routes: { ...draft.graph.routes, start: step.id },
                              steps: [step],
                            },
                          })
                          edit()
                        }}
                        required
                      />
                    </label>
                    <label className="block text-sm">
                      Required inputs (one name per line)
                      <textarea
                        className={`${input} font-mono`}
                        rows={3}
                        value={draft.inputs?.join('\n') ?? ''}
                        onChange={(event) => {
                          setDraft({ ...draft, inputs: event.target.value.split('\n') })
                          edit()
                        }}
                      />
                    </label>
                    <Button type="submit" size="sm" disabled={workflows === null}>
                      {template
                        ? 'Save as atom'
                        : linked === undefined
                          ? 'Save atom'
                          : 'Save changes'}
                    </Button>
                  </fieldset>
                </form>
              )}
            </div>
          )}
        </section>
      ) : workflows === null ? (
        loadError === null ? (
          <p role="status" className="py-4 pr-4 pl-14 text-sm text-fg-muted md:pl-4">
            Loading workflows...
          </p>
        ) : (
          <div className="py-2 pr-4 pl-14 md:pl-4">
            <button
              type="button"
              className={secondary}
              onClick={() => {
                setLoadError(null)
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
              library={workflows}
              workflowId={selectedId}
              onChange={(workflow) => {
                setDraft(workflow)
                edit()
              }}
              workspace
              standaloneLaunch={category === 'task'}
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
