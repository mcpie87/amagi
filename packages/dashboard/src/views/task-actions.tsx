import { canChatTask, canReset, isTerminal, type TaskState } from '@amagi/core/events'
import type { ProjectedQuestion } from '@amagi/core/view'
import { WORKFLOW_PLAN_QUESTION_PREFIX } from '@amagi/core/workflow-schema'
import { Link } from '@tanstack/react-router'
import { type FormEvent, type ReactNode, useState } from 'react'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { useDashboard, useRunner } from '../store.tsx'
import { Icon } from '../ui.tsx'
import { postJson, taskPath } from './task-post.ts'

type ConfirmConfig = Parameters<ReturnType<typeof useAlertDialog>['confirm']>[0]

export function PostButton(props: {
  label: string
  busyLabel?: string
  title?: string
  className: string
  wrapperClassName?: string
  errorClassName?: string
  confirm?: ConfirmConfig
  run: () => Promise<{ okText?: string; error?: string }>
  icon?: ReactNode
}) {
  const { label, busyLabel, title, className, confirm, run, icon } = props
  const { wrapperClassName = 'ml-auto', errorClassName = 'mt-1 text-sm text-red-ink' } = props
  const { confirm: ask } = useAlertDialog()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const act = async () => {
    if (confirm !== undefined && !(await ask(confirm))) return
    setBusy(true)
    setResult(null)
    const outcome = await run()
    if (outcome.error !== undefined) setResult({ kind: 'error', text: outcome.error })
    else if (outcome.okText !== undefined) setResult({ kind: 'ok', text: outcome.okText })
    setBusy(false)
  }
  return (
    <div className={wrapperClassName}>
      <button
        type="button"
        disabled={busy}
        onClick={() => void act()}
        title={title}
        className={className}
      >
        {icon}
        {busy ? (busyLabel ?? label) : label}
      </button>
      {result !== null && (
        <p className={result.kind === 'ok' ? 'mt-1 text-sm text-emerald-ink' : errorClassName}>
          {result.text}
        </p>
      )}
    </div>
  )
}

export function isPlanApproval(question: ProjectedQuestion): boolean {
  return question.id.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX)
}

export function AnswerBox({
  repo,
  taskId,
  question,
}: {
  repo: string
  taskId: string
  question: ProjectedQuestion
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const planApproval = isPlanApproval(question)

  if (planApproval && question.resolvedAt !== null) return null

  const send = async (answer: string) => {
    if (answer.trim() === '' || busy) return
    setBusy(true)
    setError(null)
    const res = await postJson(taskPath(repo, taskId, `questions/${question.id}/answer`), {
      answer,
      via: 'web',
    })
    if (!res.ok) setError(res.error)
    else setSubmitted(true)
    setBusy(false)
  }

  if (submitted) {
    return <p className="mt-2 text-sm text-emerald-ink">answered</p>
  }

  return (
    <div className="mt-2">
      {question.options.length > 0 && (
        <div className="answer-options flex flex-wrap gap-2">
          {question.options.map((option) => (
            <button
              key={option}
              type="button"
              disabled={busy}
              onClick={() => void send(option)}
              className="rounded border border-amber-edge bg-amber-soft px-3 py-1 text-sm hover:bg-amber-soft-hover disabled:opacity-50"
            >
              {option}
            </button>
          ))}
        </div>
      )}
      {!planApproval && (
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            void send(text)
          }}
          className="mt-2 flex gap-2"
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="answer"
            className="flex-1 rounded border border-line-strong bg-sunken px-3 py-1 text-sm"
          />
          <button
            type="submit"
            disabled={busy || text.trim() === ''}
            className="rounded bg-amber-ink px-3 py-1 text-sm font-medium text-on-solid disabled:opacity-50"
          >
            Answer
          </button>
        </form>
      )}
      {error !== null && <p className="mt-1 text-sm text-red-ink">{error}</p>}
    </div>
  )
}

export function ReclaimButton({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState
}) {
  const { resyncStream } = useDashboard()
  // A retrying task is still owned by its runner. A queued task has no tracker claim to release.
  if (state === 'done' || state === 'abandoned' || state === 'retrying' || state === 'queued') {
    return null
  }
  return (
    <PostButton
      label="Reclaim"
      title="release the tracker claim so the task can be started manually"
      className="rounded border border-red-edge bg-red-soft px-3 py-1 text-sm text-red-ink hover:bg-red-soft-hover disabled:opacity-50"
      confirm={{
        title: `Reclaim ${taskId}?`,
        description: 'Any active run stops. You can start the task again manually.',
        action: 'Reclaim task',
      }}
      run={async () => {
        const res = await postJson(taskPath(repo, taskId, 'reclaim'))
        if (!res.ok) return { error: res.error }
        resyncStream(repo)
        return { okText: 'Reclaimed. Start it manually when ready.' }
      }}
    />
  )
}

/**
 * Prepare a fresh attempt without launching it. The server drops the worktree,
 * branch and session. The earlier attempt stays browsable from the switcher.
 */
export function ResetButton({
  repo,
  taskId,
  state,
  worktree,
}: {
  repo: string
  taskId: string
  state: TaskState
  worktree: string | null
}) {
  const { resyncStream } = useDashboard()
  if (!canReset(state, worktree !== null)) return null
  return (
    <PostButton
      label="Reset"
      busyLabel="Resetting..."
      icon={<Icon name="refresh" size={15} />}
      title={
        worktree === null
          ? 'prepare a new attempt without starting it'
          : 'delete the worktree, branch and agent session without starting a new run'
      }
      className="rounded border border-line-strong bg-raised px-3 py-1 text-sm text-fg hover:bg-raised-strong disabled:opacity-50"
      wrapperClassName="reset-run"
      errorClassName="reset-error"
      confirm={{
        title: `Reset ${taskId} for a new attempt?`,
        description:
          worktree === null
            ? 'This will not start the task.'
            : 'The worktree and branch are deleted. This will not start the task.',
        action: 'Reset task',
        destructive: true,
      }}
      run={async () => {
        const res = await postJson(taskPath(repo, taskId, 'reset'))
        if (!res.ok) return { error: res.error }
        resyncStream(repo)
        return {}
      }}
    />
  )
}

/** Switch the task detail between the current attempt and earlier, reset ones. */
export function AttemptSwitcher({
  current,
  viewing,
  onSelect,
}: {
  current: number
  viewing: number
  onSelect: (attempt: number | null) => void
}) {
  if (current < 2) return null
  return (
    <div className="detail-tabs mt-3 flex gap-1 border-b border-line">
      {Array.from({ length: current }, (_, i) => i + 1).map((n) => (
        <button
          key={n}
          type="button"
          onClick={() => onSelect(n === current ? null : n)}
          className={`rounded-t px-3 py-1.5 text-sm ${
            viewing === n
              ? 'border-b-2 border-accent text-fg-strong'
              : 'text-fg-muted hover:text-fg'
          }`}
        >
          Attempt #{n}
          {n === current ? ' (current)' : ''}
        </button>
      ))}
    </div>
  )
}

/** Opens the chat page on a conversation with an agent that carries the task end to end. */
export function FullTriageButton({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState | null
}) {
  if (!canChatTask(state)) return null
  return (
    <Link
      to="/chat"
      search={{ repo, triage: taskId }}
      className="rounded border border-sky-edge bg-sky-soft px-3 py-1 text-sm text-sky-ink hover:opacity-85"
    >
      Perform Full Triage
    </Link>
  )
}

export function StopButton({
  taskId,
  workflowActive,
}: {
  taskId: string
  workflowActive: boolean
}) {
  const { status, stop } = useRunner()
  if (!workflowActive && !status?.running.includes(taskId)) return null
  return (
    <PostButton
      label="Stop"
      className="stop-button"
      errorClassName="run-button-error"
      run={async () => {
        const res = await stop(taskId)
        return res.ok ? {} : { error: res.error ?? 'stop failed' }
      }}
    />
  )
}

/** Preset reasons offered when marking a task done; '__other' falls back to free text. */
const TASK_DONE_REASONS = [
  'completed',
  'already done elsewhere',
  'duplicate / superseded',
  'out of scope',
  '__other',
]

/** A task the operator can still retire: in flight, parked, or stopped. */
function closable(state: TaskState): boolean {
  return !isTerminal(state) || state === 'needs_human' || state === 'no_pr' || state === 'cancelled'
}

function CloseButton({
  repo,
  taskId,
  state,
  target,
}: {
  repo: string
  taskId: string
  state: TaskState
  target: 'abandoned' | 'done'
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState<string>(TASK_DONE_REASONS[0] ?? 'completed')
  const [custom, setCustom] = useState('')
  const { resyncStream } = useDashboard()
  const { prompt } = useAlertDialog()
  if (target === 'done' && state !== 'needs_human' && state !== 'no_pr') return null

  const close = async (finalReason: string) => {
    setBusy(true)
    setError(null)
    const res = await postJson(taskPath(repo, taskId, 'close'), { reason: finalReason, to: target })
    // The state change lands in the store server-side; if the event stream
    // is stale the completed task keeps its old state until a page refresh,
    // so force a resync instead of waiting for the operator to reload.
    if (res.status !== 0) resyncStream(repo)
    if (!res.ok) setError(res.error)
    else setOpen(false)
    setBusy(false)
  }

  const submit = () => {
    const finalReason = reason === '__other' ? custom.trim() : reason
    if (finalReason === '') return
    void close(finalReason)
  }

  const input =
    'w-full rounded border border-line-strong bg-sunken px-3 py-1 text-sm text-fg-strong'
  const label = 'mb-1 block text-sm text-fg-muted'

  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          if (target === 'done') {
            setOpen(true)
            return
          }
          const reason = await prompt({
            title: state === 'pr_flagged' ? `Close the PR for ${taskId}?` : `Close ${taskId}?`,
            description:
              state === 'pr_flagged'
                ? 'This closes the pull request on the forge and retires the task.'
                : 'This closes the task as abandoned.',
            inputLabel: 'Reason for closing',
            action: state === 'pr_flagged' ? 'Close PR' : 'Close task',
            destructive: true,
          })
          if (reason !== null) await close(reason)
        }}
        title={
          target === 'done'
            ? 'marks the task done when the work already existed elsewhere'
            : state === 'pr_flagged'
              ? 'closes the pointless pull request on the forge and retires the task'
              : 'closes the task as abandoned'
        }
        className={
          target === 'done'
            ? 'rounded border border-emerald-edge bg-emerald-soft px-3 py-1 text-sm text-emerald-ink hover:bg-emerald-soft-hover disabled:opacity-50'
            : state === 'pr_flagged'
              ? 'rounded border border-red-edge bg-red-soft px-3 py-1 text-sm text-red-ink hover:bg-red-soft-hover disabled:opacity-50'
              : 'rounded border border-line-strong bg-raised px-3 py-1 text-sm text-fg hover:bg-raised-strong disabled:opacity-50'
        }
      >
        {target === 'done' ? 'Mark done' : state === 'pr_flagged' ? 'Close PR' : 'Close'}
      </button>
      {error !== null && <p className="mt-1 text-sm text-red-ink">{error}</p>}
      {target === 'done' && open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              submit()
            }}
            className="w-full max-w-sm rounded-lg border border-line-strong bg-surface p-4"
          >
            <h2 className="mb-3 text-lg font-semibold">Mark done {taskId}</h2>
            <div className="space-y-3">
              <div>
                <label className={label} htmlFor="task-done-reason">
                  Reason for marking this task done
                </label>
                <select
                  id="task-done-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className={input}
                >
                  {TASK_DONE_REASONS.map((r) => (
                    <option key={r} value={r}>
                      {r === '__other' ? 'Other...' : r}
                    </option>
                  ))}
                </select>
              </div>
              {reason === '__other' && (
                <div>
                  <label className={label} htmlFor="task-done-custom">
                    Custom reason
                  </label>
                  <input
                    id="task-done-custom"
                    value={custom}
                    onChange={(e) => setCustom(e.target.value)}
                    className={input}
                  />
                </div>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || (reason === '__other' && custom.trim() === '')}
                className="rounded bg-emerald-ink px-3 py-1 text-sm font-medium text-on-solid hover:opacity-90 disabled:opacity-50"
              >
                Mark done
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}

/** The two operator retire actions: close as abandoned, or mark done when the work already existed. */
export function CloseButtons({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState
}) {
  // A pr_open task's PR is live: closing would abandon the task and leave the
  // pull request dangling open on the forge, so only a flagged (pointless) PR
  // gets a close action.
  if (state === 'pr_open') return null
  if (!closable(state)) return null
  // Only a parked no_pr/needs_human task can be marked done; the server rejects
  // it otherwise, so don't offer a button that always errors.
  const canMarkDone = state === 'needs_human' || state === 'no_pr'
  return (
    <div className="ml-auto flex gap-2">
      {canMarkDone && <CloseButton repo={repo} taskId={taskId} state={state} target="done" />}
      <CloseButton repo={repo} taskId={taskId} state={state} target="abandoned" />
    </div>
  )
}
