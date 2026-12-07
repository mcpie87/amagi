import { canChatTask, canReset, isTerminal, type TaskState } from '@amagi/core/events'
import type { ProjectedQuestion } from '@amagi/core/view'
import {
  WORKFLOW_PLAN_QUESTION_PREFIX,
  type WorkflowAgentStep,
  type WorkflowIntervention,
} from '@amagi/core/workflow'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { apiBase } from '../api.ts'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { refreshPoll } from '../hub-client.ts'
import { useDashboard, useRunner } from '../store.tsx'
import { Icon } from '../ui.tsx'
import { input, secondary } from './settings-ui.tsx'

/** Preset reasons offered when marking a task done; '__other' falls back to free text. */
const TASK_DONE_REASONS = [
  'completed',
  'already done elsewhere',
  'duplicate / superseded',
  'out of scope',
  '__other',
]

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
    try {
      const res = await fetch(
        `${apiBase}/api/repos/${repo}/tasks/${taskId}/questions/${question.id}/answer`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ answer, via: 'web' }),
        },
      )
      if (!res.ok) setError((await res.json())?.error ?? `HTTP ${res.status}`)
      else setSubmitted(true)
    } catch {
      setError('could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void send(text)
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
        <form onSubmit={submit} className="mt-2 flex gap-2">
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
  const { confirm } = useAlertDialog()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  // A retrying task is still owned by its runner. A queued task has no tracker claim to release.
  if (state === 'done' || state === 'abandoned' || state === 'retrying' || state === 'queued') {
    return null
  }

  const reclaim = async () => {
    if (
      !(await confirm({
        title: `Reclaim ${taskId}?`,
        description: 'Any active run stops. You can start the task again manually.',
        action: 'Reclaim task',
      }))
    )
      return
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/reclaim`, {
        method: 'POST',
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        setResult({ kind: 'error', text: body?.error ?? `HTTP ${res.status}` })
        return
      }
      resyncStream(repo)
      setResult({ kind: 'ok', text: 'Reclaimed. Start it manually when ready.' })
    } catch {
      setResult({ kind: 'error', text: 'could not reach the amagi server' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ml-auto">
      <button
        type="button"
        disabled={busy}
        onClick={() => void reclaim()}
        title="release the tracker claim so the task can be started manually"
        className="rounded border border-red-edge bg-red-soft px-3 py-1 text-sm text-red-ink hover:bg-red-soft-hover disabled:opacity-50"
      >
        Reclaim
      </button>
      {result !== null && (
        <p className={`mt-1 text-sm ${result.kind === 'ok' ? 'text-emerald-ink' : 'text-red-ink'}`}>
          {result.text}
        </p>
      )}
    </div>
  )
}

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
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: finalReason, to: target }),
      })
      // The state change lands in the store server-side; if the event stream
      // is stale the completed task keeps its old state until a page refresh,
      // so force a resync instead of waiting for the operator to reload.
      resyncStream(repo)
      if (!res.ok) setError((await res.json())?.error ?? `HTTP ${res.status}`)
      else setOpen(false)
    } catch {
      setError('could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  const onMarkDone = () => {
    setOpen(true)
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
            onMarkDone()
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

/**
 * The error-task retry path for a task parked at needs_human: file the recorded
 * error as its own tracker task, block this task on it, and release the claim
 * so it reruns once the error task is resolved. Unlike Reclaim this does
 * not resume the same work blindly; it hands the root cause to a human first.
 */
export function FileAsErrorButton({
  repo,
  taskId,
  state,
  statusReason,
}: {
  repo: string
  taskId: string
  state: TaskState
  statusReason: string | null
}) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  if (state !== 'needs_human' || statusReason === null) return null

  const file = async () => {
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/filed-as-error`, {
        method: 'POST',
      })
      const body = (await res.json().catch(() => null)) as {
        error?: string
        errorTask?: { id: string }
      } | null
      if (!res.ok) {
        setResult({ kind: 'error', text: body?.error ?? `HTTP ${res.status}` })
        return
      }
      setResult({
        kind: 'ok',
        text: `filed as ${body?.errorTask?.id ?? 'error task'}; reruns once that task is resolved`,
      })
    } catch {
      setResult({ kind: 'error', text: 'could not reach the amagi server' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ml-auto">
      <button
        type="button"
        disabled={busy}
        onClick={() => void file()}
        title="files this task's error as its own task, blocks this task on it, and reruns it once the error task is resolved"
        className="rounded border border-amber-edge bg-amber-soft px-3 py-1 text-sm text-amber-ink hover:bg-amber-soft-hover disabled:opacity-50"
      >
        File as error task
      </button>
      {result !== null && (
        <p className={`mt-1 text-sm ${result.kind === 'ok' ? 'text-emerald-ink' : 'text-red-ink'}`}>
          {result.text}
        </p>
      )}
    </div>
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
  const { confirm } = useAlertDialog()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!canReset(state, worktree !== null)) return null

  const reset = async () => {
    if (
      !(await confirm({
        title: `Reset ${taskId} for a new attempt?`,
        description:
          worktree === null
            ? 'This will not start the task.'
            : 'The worktree and branch are deleted. This will not start the task.',
        action: 'Reset task',
        destructive: true,
      }))
    )
      return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/reset`, {
        method: 'POST',
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        setError(body?.error ?? `HTTP ${res.status}`)
        return
      }
      resyncStream(repo)
    } catch {
      setError('could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="reset-run">
      <button
        type="button"
        disabled={busy}
        onClick={() => void reset()}
        title={
          worktree === null
            ? 'prepare a new attempt without starting it'
            : 'delete the worktree, branch and agent session without starting a new run'
        }
        className="rounded border border-line-strong bg-raised px-3 py-1 text-sm text-fg hover:bg-raised-strong disabled:opacity-50"
      >
        <Icon name="refresh" size={15} />
        {busy ? 'Resetting...' : 'Reset'}
      </button>
      {error !== null && (
        <p className="reset-error" role="alert">
          {error}
        </p>
      )}
    </div>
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

/**
 * Skip a deferred automatic retry's backoff and run it now, only meaningful
 * while the task sits in retrying (the runner owns it and is sleeping).
 */
export function RetryNowButton({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (state !== 'retrying') return null

  const retryNow = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/retry`, {
        method: 'POST',
      })
      if (!res.ok) setError((await res.json())?.error ?? `HTTP ${res.status}`)
    } catch {
      setError('could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ml-auto">
      <button
        type="button"
        disabled={busy}
        onClick={() => void retryNow()}
        className="rounded border border-orange-edge bg-orange-soft px-3 py-1 text-sm text-orange-ink hover:bg-orange-soft-hover disabled:opacity-50"
      >
        Retry now
      </button>
      {error !== null && <p className="mt-1 text-sm text-red-ink">{error}</p>}
    </div>
  )
}

/** Re-runs the pr reconcile for one parked PR instead of waiting for the sweep. */
export function RecheckPrButton({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (state !== 'pr_open' && state !== 'pr_flagged') return null

  const recheck = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/recheck`, {
        method: 'POST',
      })
      if (!res.ok) setError((await res.json())?.error ?? `HTTP ${res.status}`)
    } catch {
      setError('could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ml-auto">
      <button
        type="button"
        disabled={busy}
        onClick={() => void recheck()}
        className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised disabled:opacity-50"
      >
        {busy ? 'Checking…' : 'Check PR status now'}
      </button>
      {error !== null && <p className="mt-1 text-sm text-red-ink">{error}</p>}
    </div>
  )
}

/**
 * Has an agent rewrite an open PR's commit message, title and description over
 * the same code; the branch is squashed and force-pushed. Progress streams into
 * the task log.
 */
export function RedoPrButton({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState
}) {
  const { confirm } = useAlertDialog()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  if (state !== 'pr_open') return null

  const redo = async () => {
    if (
      !(await confirm({
        title: `Redo the PR for ${taskId}?`,
        description:
          'An agent rewrites the commit message, title and description. The branch is squashed into one commit and force-pushed. The code stays as it is.',
        action: 'Redo PR',
        destructive: true,
      }))
    )
      return
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/redo-pr`, {
        method: 'POST',
      })
      if (!res.ok) {
        setResult({ kind: 'error', text: (await res.json())?.error ?? `HTTP ${res.status}` })
      } else {
        setResult({ kind: 'ok', text: 'started: follow it in the task log' })
      }
    } catch {
      setResult({ kind: 'error', text: 'could not reach the amagi server' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void redo()}
        className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised disabled:opacity-50"
      >
        {busy ? 'Starting…' : 'Redo PR'}
      </button>
      {result !== null && (
        <p className={`mt-1 text-sm ${result.kind === 'ok' ? 'text-emerald-ink' : 'text-red-ink'}`}>
          {result.text}
        </p>
      )}
    </div>
  )
}

/**
 * Records a demo of the task's acceptance in its worktree; the videos go into
 * the PR description when the task has one. Needs demo recording on and a
 * clean worktree. Progress streams into the task log.
 */
export function RecordDemoButton({
  repo,
  taskId,
  worktree,
}: {
  repo: string
  taskId: string
  worktree: string | null
}) {
  const { confirm } = useAlertDialog()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  if (worktree === null) return null

  const record = async () => {
    if (
      !(await confirm({
        title: `Record a demo of ${taskId}?`,
        description:
          'An agent runs the app in the worktree and records the acceptance. The videos go into the PR description.',
        action: 'Record demo',
      }))
    )
      return
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/record-demo`, {
        method: 'POST',
      })
      if (!res.ok) {
        setResult({ kind: 'error', text: (await res.json())?.error ?? `HTTP ${res.status}` })
      } else {
        setResult({ kind: 'ok', text: 'started: follow it in the task log' })
      }
    } catch {
      setResult({ kind: 'error', text: 'could not reach the amagi server' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void record()}
        className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised disabled:opacity-50"
      >
        {busy ? 'Starting…' : 'Record demo'}
      </button>
      {result !== null && (
        <p className={`mt-1 text-sm ${result.kind === 'ok' ? 'text-emerald-ink' : 'text-red-ink'}`}>
          {result.text}
        </p>
      )}
    </div>
  )
}

/** Queues a conflicted PR for the existing conflict watcher to resolve. */
export function ResolveConflictsButton({
  repo,
  taskId,
  state,
}: {
  repo: string
  taskId: string
  state: TaskState
}) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  if (state !== 'pr_merge_conflict') return null

  const queue = async () => {
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiBase}/api/repos/${repo}/tasks/${taskId}/resolve-conflicts`, {
        method: 'POST',
      })
      if (!res.ok) {
        setResult({ kind: 'error', text: (await res.json())?.error ?? `HTTP ${res.status}` })
      } else {
        setResult({ kind: 'ok', text: 'queued on the PR conflict watcher' })
      }
    } catch {
      setResult({ kind: 'error', text: 'could not reach the amagi server' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ml-auto">
      <button
        type="button"
        disabled={busy}
        onClick={() => void queue()}
        className="rounded border border-red-edge bg-red-soft px-3 py-1 text-sm text-red-ink hover:bg-red-soft-hover disabled:opacity-50"
      >
        {busy ? 'Queuing…' : 'Queue conflict resolution'}
      </button>
      {result !== null && (
        <p className={`mt-1 text-sm ${result.kind === 'ok' ? 'text-emerald-ink' : 'text-red-ink'}`}>
          {result.text}
        </p>
      )}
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!workflowActive && !status?.running.includes(taskId)) return null

  const doStop = async () => {
    setBusy(true)
    setError(null)
    const res = await stop(taskId)
    setBusy(false)
    if (!res.ok) setError(res.error ?? 'stop failed')
  }

  return (
    <div className="ml-auto">
      <button type="button" className="stop-button" disabled={busy} onClick={() => void doStop()}>
        Stop
      </button>
      {error !== null && <p className="run-button-error">{error}</p>}
    </div>
  )
}

async function postWorkflowIntervention(
  repo: string,
  taskId: string,
  request: WorkflowIntervention,
) {
  const repoUrl = `${apiBase}/api/repos/${encodeURIComponent(repo)}`
  try {
    const response = await fetch(`${repoUrl}/runs/${encodeURIComponent(taskId)}/intervention`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    if (response.ok) return null
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    return { error: body?.error ?? `HTTP ${response.status}`, status: response.status }
  } catch {
    return { error: 'Could not reach the Amagi server.', status: 0 }
  } finally {
    refreshPoll(`${repoUrl}/runner`)
  }
}

type DiscussionRequest = Extract<WorkflowIntervention, { message: string }>
type DiscussionSubmission = {
  stepId: string
  action: DiscussionRequest['action']
  locked: boolean
  error: string | null
}

export type DiscussionIntervention = {
  submitted: DiscussionSubmission | undefined
  submit: (request: DiscussionRequest) => Promise<void>
}

export function useDiscussionIntervention(repo: string, taskId: string): DiscussionIntervention {
  const [submitted, setSubmitted] = useState<DiscussionSubmission>()
  const submit = async ({ stepId, action, message }: DiscussionRequest) => {
    if (submitted?.stepId === stepId && submitted.locked) return
    setSubmitted({ stepId, action, locked: true, error: null })
    const result = await postWorkflowIntervention(repo, taskId, { stepId, action, message })
    if (result !== null) {
      setSubmitted((current) =>
        current?.stepId === stepId
          ? {
              stepId,
              action,
              locked: result.status === 404 || result.status === 409,
              error: result.error,
            }
          : current,
      )
    }
  }
  return { submitted, submit }
}

export function WorkflowStepControls({
  repo,
  taskId,
  step,
}: {
  repo: string
  taskId: string
  step: Exclude<WorkflowAgentStep, { stepSeq: number }> | undefined
}) {
  const [guidance, setGuidance] = useState('')
  const [busy, setBusy] = useState(false)
  const [requested, setRequested] = useState<Pick<WorkflowIntervention, 'action' | 'stepId'>>()
  const [error, setError] = useState<string | null>(null)
  const intervene = async (request: Exclude<WorkflowIntervention, DiscussionRequest>) => {
    setBusy(true)
    setError(null)
    const result = await postWorkflowIntervention(repo, taskId, request)
    if (result === null) {
      setRequested({ action: request.action, stepId: request.stepId })
      if (request.action === 'resume') setGuidance('')
    } else {
      setError(result.error)
    }
    setBusy(false)
  }

  if (step === undefined && error === null) return null
  const pending = requested?.stepId === step?.id ? requested?.action : undefined
  return (
    <section
      aria-label="Workflow agent step"
      className="mt-4 space-y-2 rounded-lg border border-line bg-surface px-4 py-3"
    >
      {step !== undefined && (
        <>
          <h2 className="font-medium text-fg-strong">Current agent step: {step.phase}</h2>
          {step.state === 'paused' ? (
            pending === 'resume' ? (
              <p role="status" className="text-sm text-fg-muted">
                Resuming this step…
              </p>
            ) : (
              <form
                className="space-y-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  const text = guidance.trim()
                  if (text !== '') {
                    void intervene({ action: 'resume', stepId: step.id, guidance: text })
                  }
                }}
              >
                <p role="status" className="text-sm text-fg-muted">
                  Paused. The agent has stopped and the worktree is preserved.
                </p>
                <label className="block text-sm">
                  Guidance for this step
                  <textarea
                    className={input}
                    rows={3}
                    maxLength={8000}
                    required
                    value={guidance}
                    onChange={(event) => setGuidance(event.target.value)}
                  />
                </label>
                <button className={secondary} type="submit" disabled={busy || !guidance.trim()}>
                  Resume step
                </button>
              </form>
            )
          ) : step.state === 'pausing' || pending === 'pause' ? (
            <p role="status" className="text-sm text-fg-muted">
              Stopping the agent before pausing…
            </p>
          ) : (
            <button
              className={secondary}
              type="button"
              disabled={busy}
              onClick={() => void intervene({ action: 'pause', stepId: step.id })}
            >
              Pause step
            </button>
          )}
        </>
      )}
      {error !== null && (
        <p role="alert" className="text-sm text-red-ink">
          {error}
        </p>
      )}
    </section>
  )
}
