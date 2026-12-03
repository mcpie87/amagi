import { linesForAgentEvent } from '@amagi/core/agent-log'
import type { StoredEvent } from '@amagi/core/events'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiBase } from '../api.ts'

const LOG_LIMIT = 64_000

type Visit = {
  seq: number
  title: string
  outcome?: string
  message?: string
  paused?: boolean
  pendingQuestion?: string | undefined
}
type RunStatus = Extract<StoredEvent, { type: 'workflow.finished' }>['status']
type Run = { seq: number; name: string | null; status: RunStatus | 'running'; steps: Visit[] }

function replacesRun(event: StoredEvent) {
  return (
    event.type === 'workflow.started' ||
    event.type === 'task.claimed' ||
    event.type === 'task.reclaimed' ||
    event.type === 'task.reset'
  )
}

function workflowRuns(events: readonly StoredEvent[]): Run[] {
  const runs: Run[] = []
  let active: Run | undefined
  for (const event of events) {
    if (
      active &&
      (replacesRun(event) || (event.type === 'workflow.finished' && event.runSeq === active.seq))
    ) {
      const status = event.type === 'workflow.finished' ? event.status : 'interrupted'
      active.status = status
      const step = active.steps.at(-1)
      if (step && step.outcome === undefined) {
        step.outcome = status === 'completed' ? 'interrupted' : status
      }
      active = undefined
    }
    if (event.type === 'workflow.started') {
      active = { seq: event.seq, name: event.name, status: 'running', steps: [] }
      runs.push(active)
    } else if (active) {
      const step = active.steps.at(-1)
      if (event.type === 'workflow.step.started' && event.runSeq === active.seq) {
        if (step && step.outcome === undefined) step.outcome = 'interrupted'
        active.steps.push({ seq: event.seq, title: event.title })
      } else if (
        event.type === 'workflow.step.finished' &&
        step?.seq === event.stepSeq &&
        step.outcome === undefined
      ) {
        step.outcome = event.outcome
        if (event.message !== undefined) step.message = event.message
      } else if (step && step.outcome === undefined) {
        if (event.type === 'workflow.intervention') step.paused = event.action === 'paused'
        if (event.type === 'question.parked') step.pendingQuestion = event.questionId
        if (
          (event.type === 'question.answered' || event.type === 'question.timedout') &&
          event.questionId === step.pendingQuestion
        ) {
          step.pendingQuestion = undefined
        }
      }
    }
  }
  return runs
}

function logText(event: StoredEvent, streamedChecks: boolean): string {
  switch (event.type) {
    case 'agent.started':
      return event.role === 'chat'
        ? ''
        : `${event.role}: ${event.harness}${event.model ? ` (${event.model})` : ''}`
    case 'agent.stream': {
      if (event.role === 'chat') return ''
      const prefix = event.event.kind === 'error' ? 'Error: ' : ''
      return prefix + linesForAgentEvent(event.event).join('\n')
    }
    case 'agent.exited':
      return event.role === 'chat' ? '' : `${event.role} exited with code ${event.exitCode}`
    case 'checks.finished':
      return event.results
        .map(
          ({ command, exitCode, output }) =>
            `Exit ${exitCode}: ${command}${!streamedChecks && output ? `\n${output}` : ''}`,
        )
        .join('\n')
    case 'question.asked':
      return `Question: ${event.question}${event.options.length ? `\nOptions: ${event.options.join(', ')}` : ''}`
    case 'question.answered':
      return `Answer (${event.via}): ${event.answer}`
    case 'question.timedout':
      return 'Question timed out.'
    case 'question.parked':
      return 'Waiting for an answer.'
    case 'workflow.intervention':
      return event.action === 'paused' ? 'Agent paused.' : 'Agent resumed.'
    case 'worktree.created':
      return `Worktree: ${event.path} (${event.branch})`
    case 'setup.started':
      return `Setup: $ ${event.command}`
    case 'setup.finished':
      return `Setup exited with code ${event.exitCode}${event.output ? `\n${event.output}` : ''}`
    case 'commit.created':
      return `Commit ${event.sha}: ${event.subject}`
    case 'pr.created':
      return `PR #${event.number}: ${event.url}`
    case 'demo.recorded':
      return `Recorded: ${event.clips.map(({ name }) => name).join(', ')}`
    case 'review.failed':
      return `Review failed: ${event.reason}`
    case 'error':
      return `Error: ${event.message}`
    default:
      return ''
  }
}

function StepLog({
  repo,
  taskId,
  runSeq,
  stepSeq,
}: {
  repo: string
  taskId: string
  runSeq: number
  stepSeq: number
}) {
  const [display, setDisplay] = useState({ text: '', truncated: false })
  const [status, setStatus] = useState<
    'loading' | 'open' | 'reconnecting' | 'unavailable' | 'finished'
  >('loading')
  const scroll = useRef<HTMLElement>(null)
  const follow = useRef(true)

  useEffect(() => {
    const query = new URLSearchParams({ taskId, sinceSeq: String(stepSeq) })
    const source = new EventSource(
      `${apiBase}/api/repos/${encodeURIComponent(repo)}/stream?${query}`,
    )
    let cursor = stepSeq
    let pending = ''
    let truncated = false
    let frame: number | undefined
    let harness: string | undefined
    type Channel = 'checks' | 'text' | 'reasoning'
    let partial: Channel | undefined
    let streamedChecks = false
    const flush = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      if (!pending) return
      const batch = pending
      const dropped = truncated
      pending = ''
      setDisplay((previous) => {
        const text = previous.text + batch
        return {
          text: text.slice(-LOG_LIMIT),
          truncated: previous.truncated || dropped || text.length > LOG_LIMIT,
        }
      })
    }
    const append = (text: string) => {
      pending += text.slice(-LOG_LIMIT)
      // Frames can pause in background tabs. Bound the pending batch too.
      if (text.length > LOG_LIMIT || pending.length > 2 * LOG_LIMIT) {
        truncated = true
        pending = pending.slice(-LOG_LIMIT)
      }
      frame ??= requestAnimationFrame(flush)
    }
    const appendChunk = (text: string, channel?: Channel) => {
      if (!text) return
      const newline = text.endsWith('\n')
      const separator = partial !== undefined && partial !== channel ? '\n' : ''
      partial = newline ? undefined : channel
      append(`${separator}${text}${channel === undefined && !newline ? '\n' : ''}`)
    }
    source.onopen = () => setStatus('open')
    source.onerror = () => {
      setStatus(source.readyState === EventSource.CLOSED ? 'unavailable' : 'reconnecting')
    }
    source.onmessage = ({ data }: MessageEvent<string>) => {
      const event = JSON.parse(data) as StoredEvent
      if (event.taskId !== taskId || event.seq <= cursor) return
      cursor = event.seq
      // Read through the finish marker even when the compact feed saw it first.
      if (
        replacesRun(event) ||
        (event.type === 'workflow.step.started' && event.runSeq === runSeq) ||
        (event.type === 'workflow.step.finished' && event.stepSeq === stepSeq) ||
        (event.type === 'workflow.finished' && event.runSeq === runSeq)
      ) {
        source.close()
        flush()
        setStatus('finished')
        return
      }
      if (event.type === 'checks.output') {
        if (!event.text) return
        appendChunk(event.text, 'checks')
        streamedChecks = true
        return
      }
      if (event.type === 'agent.started' && event.role !== 'chat') harness = event.harness
      if (event.type === 'agent.stream' && event.role !== 'chat' && harness === 'omp') {
        const chunk = event.event
        if (chunk.kind === 'text' || chunk.kind === 'reasoning') {
          appendChunk(chunk.text, chunk.kind)
          return
        }
      }
      const text = logText(event, streamedChecks)
      if (event.type === 'checks.finished') streamedChecks = false
      appendChunk(text)
    }
    return () => {
      source.close()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [repo, taskId, runSeq, stepSeq])

  useLayoutEffect(() => {
    if (display.text && follow.current && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight
    }
  }, [display.text])

  let note: string | null = null
  if (status === 'reconnecting') note = 'Reconnecting to step output…'
  else if (status === 'unavailable') note = 'Could not load step output.'
  else if (!display.text) {
    if (status === 'loading') note = 'Loading step output…'
    else if (status === 'finished') note = 'No output recorded for this visit.'
    else note = 'Waiting for step output…'
  }

  return (
    <>
      {note && (
        <p role="status" className="text-sm text-fg-muted">
          {note}
        </p>
      )}
      {display.truncated && (
        <p className="text-xs text-fg-muted">
          Showing the latest output. Earlier output was truncated.
        </p>
      )}
      {display.text && (
        <section
          ref={scroll}
          aria-label="Step output"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need to scroll the log.
          tabIndex={0}
          className="max-h-96 overflow-auto rounded bg-sunken p-3"
          onScroll={(event) => {
            const el = event.currentTarget
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
          }}
        >
          <pre className="whitespace-pre-wrap break-words font-mono text-xs text-fg">
            {display.text}
          </pre>
        </section>
      )}
    </>
  )
}

export function TaskWorkflowRun({
  repo,
  taskId,
  events,
}: {
  repo: string
  taskId: string
  events: readonly StoredEvent[]
}) {
  const runs = useMemo(() => workflowRuns(events), [events])
  const [runSeq, setRunSeq] = useState<number | null>(null)
  const [pinned, setPinned] = useState<{ runSeq: number; stepSeq: number } | null>(null)
  const selectedRun = pinned?.runSeq ?? runSeq
  const run = runs.find((entry) => entry.seq === selectedRun) ?? runs.at(-1)
  const step = run?.steps.find((entry) => entry.seq === pinned?.stepSeq) ?? run?.steps.at(-1)
  if (!run) return null

  return (
    <section
      aria-label="Workflow run"
      className="mb-4 space-y-3 rounded-lg border border-line bg-surface px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-fg-muted">
          Workflow run
        </h2>
        {runs.length > 1 && (
          <label className="flex items-center gap-2 text-sm text-fg-muted">
            Run
            <select
              className="rounded border border-line-strong bg-sunken px-2 py-1 text-fg"
              value={selectedRun ?? ''}
              onChange={(event) => {
                const value = event.currentTarget.value
                setRunSeq(value === '' ? null : Number(value))
                setPinned(null)
              }}
            >
              <option value="">Follow latest run</option>
              {runs.map((entry, index) => (
                <option key={entry.seq} value={entry.seq}>
                  {index + 1}. {entry.name ?? 'Task workflow'}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p aria-live="polite" className="text-sm text-fg">
        {run.name ?? 'Task workflow'}: <span className="font-medium">{run.status}</span>
      </p>
      {step === undefined ? (
        <p className="text-sm text-fg-muted">No steps visited.</p>
      ) : (
        <>
          <ol className="divide-y divide-line rounded border border-line">
            {run.steps.map((entry, index) => (
              <li key={entry.seq}>
                <button
                  type="button"
                  aria-pressed={entry.seq === step.seq}
                  className={`flex w-full items-start justify-between gap-3 px-3 py-1.5 text-left text-sm hover:bg-raised ${
                    entry.seq === step.seq ? 'bg-raised font-medium text-fg-strong' : 'text-fg'
                  }`}
                  onClick={() => setPinned({ runSeq: run.seq, stepSeq: entry.seq })}
                >
                  <span>
                    {index + 1}. {entry.title}
                  </span>
                  <span className="text-fg-muted">
                    {entry.outcome?.replaceAll('_', ' ') ??
                      (entry.paused
                        ? 'paused'
                        : entry.pendingQuestion
                          ? 'waiting for answer'
                          : 'running')}
                  </span>
                </button>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h3 className="text-sm font-medium">Step log: {step.title}</h3>
            {pinned !== null && (
              <button
                type="button"
                className="text-sm text-sky-ink hover:underline"
                onClick={() => setPinned(null)}
              >
                Follow latest step
              </button>
            )}
          </div>
          {step.message && (
            <details className="text-sm text-fg-muted">
              <summary className="cursor-pointer">Step details</summary>
              <p className="mt-1 whitespace-pre-wrap break-words">
                {step.message.slice(-LOG_LIMIT)}
              </p>
            </details>
          )}
          <StepLog key={step.seq} repo={repo} taskId={taskId} runSeq={run.seq} stepSeq={step.seq} />
        </>
      )}
    </section>
  )
}
