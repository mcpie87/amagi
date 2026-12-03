import { agentLogKey, agentLogStore } from '@amagi/core/agent-log'
import { errMsg } from '@amagi/core/errors'
import {
  type AgentEvent,
  type CheckResult,
  currentAttemptEvents,
  FINDING_SEVERITIES,
  type StoredEvent,
  type TaskState,
} from '@amagi/core/events'
import { fmtDuration, fmtTokens } from '@amagi/core/format'
import {
  currentAgentFor,
  type DashboardState,
  openQuestionsFor,
  type ProjectedTask,
  reviewHistoryFor,
  reviewWaitingSeat,
  runHealth,
  type StatusEntry,
  stateAtAttempt,
  statusLog,
  taskEvents,
} from '@amagi/core/view'
import { Link, useParams, useSearch } from '@tanstack/react-router'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AgentLogView } from '../AgentLogView.tsx'
import { apiBase } from '../api.ts'
import { Badge, DetailRow, PrStatusChip } from '../badges.tsx'
import { useDateFormatPref } from '../date-format.ts'
import { fmtDateTime, fmtRetryIn } from '../format.ts'
import { Markdown } from '../markdown.tsx'
import { taskRoute } from '../routes.tsx'
import { RunnerProvider, useDashboard, useReadyQueue, useRunner, useTaskState } from '../store.tsx'
import { IssueCloseButton } from './issue-close.tsx'
import { IssueBadge, IssueSpec } from './issue-details.tsx'
import { IssueFormModal } from './issue-form.tsx'
import { fetchIssue, type Issue, IssueDetailUnsupported } from './issue-model.ts'
import {
  AnswerBox,
  AttemptSwitcher,
  CloseButtons,
  FileAsErrorButton,
  FullTriageButton,
  isPlanApproval,
  RecheckPrButton,
  ReclaimButton,
  RecordDemoButton,
  RedoPrButton,
  ResetButton,
  ResolveConflictsButton,
  RetryNowButton,
  StopButton,
  WorkflowStepControls,
} from './task-actions.tsx'
import { TaskAttachments } from './task-attachments.tsx'
import { ChatPanel, TaskReference } from './task-chat.tsx'
import { TaskWorkflowForm } from './task-workflow.tsx'
import { TaskWorkflowRun } from './task-workflow-run.tsx'

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  )
}

function ForgejoIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M16.7773 0c1.6018 0 2.9004 1.2986 2.9004 2.9005s-1.2986 2.9004-2.9004 2.9004c-1.0854 0-2.0315-.596-2.5288-1.4787H12.91c-2.3322 0-4.2272 1.8718-4.2649 4.195l-.0007 2.1175a7.0759 7.0759 0 0 1 4.148-1.4205l.1176-.001 1.3385.0002c.4973-.8827 1.4434-1.4788 2.5288-1.4788 1.6018 0 2.9004 1.2986 2.9004 2.9005s-1.2986 2.9004-2.9004 2.9004c-1.0854 0-2.0315-.596-2.5288-1.4787H12.91c-2.3322 0-4.2272 1.8718-4.2649 4.195l-.0007 2.319c.8827.4973 1.4788 1.4434 1.4788 2.5287 0 1.602-1.2986 2.9005-2.9005 2.9005-1.6018 0-2.9004-1.2986-2.9004-2.9005 0-1.0853.596-2.0314 1.4788-2.5287l-.0002-9.9831c0-3.887 3.1195-7.0453 6.9915-7.108l.1176-.001h1.3385C14.7458.5962 15.692 0 16.7773 0ZM7.2227 19.9052c-.6596 0-1.1943.5347-1.1943 1.1943s.5347 1.1943 1.1943 1.1943 1.1944-.5347 1.1944-1.1943-.5348-1.1943-1.1944-1.1943Zm9.5546-10.4644c-.6596 0-1.1944.5347-1.1944 1.1943s.5348 1.1943 1.1944 1.1943c.6596 0 1.1943-.5347 1.1943-1.1943s-.5347-1.1943-1.1943-1.1943Zm0-7.7346c-.6596 0-1.1944.5347-1.1944 1.1943s.5348 1.1943 1.1944 1.1943c.6596 0 1.1943-.5347 1.1943-1.1943s-.5347-1.1943-1.1943-1.1943Z" />
    </svg>
  )
}

function GitLabIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M23.955 13.587l-3.23-9.945a.828.828 0 0 0-1.578 0L17.97 7.028H6.03L4.853 3.642a.828.828 0 0 0-1.578 0l-3.23 9.945a.828.828 0 0 0 .3.923L11.5 22.5a.828.828 0 0 0 .999 0l11.155-7.99a.828.828 0 0 0 .3-.923ZM1.98 13.61l2.064-6.36 1.944 5.63-4.008.73Zm9.52 6.92L4.78 13.23h14.44L11.5 20.53Zm10.52-6.92-4.008-.73 1.944-5.63 2.064 6.36Z" />
    </svg>
  )
}

function PrLink({ url }: { url: string }) {
  const parsedUrl = new URL(url)
  const isGithub = parsedUrl.hostname.endsWith('github.com')
  const isGitLab = parsedUrl.pathname.includes('/-/merge_requests/')
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1.5 text-sky-ink hover:underline"
    >
      {isGithub ? (
        <GithubIcon className="h-4 w-4" />
      ) : isGitLab ? (
        <GitLabIcon className="h-4 w-4" />
      ) : (
        <ForgejoIcon className="h-4 w-4" />
      )}
      {url}
    </a>
  )
}

type AgentStreamEvent = Extract<StoredEvent, { type: 'agent.stream' }>

// States whose summary/verdict stays visible after the task settles: the
// parked states for attention, plus `done` so marking a no_pr/needs_human task
// complete does not erase the verdict the operator just recorded.
const VERDICT_STATES: readonly TaskState[] = [
  'no_pr',
  'needs_human',
  'pr_flagged',
  'abandoned',
  'cancelled',
  'done',
]

/** Clips its content to `clampClass` with a toggle that only shows when the content overflows. */
function Collapsible({
  clampClass,
  noun,
  children,
}: {
  clampClass: string
  noun: string
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  // Measured on every render, and only while clamped: expanded, scrollHeight
  // equals clientHeight and the toggle would vanish.
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el !== null && !expanded) setOverflows(el.scrollHeight > el.clientHeight)
  })
  return (
    <>
      <div ref={bodyRef} className={expanded ? undefined : clampClass}>
        {children}
      </div>
      {overflows && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 text-sm text-sky-ink hover:underline"
        >
          {expanded ? 'show less' : `show full ${noun}`}
        </button>
      )}
    </>
  )
}

/** Why a task stopped, in plain language, when the operator actually needs it. */
function SummaryPanel({ task, onShowReview }: { task: ProjectedTask; onShowReview: () => void }) {
  const needsHuman = task.state === 'needs_human'
  const done = task.state === 'done'
  const stoppedReview =
    needsHuman && task.statusReason?.startsWith('review ended unresolved (') === true
  if (!needsHuman && (task.statusReason === null || !VERDICT_STATES.includes(task.state))) {
    return null
  }
  return (
    <div
      className={`mt-6 rounded-lg border px-4 py-3 ${
        needsHuman
          ? 'border-red-edge bg-red-soft'
          : done
            ? 'border-line bg-surface'
            : 'border-amber-edge bg-amber-soft'
      }`}
    >
      <h2
        className={`text-sm font-semibold uppercase tracking-wide ${
          needsHuman ? 'text-red-ink' : done ? 'text-fg-muted' : 'text-amber-ink'
        }`}
      >
        {needsHuman ? 'Needs human attention' : done ? 'Verdict' : 'Summary'}
      </h2>
      {stoppedReview ? (
        <>
          <p className="text-sm text-fg">
            Automated review stopped before resolving all findings
            {task.statusReason?.includes('(tokens)') ? ' because it ran out of tokens' : ''}. A
            human decision is needed before this task can continue.
          </p>
          <button
            type="button"
            onClick={onShowReview}
            className="mt-1 text-sm text-sky-ink hover:underline"
          >
            See unresolved findings
          </button>
        </>
      ) : task.statusReason !== null ? (
        <Collapsible clampClass="summary-clamp" noun="summary">
          <Markdown text={task.statusReason} />
        </Collapsible>
      ) : null}
    </div>
  )
}

/** A task deferring an automatic retry: when it fires and why, plus the reason. */
function RetryPanel({ task }: { task: ProjectedTask }) {
  if (task.state !== 'retrying') return null
  return (
    <div className="mt-6 rounded-lg border border-orange-edge bg-orange-soft px-4 py-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-orange-ink">
        Deferred automatic retry
      </h2>
      <p className="mt-1 text-sm text-fg">
        {task.retryAt !== null
          ? `Retrying in ${fmtRetryIn(task.retryAt)} (attempt ${task.retryCount}).`
          : `Retry pending (attempt ${task.retryCount}).`}{' '}
        No human action is needed; use Retry now to skip the wait, or Close to abandon.
      </p>
      {task.lastError !== null && (
        <p className="mt-1 whitespace-pre-wrap text-sm text-fg-muted">
          Reason: {task.lastError.replace(/^agent failed:\s*/, '')}
        </p>
      )}
    </div>
  )
}

const REPORT_LOG_LINES = 100

/** Markdown summary of a task, ready to feed an LLM for bug-report generation. */
function taskReport(task: ProjectedTask, elapsedMs: number, repo: string): string {
  const buffer = agentLogStore.get(agentLogKey(repo, task.id, task.attempt))
  const start = Math.max(0, buffer.length - REPORT_LOG_LINES)
  const log: string[] = []
  for (let i = start; i < buffer.length; i++) {
    const line = buffer.at(i)
    if (line !== undefined) log.push(line.text)
  }
  const checks =
    task.checks === null
      ? 'none'
      : task.checks.length === 0
        ? 'protected tooling unchanged'
        : task.checksOk
          ? `passed (${task.checks.length} checks)`
          : `failed (${task.checks.length} checks)`
  const pr = task.prUrl ?? 'none'
  const branch = task.branch ?? 'none'
  const needsHuman = task.state === 'needs_human' ? ' (needs human attention)' : ''
  return [
    `# ${task.title}`,
    '',
    `- **ID**: ${task.id}`,
    `- **State**: ${task.state}${needsHuman}`,
    `- **Tracker**: ${task.tracker}`,
    `- **Branch**: ${branch}`,
    `- **PR**: ${pr}`,
    `- **Checks**: ${checks}`,
    `- **Elapsed**: ${fmtDuration(elapsedMs)}`,
    '',
    '## Summary',
    '',
    task.statusReason ?? 'none',
    '',
    `## Log (last ${log.length} lines)`,
    '',
    '```',
    ...log,
    '```',
    '',
  ].join('\n')
}

/** Header-row button that copies a markdown task report to the clipboard. */
function CopyReportButton({
  repo,
  task,
  elapsedMs,
}: {
  repo: string
  task: ProjectedTask
  elapsedMs: number
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current)
    }
  }, [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(taskReport(task, elapsedMs, repo))
      setCopied(true)
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      // clipboard unavailable (non-secure context); leave the button quiet
    }
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised"
    >
      {copied ? 'Copied' : 'Copy report'}
    </button>
  )
}

const STATUS_CAUSE_LABEL: Record<StatusEntry['cause'], string | null> = {
  claimed: 'claimed',
  state: null,
  reset: 'reset',
  reclaimed: 'reclaimed',
}

function StatusLogView({ entries }: { entries: StatusEntry[] }) {
  const dateFormat = useDateFormatPref()
  if (entries.length === 0) {
    return <p className="text-sm text-fg-faint">No state changes recorded yet.</p>
  }
  return (
    <ol className="status-log divide-y divide-line rounded-lg border border-line bg-surface">
      {entries.map((entry) => {
        const cause = STATUS_CAUSE_LABEL[entry.cause]
        const date = new Date(entry.ts)
        return (
          <li key={entry.seq}>
            <div className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
              <time
                dateTime={date.toISOString()}
                className="w-44 shrink-0 font-mono text-xs tabular-nums text-fg-muted"
              >
                {fmtDateTime(date, dateFormat)}
              </time>
              <Badge state={entry.to} />
              {cause !== null && <span className="text-xs text-fg-faint">{cause}</span>}
              {entry.from !== null && (
                <span className="text-xs text-fg-faint">from {entry.from}</span>
              )}
              {entry.reason !== null && (
                <span className="min-w-0 flex-1 truncate text-fg-muted" title={entry.reason}>
                  {entry.reason}
                </span>
              )}
              {entry.durationMs !== null && (
                <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-faint">
                  {fmtDuration(entry.durationMs)}
                </span>
              )}
            </div>
            {entry.setup !== null && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 pl-12 pr-4 text-xs text-fg-muted">
                <span className="text-fg-faint">{entry.runs.length > 0 ? '├' : '└'}</span>
                <span className="font-medium text-fg">setup</span>
                <code className="min-w-0 truncate" title={entry.setup.command}>
                  {entry.setup.command}
                </code>
                <span
                  className={entry.setup.exitCode ? 'tabular-nums text-red-ink' : 'tabular-nums'}
                >
                  {[
                    entry.setup.durationMs === null ? null : fmtDuration(entry.setup.durationMs),
                    entry.setup.exitCode === null ? 'running' : `exit ${entry.setup.exitCode}`,
                  ]
                    .filter((part): part is string => part !== null)
                    .join(' · ')}
                </span>
              </div>
            )}
            {entry.runs.length > 0 && (
              <ol className="space-y-1 pb-2 pl-12 pr-4">
                {entry.runs.map((run, index) => {
                  const model = run.model === null ? run.harness : `${run.harness}/${run.model}`
                  const details = [
                    run.durationMs === null ? null : fmtDuration(run.durationMs),
                    run.exitCode === null ? null : `exit ${run.exitCode}`,
                    `${fmtTokens(run.inputTokens)} in · ${fmtTokens(run.outputTokens)} out`,
                    run.costUsd === null ? null : `$${run.costUsd.toFixed(2)}`,
                  ].filter((part): part is string => part !== null)
                  return (
                    <li
                      // biome-ignore lint/suspicious/noArrayIndexKey: runs can start in the same millisecond; the index disambiguates.
                      key={`${run.startedAt}-${index}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted"
                    >
                      <span className="text-fg-faint">
                        {index === entry.runs.length - 1 ? '└' : '├'}
                      </span>
                      <span className="font-medium text-fg">{run.label}</span>
                      <span>
                        {model}
                        {run.effort === null ? '' : ` · ${run.effort}`}
                      </span>
                      <span className="tabular-nums">{details.join(' · ')}</span>
                    </li>
                  )
                })}
              </ol>
            )}
          </li>
        )
      })}
    </ol>
  )
}

function ReviewHistoryView({ state, taskId }: { state: DashboardState; taskId: string }) {
  const history = reviewHistoryFor(state, taskId)
  if (history.skipped !== null && history.rounds.length === 0) {
    return (
      <section className="mt-6 rounded-lg border border-line bg-surface px-4 py-4">
        <h2 className="mb-1 text-sm font-semibold uppercase tracking-wide text-fg-muted">Review</h2>
        <p className="text-sm text-amber-ink">Review skipped: {history.skipped}</p>
      </section>
    )
  }
  if (history.rounds.length === 0) return <p className="text-sm text-fg-faint">No review yet.</p>
  return (
    <section className="mt-6 rounded-lg border border-line bg-surface px-4 py-4">
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-fg-muted">Review</h2>
      <ol className="space-y-4">
        {history.rounds.map((round) => (
          <li key={round.round} className="border-t border-line pt-3 first:border-0 first:pt-0">
            <h3 className="font-medium">
              Round {round.round}
              {round.finalPass ? ' · final pass' : ''}
              {!round.completed ? ' · in progress' : ''}
            </h3>
            {round.failed !== null && (
              <p className="mt-1 text-sm text-red-ink">Review failed: {round.failed}</p>
            )}
            {FINDING_SEVERITIES.map((severity) => {
              const findings = round.findings.filter((finding) => finding.severity === severity)
              if (findings.length === 0) return null
              return (
                <div key={severity} className="mt-2">
                  <h4 className="text-xs font-semibold uppercase text-fg-muted">{severity}</h4>
                  <ul className="mt-1 space-y-2">
                    {findings.map((finding) => (
                      <li key={finding.id} className="text-sm">
                        <p>
                          <span className="font-medium">{finding.title}</span>{' '}
                          <span className="text-fg-faint">
                            {finding.path}:{finding.line} · {finding.outcome}
                          </span>
                        </p>
                        <p className="text-fg-muted">{finding.evidence}</p>
                        <p className="text-fg-faint">If not addressed: {finding.failureScenario}</p>
                        {finding.outcomeReason !== null && (
                          <p className="text-fg-muted">{finding.outcomeReason}</p>
                        )}
                        {finding.proposal !== null &&
                          (finding.proposal.url === null ? (
                            <p className="text-fg-muted">
                              Filed proposal: {finding.proposal.title} ({finding.proposal.issueId})
                            </p>
                          ) : (
                            <a
                              className="text-sky-ink hover:underline"
                              href={finding.proposal.url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Filed proposal: {finding.proposal.title}
                            </a>
                          ))}
                      </li>
                    ))}
                  </ul>
                </div>
              )
            })}
          </li>
        ))}
      </ol>
      {history.stopReason !== null && (
        <p className="mt-4 text-sm text-fg-muted">Stopped: {history.stopReason}</p>
      )}
    </section>
  )
}

type DetailTab = 'spec' | 'run' | 'review' | 'pr' | 'log'

const DETAIL_TABS: { key: DetailTab; label: string }[] = [
  { key: 'spec', label: 'Spec' },
  { key: 'run', label: 'Run' },
  { key: 'review', label: 'Review' },
  { key: 'pr', label: 'PR' },
  { key: 'log', label: 'Log' },
]

/** The tracker issue behind a task, reloaded on `refresh`; `unsupported` for trackers without issue detail. */
function useIssue(repo: string, id: string, refresh: number) {
  const [issue, setIssue] = useState<Issue | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [unsupported, setUnsupported] = useState(false)

  useEffect(() => {
    void refresh
    let active = true
    setError(null)
    setUnsupported(false)
    fetchIssue(repo, id)
      .then((detail) => {
        if (active) setIssue(detail)
      })
      .catch((err: unknown) => {
        if (!active) return
        if (err instanceof IssueDetailUnsupported) setUnsupported(true)
        else setError(errMsg(err))
      })
    return () => {
      active = false
    }
  }, [repo, id, refresh])

  return { issue: issue?.id === id ? issue : null, error, unsupported }
}

/**
 * A task as one detail view: its tracker issue (Spec) and amagi's run for it
 * (Run, Review, PR, Log). An issue that has never run shows Spec only. Run
 * state comes from the selected repository's event stream, so `repo` must be
 * that repository.
 */
export function TaskDetail({
  repo,
  id,
  taskWorkflow,
  onChanged,
}: {
  repo: string
  id: string
  taskWorkflow?: string
  onChanged?: () => void
}) {
  const { selected } = useDashboard()
  const detail = (
    <RepositoryTaskDetail
      repo={repo}
      id={id}
      {...(taskWorkflow === undefined ? {} : { taskWorkflow })}
      {...(onChanged === undefined ? {} : { onChanged })}
    />
  )
  return selected === repo ? detail : <RunnerProvider repo={repo}>{detail}</RunnerProvider>
}

function RepositoryTaskDetail({
  repo,
  id,
  taskWorkflow,
  onChanged,
}: {
  repo: string
  id: string
  taskWorkflow?: string
  onChanged?: () => void
}) {
  const liveState = useTaskState(repo, id)
  const { status } = useRunner()
  const readyTask = useReadyQueue(repo).find((ready) => ready.id === id)
  const claimSkip = readyTask?.claimSkip
  // null follows the current attempt, so a reset moves the view along with it.
  const [viewAttempt, setViewAttempt] = useState<number | null>(null)
  const currentAttempt = liveState.tasks[id]?.attempt ?? 1
  const attempt =
    viewAttempt !== null && viewAttempt < currentAttempt ? viewAttempt : currentAttempt
  const past = attempt < currentAttempt
  const state = useMemo(
    () => (past ? stateAtAttempt(liveState, id, attempt) : liveState),
    [past, liveState, id, attempt],
  )
  const task: ProjectedTask | undefined = state.tasks[id]
  const questions = past ? [] : openQuestionsFor(state, id)
  const currentAgent = currentAgentFor(state, id)
  const runnerTask = past ? undefined : status?.tasks?.[id]
  const lifecycleEvent = taskEvents(state, id).findLast(
    (event) =>
      event.type === 'workflow.started' ||
      event.type === 'workflow.finished' ||
      event.type === 'task.reclaimed' ||
      event.type === 'task.claimed' ||
      event.type === 'task.reset',
  )
  const workflowActive = !past && lifecycleEvent?.type === 'workflow.started'
  const canStart =
    !past &&
    readyTask !== undefined &&
    !status?.running.includes(id) &&
    !workflowActive &&
    (task === undefined ||
      (task.prNumber === null &&
        (task.state === 'queued' ||
          (task.state === 'claimed' && task.worktree === null) ||
          task.state === 'needs_human' ||
          task.state === 'no_pr' ||
          task.state === 'cancelled')))
  const waitingSeat = reviewWaitingSeat(state, id)
  const [tab, setTab] = useState<DetailTab | null>(null)
  const [issueRefresh, setIssueRefresh] = useState(0)
  const [editing, setEditing] = useState(false)
  const { issue, error: issueError, unsupported } = useIssue(repo, id, issueRefresh)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const health = runHealth(state, id, past && task !== undefined ? task.updatedAt : now)
  const attemptEvents = useMemo(() => currentAttemptEvents(taskEvents(state, id), id), [state, id])
  const workflowEvents = useMemo(() => {
    if (!past) return attemptEvents
    const lastSeq = attemptEvents.at(-1)?.seq ?? 0
    const reset = taskEvents(liveState, id).find(
      (event) => event.seq > lastSeq && event.type === 'task.reset',
    )
    return reset === undefined ? attemptEvents : [...attemptEvents, reset]
  }, [attemptEvents, id, liveState, past])
  const usageEvents = attemptEvents
    .filter((e): e is AgentStreamEvent => e.type === 'agent.stream')
    .map((e) => e.event)
    .filter((ev): ev is Extract<AgentEvent, { kind: 'usage' }> => ev.kind === 'usage')
  const effIn = usageEvents.reduce((sum, u) => sum + u.inputTokens, 0)
  const effOut = usageEvents.reduce((sum, u) => sum + u.outputTokens, 0)
  const effCost = usageEvents.reduce((sum, u) => sum + (u.costUsd ?? 0), 0)
  const usage =
    usageEvents.length === 0
      ? 'no usage reported yet'
      : `${fmtTokens(effIn)} in · ${fmtTokens(effOut)} out` +
        (effCost > 0 ? ` · $${effCost.toFixed(2)}` : '')

  // The chat is live while the task is a chattable no_pr run; a settled task
  // keeps the panel only when a conversation was actually recorded, so the
  // operator does not lose it by completing the task.
  const chatAvailable =
    task !== undefined &&
    ((!past &&
      task.state === 'no_pr' &&
      task.statusReason !== null &&
      task.sessionId !== null &&
      task.worktree !== null) ||
      taskEvents(state, task.id).some((e) => e.type === 'chat.message'))

  // An issue without a run has only its Spec.
  const activeTab = task === undefined ? 'spec' : (tab ?? 'run')
  const issueChanged = () => {
    setEditing(false)
    setIssueRefresh((value) => value + 1)
    onChanged?.()
  }

  return (
    <section>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">
          {task?.title ?? issue?.title ?? readyTask?.title ?? id}
        </h1>
        {issue !== null && <IssueBadge issue={issue} />}
        {task !== undefined && <Badge state={task.state} />}
        {!past && claimSkip !== undefined && (
          <span className="text-sm text-fg-muted">
            {claimSkip.state}: {claimSkip.reason}
          </span>
        )}
        {waitingSeat !== null && (
          <span className="text-sm text-fg-muted">waiting for seat {waitingSeat}</span>
        )}
        {task !== undefined && !past && (
          <>
            {task.prNumber === null && (
              <ReclaimButton repo={repo} taskId={task.id} state={task.state} />
            )}
            <FileAsErrorButton
              repo={repo}
              taskId={task.id}
              state={task.state}
              statusReason={task.statusReason}
            />
            <ResetButton repo={repo} taskId={task.id} state={task.state} worktree={task.worktree} />
            <RetryNowButton repo={repo} taskId={task.id} state={task.state} />
            <RecheckPrButton repo={repo} taskId={task.id} state={task.state} />
            <RedoPrButton repo={repo} taskId={task.id} state={task.state} />
            <RecordDemoButton repo={repo} taskId={task.id} worktree={task.worktree} />
            <ResolveConflictsButton repo={repo} taskId={task.id} state={task.state} />
            <FullTriageButton repo={repo} taskId={task.id} state={task.state} />
            <CloseButtons repo={repo} taskId={task.id} state={task.state} />
          </>
        )}
        {task === undefined && <FullTriageButton repo={repo} taskId={id} state={null} />}
        {task !== undefined && (
          <CopyReportButton repo={repo} task={task} elapsedMs={health.elapsedMs} />
        )}
        {task !== undefined && !past && (
          <StopButton taskId={task.id} workflowActive={workflowActive} />
        )}
      </div>
      <p className="mt-1 text-sm text-fg-faint">
        {task === undefined ? id : <TaskReference task={task} repo={repo} />}
      </p>

      {task !== undefined && (
        <AttemptSwitcher current={currentAttempt} viewing={attempt} onSelect={setViewAttempt} />
      )}
      {past && (
        <p className="mt-2 text-sm text-fg-muted">
          Viewing attempt #{attempt}, which was reset. Actions apply to the current attempt.
        </p>
      )}

      {canStart && (
        <TaskWorkflowForm
          key={`${repo}:${id}:${attempt}:${lifecycleEvent?.seq ?? 0}`}
          taskId={id}
          {...(taskWorkflow === undefined ? {} : { initialWorkflowId: taskWorkflow })}
          onStarted={() => setTab('run')}
        />
      )}
      {!past && (
        <WorkflowStepControls
          key={`${repo}:${id}:${attempt}`}
          repo={repo}
          taskId={id}
          step={runnerTask?.activeStep}
        />
      )}

      {task !== undefined && <SummaryPanel task={task} onShowReview={() => setTab('review')} />}

      {task !== undefined && <RetryPanel task={task} />}

      {questions.length > 0 && (
        <div className="mt-6">
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-fg-muted">
            Questions
          </h2>
          <ul className="space-y-2">
            {questions.map((q) => (
              <li
                key={q.id}
                className="rounded-lg border border-amber-edge bg-amber-soft px-4 py-3"
              >
                <p
                  className={isPlanApproval(q) ? 'whitespace-pre-wrap break-words' : 'font-medium'}
                >
                  {q.question}
                </p>
                <AnswerBox repo={repo} taskId={id} question={q} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {task !== undefined && (
        <div className="detail-tabs mt-6 flex gap-1 border-b border-line">
          {DETAIL_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`rounded-t px-3 py-1.5 text-sm ${
                activeTab === t.key
                  ? 'border-b-2 border-accent text-fg-strong'
                  : 'text-fg-muted hover:text-fg'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      <div className="mt-4">
        {activeTab === 'spec' && (
          <div>
            {issue !== null && (
              <div className="mb-4 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised"
                >
                  Edit
                </button>
                {issue.status !== 'closed' && (
                  <IssueCloseButton
                    key={issue.id}
                    repo={repo}
                    issue={issue}
                    onClosed={issueChanged}
                  />
                )}
              </div>
            )}
            {unsupported ? (
              <p className="text-sm text-fg-faint">This tracker has no issue detail view.</p>
            ) : issueError !== null ? (
              <p className="text-sm text-red-ink">{issueError}</p>
            ) : issue === null ? (
              <p className="text-sm text-fg-faint">loading issue...</p>
            ) : (
              <>
                <IssueSpec issue={issue} />
                <div className="mt-6">
                  <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-fg-muted">
                    Description
                  </h2>
                  <Collapsible clampClass="summary-clamp" noun="description">
                    <Markdown text={issue.description || 'No description.'} />
                  </Collapsible>
                </div>
              </>
            )}
            <TaskAttachments repo={repo} id={id} />
          </div>
        )}

        {activeTab === 'run' && task !== undefined && (
          <>
            <TaskWorkflowRun
              key={`${repo}:${id}:${attempt}`}
              repo={repo}
              taskId={id}
              events={workflowEvents}
            />
            {health.warnings.length > 0 && (
              <div className="mb-4 rounded-lg border border-amber-edge bg-amber-soft px-4 py-3">
                <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-amber-ink">
                  Guard warnings
                </h2>
                <ul className="space-y-1">
                  {health.warnings.map((w, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: warnings are plain strings that may repeat.
                    <li key={i} className="font-mono text-xs text-fg">
                      {w}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <dl className="rounded-lg border border-line bg-surface px-4 py-3">
              <DetailRow label="tracker" value={task.tracker} />
              <DetailRow
                label="agent"
                value={
                  currentAgent
                    ? `${currentAgent.role}: ${currentAgent.harness}`
                    : runnerTask?.harness
                      ? `implement: ${runnerTask.harness}`
                      : null
                }
              />
              <DetailRow
                label="model"
                value={currentAgent?.model ?? runnerTask?.model ?? 'unknown'}
              />
              <DetailRow
                label="effort"
                value={currentAgent?.effort ?? runnerTask?.effort ?? 'unknown'}
              />
              <DetailRow label="usage" value={usage} />
              <DetailRow
                label="context"
                value={
                  health.contextTokens === null
                    ? 'no usage reported yet'
                    : health.contextWarnTokens === null
                      ? fmtTokens(health.contextTokens)
                      : `${fmtTokens(health.contextTokens)} / ${fmtTokens(health.contextWarnTokens)} warn · ${fmtTokens(health.contextMaxTokens ?? 0)} max`
                }
              />
              <DetailRow
                label="cost"
                value={
                  !health.costSeen
                    ? 'not reported by harness'
                    : health.maxCostUsd > 0
                      ? `$${health.costUsd.toFixed(2)} / $${health.maxCostUsd.toFixed(2)}`
                      : `$${health.costUsd.toFixed(2)}`
                }
              />
              <DetailRow
                label="elapsed"
                value={
                  health.maxRunMs === null
                    ? fmtDuration(health.elapsedMs)
                    : `${fmtDuration(health.elapsedMs)} / ${fmtDuration(health.maxRunMs)}`
                }
              />
              <DetailRow label="worktree" value={task.worktree} />
              <DetailRow label="session" value={task.sessionId} />
              <DetailRow label="error" value={task.lastError} />
            </dl>
            <h2 className="mb-2 mt-6 text-sm font-semibold uppercase tracking-wide text-fg-muted">
              State changes
            </h2>
            <StatusLogView entries={statusLog(state, id, past ? null : now)} />
            {chatAvailable && <ChatPanel repo={repo} taskId={task.id} />}
          </>
        )}

        {activeTab === 'review' && task !== undefined && (
          <ReviewHistoryView state={state} taskId={id} />
        )}

        {activeTab === 'pr' && task !== undefined && (
          <>
            <dl className="rounded-lg border border-line bg-surface px-4 py-3">
              <DetailRow label="branch" value={task.branch} />
              <DetailRow
                label="PR"
                value={
                  task.prUrl === null ? null : (
                    <span className="flex items-center gap-2">
                      <PrLink url={task.prUrl} />
                      {task.prMergeStatus !== null && <PrStatusChip status={task.prMergeStatus} />}
                    </span>
                  )
                }
              />
              {task.lastCommit !== null && (
                <DetailRow
                  label="commit"
                  value={`${task.lastCommit.sha.slice(0, 7)} ${task.lastCommit.subject}`}
                />
              )}
            </dl>
            {task.demo.length > 0 && (
              <>
                <h2 className="mb-2 mt-6 text-sm font-semibold uppercase tracking-wide text-fg-muted">
                  Demo
                </h2>
                <div className="grid gap-4">
                  {task.demo.map((clip) => (
                    <figure key={clip.name} className="space-y-1">
                      <figcaption className="text-sm text-fg-muted">
                        {clip.name}
                        {clip.url !== null && (
                          <>
                            {' · '}
                            <a
                              href={clip.url}
                              target="_blank"
                              rel="noreferrer"
                              className="underline"
                            >
                              uploaded to PR
                            </a>
                          </>
                        )}
                      </figcaption>
                      {/* biome-ignore lint/a11y/useMediaCaption: demo clips are silent screen recordings */}
                      <video
                        controls
                        preload="metadata"
                        className="w-full rounded-lg border border-line"
                        src={`${apiBase}/api/repos/${encodeURIComponent(repo)}/tasks/${encodeURIComponent(id)}/demo/${encodeURIComponent(clip.name)}`}
                      />
                    </figure>
                  ))}
                </div>
              </>
            )}
            <h2 className="mb-2 mt-6 text-sm font-semibold uppercase tracking-wide text-fg-muted">
              Worktree verification
            </h2>
            {task.checks === null ? (
              <p className="text-sm text-fg-faint">No checks run yet.</p>
            ) : task.checks.length === 0 ? (
              <p className="text-sm text-fg-muted">Protected tooling unchanged.</p>
            ) : (
              <CheckResults
                repo={repo}
                taskId={id}
                seq={
                  taskEvents(state, id).findLast((e) => e.type === 'checks.finished')?.seq ?? null
                }
                checks={task.checks}
              />
            )}
          </>
        )}

        {activeTab === 'log' && task !== undefined && (
          <AgentLogView repo={repo} taskId={id} attempt={attempt} />
        )}
      </div>

      {editing && issue !== null && (
        <IssueFormModal
          repo={repo}
          mode="edit"
          initial={issue}
          onClose={() => setEditing(false)}
          onSaved={issueChanged}
        />
      )}
    </section>
  )
}

/** The full-page /tasks/$id view; the /tasks side panel renders the same TaskDetail. */
export function TaskDetailView() {
  const { id } = useParams({ from: taskRoute.id })
  const { repo: linkedRepo } = useSearch({ from: taskRoute.id })
  const { repos, selected, selectRepo } = useDashboard()
  const repo = linkedRepo ?? selected
  const registered = repos?.some(({ key }) => key === repo)
  useEffect(() => {
    if (registered && selected !== null && repo !== null && selected !== repo) selectRepo(repo)
  }, [registered, repo, selected, selectRepo])
  return (
    <section>
      <Link to="/tasks" className="text-sm text-sky-ink hover:underline">
        &larr; tasks
      </Link>
      <div className="mt-3">
        {repo === null ? (
          <p className="text-fg-faint">Select a repository first.</p>
        ) : !registered ? (
          <p className="text-fg-faint">Repository {repo} is unavailable.</p>
        ) : (
          <TaskDetail key={`${repo}/${id}`} repo={repo} id={id} />
        )}
      </div>
    </section>
  )
}

/**
 * The compact replay strips check output, so the tab fetches the event that
 * produced `checks` and shows its output once it arrives.
 */
function CheckResults({
  repo,
  taskId,
  seq,
  checks,
}: {
  repo: string
  taskId: string
  seq: number | null
  checks: CheckResult[]
}) {
  const [full, setFull] = useState<{ seq: number; results: CheckResult[] } | null>(null)
  useEffect(() => {
    if (seq === null) return
    let alive = true
    fetch(
      `${apiBase}/api/repos/${encodeURIComponent(repo)}/events?taskId=${encodeURIComponent(taskId)}&sinceSeq=${seq - 1}&limit=1`,
    )
      .then((res) => (res.ok ? (res.json() as Promise<StoredEvent[]>) : []))
      .then(([event]) => {
        if (alive && event?.type === 'checks.finished' && event.seq === seq) {
          setFull({ seq, results: event.results })
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [repo, taskId, seq])
  const results = full !== null && full.seq === seq ? full.results : checks
  return (
    <ul className="space-y-2">
      {results.map((c) => (
        <li
          key={c.command}
          className="check-result rounded-lg border border-line bg-surface px-4 py-3"
        >
          <p className="font-mono text-sm">
            <span className={c.exitCode === 0 ? 'text-emerald-ink' : 'text-red-ink'}>
              exit {c.exitCode}
            </span>{' '}
            {c.command}
          </p>
          {c.output !== '' && (
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-sunken p-2 font-mono text-xs text-fg-muted">
              {c.output}
            </pre>
          )}
        </li>
      ))}
    </ul>
  )
}
