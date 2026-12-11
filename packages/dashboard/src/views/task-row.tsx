import { agentLogKey, agentLogStore } from '@amagi/core/agent-log'
import { reviewBadge } from '@amagi/core/task-view-review'
import type { Stage } from '@amagi/core/view'
import { useSyncExternalStore } from 'react'
import { Badge, PrStatusChip } from '../badges.tsx'
import { fmtAgo, fmtElapsed, fmtRetryIn } from '../format.ts'
import { IssueCloseButton } from './issue-close.tsx'
import type { BoardCard, EpicChip } from './task-board.ts'

/** The newest non-blank line of a running task's agent log; only the selected repo streams one. */
export const STAGE_ACCENT: Record<Stage, string> = {
  Backlog: 'bg-fg-faint',
  Ready: 'bg-neutral-ink',
  Running: 'bg-blue-ink',
  Review: 'bg-violet-ink',
  'Needs you': 'bg-red-ink',
  'PR open': 'bg-sky-ink',
  Done: 'bg-emerald-ink',
}

const REVIEW_TONE = { ok: 'text-emerald-ink', warn: 'text-amber-ink', active: 'text-violet-ink' }

function LiveActivity({
  repo,
  taskId,
  attempt,
}: {
  repo: string
  taskId: string
  attempt: number
}) {
  const key = agentLogKey(repo, taskId, attempt)
  useSyncExternalStore(
    (listener) => agentLogStore.subscribe(key, listener),
    () => agentLogStore.get(key).version,
  )
  const buffer = agentLogStore.get(key)
  let line: string | undefined
  for (let i = buffer.length - 1; i >= 0 && i >= buffer.length - 20; i--) {
    const text = buffer.at(i)?.text.trim()
    if (text) {
      line = text
      break
    }
  }
  if (line === undefined) return null
  return <span className="mt-1 block truncate font-mono text-xs text-fg-faint">{line}</span>
}

export function TaskRow({
  card,
  now,
  active,
  live,
  onOpen,
}: {
  card: BoardCard
  now: number
  active: boolean
  live: boolean
  onOpen: () => void
}) {
  const { id, title, priority, task, stage, repo, runner } = card
  const review = task === null ? null : reviewBadge(task)
  const worker = [runner?.workerName, runner?.seat]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
  const note =
    stage === 'Needs you' && task?.statusReason
      ? {
          text: task.statusReason.startsWith('review ended unresolved (')
            ? `Review stopped${task.statusReason.includes('(tokens)') ? ': token budget exhausted' : ''}; unresolved findings need review`
            : task.statusReason,
          tone: 'text-red-ink',
        }
      : task?.state === 'retrying'
        ? {
            text:
              task.retryAt !== null ? `retries in ${fmtRetryIn(task.retryAt)}` : 'retry pending',
            tone: 'text-orange-ink',
          }
        : stage === 'Ready' && card.claimSkip !== undefined
          ? { text: `${card.claimSkip.state}: ${card.claimSkip.reason}`, tone: 'text-fg-muted' }
          : review !== null
            ? { text: review.text, tone: REVIEW_TONE[review.tone] }
            : worker !== ''
              ? { text: worker, tone: 'text-fg-muted' }
              : null
  return (
    <li
      className={`border-l-2 ${
        active ? 'border-accent bg-raised' : 'border-transparent hover:bg-raised/60'
      }`}
    >
      <button
        type="button"
        aria-current={active ? 'true' : undefined}
        onClick={onOpen}
        className="block w-full px-3 py-2.5 text-left"
      >
        <span className="flex items-baseline gap-2">
          <span
            aria-hidden
            className={`size-2 shrink-0 self-center rounded-full ${STAGE_ACCENT[stage]}`}
          />
          <span
            className={`min-w-0 flex-1 truncate ${active ? 'font-semibold text-fg-strong' : 'font-medium'}`}
          >
            {title}
          </span>
          {task !== null && (
            <span className="shrink-0 text-xs tabular-nums text-fg-faint">
              {stage === 'Running' ? fmtElapsed(now - task.createdAt) : fmtAgo(task.updatedAt)}
            </span>
          )}
        </span>
        <span className="mt-0.5 flex items-center gap-2 pl-4 text-xs text-fg-faint">
          <span className="max-w-[40%] truncate text-fg-muted">{repo.name}</span>
          {task?.tracker !== 'amagi' && <span className="shrink-0">{id}</span>}
          {priority !== null && <span className="shrink-0">P{priority}</span>}
          {card.epicTitle !== null && <span className="min-w-0 truncate">{card.epicTitle}</span>}
          {task !== null && (
            <span className="ml-auto shrink-0">
              <Badge state={task.state} />
            </span>
          )}
        </span>
        {note !== null && (
          <span className={`mt-0.5 block truncate pl-4 text-xs ${note.tone}`}>{note.text}</span>
        )}
        {live && stage === 'Running' && task !== null && (
          <span className="block pl-4">
            <LiveActivity repo={repo.key} taskId={id} attempt={task.attempt} />
          </span>
        )}
      </button>
      {task !== null && task.prUrl !== null && (
        <div className="flex flex-wrap items-center gap-2 pb-2 pl-7 pr-3 text-xs">
          <a
            href={task.prUrl}
            target="_blank"
            rel="noreferrer"
            className="text-sky-ink hover:underline"
          >
            PR{task.prNumber === null ? '' : ` #${task.prNumber}`}
          </a>
          {task.checks !== null && task.checksOk !== null && (
            <span className={task.checksOk ? 'text-emerald-ink' : 'text-red-ink'}>
              {task.checksOk
                ? task.checks.length === 0
                  ? 'worktree safe'
                  : 'checks passed'
                : 'verification failed'}
            </span>
          )}
          {task.prMergeStatus !== null && task.prMergeStatus !== 'unknown' && (
            <PrStatusChip status={task.prMergeStatus} />
          )}
        </div>
      )}
    </li>
  )
}

export function EpicChipView({
  epic,
  active,
  onPick,
  onClosed,
}: {
  epic: EpicChip
  active: boolean
  onPick: () => void
  onClosed: () => void
}) {
  return (
    <div
      className={`flex items-center gap-2 rounded-full border px-3 py-1 text-sm ${
        active ? 'border-accent bg-raised' : 'border-line-strong bg-surface'
      }`}
    >
      <button
        type="button"
        aria-pressed={active}
        onClick={onPick}
        className="flex min-w-0 items-center gap-2 hover:text-sky-ink"
      >
        <span className="max-w-[18rem] truncate font-medium">{epic.title}</span>
        <span className="shrink-0 text-xs tabular-nums text-fg-faint">
          {epic.closed}/{epic.total}
        </span>
      </button>
      {epic.eligible && (
        <IssueCloseButton
          repo={epic.repo.key}
          issue={{ id: epic.id, title: epic.title }}
          action="done"
          onClosed={onClosed}
        />
      )}
    </div>
  )
}
