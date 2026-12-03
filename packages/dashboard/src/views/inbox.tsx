import { HUMAN_ONLY_LABEL } from '@amagi/core/beads-labels'
import { tasksNeedingAttention } from '@amagi/core/view'
import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { getTrackerList } from '../api.ts'
import { type RepoInfo, repoBlockers, useDashboard, useRepoState } from '../store.tsx'
import { EmptyState } from '../ui.tsx'
import type { Issue } from './issue-model.ts'
import { RunList } from './overview.tsx'
import { AnswerBox, CloseButtons, isPlanApproval } from './task-actions.tsx'

/** Last list per repo, so returning to the inbox shows it while it refreshes. */
const humanIssuesByRepo = new Map<string, Issue[]>()

export function InboxView() {
  const { scopedRepos, selected, readinessFailed } = useDashboard()
  return (
    <section>
      <div className="mb-5">
        <h1 className="text-xl font-semibold">Inbox</h1>
        <p className="text-sm text-fg-faint">Things that need a human.</p>
      </div>
      {readinessFailed && (
        <p role="status" className="mb-4 text-sm text-fg-faint">
          Could not refresh repository readiness. Retrying…
        </p>
      )}
      {scopedRepos.map((repo) => (
        <RepositoryInbox
          key={repo.key}
          repo={repo}
          showRepo={selected === null}
          readinessFailed={readinessFailed}
        />
      ))}
    </section>
  )
}

function RepositoryInbox({
  repo,
  showRepo,
  readinessFailed,
}: {
  repo: RepoInfo
  showRepo: boolean
  readinessFailed: boolean
}) {
  const selected = repo.key
  const state = useRepoState(selected)
  const blockers = repoBlockers(repo)
  const waitingForReadiness = repo.ready === null
  const attention = tasksNeedingAttention(state)
  const [humanIssues, setHumanIssues] = useState<Issue[]>(
    () => humanIssuesByRepo.get(selected) ?? [],
  )
  const [humanIssuesError, setHumanIssuesError] = useState<string | null>(null)
  const [humanIssuesLoading, setHumanIssuesLoading] = useState(false)
  const questions = Object.values(state.questions)
    .filter((q) => q.resolvedAt === null)
    .sort((a, b) => a.askedAt - b.askedAt)

  useEffect(() => {
    let active = true
    const cached = humanIssuesByRepo.get(selected)
    setHumanIssues(cached ?? [])
    setHumanIssuesLoading(cached === undefined)
    setHumanIssuesError(null)
    getTrackerList<Issue>(`/api/repos/${selected}/issues?label=${HUMAN_ONLY_LABEL}`, true)
      .then((issues) => {
        humanIssuesByRepo.set(selected, issues)
        if (active) setHumanIssues(issues)
      })
      .catch((err: unknown) => {
        if (active) setHumanIssuesError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (active) setHumanIssuesLoading(false)
      })
    return () => {
      active = false
    }
  }, [selected])

  return (
    <section className="mb-6">
      {showRepo && <h2 className="mb-3 text-base font-semibold">{repo.name}</h2>}

      {!readinessFailed && waitingForReadiness && (
        <p role="status" className="mb-4 text-sm text-fg-faint">
          Checking repository readiness…
        </p>
      )}

      {blockers.length > 0 && (
        <div className="mb-6">
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-red-ink">
            Repository blocked
          </h2>
          <div className="rounded-lg border border-red-edge bg-red-soft px-4 py-3">
            <p className="font-medium">{repo.name} will not run work</p>
            <ul className="mt-1 space-y-0.5 text-sm text-fg-muted">
              {blockers.map((check) => (
                <li key={check.name}>
                  {check.name}
                  {check.detail ? `: ${check.detail}` : ''}
                </li>
              ))}
            </ul>
            <Link
              to="/settings"
              search={{ repo: repo.key, tab: 'repositories' }}
              className="mt-1 inline-block text-sm underline"
            >
              Open settings
            </Link>
          </div>
        </div>
      )}

      {questions.length > 0 && (
        <div className="mb-6">
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-amber-ink">
            Questions ({questions.length})
          </h2>
          <ul className="space-y-2">
            {questions.map((q) => {
              const task = state.tasks[q.taskId]
              return (
                <li
                  key={q.id}
                  className="question-card rounded-lg border border-amber-edge bg-amber-soft px-4 py-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link
                        to="/tasks/$id"
                        params={{ id: q.taskId }}
                        search={{ repo: selected }}
                        className="block truncate text-xs text-fg-muted hover:text-fg hover:underline"
                      >
                        {task?.title ?? q.taskId} · {q.taskId}
                      </Link>
                      <p
                        className={`mt-0.5 font-medium${isPlanApproval(q) ? ' whitespace-pre-wrap' : ''}`}
                      >
                        {q.question}
                      </p>
                    </div>
                  </div>
                  <AnswerBox repo={selected} taskId={q.taskId} question={q} />
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {attention.length > 0 && (
        <div>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-red-ink">
            Needs attention ({attention.length})
          </h2>
          <RunList
            tasks={attention.map((task) => ({ task, repo }))}
            showReason
            rowClass="attention-row"
            action={(task) => <CloseButtons repo={selected} taskId={task.id} state={task.state} />}
          />
        </div>
      )}

      {(humanIssuesLoading || humanIssues.length > 0 || humanIssuesError !== null) && (
        <div className="mb-6">
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-amber-ink">
            Human-only issues ({humanIssues.length})
          </h2>
          {humanIssuesLoading ? (
            <p className="text-sm text-fg-faint">Loading…</p>
          ) : humanIssuesError !== null ? (
            <p role="alert" className="text-sm text-red-ink">
              Could not load human-only issues: {humanIssuesError}
            </p>
          ) : (
            <ul className="divide-y divide-amber-edge rounded-lg border border-amber-edge bg-amber-soft/30">
              {humanIssues.map((issue) => (
                <li key={issue.id}>
                  <Link
                    to="/tasks"
                    search={{ issue: issue.id, taskRepo: selected }}
                    className="flex items-center gap-3 px-4 py-3 hover:bg-amber-soft"
                  >
                    <span className="shrink-0 text-xs text-fg-faint">{issue.id}</span>
                    <span className="min-w-0 flex-1 truncate font-medium">{issue.title}</span>
                    {issue.priority !== null && (
                      <span className="shrink-0 text-xs text-fg-faint">P{issue.priority}</span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {blockers.length === 0 &&
        !waitingForReadiness &&
        !readinessFailed &&
        questions.length === 0 &&
        attention.length === 0 &&
        humanIssues.length === 0 &&
        !humanIssuesLoading &&
        humanIssuesError === null && (
          <EmptyState icon="check" title="All clear">
            No open questions and no task waiting on a human.
          </EmptyState>
        )}
    </section>
  )
}
