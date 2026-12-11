import { expect, test } from 'bun:test'
import type { EventBody, StoredEvent } from '@amagi/core/events'
import { deriveRunDetails, stepPill } from './task-detail-panels.tsx'

function event(seq: number, ts: number, body: EventBody): StoredEvent {
  return { seq, taskId: 'task', ts, ...body }
}

test('attributes agent.started and usage to the step they ran in, omitting absent usage', () => {
  const run = deriveRunDetails([
    event(1, 1000, {
      type: 'workflow.started',
      name: 'Coding',
      steps: [
        { id: 'plan', title: 'Plan', kind: 'agent' },
        { id: 'implement', title: 'Implement', kind: 'agent' },
        { id: 'review', title: 'Review', kind: 'agent' },
      ],
    }),
    event(2, 2000, {
      type: 'workflow.step.started',
      runSeq: 1,
      nodeId: 'plan',
      title: 'Plan',
      kind: 'agent',
    }),
    event(3, 2100, {
      type: 'agent.started',
      role: 'implement',
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      cwd: '/tmp',
      resumed: false,
    }),
    event(4, 2200, {
      type: 'agent.stream',
      role: 'implement',
      event: { kind: 'usage', inputTokens: 100, outputTokens: 20, costUsd: 0.1 },
    }),
    event(5, 2300, {
      type: 'agent.stream',
      role: 'implement',
      event: { kind: 'context', tokens: 500 },
    }),
    event(6, 5200, { type: 'workflow.step.finished', stepSeq: 2, outcome: 'Completed' }),
    event(7, 6000, {
      type: 'workflow.step.started',
      runSeq: 1,
      nodeId: 'implement',
      title: 'Implement',
      kind: 'agent',
    }),
    event(8, 6100, {
      type: 'agent.started',
      role: 'implement',
      harness: 'codex',
      model: null,
      effort: null,
      cwd: '/tmp',
      resumed: false,
    }),
    event(9, 7000, { type: 'workflow.step.finished', stepSeq: 7, outcome: 'Completed' }),
    event(10, 8000, { type: 'workflow.finished', runSeq: 1, status: 'completed' }),
  ])

  expect(run?.startedAt).toBe(1000)
  expect(run?.endedAt).toBe(8000)
  expect(run?.steps).toHaveLength(3)
  expect(run?.steps[0]?.agent).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })
  expect(run?.steps[0]?.usage).toEqual({ inputTokens: 100, outputTokens: 20, costUsd: 0.1 })
  expect(run?.steps[0]?.contextTokens).toBe(500)
  expect(run?.steps[0]?.endedAt).toBe(5200)
  expect(run?.steps[1]?.agent).toEqual({ harness: 'codex', model: null, effort: null })
  expect(run?.steps[1]?.usage).toBeNull()
  expect(run?.steps[1]?.contextTokens).toBeNull()
  expect(run?.steps[2]?.pending).toBe(true)
  expect(run?.steps[2]?.agent).toBeNull()
  expect(run?.steps[2]?.usage).toBeNull()
})

test('omits the entry step and attributes later agent events to the next step', () => {
  const run = deriveRunDetails([
    event(1, 1000, {
      type: 'workflow.started',
      name: 'Coding',
      steps: [
        { id: 'start', title: 'Start', kind: 'entry' },
        { id: 'plan', title: 'Plan', kind: 'agent' },
        { id: 'checks', title: 'Checks', kind: 'terminal' },
      ],
    }),
    event(2, 1100, {
      type: 'workflow.step.started',
      runSeq: 1,
      nodeId: 'start',
      title: 'Start',
      kind: 'entry',
    }),
    event(3, 1900, { type: 'workflow.step.finished', stepSeq: 2, outcome: 'Ready' }),
    event(4, 2000, {
      type: 'workflow.step.started',
      runSeq: 1,
      nodeId: 'plan',
      title: 'Plan',
      kind: 'agent',
    }),
    event(5, 2100, {
      type: 'agent.started',
      role: 'implement',
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      cwd: '/tmp',
      resumed: false,
    }),
    event(6, 2200, {
      type: 'agent.stream',
      role: 'implement',
      event: { kind: 'usage', inputTokens: 50, outputTokens: 10 },
    }),
    event(7, 5200, { type: 'workflow.step.finished', stepSeq: 4, outcome: 'Completed' }),
    event(8, 6000, { type: 'workflow.finished', runSeq: 1, status: 'completed' }),
  ])

  expect(run?.steps.map((step) => step.title)).toEqual(['Plan', 'Checks'])
  expect(run?.steps[0]?.startedAt).toBe(2000)
  expect(run?.steps[0]?.endedAt).toBe(5200)
  expect(run?.steps[0]?.agent).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })
  expect(run?.steps[0]?.usage).toEqual({ inputTokens: 50, outputTokens: 10, costUsd: null })
  expect(run?.steps[1]?.pending).toBe(true)
})

test('a failed terminal step gets a failed pill and keeps its kind', () => {
  const run = deriveRunDetails([
    event(1, 1000, { type: 'workflow.started', name: 'Coding' }),
    event(2, 2000, {
      type: 'workflow.step.started',
      runSeq: 1,
      nodeId: 'checks',
      title: 'Checks',
      kind: 'terminal',
    }),
    event(3, 3000, { type: 'workflow.step.finished', stepSeq: 2, outcome: 'Failed' }),
    event(4, 4000, { type: 'workflow.finished', runSeq: 1, status: 'failed' }),
  ])

  const step = run?.steps[0]
  expect(step?.kind).toBe('terminal')
  expect(step && stepPill(step, false)).toEqual({
    label: 'failed',
    tone: 'bg-red-soft text-red-ink ring-red-edge',
  })
})
