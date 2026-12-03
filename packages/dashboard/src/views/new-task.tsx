import { errMsg } from '@amagi/core/errors'
import { Link, useLocation, useNavigate, useRouter, useSearch } from '@tanstack/react-router'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { refreshPoll } from '../hub-client.ts'
import { tasksRoute } from '../routes.tsx'
import { type RepoInfo, useDashboard } from '../store.tsx'
import { getWorkflows, type SavedWorkflow, startTaskDraft } from '../workflows-api.ts'
import { ChatWorkspace } from './chat.tsx'
import { IssueForm } from './issue-form.tsx'
import { input, secondary } from './settings-ui.tsx'

const panel = 'rounded-lg border border-line bg-surface p-4 sm:p-6'

export function NewTaskView() {
  const { repos, selected, selectRepo } = useDashboard()
  const { tab, draftRepo, draft, taskWorkflow, ...listSearch } = useSearch({ from: tasksRoute.id })
  const navigate = useNavigate()
  const router = useRouter()
  const href = useLocation({ select: (location) => location.href })
  const titleRef = useRef<HTMLHeadingElement>(null)
  const manual = tab === 'manual'
  const planning = !manual && draft !== undefined
  const destination = repos?.find(({ key }) => key === draftRepo)
  const preferred = listSearch.repo || selected || (repos?.length === 1 ? repos[0]?.key : '') || ''

  // biome-ignore lint/correctness/useExhaustiveDependencies: Move focus when the page step changes.
  useEffect(() => {
    titleRef.current?.focus()
  }, [tab, draft])

  const fileDone = (repo: string, id: string) => {
    refreshPoll(`${apiBase}/api/repos/${repo}/ready-queue`)
    if (router.state.location.href !== href) return
    if (selected !== null && selected !== repo) selectRepo(repo)
    void navigate({
      to: '/tasks',
      search: {
        repo,
        issue: id,
        taskRepo: repo,
        ...(taskWorkflow === undefined ? {} : { taskWorkflow }),
      },
      replace: true,
    })
  }
  const pickWorkflow = { ...listSearch, tab: 'new' as const }

  return (
    <section className="mx-auto w-full max-w-4xl">
      <Link to="/tasks" search={listSearch} className="text-sm text-sky-ink hover:underline">
        Back to tasks
      </Link>
      <header className="my-4">
        <h1 ref={titleRef} tabIndex={-1} className="text-xl font-semibold">
          {planning ? 'Draft a task' : 'New task'}
        </h1>
        {destination !== undefined && (manual || planning) && (
          <p className="mt-1 text-sm text-fg-muted">Repository: {destination.name}</p>
        )}
      </header>
      {manual || planning ? (
        destination === undefined ? (
          <p role="alert" className="text-sm text-red-ink">
            The repository for this draft is unavailable.{' '}
            <Link to="/tasks" search={pickWorkflow} className="text-sky-ink hover:underline">
              Start a new draft
            </Link>
          </p>
        ) : manual ? (
          <div className={`max-w-2xl ${panel}`}>
            <IssueForm
              key={destination.key}
              repo={destination.key}
              mode="create"
              heading="Write the issue yourself"
              initial={null}
              onClose={() => void navigate({ to: '/tasks', search: pickWorkflow, replace: true })}
              onSaved={(id) => fileDone(destination.key, id)}
            />
          </div>
        ) : (
          <ChatWorkspace
            key={`${destination.key}/${draft}`}
            repo={destination.key}
            threadTarget={draft}
            onIssueFiled={(id) => fileDone(destination.key, id)}
          />
        )
      ) : (
        <WorkflowPicker
          key={preferred}
          repos={repos ?? []}
          preferred={preferred}
          onStarted={(repo, id) =>
            navigate({
              to: '/tasks',
              search: { ...pickWorkflow, draftRepo: repo, draft: id },
            })
          }
          onManual={(repo, workflowId) =>
            void navigate({
              to: '/tasks',
              search: {
                ...listSearch,
                tab: 'manual',
                draftRepo: repo,
                ...(workflowId === undefined ? {} : { taskWorkflow: workflowId }),
              },
            })
          }
        />
      )}
    </section>
  )
}

function WorkflowPicker({
  repos,
  preferred,
  onStarted,
  onManual,
}: {
  repos: RepoInfo[]
  preferred: string
  onStarted: (repo: string, id: string) => Promise<void>
  onManual: (repo: string, workflowId?: string) => void
}) {
  const [repo, setRepo] = useState(preferred)
  const [workflowId, setWorkflowId] = useState('')
  const [workflows, setWorkflows] = useState<SavedWorkflow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const launch = useRef<AbortController | null>(null)
  const canFile = repos.some(({ key }) => key === repo)
  const selectedWorkflow = workflows?.find(({ id }) => id === workflowId)
  const canDraft = selectedWorkflow !== undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry reloads the workflow library.
  useEffect(() => {
    const controller = new AbortController()
    void getWorkflows(controller.signal).then(
      (entries) => {
        if (controller.signal.aborted) return
        setWorkflows(
          entries
            .filter(({ category }) => category === 'task')
            .sort((a, b) => a.name.localeCompare(b.name)),
        )
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setLoadError(errMsg(cause))
      },
    )
    return () => controller.abort()
  }, [loadAttempt])
  useEffect(() => () => launch.current?.abort(), [])

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (launch.current !== null || !canFile || !canDraft || !workflowId) return
    const controller = new AbortController()
    launch.current = controller
    setError(null)
    setStarting(true)
    try {
      const { id } = await startTaskDraft(repo, workflowId, controller.signal)
      if (!controller.signal.aborted) await onStarted(repo, id)
    } catch (cause) {
      if (!controller.signal.aborted) setError(errMsg(cause))
    } finally {
      launch.current = null
      if (!controller.signal.aborted) setStarting(false)
    }
  }

  return (
    <form onSubmit={start} className={`max-w-2xl space-y-5 ${panel}`}>
      <div>
        <label htmlFor="new-task-repo" className="mb-1 block text-sm font-medium">
          Destination repository
        </label>
        <select
          id="new-task-repo"
          className={input}
          value={canFile ? repo : ''}
          disabled={starting}
          required
          onChange={(event) => setRepo(event.target.value)}
        >
          <option value="" disabled>
            Choose a repository
          </option>
          {repos.map(({ key, name }) => (
            <option key={key} value={key}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <fieldset disabled={starting} aria-describedby="new-task-workflow-help" className="space-y-2">
        <legend className="text-sm font-medium">Task workflow</legend>
        <p id="new-task-workflow-help" className="text-sm text-fg-muted">
          Select a Task workflow to start drafting an issue. Drafting does not depend on workflow
          steps.
        </p>
        {loadError !== null ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-ink">
              Could not load workflows: {loadError}
            </p>
            <button
              type="button"
              className={secondary}
              onClick={() => {
                setLoadError(null)
                setLoadAttempt((attempt) => attempt + 1)
              }}
            >
              Retry
            </button>
          </div>
        ) : workflows === null ? (
          <p role="status" className="text-sm text-fg-muted">
            Loading workflows…
          </p>
        ) : workflows.length === 0 ? (
          <p className="text-sm text-fg-muted">
            No Task workflows.{' '}
            <Link to="/workflows" className="text-sky-ink hover:underline">
              Set up a workflow in Workflows
            </Link>
            .
          </p>
        ) : (
          workflows.map(({ id, name }) => (
            <label
              key={id}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-line-strong px-3 py-2 text-sm hover:bg-raised has-checked:border-accent has-checked:bg-raised"
            >
              <input
                type="radio"
                name="task-workflow"
                value={id}
                checked={workflowId === id}
                onChange={() => setWorkflowId(id)}
                className="accent-accent"
              />
              <span className="wrap-anywhere">{name}</span>
            </label>
          ))
        )}
      </fieldset>
      {error !== null && (
        <p role="alert" className="text-sm text-red-ink">
          Could not start draft: {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={starting || !canFile || !canDraft}
          className="rounded bg-accent px-3 py-1 text-sm font-medium text-on-solid hover:bg-accent/90 disabled:opacity-50"
        >
          {starting ? 'Starting draft…' : 'Start draft'}
        </button>
        <button
          type="button"
          className={secondary}
          disabled={starting || !canFile}
          onClick={() => onManual(repo, workflowId || undefined)}
        >
          Write manually
        </button>
      </div>
    </form>
  )
}
