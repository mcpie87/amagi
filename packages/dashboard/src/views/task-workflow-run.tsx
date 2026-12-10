import { linesForAgentEvent } from '@amagi/core/agent-log'
import type { StoredEvent } from '@amagi/core/events'
import {
  WORKFLOW_HUMAN_QUESTION_PREFIX,
  type WorkflowAgentStep,
  type WorkflowNode,
  type WorkflowStepKind,
  workflowNodeKinds,
} from '@amagi/core/workflow'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { ChatComposer, ChatEmpty, type ChatMessage, ChatTranscript } from './chat-window.tsx'
import { input, secondary } from './settings-ui.tsx'
import type { DiscussionIntervention } from './task-actions.tsx'

const LOG_LIMIT = 64_000

type DiscussionMessage = Extract<StoredEvent, { type: 'workflow.discussion.message' }>
type DiscussionStep = Extract<WorkflowAgentStep, { stepSeq: number }>

type Visit = {
  seq: number
  nodeId: string
  title: string
  kind: WorkflowStepKind | undefined
  outcome?: string
  message?: string
  paused?: boolean
  pendingQuestion?: string | undefined
  discussion?: DiscussionMessage[]
}
type RunStatus = Extract<StoredEvent, { type: 'workflow.finished' }>['status']
type PlannedStep = NonNullable<Extract<StoredEvent, { type: 'workflow.started' }>['steps']>[number]
type Run = {
  seq: number
  name: string | null
  status: RunStatus | 'running'
  steps: Visit[]
  planned: readonly PlannedStep[]
}

const stepTypeLabel: Record<WorkflowStepKind, string> = {
  entry: 'Start',
  human: 'Human',
  agent: 'Agent',
  terminal: 'Terminal',
  openMergeRequest: 'Open PR',
  closeIssue: 'Close issue',
  recordDemo: 'Record demo',
  workflow: 'Workflow',
  atom: 'Atom',
}

function StepType({ kind }: { kind: WorkflowStepKind | undefined }) {
  return (
    <span className="col-start-2 row-span-2 row-start-1 max-w-22 text-right text-xs font-medium text-fg-muted">
      {kind === undefined ? 'Unknown' : stepTypeLabel[kind]}
    </span>
  )
}

function replacesRun(event: StoredEvent) {
  return (
    event.type === 'workflow.started' ||
    event.type === 'task.created' ||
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
      active = {
        seq: event.seq,
        name: event.name,
        status: 'running',
        steps: [],
        planned: event.steps ?? [],
      }
      runs.push(active)
    } else if (active) {
      const step = active.steps.at(-1)
      if (event.type === 'workflow.discussion.message') {
        if (step?.seq === event.stepSeq) {
          step.discussion ??= []
          step.discussion.push(event)
        }
        continue
      }
      if (event.type === 'workflow.step.started' && event.runSeq === active.seq) {
        if (step && step.outcome === undefined) step.outcome = 'interrupted'
        const { nodeId, title, kind } = event
        active.steps.push({
          seq: event.seq,
          nodeId,
          title,
          kind:
            kind ??
            (Object.hasOwn(workflowNodeKinds, nodeId)
              ? workflowNodeKinds[nodeId as WorkflowNode]
              : undefined),
        })
      } else if (
        event.type === 'workflow.step.finished' &&
        step?.seq === event.stepSeq &&
        step.outcome === undefined
      ) {
        step.outcome = event.outcome
        if (event.message !== undefined) step.message = event.message
      } else if (step && step.outcome === undefined) {
        // Older runs disclose custom step types only when they leave matching events.
        if (step.kind === undefined) {
          if (
            event.type === 'agent.started' &&
            event.role !== 'chat' &&
            event.watcherRunId === undefined
          ) {
            step.kind = 'agent'
          } else if (
            event.type === 'question.asked' &&
            event.questionId.startsWith(WORKFLOW_HUMAN_QUESTION_PREFIX)
          ) {
            step.kind = 'human'
          }
        }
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
        : `${event.role}: ${event.profile ? `${event.profile}, ` : ''}${event.harness}${event.model ? ` (${event.model})` : ''}`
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
      return `Worktree: ${event.path} (${event.branch ?? 'detached'})`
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
          className="max-h-96 overflow-auto rounded bg-sunken p-3 @min-[60rem]:max-h-[min(60vh,48rem)]"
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

function DiscussionComposer({
  live,
  intervention,
  locked,
}: {
  live: DiscussionStep
  intervention: DiscussionIntervention
  locked: boolean
}) {
  const [text, setText] = useState('')
  const [summary, setSummary] = useState('')
  const opening = live.state === 'waitingForOpening'
  const waitingForReply = live.state === 'waitingForReply'
  return (
    <>
      {waitingForReply && (
        <details className="peer mb-2 px-2 text-sm">
          <summary className="cursor-pointer text-fg-muted hover:text-fg-strong">
            Review handoff summary
          </summary>
          <form
            className="mt-2 space-y-2"
            onSubmit={(event) => {
              event.preventDefault()
              if (!locked && summary.trim()) {
                void intervention.submit({
                  action: 'finishDiscussion',
                  stepId: live.id,
                  message: summary.trim(),
                })
              }
            }}
          >
            <label className="block text-fg-muted">
              Handoff summary
              <textarea
                className={input}
                placeholder="Write what the next step should know…"
                rows={3}
                maxLength={8000}
                value={summary}
                disabled={locked}
                onChange={(event) => setSummary(event.target.value)}
              />
            </label>
            <button type="submit" className={secondary} disabled={locked || !summary.trim()}>
              Finish discussion
            </button>
          </form>
        </details>
      )}
      <div className="peer-open:hidden">
        <ChatComposer
          text={text}
          onTextChange={setText}
          onSend={(message) =>
            void intervention.submit({ action: 'reply', stepId: live.id, message })
          }
          label={opening ? 'Opening message' : 'Reply to the agent'}
          sendLabel={opening ? 'Start discussion' : 'Send reply'}
          placeholder={opening ? 'Write an opening message…' : 'Reply…'}
          maxLength={8000}
          disabled={locked || live.state === 'discussing'}
        />
        <p className="mt-2 text-center text-[11px] text-fg-faint">
          Enter to send, Shift+Enter for a new line.
        </p>
      </div>
    </>
  )
}

function Discussion({
  messages,
  live,
  intervention,
}: {
  messages: DiscussionMessage[] | undefined
  live: DiscussionStep | undefined
  intervention: DiscussionIntervention | undefined
}) {
  const transcript = useMemo<ChatMessage[]>(
    () =>
      messages?.map(({ seq, author, text }) => ({
        id: seq,
        role: author === 'agent' ? 'assistant' : 'user',
        content: text,
        ...(author === 'summary' ? { label: 'Handoff summary' } : {}),
      })) ?? [],
    [messages],
  )
  const request = intervention?.submitted
  const submitted = request?.stepId === live?.id ? request : undefined
  const locked = submitted?.locked ?? false
  const activity =
    live?.state === 'discussing'
      ? 'Thinking…'
      : locked && submitted?.error === null
        ? submitted.action === 'reply'
          ? 'Sending message…'
          : 'Finishing discussion…'
        : null
  return (
    <div className="flex h-[clamp(18rem,calc(100dvh-18rem),50rem)] min-w-0 flex-col overflow-hidden bg-app">
      {transcript.length === 0 && activity === null ? (
        <ChatEmpty>
          <h3 className="text-2xl font-normal tracking-tight text-fg-strong">
            Start the discussion
          </h3>
          <p className="mt-2 max-w-md text-sm text-fg-faint">
            The agent starts when you send your first message.
          </p>
        </ChatEmpty>
      ) : (
        <ChatTranscript messages={transcript} activity={activity} />
      )}
      {live !== undefined && intervention !== undefined && (
        <div className="shrink-0 px-4 pb-3 sm:px-6">
          <div className="mx-auto max-w-3xl">
            {submitted?.error && (
              <p
                role="alert"
                className="mb-2 rounded-xl border border-red-edge bg-red-soft px-3 py-2 text-xs text-red-ink"
              >
                {submitted.error}
              </p>
            )}
            <DiscussionComposer
              key={live.id}
              live={live}
              intervention={intervention}
              locked={locked}
            />
          </div>
        </div>
      )}
    </div>
  )
}

export function TaskWorkflowRun({
  repo,
  taskId,
  events,
  activeDiscussion,
  discussionIntervention,
  details,
}: {
  repo: string
  taskId: string
  events: readonly StoredEvent[]
  activeDiscussion?: DiscussionStep | undefined
  discussionIntervention?: DiscussionIntervention | undefined
  details?: ReactNode
}) {
  const runs = useMemo(() => workflowRuns(events), [events])
  const [runSeq, setRunSeq] = useState<number | null>(null)
  const [pinned, setPinned] = useState<{ runSeq: number; stepSeq: number } | null>(null)
  const selectedRun = pinned?.runSeq ?? runSeq
  const run = runs.find((entry) => entry.seq === selectedRun) ?? runs.at(-1)
  const step = run?.steps.find((entry) => entry.seq === pinned?.stepSeq) ?? run?.steps.at(-1)
  if (!run) return details ?? null
  const visited = new Set(run.steps.map(({ nodeId }) => nodeId))
  const unvisited = run.planned.filter(({ id }) => !visited.has(id))
  const liveDiscussion = run.status === 'running' ? activeDiscussion : undefined
  const selectedDiscussion =
    step?.outcome === undefined && liveDiscussion?.stepSeq === step?.seq
      ? liveDiscussion
      : undefined
  const showDiscussion = step?.discussion !== undefined || selectedDiscussion !== undefined
  const stepLog = (
    <div className="space-y-3 p-3">
      {step === undefined ? (
        <p className="text-sm text-fg-muted">No steps visited.</p>
      ) : (
        <>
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
    </div>
  )

  return (
    <div className="grid min-w-0 items-start gap-4 @min-[60rem]:grid-cols-[minmax(12rem,1fr)_minmax(0,3.4fr)_minmax(17rem,1.35fr)]">
      <section
        aria-label="Workflow run"
        className="min-w-0 rounded-lg border border-line bg-surface"
      >
        <h2 className="border-b border-line px-3 py-2.5 text-sm font-semibold">Workflow run</h2>
        <div className="space-y-2 p-3">
          {runs.length > 1 && (
            <label className="flex items-center gap-2 text-sm text-fg-muted">
              Run
              <select
                className="min-w-0 flex-1 rounded border border-line-strong bg-sunken px-2 py-1 text-fg"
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
          <p aria-live="polite" className="wrap-anywhere text-sm text-fg">
            {run.name ?? 'Task workflow'}: <span className="font-medium">{run.status}</span>
          </p>
          {step !== undefined && (
            <ol className="divide-y divide-line rounded border border-line">
              {run.steps.map((entry, index) => (
                <li key={entry.seq}>
                  <button
                    type="button"
                    aria-pressed={entry.seq === step.seq}
                    className={`grid w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 px-3 py-1.5 text-left text-sm wrap-anywhere hover:bg-raised ${
                      entry.seq === step.seq ? 'bg-raised font-medium text-fg-strong' : 'text-fg'
                    }`}
                    onClick={() => setPinned({ runSeq: run.seq, stepSeq: entry.seq })}
                  >
                    <span>
                      {index + 1}. {entry.title}
                    </span>
                    <span className="col-start-1 text-xs text-fg-muted">
                      {entry.outcome?.replaceAll('_', ' ') ??
                        (liveDiscussion?.stepSeq === entry.seq
                          ? liveDiscussion.state === 'waitingForReply'
                            ? 'waiting for reply'
                            : liveDiscussion.state === 'waitingForOpening'
                              ? 'waiting to start'
                              : 'discussing'
                          : entry.paused
                            ? 'paused'
                            : entry.pendingQuestion
                              ? 'waiting for answer'
                              : 'running')}
                    </span>
                    <StepType kind={entry.kind} />
                  </button>
                </li>
              ))}
              {unvisited.map(({ id, title, kind }, index) => (
                <li
                  key={id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 px-3 py-1.5 text-sm wrap-anywhere text-fg-muted"
                >
                  <span>
                    {run.steps.length + index + 1}. {title}
                  </span>
                  <span className="col-start-1 text-xs">
                    {run.status === 'running' ? 'pending' : 'not run'}
                  </span>
                  <StepType kind={kind} />
                </li>
              ))}
            </ol>
          )}
        </div>
      </section>
      <section
        aria-label="Selected step"
        className="min-w-0 rounded-lg border border-line bg-surface"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-3 py-2.5">
          <h2 className="text-sm font-semibold wrap-anywhere">
            {step === undefined
              ? 'Step log'
              : `${showDiscussion ? 'Discussion' : 'Step log'}: ${step.title}`}
          </h2>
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
        {step !== undefined && showDiscussion && (
          <Discussion
            key={step.seq}
            messages={step.discussion}
            live={selectedDiscussion}
            intervention={discussionIntervention}
          />
        )}
        {showDiscussion ? (
          <details className="border-t border-line text-sm text-fg-muted">
            <summary className="cursor-pointer px-3 py-2.5 hover:text-fg-strong">Step log</summary>
            {stepLog}
          </details>
        ) : (
          stepLog
        )}
      </section>
      {details}
    </div>
  )
}
