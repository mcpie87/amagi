import { expect, test } from 'bun:test'
import type { EventBody, StoredEvent } from '@amagi/core/events'
import { renderToStaticMarkup } from 'react-dom/server'
import { TaskWorkflowRun } from './task-workflow-run.tsx'

function event(seq: number, body: EventBody): StoredEvent {
  return { seq, taskId: 'task', ts: 0, ...body }
}

function render(events: readonly StoredEvent[]) {
  return renderToStaticMarkup(<TaskWorkflowRun repo="repo" taskId="task" events={events} />)
}

const loop = {
  type: 'workflow.step.started',
  runSeq: 1,
  title: 'Checks',
  nodeId: 'checks',
} as const
const history = [
  event(1, { type: 'workflow.started', name: 'Release' }),
  event(2, loop),
  event(3, { type: 'workflow.step.finished', stepSeq: 2, outcome: 'Failed' }),
  event(4, loop),
  event(5, { type: 'task.reclaimed' }),
  event(6, { type: 'workflow.step.finished', stepSeq: 4, outcome: 'Completed' }),
  event(7, { type: 'workflow.finished', runSeq: 1, status: 'completed' }),
]

test('loop visits keep their own outcomes and reclaim closes a stale visit', () => {
  const markup = render(history)
  expect(markup).toContain('1. Checks</span>')
  expect(markup).toContain('2. Checks</span>')
  expect(markup).toContain('>Failed</span>')
  expect(markup).toContain('>interrupted</span>')
  expect(markup).not.toContain('>Completed</span>')
  expect(markup).toMatch(/aria-pressed="true"[^>]*><span>2\. Checks/)
})

test('follows a new workflow run and keeps older runs in the selector', () => {
  const markup = render([
    ...history,
    event(8, { type: 'workflow.started', name: 'Retry release' }),
    event(9, { ...loop, runSeq: 8, title: 'Retry checks' }),
    event(10, { type: 'task.reset' }),
  ])
  expect(markup).toContain('>1. Release</option>')
  expect(markup).toContain('>2. Retry release</option>')
  expect(markup).toContain('Step log: Retry checks')
  expect(markup).toContain('>interrupted</span>')
  expect(markup).not.toContain('2. Checks</span>')
})

test('shows step types for completed and unvisited steps without guessing older types', () => {
  const markup = render([
    event(1, {
      type: 'workflow.started',
      name: 'Release',
      steps: [
        { id: 'terminal', title: 'Run checks', kind: 'terminal' },
        { id: 'old', title: 'Old branch' },
      ],
    }),
    event(2, { ...loop, nodeId: 'start', title: 'Begin' }),
    event(3, { ...loop, nodeId: 'human', title: 'Approve', kind: 'human' }),
    event(4, { ...loop, nodeId: 'legacy-agent', title: 'Inspect' }),
    event(5, {
      type: 'agent.started',
      role: 'verify',
      harness: 'codex',
      model: null,
      effort: null,
      cwd: '/tmp',
      resumed: false,
    }),
  ])
  const rows = markup.match(/<li(?:\s[^>]*)?>.*?<\/li>/g)
  expect(rows?.map((row) => row.match(/>([^<>]+)<\/span>(?:<\/button>)?<\/li>$/)?.[1])).toEqual([
    'Start',
    'Human',
    'Agent',
    'Terminal',
    'Unknown',
  ])
})
