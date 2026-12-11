import { currentAttemptEvents } from '@amagi/core/events'
import { runHealth } from '@amagi/core/task-view-activity'
import { reviewWaitingSeat } from '@amagi/core/task-view-review'
import { openQuestionsFor, type ProjectedTask, stateAtAttempt, taskEvents } from '@amagi/core/view'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useEffect, useId, useMemo, useState } from 'react'
import { AgentLogView } from '../AgentLogView.tsx'
import { Badge, DetailRow, PILL, PrStatusChip } from '../badges.tsx'
import { Markdown } from '../markdown.tsx'
import { RunnerProvider, useDashboard, useReadyQueue, useRunner, useTaskState } from '../store.tsx'
import { useNow } from '../ui.tsx'
import { getWorkflows, type SavedWorkflow } from '../workflows-api.ts'
import { IssueCloseButton } from './issue-close.tsx'
import { IssueBadge, IssueSpec } from './issue-details.tsx'
import { IssueFormModal } from './issue-form.tsx'
import {
  AnswerBox,
  AttemptSwitcher,
  CloseButtons,
  FullTriageButton,
  isPlanApproval,
  PostButton,
  ReclaimButton,
  ResetButton,
  StopButton,
} from './task-actions.tsx'
import { TaskAttachments } from './task-attachments.tsx'
import { ChatPanel, TaskReference } from './task-chat.tsx'
import {
  CheckResults,
  Collapsible,
  CopyReportButton,
  PrLink,
  RetryPanel,
  ReviewHistoryView,
  RunDetailsPanel,
  SummaryPanel,
  useIssue,
} from './task-detail-panels.tsx'
import { postJson, taskPath } from './task-post.ts'
import { useDiscussionIntervention, WorkflowStepControls } from './task-workflow-controls.tsx'
import { TaskWorkflowRun } from './task-workflow-run.tsx'
import { WorkflowGraphEditor } from './workflow-fields.tsx'
import { readWorkflow, type WorkflowDraft } from './workflow-model.ts'
import { newTaskWorkflow } from './workflow-templates.ts'

const field = 'block w-full rounded border border-line-strong bg-sunken px-3 py-1 text-sm'

function TaskWorkflowForm({
  taskId,
  initialWorkflowId,
  onStarted,
}: {
  taskId: string
  initialWorkflowId?: string
  onStarted?: () => void
}) {
  const { start } = useRunner()
  const formId = useId()
  const [open, setOpen] = useState(initialWorkflowId !== undefined)
  const [workflowId, setWorkflowId] = useState(initialWorkflowId ?? '')
  const [draft, setDraft] = useState<WorkflowDraft>(newTaskWorkflow)
  const [library, setLibrary] = useState<SavedWorkflow[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const workflows = library?.filter(({ category }) => category === 'task')
  const savedWorkflow = workflows?.find((workflow) => workflow.id === workflowId)
  const oneOff = workflowId === 'one-off'

  useEffect(() => {
    if (!open) return
    const request = new AbortController()
    setListError(null)
    getWorkflows(request.signal)
      .then((list) => {
        if (request.signal.aborted) return
        setLibrary(list)
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) {
          setLibrary(null)
          setListError(error instanceof Error ? error.message : 'Could not load workflows.')
        }
      })
    return () => request.abort()
  }, [open])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || started) return
    const data = new FormData(event.currentTarget)
    const parsed = oneOff ? readWorkflow(draft) : undefined
    // Blank fields fall back to the inputs filed on the tracker issue.
    const inputs = Object.fromEntries(
      (savedWorkflow?.workflow.inputs ?? [])
        .map((name) => [name, String(data.get(name) ?? '')])
        .filter(([, value]) => value !== ''),
    )
    const launch =
      parsed?.workflow !== undefined
        ? { workflow: parsed.workflow }
        : savedWorkflow !== undefined
          ? { workflowId: savedWorkflow.id, inputs }
          : null
    if (launch === null) {
      setError(parsed?.error ?? 'Select a workflow.')
      return
    }
    setError(null)
    setBusy(true)
    const result = await start(taskId, launch)
    setBusy(false)
    if (result.ok) {
      setStarted(true)
      onStarted?.()
    } else setError(result.error ?? 'Could not start the task.')
  }

  return (
    <details
      open={open}
      className="mt-4 rounded-lg border border-line bg-surface px-4 py-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm font-medium" id={`${formId}-title`}>
        Start task {taskId}
      </summary>
      {open && (
        <form aria-labelledby={`${formId}-title`} onSubmit={(event) => void submit(event)}>
          <fieldset className="mt-3 space-y-3">
            <label className="block text-sm">
              Workflow
              <select
                className={field}
                value={savedWorkflow || oneOff ? workflowId : ''}
                onChange={(event) => {
                  setWorkflowId(event.target.value)
                }}
                required
              >
                <option value="">Select a workflow</option>
                {workflows?.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflow.name}
                  </option>
                ))}
                <option value="one-off">Customize a workflow for this run only</option>
              </select>
            </label>
            <p className="text-sm text-fg-muted">
              {listError !== null
                ? `Could not load saved workflows: ${listError} `
                : workflows === undefined
                  ? 'Loading saved workflows. '
                  : workflows.length === 0
                    ? 'No saved workflows. '
                    : ''}
              <Link to="/workflows" className="underline">
                Manage workflows
              </Link>
            </p>
            {!oneOff && savedWorkflow?.workflow.inputs?.length ? (
              <div key={savedWorkflow.id} className="grid gap-3 sm:grid-cols-2">
                {savedWorkflow.workflow.inputs.map((name) => (
                  <label key={name} className="text-sm">
                    {name}
                    <input name={name} className={field} maxLength={8192} />
                  </label>
                ))}
              </div>
            ) : null}
            {oneOff && (
              <WorkflowGraphEditor
                workflow={draft}
                library={library ?? undefined}
                onChange={setDraft}
                taskRunner
              />
            )}
            <button
              type="submit"
              disabled={busy || started || (savedWorkflow === undefined && !oneOff)}
              className="rounded border border-line-strong bg-raised px-3 py-1 text-sm font-medium hover:bg-raised-strong disabled:opacity-50"
            >
              {busy ? 'Starting...' : 'Start task'}
            </button>
          </fieldset>
          {started && (
            <p role="status" className="mt-2 text-sm text-emerald-ink">
              Task started.
            </p>
          )}
          {error !== null && (
            <p role="alert" className="mt-2 text-sm text-red-ink">
              {error}
            </p>
          )}
        </form>
      )}
    </details>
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
  const standalone = task?.tracker === 'amagi'
  const questions = past ? [] : openQuestionsFor(state, id)
  const runnerTask = past ? undefined : status?.tasks?.[id]
  const activeStep = runnerTask?.activeStep
  const activeDiscussion =
    activeStep !== undefined && 'stepSeq' in activeStep ? activeStep : undefined
  const discussionIntervention = useDiscussionIntervention(repo, id)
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
  const { issue, error: issueError, unsupported } = useIssue(repo, id, issueRefresh, standalone)
  const now = useNow()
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
        {task !== undefined && !past && !standalone && (
          <>
            {task.prNumber === null && (
              <ReclaimButton repo={repo} taskId={task.id} state={task.state} />
            )}
            {task.state === 'needs_human' && task.statusReason !== null && (
              <PostButton
                label="File as error task"
                title="files this task's error as its own task, blocks this task on it, and reruns it once the error task is resolved"
                className="rounded border border-amber-edge bg-amber-soft px-3 py-1 text-sm text-amber-ink hover:bg-amber-soft-hover disabled:opacity-50"
                run={async () => {
                  const res = await postJson(taskPath(repo, task.id, 'filed-as-error'))
                  return res.ok
                    ? {
                        okText: `filed as ${res.body?.errorTask?.id ?? 'error task'}; reruns once that task is resolved`,
                      }
                    : { error: res.error }
                }}
              />
            )}
            <ResetButton repo={repo} taskId={task.id} state={task.state} worktree={task.worktree} />
            {task.state === 'retrying' && (
              <PostButton
                label="Retry now"
                className="rounded border border-orange-edge bg-orange-soft px-3 py-1 text-sm text-orange-ink hover:bg-orange-soft-hover disabled:opacity-50"
                run={async () => {
                  const res = await postJson(taskPath(repo, task.id, 'retry'))
                  return res.ok ? {} : { error: res.error }
                }}
              />
            )}
            {(task.state === 'pr_open' || task.state === 'pr_flagged') && (
              <PostButton
                label="Check PR status now"
                busyLabel="Checking…"
                className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised disabled:opacity-50"
                run={async () => {
                  const res = await postJson(taskPath(repo, task.id, 'recheck'))
                  return res.ok ? {} : { error: res.error }
                }}
              />
            )}
            {task.state === 'pr_open' && (
              <PostButton
                label="Redo PR"
                busyLabel="Starting…"
                wrapperClassName=""
                className="rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised disabled:opacity-50"
                confirm={{
                  title: `Redo the PR for ${task.id}?`,
                  description:
                    'An agent rewrites the commit message, title and description. The branch is squashed into one commit and force-pushed. The code stays as it is.',
                  action: 'Redo PR',
                  destructive: true,
                }}
                run={async () => {
                  const res = await postJson(taskPath(repo, task.id, 'redo-pr'))
                  return res.ok
                    ? { okText: 'started: follow it in the task log' }
                    : { error: res.error }
                }}
              />
            )}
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
      {task?.executionNode != null && (
        <p className="mt-1 flex items-center gap-2 text-sm text-fg-muted">
          Execution node{' '}
          <span className={`${PILL} bg-neutral-soft text-fg-muted ring-neutral-edge`}>
            {task.executionNode.nodeId}
          </span>
        </p>
      )}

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
      {!past && activeDiscussion === undefined && (
        <WorkflowStepControls
          key={`${repo}:${id}:${attempt}`}
          repo={repo}
          taskId={id}
          step={activeStep !== undefined && !('stepSeq' in activeStep) ? activeStep : undefined}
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
          {DETAIL_TABS.filter(({ key }) => !standalone || key === 'run' || key === 'log').map(
            (t) => (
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
            ),
          )}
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
          <div className="@container space-y-4">
            {health.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-edge bg-amber-soft px-4 py-3">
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
            <TaskWorkflowRun
              key={`${repo}:${id}:${attempt}`}
              repo={repo}
              taskId={id}
              events={workflowEvents}
              activeDiscussion={activeDiscussion}
              discussionIntervention={discussionIntervention}
              details={
                <RunDetailsPanel
                  task={task}
                  attempt={attempt}
                  standalone={standalone}
                  events={workflowEvents}
                  health={health}
                />
              }
            />
            {chatAvailable && <ChatPanel repo={repo} taskId={task.id} />}
          </div>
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
