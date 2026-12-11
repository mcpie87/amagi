import { errMsg } from '@amagi/core/errors'
import {
  type CheckResult,
  FINDING_SEVERITIES,
  type StoredEvent,
  type TaskState,
} from '@amagi/core/events'
import { fmtDuration, fmtTokens } from '@amagi/core/format'
import type { RunHealth } from '@amagi/core/task-view-activity'
import { reviewHistoryFor } from '@amagi/core/task-view-review'
import type { DashboardState, ProjectedTask } from '@amagi/core/view'
import {
  type WorkflowNode,
  type WorkflowStepKind,
  workflowNodeKinds,
} from '@amagi/core/workflow-schema'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DetailRow, PILL } from '../badges.tsx'
import { fmtRetryIn } from '../format.ts'
import { Markdown } from '../markdown.tsx'
import { Time, useCopy, useNow } from '../ui.tsx'
import { fetchIssue, type Issue, IssueDetailUnsupported } from './issue-model.ts'
import { fetchJson } from './settings-ui.tsx'
import { taskReport } from './task-report.ts'

const FORGE_ICON_PATHS = {
  github:
    'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
  gitlab:
    'M23.955 13.587l-3.23-9.945a.828.828 0 0 0-1.578 0L17.97 7.028H6.03L4.853 3.642a.828.828 0 0 0-1.578 0l-3.23 9.945a.828.828 0 0 0 .3.923L11.5 22.5a.828.828 0 0 0 .999 0l11.155-7.99a.828.828 0 0 0 .3-.923ZM1.98 13.61l2.064-6.36 1.944 5.63-4.008.73Zm9.52 6.92L4.78 13.23h14.44L11.5 20.53Zm10.52-6.92-4.008-.73 1.944-5.63 2.064 6.36Z',
  forgejo:
    'M16.7773 0c1.6018 0 2.9004 1.2986 2.9004 2.9005s-1.2986 2.9004-2.9004 2.9004c-1.0854 0-2.0315-.596-2.5288-1.4787H12.91c-2.3322 0-4.2272 1.8718-4.2649 4.195l-.0007 2.1175a7.0759 7.0759 0 0 1 4.148-1.4205l.1176-.001 1.3385.0002c.4973-.8827 1.4434-1.4788 2.5288-1.4788 1.6018 0 2.9004 1.2986 2.9004 2.9005s-1.2986 2.9004-2.9004 2.9004c-1.0854 0-2.0315-.596-2.5288-1.4787H12.91c-2.3322 0-4.2272 1.8718-4.2649 4.195l-.0007 2.319c.8827.4973 1.4788 1.4434 1.4788 2.5287 0 1.602-1.2986 2.9005-2.9005 2.9005-1.6018 0-2.9004-1.2986-2.9004-2.9005 0-1.0853.596-2.0314 1.4788-2.5287l-.0002-9.9831c0-3.887 3.1195-7.0453 6.9915-7.108l.1176-.001h1.3385C14.7458.5962 15.692 0 16.7773 0ZM7.2227 19.9052c-.6596 0-1.1943.5347-1.1943 1.1943s.5347 1.1943 1.1943 1.1943 1.1944-.5347 1.1944-1.1943-.5348-1.1943-1.1944-1.1943Zm9.5546-10.4644c-.6596 0-1.1944.5347-1.1944 1.1943s.5348 1.1943 1.1944 1.1943c.6596 0 1.1943-.5347 1.1943-1.1943s-.5347-1.1943-1.1943-1.1943Zm0-7.7346c-.6596 0-1.1944.5347-1.1944 1.1943s.5348 1.1943 1.1944 1.1943c.6596 0 1.1943-.5347 1.1943-1.1943s-.5347-1.1943-1.1943-1.1943Z',
}

function ForgeIcon({ path, className }: { path: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

export function PrLink({ url }: { url: string }) {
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
      <ForgeIcon
        path={
          isGithub
            ? FORGE_ICON_PATHS.github
            : isGitLab
              ? FORGE_ICON_PATHS.gitlab
              : FORGE_ICON_PATHS.forgejo
        }
        className="h-4 w-4"
      />
      {url}
    </a>
  )
}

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
export function Collapsible({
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
export function SummaryPanel({
  task,
  onShowReview,
}: {
  task: ProjectedTask
  onShowReview: () => void
}) {
  const needsHuman = task.state === 'needs_human'
  const done = task.state === 'done'
  const stoppedReview =
    needsHuman && task.statusReason?.startsWith('review ended unresolved (') === true
  if (!needsHuman && (task.statusReason === null || !VERDICT_STATES.includes(task.state))) {
    return null
  }
  const kind = needsHuman ? 'needs' : done ? 'done' : 'summary'
  const tones = {
    needs: ['border-red-edge bg-red-soft', 'text-red-ink', 'Needs human attention'],
    done: ['border-line bg-surface', 'text-fg-muted', 'Verdict'],
    summary: ['border-amber-edge bg-amber-soft', 'text-amber-ink', 'Summary'],
  } as const
  const [box, ink, heading] = tones[kind]
  return (
    <div className={`mt-6 rounded-lg border px-4 py-3 ${box}`}>
      <h2 className={`text-sm font-semibold uppercase tracking-wide ${ink}`}>{heading}</h2>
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
export function RetryPanel({ task }: { task: ProjectedTask }) {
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

/** Header-row button that copies a markdown task report to the clipboard. */
export function CopyReportButton({
  repo,
  task,
  elapsedMs,
}: {
  repo: string
  task: ProjectedTask
  elapsedMs: number
}) {
  const [copied, copy] = useCopy(taskReport(task, elapsedMs, repo))
  return (
    <button
      type="button"
      onClick={copy}
      className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised"
    >
      {copied ? 'Copied' : 'Copy report'}
    </button>
  )
}

export function ReviewHistoryView({ state, taskId }: { state: DashboardState; taskId: string }) {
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

/** The tracker issue behind a task, reloaded on `refresh`; `unsupported` for trackers without issue detail. */
export function useIssue(repo: string, id: string, refresh: number, standalone: boolean) {
  const [issue, setIssue] = useState<Issue | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [unsupported, setUnsupported] = useState(false)

  useEffect(() => {
    void refresh
    if (standalone) return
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
  }, [repo, id, refresh, standalone])

  return { issue: issue?.id === id ? issue : null, error, unsupported }
}

/**
 * The compact replay strips check output, so the tab fetches the event that
 * produced `checks` and shows its output once it arrives.
 */
export function CheckResults({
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
    fetchJson<StoredEvent[]>(
      `/api/repos/${encodeURIComponent(repo)}/events?taskId=${encodeURIComponent(taskId)}&sinceSeq=${seq - 1}&limit=1`,
    )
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

export type RunStepAgent = { harness: string; model: string | null; effort: string | null }
export type RunStepUsage = { inputTokens: number; outputTokens: number; costUsd: number | null }
export type RunStepDetail = {
  seq: number
  nodeId: string
  title: string
  kind: WorkflowStepKind | undefined
  pending: boolean
  startedAt: number
  endedAt: number | null
  outcome: string | undefined
  agent: RunStepAgent | null
  usage: RunStepUsage | null
  contextTokens: number | null
}
export type RunDetailsData = {
  startedAt: number
  endedAt: number | null
  status: Extract<StoredEvent, { type: 'workflow.finished' }>['status'] | 'running' | 'interrupted'
  steps: RunStepDetail[]
}

const RUN_REPLACING = new Set(['task.created', 'task.claimed', 'task.reclaimed', 'task.reset'])

/**
 * The latest workflow run in `events`, with each agent session and its usage
 * attributed to the step it ran in by event order (agent events carry no
 * step id). Steps the harness reported nothing for get no agent or usage.
 */
export function deriveRunDetails(events: readonly StoredEvent[]): RunDetailsData | null {
  type MutableRun = RunDetailsData & { seq: number }
  let run: MutableRun | null = null
  let latest: MutableRun | null = null
  let planned: NonNullable<Extract<StoredEvent, { type: 'workflow.started' }>['steps']> = []
  for (const event of events) {
    if (run !== null && RUN_REPLACING.has(event.type)) {
      if (run.status === 'running') {
        run.status = 'interrupted'
        run.endedAt = event.ts
        const step = run.steps.at(-1)
        if (step && step.outcome === undefined) {
          step.outcome = 'interrupted'
          step.endedAt = event.ts
        }
      }
      run = null
    }
    if (event.type === 'workflow.started') {
      planned = event.steps ?? []
      run = { seq: event.seq, startedAt: event.ts, endedAt: null, status: 'running', steps: [] }
      latest = run
    } else if (run !== null) {
      const step = run.steps.at(-1)
      if (event.type === 'workflow.finished' && event.runSeq === run.seq) {
        run.status = event.status
        run.endedAt = event.ts
        if (step && step.outcome === undefined) {
          step.outcome = event.status === 'completed' ? 'interrupted' : event.status
          step.endedAt = event.ts
        }
      } else if (event.type === 'workflow.step.started' && event.runSeq === run.seq) {
        if (step && step.outcome === undefined) {
          step.outcome = 'interrupted'
          step.endedAt = event.ts
        }
        const { nodeId, title, kind } = event
        const stepKind =
          kind ??
          (Object.hasOwn(workflowNodeKinds, nodeId)
            ? workflowNodeKinds[nodeId as WorkflowNode]
            : undefined)
        // Entry steps are not listed, and must not become the attribution target for later events.
        if (stepKind !== 'entry') {
          run.steps.push({
            seq: event.seq,
            nodeId,
            title,
            kind: stepKind,
            pending: false,
            startedAt: event.ts,
            endedAt: null,
            outcome: undefined,
            agent: null,
            usage: null,
            contextTokens: null,
          })
        }
      } else if (
        event.type === 'workflow.step.finished' &&
        step?.seq === event.stepSeq &&
        step.outcome === undefined
      ) {
        step.outcome = event.outcome
        step.endedAt = event.ts
      } else if (step && step.outcome === undefined) {
        if (event.type === 'agent.started' && event.role !== 'chat') {
          step.agent = { harness: event.harness, model: event.model, effort: event.effort }
          if (step.kind === undefined) step.kind = 'agent'
        } else if (event.type === 'agent.stream' && event.role !== 'chat') {
          if (event.event.kind === 'usage') {
            step.usage ??= { inputTokens: 0, outputTokens: 0, costUsd: null }
            step.usage.inputTokens += event.event.inputTokens
            step.usage.outputTokens += event.event.outputTokens
            if (event.event.costUsd !== undefined) {
              step.usage.costUsd = (step.usage.costUsd ?? 0) + event.event.costUsd
            }
          } else if (event.event.kind === 'context') {
            step.contextTokens = event.event.tokens
          }
        }
      }
    }
  }
  const finalRun = run ?? latest
  if (finalRun === null) return null
  const visited = new Set(finalRun.steps.map((step) => step.nodeId))
  const pending: RunStepDetail[] = planned
    .filter(({ id, kind }) => kind !== 'entry' && !visited.has(id))
    .map(({ id, title, kind }) => ({
      seq: -1,
      nodeId: id,
      title,
      kind,
      pending: true,
      startedAt: finalRun.startedAt,
      endedAt: null,
      outcome: undefined,
      agent: null,
      usage: null,
      contextTokens: null,
    }))
  return {
    startedAt: finalRun.startedAt,
    endedAt: finalRun.endedAt,
    status: finalRun.status,
    steps: [...finalRun.steps, ...pending],
  }
}

const stepKindLabel: Record<WorkflowStepKind, string> = {
  entry: 'Start',
  human: 'Human',
  agent: 'Agent',
  terminal: 'Terminal',
  openMergeRequest: 'Open PR',
  closeIssue: 'Close issue',
  workflow: 'Workflow',
  atom: 'Atom',
}

const NEUTRAL_PILL = 'bg-neutral-soft text-fg-muted ring-neutral-edge'

function fmtStepDuration(ms: number): string {
  const value = Math.max(0, Math.round(ms))
  return value < 1000 ? `${value} ms` : fmtDuration(value)
}

export function stepPill(
  step: RunStepDetail,
  runRunning: boolean,
): { label: string; tone: string } {
  if (step.pending) return { label: runRunning ? 'pending' : 'not run', tone: NEUTRAL_PILL }
  if (step.outcome === undefined) {
    return { label: 'running', tone: 'bg-blue-soft text-blue-ink ring-blue-edge' }
  }
  const outcome = step.outcome.toLowerCase()
  if (outcome === 'completed')
    return { label: 'done', tone: 'bg-emerald-soft text-emerald-ink ring-emerald-edge' }
  if (outcome === 'failed')
    return { label: 'failed', tone: 'bg-red-soft text-red-ink ring-red-edge' }
  if (outcome === 'interrupted') {
    return { label: 'interrupted', tone: 'bg-amber-soft text-amber-ink ring-amber-edge' }
  }
  return { label: step.outcome, tone: NEUTRAL_PILL }
}

function runPillTone(status: RunDetailsData['status']): string {
  if (status === 'running') return 'bg-blue-soft text-blue-ink ring-blue-edge'
  if (status === 'completed') return 'bg-emerald-soft text-emerald-ink ring-emerald-edge'
  if (status === 'failed' || status === 'cancelled') {
    return 'bg-red-soft text-red-ink ring-red-edge'
  }
  if (status === 'parked' || status === 'interrupted') {
    return 'bg-amber-soft text-amber-ink ring-amber-edge'
  }
  return NEUTRAL_PILL
}

export function RunDetailsPanel(props: {
  task: ProjectedTask
  attempt: number
  standalone: boolean
  events: readonly StoredEvent[]
  health: RunHealth
}) {
  const { task, attempt, standalone, events, health } = props
  const now = useNow()
  const run = useMemo(() => deriveRunDetails(events), [events])
  const running = run?.status === 'running'
  const agentSteps = run?.steps.filter((step) => !step.pending && step.kind === 'agent') ?? []
  const reported = agentSteps.filter((step) => step.usage !== null)
  const totalIn = reported.reduce((sum, step) => sum + (step.usage?.inputTokens ?? 0), 0)
  const totalOut = reported.reduce((sum, step) => sum + (step.usage?.outputTokens ?? 0), 0)
  const totalCost = reported.reduce((sum, step) => sum + (step.usage?.costUsd ?? 0), 0)
  const anyCost = reported.some((step) => step.usage?.costUsd !== null)
  return (
    <section aria-label="Run details" className="min-w-0 rounded-lg border border-line bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        <h2 className="text-sm font-semibold">Run details</h2>
        <span className="flex items-center gap-2 text-xs text-fg-muted">
          {run !== null && (
            <span className={`${PILL} ${runPillTone(run.status)}`}>{run.status}</span>
          )}
          <span>Attempt {attempt}</span>
        </span>
      </div>
      {run !== null && (
        <dl className="border-b border-line px-3 py-2 text-sm">
          <div className="flex gap-2 py-1">
            <dt className="w-16 shrink-0 text-fg-faint">Started</dt>
            <dd className="min-w-0 font-medium tabular-nums">
              <Time ts={run.startedAt} />
            </dd>
          </div>
          <div className="flex gap-2 py-1">
            <dt className="w-16 shrink-0 text-fg-faint">Ended</dt>
            <dd className="min-w-0 font-medium tabular-nums">
              {run.endedAt !== null ? <Time ts={run.endedAt} /> : 'running'}
            </dd>
          </div>
          <div className="flex gap-2 py-1">
            <dt className="w-16 shrink-0 text-fg-faint">Duration</dt>
            <dd className="min-w-0 font-medium tabular-nums">
              {fmtStepDuration((run.endedAt ?? now) - run.startedAt)}
              {health.maxRunMs === null ? '' : ` / ${fmtStepDuration(health.maxRunMs)}`}
            </dd>
          </div>
        </dl>
      )}
      {run !== null && run.steps.length > 0 && (
        <>
          <h3 className="px-3 pt-3 text-xs font-semibold tracking-wide text-fg-muted uppercase">
            Steps
          </h3>
          <ol className="divide-y divide-line px-3 pb-2">
            {run.steps.map((step, index) => {
              const pill = stepPill(step, running)
              const duration =
                step.pending || step.startedAt === 0
                  ? null
                  : fmtStepDuration((step.endedAt ?? now) - step.startedAt)
              const agentParts =
                step.agent === null
                  ? []
                  : [
                      step.agent.harness,
                      ...(step.agent.model !== null ? [step.agent.model] : []),
                      ...(step.agent.effort !== null ? [`effort ${step.agent.effort}`] : []),
                    ]
              const usageParts: string[] = []
              if (step.usage !== null) {
                usageParts.push(
                  `${fmtTokens(step.usage.inputTokens)} in`,
                  `${fmtTokens(step.usage.outputTokens)} out`,
                )
                if (step.usage.costUsd !== null)
                  usageParts.push(`$${step.usage.costUsd.toFixed(2)}`)
              }
              if (step.contextTokens !== null)
                usageParts.push(`ctx ${fmtTokens(step.contextTokens)}`)
              const kindLabel =
                step.kind !== undefined && step.kind !== 'agent' ? stepKindLabel[step.kind] : null
              return (
                <li
                  key={step.pending ? `pending-${step.title}-${index}` : step.seq}
                  className="py-2"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="min-w-0 text-sm font-medium text-fg-strong wrap-anywhere">
                      <span className="text-fg-faint">{index + 1}. </span>
                      {step.title}
                      {kindLabel !== null && (
                        <span className="ml-2 text-xs font-normal text-fg-muted">{kindLabel}</span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className={`${PILL} ${pill.tone}`}>{pill.label}</span>
                      {duration !== null && (
                        <span className="text-xs text-fg-muted tabular-nums">{duration}</span>
                      )}
                    </span>
                  </div>
                  {agentParts.length > 0 && (
                    <p className="mt-0.5 text-sm wrap-anywhere">{agentParts.join(' · ')}</p>
                  )}
                  {usageParts.length > 0 && (
                    <p className="mt-0.5 text-xs text-fg-muted tabular-nums">
                      {usageParts.join(' · ')}
                    </p>
                  )}
                </li>
              )
            })}
          </ol>
        </>
      )}
      {reported.length > 0 && (
        <div className="border-t border-line bg-sunken px-3 py-2">
          <p className="text-xs font-semibold tracking-wide text-fg-muted uppercase">Total</p>
          <p className="mt-0.5 text-sm font-medium tabular-nums">
            {`${fmtTokens(totalIn)} in · ${fmtTokens(totalOut)} out`}
            {anyCost ? ` · $${totalCost.toFixed(2)}` : ''}
          </p>
          <p className="text-xs text-fg-faint">
            Usage reported by {reported.length} of {agentSteps.length} agent steps
          </p>
        </div>
      )}
      <dl className="px-3 py-2 text-sm [&_dt]:w-16">
        {!standalone && <DetailRow label="tracker" value={task.tracker} />}
        {health.contextTokens !== null && (
          <DetailRow
            label="context"
            value={
              health.contextWarnTokens === null
                ? fmtTokens(health.contextTokens)
                : `${fmtTokens(health.contextTokens)} / ${fmtTokens(health.contextWarnTokens)} warn · ${fmtTokens(health.contextMaxTokens ?? 0)} max`
            }
          />
        )}
        {health.costSeen && (
          <DetailRow
            label="cost"
            value={
              health.maxCostUsd > 0
                ? `$${health.costUsd.toFixed(2)} / $${health.maxCostUsd.toFixed(2)}`
                : `$${health.costUsd.toFixed(2)}`
            }
          />
        )}
        <DetailRow label="error" value={task.lastError} />
      </dl>
      {(task.worktree !== null || task.sessionId !== null) && (
        <details className="border-t border-line px-3 py-2 text-sm">
          <summary className="cursor-pointer text-sky-ink">Worktree &amp; session</summary>
          <dl className="mt-1 [&_dt]:w-16">
            <DetailRow label="worktree" value={task.worktree} />
            <DetailRow label="session" value={task.sessionId} />
          </dl>
        </details>
      )}
    </section>
  )
}
