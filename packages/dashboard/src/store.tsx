import type { Diagnostic } from '@amagi/core'
import { agentLogKey, agentLogStore } from '@amagi/core/agent-log'
import type { Config } from '@amagi/core/config'
import type { StoredEvent } from '@amagi/core/events'
import type { ReadyTask, RunnerStatus, RunOptions } from '@amagi/core/run-service'
import {
  compactReplayEvent,
  type DashboardState,
  initialDashboardState,
  reduceBatch,
} from '@amagi/core/view'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { apiBase } from './api.ts'
import { pollOk, refreshPoll, resyncRepo, type StreamStatus, usePoll } from './hub-client.ts'
import { backfills, isLogEvent, noTasks, RepoFeed, type RepoSnapshot } from './repo-feed.tsx'

export type RepoInfo = {
  key: string
  name: string
  path: string
  /** Legacy participation flag for fleet workers. Manual starts ignore it. */
  workers: boolean
  /** Whether the server runs optional background sweeps for this repo. */
  watchers: boolean
  ready: Diagnostic[] | null
}

/** Failed readiness checks: a repo with any of these cannot run work and needs the operator. */
export function repoBlockers(repo: RepoInfo): Diagnostic[] {
  return repo.ready?.filter((check) => !check.ok && check.advisory !== true) ?? []
}

/** Failed advisory checks: worth fixing, but the repo still claims and runs work. */
export function repoWarnings(repo: RepoInfo): Diagnostic[] {
  return repo.ready?.filter((check) => !check.ok && check.advisory === true) ?? []
}

type DashboardValue = {
  repos: RepoInfo[] | null
  /** Why the latest repos poll failed; the last good list stays in `repos`. */
  reposError: string | null
  readinessFailed: boolean
  selected: string | null
  scopedRepos: RepoInfo[]
  selectRepo: (key: string | null) => void
  refreshRepos: () => void
  addRepo: (path: string) => Promise<RepoInfo | { error: string }>
  /**
   * Reconnects a repo's live event stream after a mutation. All mode picks
   * up the change on its next poll.
   */
  resyncStream: (repo?: string) => void
}

const ReposContext = createContext<DashboardValue>({
  repos: null,
  reposError: null,
  readinessFailed: false,
  selected: null,
  scopedRepos: [],
  selectRepo: () => {},
  refreshRepos: () => {},
  addRepo: async () => ({ error: 'no provider' }),
  resyncStream: () => {},
})

const SnapshotsContext = createContext<ReadonlyMap<string, RepoSnapshot>>(new Map())
const emptyState = initialDashboardState()

function readStored(): string | null {
  try {
    return localStorage.getItem('amagi:repo')
  } catch {
    return null
  }
}

const reposUrl = `${apiBase}/api/repos`
const readinessUrl = `${reposUrl}/readiness`
const refreshRepos = () => {
  refreshPoll(reposUrl)
  refreshPoll(readinessUrl)
}
const noRepos: RepoInfo[] = []
/** Follow one repository live, or poll compact events per repo in All mode. */
export function DashboardProvider({ children }: { children: ReactNode }) {
  const [registry, setRegistry] = useState<Omit<RepoInfo, 'ready'>[] | null>(null)
  const [readiness, setReadiness] = useState<Record<string, { path: string; ready: Diagnostic[] }>>(
    {},
  )
  const [reposError, setReposError] = useState<string | null>(null)
  const [storedKey, setStoredKey] = useState<string | null>(readStored)
  const selected = storedKey || null
  // Only readiness probes external services. It must not hold up the registry.
  const readinessPoll = usePoll(registry?.length ? readinessUrl : null, 15_000)
  const readinessFailed = readinessPoll !== undefined && !pollOk(readinessPoll)
  useEffect(() => {
    if (!pollOk(readinessPoll)) return
    const checks = readinessPoll.body as typeof readiness
    setReadiness((prev) => (JSON.stringify(prev) === JSON.stringify(checks) ? prev : checks))
  }, [readinessPoll])
  const repos = useMemo(
    () =>
      registry?.map((repo) => {
        const checks = readiness[repo.key]
        return { ...repo, ready: checks?.path === repo.path ? checks.ready : null }
      }) ?? null,
    [registry, readiness],
  )
  const scopedRepos = useMemo(
    () =>
      selected === null
        ? (repos ?? noRepos)
        : (repos?.filter((r) => r.key === selected) ?? noRepos),
    [repos, selected],
  )
  const resyncStream = useCallback(
    (repo = selected) => {
      if (repo !== null) resyncRepo(repo)
    },
    [selected],
  )

  const reposPoll = usePoll(reposUrl, 15_000)
  useEffect(() => {
    if (reposPoll === undefined) return
    // A failed poll (every `bun --watch` restart) must not empty the list and unmount the open page.
    if (reposPoll === null) {
      setReposError('server unreachable')
      return
    }
    if (!pollOk(reposPoll)) {
      setReposError('the server answered with an error')
      return
    }
    const list = reposPoll.body as Omit<RepoInfo, 'ready'>[]
    setReposError(null)
    // Keep an unchanged list stable so repo-scoped reads do not restart on every poll.
    setRegistry((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list))
    setStoredKey((prev) =>
      prev === '' || list.some((r) => r.key === prev) ? prev : (list[0]?.key ?? null),
    )
  }, [reposPoll])

  const selectRepo = useCallback((key: string | null) => {
    const stored = key ?? ''
    setStoredKey(stored)
    try {
      localStorage.setItem('amagi:repo', stored)
    } catch {
      // storage unavailable, the choice just won't persist
    }
  }, [])

  const addRepo = useCallback(async (path: string): Promise<RepoInfo | { error: string }> => {
    const res = await fetch(`${apiBase}/api/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    })
    const body = (await res.json()) as RepoInfo | { error: string }
    if (!res.ok) return body
    refreshRepos()
    return body
  }, [])

  return (
    <ReposContext.Provider
      value={{
        repos,
        reposError,
        readinessFailed,
        selected,
        scopedRepos,
        selectRepo,
        refreshRepos,
        addRepo,
        resyncStream,
      }}
    >
      <RepositoryFeeds key={storedKey} repos={scopedRepos} polling={selected === null}>
        {children}
      </RepositoryFeeds>
    </ReposContext.Provider>
  )
}

function RepositoryFeeds({
  repos,
  polling,
  children,
}: {
  repos: RepoInfo[]
  polling: boolean
  children: ReactNode
}) {
  const [snapshots, setSnapshots] = useState(new Map<string, RepoSnapshot>())
  const publish = useCallback((repo: string, snapshot: RepoSnapshot | null) => {
    setSnapshots((previous) => {
      const next = new Map(previous)
      if (snapshot === null) next.delete(repo)
      else next.set(repo, snapshot)
      return next
    })
  }, [])
  return (
    <SnapshotsContext.Provider value={snapshots}>
      {repos.map(({ key }) => (
        <RepoFeed key={key} repo={key} polling={polling} publish={publish} />
      ))}
      {children}
    </SnapshotsContext.Provider>
  )
}

const OTHER_REPO_LOG_POLL_MS = 4000

/**
 * Fills a task's agent log buffer with the lines the compact replay left out.
 * A repo other than the streamed one has no live lines, so its log is polled
 * instead: everything stored so far, then the lines added since.
 */
/** Fetches stored events, throwing on a non-OK status so callers can retry instead of mistaking it for empty. */
function fetchEvents(url: string): Promise<StoredEvent[]> {
  return fetch(url).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json() as Promise<StoredEvent[]>
  })
}

export function useAgentLogBackfill(repo: string, taskId: string, attempt: number): void {
  const replayed = useContext(SnapshotsContext).get(repo)?.replayed
  const streamed = replayed !== undefined
  const untilSeq = streamed ? replayed : Number.MAX_SAFE_INTEGER
  useEffect(() => {
    if (streamed) return
    const key = agentLogKey(repo, taskId, attempt)
    let alive = true
    let sinceSeq = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = () => {
      fetchEvents(
        `${apiBase}/api/repos/${repo}/tasks/${encodeURIComponent(taskId)}/agent-log?attempt=${attempt}&untilSeq=${Number.MAX_SAFE_INTEGER}&sinceSeq=${sinceSeq}`,
      )
        .then((events) => {
          if (!alive) return
          const lines = events.filter(isLogEvent)
          if (sinceSeq === 0) {
            // The buffer may hold lines from an earlier visit or stream.
            agentLogStore.get(key).clear()
            agentLogStore.backfill(key, lines)
          } else {
            for (const line of lines) {
              if (line.type === 'checks.output')
                agentLogStore.appendCheckOutput(key, line.ts, line.text)
              else agentLogStore.append(key, line.role, line.ts, line.event)
            }
          }
          sinceSeq = events.at(-1)?.seq ?? sinceSeq
        })
        .catch(() => {})
        .finally(() => {
          if (alive) timer = setTimeout(poll, OTHER_REPO_LOG_POLL_MS)
        })
    }
    poll()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [streamed, repo, taskId, attempt])
  useEffect(() => {
    if (!streamed || untilSeq === null) return
    const key = agentLogKey(repo, taskId, attempt)
    if (backfills.get(key) === untilSeq) return
    backfills.set(key, untilSeq)
    // fetchEvents throws on a non-OK status, so the catch below forgets the key and a remount asks again.
    fetchEvents(
      `${apiBase}/api/repos/${repo}/tasks/${encodeURIComponent(taskId)}/agent-log?attempt=${attempt}&untilSeq=${untilSeq}`,
    )
      .then((events) => {
        // A reconnect since the request cleared the buffer and asked again.
        if (backfills.get(key) !== untilSeq) return
        agentLogStore.backfill(key, events.filter(isLogEvent))
      })
      .catch(() => backfills.delete(key))
  }, [streamed, repo, taskId, attempt, untilSeq])
}

export function useDashboard(): DashboardValue {
  return useContext(ReposContext)
}

export function useRepoSnapshots(): ReadonlyMap<string, RepoSnapshot> {
  return useContext(SnapshotsContext)
}

export function useRepoState(repo: string | null): DashboardState {
  const snapshots = useRepoSnapshots()
  return repo === null ? emptyState : (snapshots.get(repo)?.state ?? emptyState)
}

/** Detail needs a live task stream even when the board is polling multiple repositories. */
export function useTaskState(repo: string, taskId: string): DashboardState {
  const { selected } = useDashboard()
  const repoState = useRepoState(repo)
  const scope = selected === repo ? null : `${repo}/${taskId}`
  const [detail, setDetail] = useState<{ scope: string; state: DashboardState } | null>(null)
  useEffect(() => {
    if (scope === null) return
    const query = new URLSearchParams({ taskId, compact: '1' })
    const source = new EventSource(
      `${apiBase}/api/repos/${encodeURIComponent(repo)}/stream?${query}`,
    )
    let cursor = 0
    let frame: number | undefined
    let pending: StoredEvent[] = []
    let state = initialDashboardState()
    const flush = () => {
      frame = undefined
      state = reduceBatch(state, pending)
      pending = []
      setDetail({ scope, state })
    }
    source.onmessage = ({ data }: MessageEvent<string>) => {
      const event = JSON.parse(data) as StoredEvent
      if (event.seq <= cursor) return
      cursor = event.seq
      const compact = compactReplayEvent(event)
      if (compact !== null) {
        pending.push(compact)
        frame ??= requestAnimationFrame(flush)
      }
    }
    return () => {
      source.close()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [scope, repo, taskId])
  const repoSeq = repoState.byTask[taskId]?.at(-1)?.seq ?? 0
  return detail !== null && detail.scope === scope && detail.state.latestSeq >= repoSeq
    ? detail.state
    : repoState
}

/** The repo's unclaimed ready queue, first-created first. */
export function useReadyQueue(repo: string): ReadyTask[] {
  return useRepoSnapshots().get(repo)?.readyQueue ?? noTasks
}

type RunLaunch =
  | { workflow: RunOptions['workflow'] }
  | { workflowId: string; inputs?: Record<string, string> }

type RunnerApi = {
  status: RunnerStatus | null
  /** Choices for a manual launch, or null before the first fetch. */
  options: RunOptionsInfo | null
  start: (
    taskId: string,
    opts: RunLaunch,
  ) => Promise<{ ok: true; taskId: string } | { ok: false; error?: string }>
  stop: (taskId: string) => Promise<{ ok: boolean; error?: string }>
}

type RunOptionsInfo = {
  harnesses: { name: string; kind: Config['harness']['implement']['kind'] }[]
  models: Record<string, string[]>
  efforts: Record<string, string[]>
  default: null
}

const RunnerContext = createContext<RunnerApi>({
  status: null,
  options: null,
  start: async () => ({ ok: false }),
  stop: async () => ({ ok: false }),
})

/** Runner availability plus launch/stop, polled so the header stays honest. */
export function RunnerProvider({ repo, children }: { repo?: string; children: ReactNode }) {
  const dashboard = useContext(ReposContext)
  const selected = repo ?? dashboard.selected
  const optionsRepo = selected ?? dashboard.repos?.[0]?.key ?? null
  const runnerUrl = selected === null ? null : `${apiBase}/api/repos/${selected}/runner`
  const runnerPoll = usePoll(runnerUrl, 4000)
  const status = pollOk(runnerPoll) ? (runnerPoll.body as RunnerStatus) : null
  const [options, setOptions] = useState<RunOptionsInfo | null>(null)

  useEffect(() => {
    setOptions(null)
    if (optionsRepo === null) return
    let alive = true
    fetch(`${apiBase}/api/repos/${optionsRepo}/runner/options`)
      .then((r) => (r.ok ? (r.json() as Promise<RunOptionsInfo>) : null))
      .then((value) => {
        if (alive) setOptions(value)
      })
      .catch(() => {
        if (alive) setOptions(null)
      })
    return () => {
      alive = false
    }
  }, [optionsRepo])

  // The mutation lands in the store only after this request; if the event
  // stream is stale the change never arrives, so force a resync.
  const runCall = async (
    path: string,
    payload?: unknown,
  ): Promise<{ taskId: string | undefined } | { error: string }> => {
    const repoKey = selected as string
    try {
      const res = await fetch(`${apiBase}/api/repos/${repoKey}/${path}`, {
        method: 'POST',
        ...(payload === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
      })
      if (runnerUrl !== null) refreshPoll(runnerUrl)
      dashboard.resyncStream(repoKey)
      const body = (await res.json().catch(() => null)) as {
        taskId?: string
        error?: string
      } | null
      return res.ok ? { taskId: body?.taskId } : { error: body?.error ?? `HTTP ${res.status}` }
    } catch {
      return { error: 'could not reach the amagi server' }
    }
  }

  const start = async (
    taskId: string,
    opts: RunLaunch,
  ): Promise<{ ok: true; taskId: string } | { ok: false; error?: string }> => {
    if (selected === null) return { ok: false, error: 'select a repository first' }
    const res = await runCall('runs', { taskId, ...opts })
    return 'error' in res ? { ok: false, error: res.error } : { ok: true, taskId: res.taskId ?? '' }
  }

  const stop = async (taskId: string): Promise<{ ok: boolean; error?: string }> => {
    if (selected === null) return { ok: false, error: 'select a repository first' }
    const res = await runCall(`runs/${taskId}/stop`)
    return 'error' in res ? { ok: false, error: res.error } : { ok: true }
  }

  return (
    <RunnerContext.Provider value={{ status, options, start, stop }}>
      {children}
    </RunnerContext.Provider>
  )
}

export function useRunner(): RunnerApi {
  return useContext(RunnerContext)
}

export function useConnection(): StreamStatus {
  const { scopedRepos } = useContext(ReposContext)
  const snapshots = useRepoSnapshots()
  const statuses = scopedRepos.map(({ key }) => snapshots.get(key)?.connection)
  if (statuses.includes('reconnecting')) return 'reconnecting'
  return statuses.length > 0 && statuses.every((status) => status === 'connected')
    ? 'connected'
    : 'connecting'
}

type SeatState = {
  seat: string
  state: 'free' | 'held'
  holder: {
    repo: string
    taskId?: string
    attempt?: number
    title?: string
    status?: string
    since?: number | null
  } | null
  waiters: { repo: string; taskId: string; title: string; status: string; since: number | null }[]
}

/** Global seat state is polled independently of the selected repository stream. */
export function useSeats(): SeatState[] | null {
  const seats = usePoll(`${apiBase}/api/seats`, 4000)
  return pollOk(seats) ? (seats.body as { seats: SeatState[] }).seats : null
}
