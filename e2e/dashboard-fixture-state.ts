import type { EventBody, StoredEvent } from '../packages/core/src/events.ts'
import type { ReadyTask, RunnerStatus } from '../packages/core/src/run-service.ts'
import { compactReplayEvent } from '../packages/core/src/view.ts'
import { type WorkflowAgentStep, WorkflowIntervention } from '../packages/core/src/workflow.ts'
import { WORKFLOW_PLAN_QUESTION_PREFIX } from '../packages/core/src/workflow-schema.ts'

const dist = new URL('../packages/dashboard/dist/', import.meta.url)
export const index = Bun.file(new URL('index.html', dist))
if (!(await index.exists())) throw new Error('Run just build-dashboard before starting the fixture')

export const repo = { key: 'sandbox', name: 'Sandbox', path: '/sandbox', workers: [], watchers: [] }
export const title = 'Discussion workflow'
const discussion = { id: 'discuss', title: 'Discuss the plan', kind: 'agent' } as const
const start = { id: 'start', title: 'Start', kind: 'entry' } as const
export const nodeWorkflowId = 'c3b66b04-872b-4fbe-a3a4-058a026ef20a'
export const nodeTitle = 'Node coding workflow'
export const worker = {
  id: 'codex-1',
  name: 'Codex 1',
  kind: 'codex',
  seat: 'codex-seat',
  repos: [repo.key],
}
export const assignment = { nodeId: 'edge', workerId: worker.id }
export const planId = `${WORKFLOW_PLAN_QUESTION_PREFIX}fixture`
export const ready: ReadyTask[] = []
export const nodeRuns = new Map<string, number>()
export const enrolled = new Map<
  string,
  {
    id: string
    token: string | null
    lastHeartbeat: number | null
    revoked: boolean
    allowedRepos: string[]
    allowedWorkers: string[]
  }
>()

export function nodeRun(taskId: string) {
  ready.splice(
    ready.findIndex(({ id }) => id === taskId),
    1,
  )
  append(taskId, {
    type: 'task.claimed',
    title: 'Update the node fixture',
    tracker: 'fixture',
    executionNode: { ...assignment, workspaceId: 'private-workspace', seat: worker.seat },
  })
  const plan = { id: 'plan', title: 'Plan', kind: 'agent' } as const
  const { seq: runSeq } = append(taskId, {
    type: 'workflow.started',
    name: nodeTitle,
    steps: [plan],
  })
  nodeRuns.set(taskId, runSeq)
  append(taskId, {
    type: 'workflow.step.started',
    runSeq,
    nodeId: plan.id,
    title: plan.title,
    kind: plan.kind,
  })
  append(taskId, { type: 'task.state', from: 'claimed', to: 'implementing' })
  append(taskId, { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })
  append(taskId, {
    type: 'question.asked',
    questionId: planId,
    question: 'Approve the node plan?',
    options: ['Approve', 'Reject'],
    gateRef: null,
  })
}

type DiscussionStep = Extract<WorkflowAgentStep, { stepSeq: number }>
type Run = {
  runSeq: number
  startedAt: number
  step: DiscussionStep | null
  rejectOpening: boolean
}
export const runs = new Map<string, Run>()
export const events: StoredEvent[] = []
const listeners = new Set<(event: StoredEvent) => void>()

export function append(taskId: string, body: EventBody) {
  const event: StoredEvent = { ...body, taskId, seq: events.length + 1, ts: Date.now() }
  events.push(event)
  for (const listener of listeners) listener(event)
  return event
}

export function seedRun(taskId: string) {
  if (runs.has(taskId)) return
  const { ts: startedAt } = append(taskId, { type: 'task.created', title })
  const { seq: runSeq } = append(taskId, {
    type: 'workflow.started',
    name: title,
    steps: [start, discussion],
  })
  const { seq: startSeq } = append(taskId, {
    type: 'workflow.step.started',
    runSeq,
    nodeId: start.id,
    title: start.title,
    kind: start.kind,
  })
  append(taskId, { type: 'workflow.step.finished', stepSeq: startSeq, outcome: 'Started' })
  append(taskId, { type: 'task.state', from: 'claimed', to: 'implementing' })
  const { seq: stepSeq } = append(taskId, {
    type: 'workflow.step.started',
    runSeq,
    nodeId: discussion.id,
    title: discussion.title,
    kind: discussion.kind,
  })
  append(taskId, { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })
  runs.set(taskId, {
    runSeq,
    startedAt,
    step: { id: crypto.randomUUID(), phase: discussion.title, stepSeq, state: 'waitingForOpening' },
    rejectOpening: true,
  })
}

export async function intervene(taskId: string, request: Request) {
  const parsed = WorkflowIntervention.safeParse(await request.json().catch(() => null))
  if (!parsed.success || !('message' in parsed.data)) {
    return Response.json({ error: 'Invalid discussion intervention.' }, { status: 400 })
  }
  const { action, message, stepId } = parsed.data
  const run = runs.get(taskId)
  if (!run) return Response.json({ error: 'Task not found.' }, { status: 404 })
  const step = run.step
  const opening = step?.state === 'waitingForOpening'
  if (step === null || step.id !== stepId || (opening && action !== 'reply')) {
    return Response.json({ error: 'Discussion turn is no longer active.' }, { status: 409 })
  }
  if (opening && run.rejectOpening) {
    run.rejectOpening = false
    return Response.json({ error: 'Could not send the opening message.' }, { status: 503 })
  }

  const { stepSeq } = step
  const finish = action === 'finishDiscussion'
  append(taskId, { type: 'task.state', from: 'awaiting_answer', to: 'implementing' })
  append(taskId, {
    type: 'workflow.discussion.message',
    stepSeq,
    author: finish ? 'summary' : 'operator',
    text: message,
  })
  if (finish) {
    append(taskId, { type: 'workflow.step.finished', stepSeq, outcome: 'Completed' })
    append(taskId, { type: 'task.state', from: 'implementing', to: 'done' })
    append(taskId, { type: 'workflow.finished', runSeq: run.runSeq, status: 'completed' })
    run.step = null
  } else {
    if (opening) append(taskId, { type: 'checks.output', text: 'Discussion turn recorded.\n' })
    append(taskId, {
      type: 'workflow.discussion.message',
      stepSeq,
      author: 'agent',
      text: opening
        ? '## Proposed plan\n\n- Review the settings page.'
        : '## Refined plan\n\n- Keep the existing defaults.',
    })
    append(taskId, { type: 'task.state', from: 'implementing', to: 'awaiting_answer' })
    run.step = { ...step, id: crypto.randomUUID(), state: 'waitingForReply' }
  }
  return Response.json({ taskId }, { status: 202 })
}

export function runnerStatus(): RunnerStatus {
  const tasks: RunnerStatus['tasks'] = {}
  const startedAt: RunnerStatus['startedAt'] = {}
  for (const [taskId, run] of runs) {
    const { step } = run
    if (step === null) continue
    tasks[taskId] = { title, harness: 'codex', model: 'fixture', effort: null, activeStep: step }
    startedAt[taskId] = run.startedAt
  }
  return {
    name: repo.name,
    available: true,
    capacity: 1,
    running: Object.keys(tasks),
    tasks,
    startedAt,
    resources: {},
    queued: [],
    totalSeats: 1,
    busySeats: 0,
    fleet: [],
    autoQueue: false,
  }
}

export function replay(taskId: string | null, sinceSeq: number, compact: boolean) {
  const backlog: StoredEvent[] = []
  for (const event of events) {
    if (event.seq <= sinceSeq || (taskId !== null && event.taskId !== taskId)) continue
    const stored = compact ? compactReplayEvent(event) : event
    if (stored !== null) backlog.push(stored)
  }
  return backlog
}

export function stream(request: Request) {
  const query = new URL(request.url).searchParams
  const taskId = query.get('taskId')
  const resumed = request.headers.get('Last-Event-ID')
  const sinceSeq = Number(resumed ?? query.get('sinceSeq'))
  const compact = resumed === null && query.get('compact') === '1'
  const encoder = new TextEncoder()
  let listener: ((event: StoredEvent) => void) | undefined
  const unsubscribe = () => {
    if (listener !== undefined) listeners.delete(listener)
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      listener = (event) => {
        if (taskId === null || event.taskId === taskId) {
          controller.enqueue(encoder.encode(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`))
        }
      }
      for (const event of replay(taskId, sinceSeq, compact)) listener(event)
      if (compact) controller.enqueue(encoder.encode(`event: replayed\ndata: ${events.length}\n\n`))
      listeners.add(listener)
      request.signal.addEventListener('abort', unsubscribe, { once: true })
    },
    cancel() {
      unsubscribe()
      request.signal.removeEventListener('abort', unsubscribe)
    },
  })
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}
