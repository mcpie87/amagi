import { errMsg } from '@amagi/core/errors'
import type { ReadyTask, RunnerStatus } from '@amagi/core/run-service'
import type { ProjectedTask, Stage } from '@amagi/core/view'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { getTrackerList } from '../api.ts'
import { tasksRoute } from '../routes.tsx'
import { type RepoInfo, useDashboard, useRepoSnapshots } from '../store.tsx'
import { EmptyState, useNow } from '../ui.tsx'
import type { Issue } from './issue-model.ts'
import { NewTaskView } from './new-task.tsx'
import { ProposalsInbox } from './proposals.tsx'
import { fetchJson as getJson } from './settings-ui.tsx'
import { type BoardCard, type BoardSource, buildBoard, type EpicChip } from './task-board.ts'
import { TaskDetail } from './task-detail.tsx'
import { EpicChipView, STAGE_ACCENT, TaskRow } from './task-row.tsx'
import { WorkersPanel } from './workers.tsx'

/** Re-read the visible repositories at this cadence; the current repository also streams its runs. */
const POLL_MS = 5000
/** Done shows this many of its most recent tasks until "show all". */
const DONE_RECENT = 8

/** List order: what needs a human first, finished work last. */
const LIST_ORDER: readonly Stage[] = [
  'Needs you',
  'Running',
  'Review',
  'PR open',
  'Ready',
  'Backlog',
  'Done',
]

type TasksSearch = {
  issue?: string
  taskRepo?: string
  repo?: string
  epic?: string
  taskWorkflow?: string
}
/** Sets or clears keys; exactOptionalPropertyTypes rules out writing `undefined` into them. */
function withSearch(
  prev: TasksSearch,
  patch: Partial<Record<keyof TasksSearch, string | undefined>>,
): TasksSearch {
  const next: TasksSearch = { ...prev }
  for (const key of Object.keys(patch) as (keyof TasksSearch)[]) {
    const value = patch[key]
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next
}

type RepoLoad = {
  issues: Issue[]
  ready: ReadyTask[]
  tasks: ProjectedTask[]
  runner: RunnerStatus | null
  eligibleEpics: string[]
}

type Load = { ok: true; data: RepoLoad } | { ok: false; error: string }

async function loadRepo(key: string): Promise<RepoLoad> {
  const [issues, ready, tasks, runner, eligible] = await Promise.all([
    getTrackerList<Issue>(`/api/repos/${key}/issues`),
    getTrackerList<ReadyTask>(`/api/repos/${key}/ready-queue`),
    getJson<ProjectedTask[]>(`/api/repos/${key}/tasks?limit=1000`),
    // Without a runner service the repo still shows its issues, just without worker and seat.
    getJson<RunnerStatus>(`/api/repos/${key}/runner`).catch(() => null),
    // Optional per tracker; without it no epic chip carries the close action.
    getJson<{ id: string }[]>(`/api/repos/${key}/epics/close-eligible`).catch(() => []),
  ])
  return { issues, ready, tasks, runner, eligibleEpics: eligible.map((epic) => epic.id) }
}

/** Re-read the requested repositories' issues, queue, runs and epics on each poll and refresh. */
function useRepoLoads(repos: RepoInfo[] | null, refresh: number): Record<string, Load> {
  const [loads, setLoads] = useState<Record<string, Load>>({})
  useEffect(() => {
    void refresh
    if (repos === null) return
    // A repo whose config does not load is reported by its readiness checks instead.
    const loadable = repos.filter(
      (repo) => repo.ready?.every((check) => check.name !== 'config' || check.ok) ?? true,
    )
    let active = true
    const load = () => {
      void Promise.all(
        loadable.map(async (repo): Promise<[string, Load]> => {
          try {
            return [repo.key, { ok: true, data: await loadRepo(repo.key) }]
          } catch (err) {
            return [repo.key, { ok: false, error: errMsg(err) }]
          }
        }),
      ).then((entries) => {
        if (active) setLoads(Object.fromEntries(entries))
      })
    }
    load()
    const timer = setInterval(load, POLL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [repos, refresh])
  return loads
}

export function TasksView() {
  const { tab } = useSearch({ from: tasksRoute.id })
  return tab === undefined ? <TaskList /> : <NewTaskView />
}

/** Tasks grouped by stage, with the selected task in a reading pane. */
function TaskList() {
  const { repos, selected, selectRepo } = useDashboard()
  const snapshots = useRepoSnapshots()
  const {
    issue: openId,
    taskRepo,
    repo: repoParam,
    epic: epicFilter,
    taskWorkflow,
  } = useSearch({ from: tasksRoute.id })
  const repoFilter = repoParam ?? selected ?? ''
  const detailRepo = taskRepo ?? (repoFilter || selected)
  const routeRepo = repos?.find(({ key }) => key === detailRepo)?.key ?? null
  const scopedRepos = useMemo(
    () => (repoFilter === '' ? repos : (repos?.filter((repo) => repo.key === repoFilter) ?? null)),
    [repos, repoFilter],
  )
  const navigate = useNavigate()
  const [refresh, setRefresh] = useState(0)
  const loads = useRepoLoads(scopedRepos, refresh)
  const [query, setQuery] = useState('')
  const [showAllDone, setShowAllDone] = useState(false)
  const [stageFilter, setStageFilter] = useState<'All' | Stage>('All')
  const now = useNow()
  const refreshAll = () => setRefresh((value) => value + 1)

  const { cards, epics, errors } = useMemo(() => {
    const sources: BoardSource[] = []
    const failures: string[] = []
    for (const repo of scopedRepos ?? []) {
      const load = loads[repo.key]
      if (load === undefined) continue
      if (!load.ok) {
        failures.push(`${repo.name}: ${load.error}`)
        continue
      }
      const snapshot = snapshots.get(repo.key)
      sources.push({
        repo: { key: repo.key, name: repo.name, watchers: repo.watchers },
        issues: load.data.issues,
        ready: snapshot?.readyQueue ?? load.data.ready,
        tasks: snapshot === undefined ? load.data.tasks : Object.values(snapshot.state.tasks),
        runner: load.data.runner,
        eligibleEpics: load.data.eligibleEpics,
      })
    }
    return { ...buildBoard(sources), errors: failures }
  }, [scopedRepos, loads, snapshots])

  const needle = query.trim().toLowerCase()
  const shown = cards.filter(
    (card) =>
      (epicFilter === undefined || card.epicId === epicFilter) &&
      (needle === '' ||
        card.title.toLowerCase().includes(needle) ||
        card.id.toLowerCase().includes(needle)),
  )
  const byPriority = (a: BoardCard, b: BoardCard) => (a.priority ?? 5) - (b.priority ?? 5)
  const byRecent = (a: BoardCard, b: BoardCard) =>
    (b.task?.updatedAt ?? 0) - (a.task?.updatedAt ?? 0)

  const openTask = (repo: string, issue: string) => {
    if (selected !== null && selected !== repo) selectRepo(repo)
    void navigate({
      to: '/tasks',
      search: (prev: TasksSearch) =>
        withSearch(prev, { issue, taskRepo: repo, taskWorkflow: undefined }),
    })
  }
  const pickEpic = (epic: EpicChip) => {
    const active = epicFilter === epic.id && repoFilter === epic.repo.key
    void navigate({
      to: '/tasks',
      search: (prev: TasksSearch) =>
        withSearch(prev, active ? { epic: undefined } : { repo: epic.repo.key, epic: epic.id }),
      replace: true,
    })
  }

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Tasks</h1>
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search tasks…"
            className="w-52 rounded border border-line-strong bg-surface px-3 py-1.5 text-sm text-fg-strong placeholder:text-fg-faint focus:border-accent"
          />
          {repos !== null && repos.length > 1 && (
            <select
              aria-label="Filter tasks by repository"
              value={repoFilter}
              onChange={(e) =>
                void navigate({
                  to: '/tasks',
                  search: (prev: TasksSearch) =>
                    withSearch(prev, {
                      repo: e.target.value === selected ? undefined : e.target.value,
                      epic: undefined,
                    }),
                  replace: true,
                })
              }
              className="rounded border border-line-strong bg-surface px-2 py-1 text-sm"
            >
              <option value="">All repositories</option>
              {repos.map((repo) => (
                <option key={repo.key} value={repo.key}>
                  {repo.name}
                </option>
              ))}
            </select>
          )}
          <span className="text-sm text-fg-faint">
            {shown.length} {shown.length === 1 ? 'task' : 'tasks'}
          </span>
          <Link
            to="/tasks"
            search={(prev: TasksSearch) => ({ ...prev, tab: 'new' })}
            className="rounded bg-accent px-3 py-1 text-sm font-medium text-on-solid hover:bg-accent/90"
          >
            New task
          </Link>
        </div>
      </div>
      {errors.length > 0 && (
        <p className="mb-4 text-sm text-red-ink">Could not load tasks: {errors.join('; ')}</p>
      )}
      <ProposalsInbox
        key={repoFilter}
        repos={scopedRepos ?? []}
        refresh={refresh}
        onChanged={refreshAll}
        openTask={openTask}
      />
      <WorkersPanel />
      {epics.length > 0 && (
        <section className="mb-4 flex flex-wrap gap-2" aria-label="Epics">
          {epics.map((epic) => (
            <EpicChipView
              key={`${epic.repo.key}/${epic.id}`}
              epic={epic}
              active={epicFilter === epic.id && repoFilter === epic.repo.key}
              onPick={() => pickEpic(epic)}
              onClosed={refreshAll}
            />
          ))}
        </section>
      )}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-col rounded-lg border border-line-strong bg-surface lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:w-[30rem] lg:shrink-0">
          <div className="flex flex-wrap gap-1 border-b border-line-strong p-2" role="tablist">
            {(['All', ...LIST_ORDER] as const).map((folder) => {
              const count =
                folder === 'All'
                  ? shown.length
                  : shown.filter((card) => card.stage === folder).length
              const current = folder === stageFilter
              return (
                <button
                  key={folder}
                  type="button"
                  role="tab"
                  aria-selected={current}
                  onClick={() => setStageFilter(folder)}
                  className={`flex items-center gap-1.5 rounded px-2 py-1 text-xs ${
                    current
                      ? 'bg-raised font-medium text-fg-strong'
                      : 'text-fg-muted hover:bg-raised'
                  }`}
                >
                  {folder !== 'All' && (
                    <span aria-hidden className={`size-1.5 rounded-full ${STAGE_ACCENT[folder]}`} />
                  )}
                  {folder}
                  <span className="tabular-nums text-fg-faint">{count}</span>
                </button>
              )
            })}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {LIST_ORDER.filter((stage) => stageFilter === 'All' || stageFilter === stage).map(
              (stage) => {
                const inStage = shown
                  .filter((card) => card.stage === stage)
                  .sort(stage === 'Done' ? byRecent : byPriority)
                if (inStage.length === 0) return null
                const listed =
                  stage === 'Done' && !showAllDone ? inStage.slice(0, DONE_RECENT) : inStage
                return (
                  <section key={stage} aria-label={stage}>
                    {stageFilter === 'All' && (
                      <h2 className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-surface px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">
                        {stage}
                        <span className="tabular-nums font-normal text-fg-faint">
                          {inStage.length}
                        </span>
                      </h2>
                    )}
                    <ul className="divide-y divide-line">
                      {listed.map((card) => (
                        <TaskRow
                          key={`${card.repo.key}/${card.id}`}
                          card={card}
                          now={now}
                          active={card.id === openId && card.repo.key === routeRepo}
                          live={card.repo.key === selected}
                          onOpen={() => openTask(card.repo.key, card.id)}
                        />
                      ))}
                      {stage === 'Done' && inStage.length > DONE_RECENT && (
                        <li>
                          <button
                            type="button"
                            onClick={() => setShowAllDone((value) => !value)}
                            className="w-full px-3 py-2 text-xs text-sky-ink hover:bg-raised"
                          >
                            {showAllDone ? 'Show recent' : `Show all ${inStage.length}`}
                          </button>
                        </li>
                      )}
                    </ul>
                  </section>
                )
              },
            )}
            {shown.filter((card) => stageFilter === 'All' || card.stage === stageFilter).length ===
              0 && <p className="px-3 py-6 text-sm text-fg-faint">Nothing here.</p>}
          </div>
        </div>
        <div className="min-w-0 flex-1 rounded-lg border border-line bg-surface p-4">
          {openId !== undefined && routeRepo !== null ? (
            <>
              <div className="mb-3 flex items-center justify-end gap-3 text-sm">
                <Link
                  to="/tasks/$id"
                  params={{ id: openId }}
                  search={{ repo: routeRepo }}
                  className="text-sky-ink hover:underline"
                >
                  Open full page
                </Link>
                <button
                  type="button"
                  onClick={() =>
                    void navigate({
                      to: '/tasks',
                      search: (prev: TasksSearch) =>
                        withSearch(prev, { issue: undefined, taskRepo: undefined }),
                      replace: true,
                    })
                  }
                  className="text-fg-muted hover:text-fg"
                >
                  Close
                </button>
              </div>
              <TaskDetail
                key={`${routeRepo}/${openId}`}
                repo={routeRepo}
                id={openId}
                taskWorkflow={taskWorkflow}
                onChanged={refreshAll}
              />
            </>
          ) : (
            <EmptyState icon="runs" title="No task selected">
              Pick a task from the list to see its runs, log and actions.
            </EmptyState>
          )}
        </div>
      </div>
    </section>
  )
}
