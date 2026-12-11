import type { StoredEvent } from '@amagi/core/events'
import { fmtDuration, fmtTokens } from '@amagi/core/format'
import type { DashboardState } from '@amagi/core/view'
import { Link } from '@tanstack/react-router'
import { useMemo } from 'react'
import { fmtAgo } from '../format.ts'
import { useDashboard, useRepoSnapshots } from '../store.tsx'
import { EmptyState, Icon, type IconName } from '../ui.tsx'

type ActivityItem = {
  key: string
  ts: number
  taskId: string | null
  text: string
  icon: IconName
  tone: 'normal' | 'red' | 'amber' | 'green'
}

type FeedEntry = [text: string, icon: IconName, tone?: ActivityItem['tone']]
type FeedHandlers = {
  [K in StoredEvent['type']]?: (event: Extract<StoredEvent, { type: K }>) => FeedEntry
}

/** Fold the event log into a human-readable feed; agent.stream lines are skipped as noise. */
const FEED: FeedHandlers = {
  'task.claimed': (e) => [`claimed "${e.title}"`, 'runs'],
  'claim.rejected': (e) => [`claim rejected: ${e.reason}`, 'close', 'red'],
  'task.state': (e) => [`${e.from ?? '?'} \u2192 ${e.to}`, 'arrow'],
  'task.reclaimed': () => ['reclaimed', 'refresh'],
  'worktree.created': (e) => [`worktree created (${e.branch ?? 'detached'})`, 'branch'],
  'setup.finished': (e) => [
    `setup ${e.exitCode === 0 ? 'finished' : `failed (exit ${e.exitCode})`} in ${fmtDuration(e.durationMs)}`,
    'clock',
    e.exitCode === 0 ? 'normal' : 'red',
  ],
  'worktree.removed': () => ['worktree removed', 'branch'],
  'chat.message': (e) => [`chat: ${e.text}`, 'agent'],
  'agent.started': (e) => [
    `agent started (${e.profile ? `${e.profile}, ` : ''}${e.harness}${e.model ? `, ${e.model}` : ''}, ${e.role})`,
    'agent',
  ],
  'agent.exited': (e) => [
    `agent exited (code ${e.exitCode})`,
    'clock',
    e.exitCode === 0 ? 'green' : 'red',
  ],
  'workflow.intervention': (e) => [`${e.phase} ${e.action} by the operator`, 'agent'],
  'checks.finished': (e) => [
    `checks ${e.ok ? 'passed' : 'failed'} (${e.results.length})`,
    'check',
    e.ok ? 'green' : 'red',
  ],
  'commit.created': (e) => [`commit ${e.sha.slice(0, 7)}`, 'branch'],
  'pr.created': (e) => [`PR #${e.number} opened`, 'external', 'green'],
  'pr.closed': (e) => [e.reason, 'close', 'amber'],
  'git.blocked': (e) => [`git write blocked: git ${e.argv.join(' ')}`, 'close', 'red'],
  'git.bypassed': (e) => [`git write past the shim: ${e.entries.join('; ')}`, 'close', 'red'],
  'question.asked': (e) => [`asked: ${e.question}`, 'inbox', 'amber'],
  'question.answered': (e) => [`answered (${e.via}): ${e.answer}`, 'inbox', 'green'],
  'question.timedout': () => ['question timed out', 'clock', 'red'],
  'question.parked': () => ['question parked', 'inbox', 'amber'],
  'retry.scheduled': (e) => [
    `retry #${e.attempt} in ${(e.delayMs / 1000).toFixed(0)}s`,
    'refresh',
    'amber',
  ],
  'retry.filed_as_error': (e) => [`error filed as task ${e.errorTaskId}`, 'refresh', 'amber'],
  'run.restarted': (e) => [
    `context restart #${e.restart} (peak ${fmtTokens(e.contextTokens)})`,
    'refresh',
    'amber',
  ],
  'notify.sent': (e) => [`notified via ${e.channel}: ${e.title}`, 'activity'],
  error: (e) => [`error: ${e.message}`, 'close', 'red'],
}

function activityItems(state: DashboardState): ActivityItem[] {
  const items: ActivityItem[] = []
  for (const event of state.events) {
    const describe = FEED[event.type] as ((e: StoredEvent) => FeedEntry) | undefined
    if (describe === undefined) continue
    const [text, icon, tone = 'normal'] = describe(event)
    items.push({
      key: `e${event.seq}`,
      ts: event.ts,
      taskId: 'taskId' in event ? event.taskId : null,
      text,
      icon,
      tone,
    })
  }
  return items.reverse().slice(0, 200)
}

const activityTone: Record<ActivityItem['tone'], string> = {
  normal: 'text-fg-muted',
  red: 'text-red-ink',
  amber: 'text-amber-ink',
  green: 'text-emerald-ink',
}

export function ActivityView() {
  const { scopedRepos, selected } = useDashboard()
  const snapshots = useRepoSnapshots()
  const items = useMemo(
    () =>
      scopedRepos
        .flatMap((repo) => {
          const state = snapshots.get(repo.key)?.state
          return state === undefined ? [] : activityItems(state).map((item) => ({ ...item, repo }))
        })
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 200),
    [scopedRepos, snapshots],
  )
  return (
    <section>
      <div className="mb-5">
        <h1 className="text-xl font-semibold">Activity</h1>
        <p className="text-sm text-fg-faint">Everything that happened across runs, newest first.</p>
      </div>
      {items.length === 0 ? (
        <EmptyState icon="activity" title="No activity yet">
          Claims, state changes, checks, commits and pull requests land here as runs progress.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
          {items.map((item) => {
            const inner = (
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <span className={`shrink-0 ${activityTone[item.tone]}`}>
                  <Icon name={item.icon} size={16} />
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {item.text}
                  {selected === null && <span className="text-fg-faint"> · {item.repo.name}</span>}
                  {item.taskId !== null && (
                    <span className="text-fg-faint">{` · ${item.taskId}`}</span>
                  )}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-fg-faint">
                  {fmtAgo(item.ts)}
                </span>
              </span>
            )
            return (
              <li
                key={`${item.repo.key}/${item.key}`}
                className="activity-item px-4 py-2.5 text-sm"
              >
                {item.taskId !== null ? (
                  <Link
                    to="/tasks/$id"
                    params={{ id: item.taskId }}
                    search={{ repo: item.repo.key }}
                    className="flex w-full items-center hover:bg-raised"
                  >
                    {inner}
                  </Link>
                ) : (
                  inner
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
