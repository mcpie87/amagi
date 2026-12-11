import { describe, expect, test } from 'bun:test'
import {
  canReset,
  canTransition,
  EventBody,
  findingSeverityAtOrAbove,
  isTerminal,
  TASK_STATES,
  type TaskState,
  TERMINAL_STATES,
} from './events.ts'

describe('state machine', () => {
  test('a live conflicted PR cannot be reset', () => {
    expect(canReset('pr_merge_conflict', false)).toBe(false)
    expect(canReset('pr_conflict_fixing', false)).toBe(false)
  })

  test('terminal states are absorbing and self transitions are not transitions', () => {
    for (const s of TERMINAL_STATES) expect(isTerminal(s)).toBe(true)
    expect(isTerminal('queued')).toBe(false)
    expect(isTerminal('pr_flagged')).toBe(false)
    expect(isTerminal('pr_merge_conflict')).toBe(false)
  })

  const allowed: [TaskState, TaskState][] = [
    ['queued', 'worktree_ready'],
    ['claimed', 'worktree_ready'],
    ['worktree_ready', 'implementing'],
    ['implementing', 'checks'],
    ['checks', 'committed'],
    ['committed', 'pr_open'],
    ['pr_open', 'done'],
    ['implementing', 'awaiting_answer'],
    ['awaiting_answer', 'implementing'],
    ['checks', 'reviewing'],
    ['reviewing', 'fixing'],
    ['fixing', 'reviewing'],
    ['reviewing', 'checks'],
    ['fixing', 'checks'],
    ['implementing', 'retrying'],
    ['retrying', 'implementing'],
    ['needs_human', 'abandoned'],
    ['no_pr', 'abandoned'],
    ['needs_human', 'done'],
    ['no_pr', 'done'],
    ['cancelled', 'abandoned'],
    ['pr_open', 'pr_flagged'],
    ['pr_flagged', 'pr_open'],
    ['pr_flagged', 'done'],
    ['pr_flagged', 'abandoned'],
    ['pr_open', 'pr_merge_conflict'],
    ['pr_flagged', 'pr_merge_conflict'],
    ['needs_human', 'pr_merge_conflict'],
    ['pr_merge_conflict', 'pr_open'],
    ['pr_merge_conflict', 'pr_conflict_fixing'],
    ['pr_open', 'pr_conflict_fixing'],
    ['pr_conflict_fixing', 'pr_merge_conflict'],
    ['pr_conflict_fixing', 'pr_open'],
    ['pr_merge_conflict', 'done'],
  ]

  test('allowed transitions', () => {
    for (const [from, to] of allowed) expect(canTransition(from, to)).toBe(true)
  })

  test('any non-terminal state may fall to a terminal state', () => {
    for (const s of TASK_STATES) {
      if (isTerminal(s)) continue
      expect(canTransition(s, 'needs_human')).toBe(true)
      expect(canTransition(s, 'abandoned')).toBe(true)
      expect(canTransition(s, 'cancelled')).toBe(true)
    }
  })

  test('rejected transitions', () => {
    const rejected: [TaskState, TaskState][] = [
      ['cancelled', 'claimed'],
      ['cancelled', 'implementing'],
      ['done', 'implementing'],
      ['needs_human', 'implementing'],
      ['abandoned', 'claimed'],
      ['claimed', 'checks'],
      ['implementing', 'pr_open'],
      ['committed', 'checks'],
      ['implementing', 'implementing'],
    ]
    for (const [from, to] of rejected) expect(canTransition(from, to)).toBe(false)
  })

  test('finding severity uses the declared threshold ordering', () => {
    expect(findingSeverityAtOrAbove('blocker', 'major')).toBe(true)
    expect(findingSeverityAtOrAbove('major', 'major')).toBe(true)
    expect(findingSeverityAtOrAbove('minor', 'major')).toBe(false)
    expect(findingSeverityAtOrAbove('nit', 'blocker')).toBe(false)
  })

  test('review events validate findings, replies and stop reasons', () => {
    const finding = {
      id: 'finding-1',
      severity: 'major',
      scope: 'in-scope',
      path: 'src/thing.ts',
      line: 12,
      title: 'Missing guard',
      evidence: 'The value is dereferenced without validation.',
      failureScenario: 'A null value crashes the request.',
    }
    expect(
      EventBody.parse({
        type: 'review.finished',
        round: 1,
        findings: [finding],
        blockingIds: ['finding-1'],
        snapshot: 'tree-snapshot',
      }),
    ).toMatchObject({ type: 'review.finished', round: 1, findings: [finding] })
    expect(
      EventBody.parse({
        type: 'review.fixed',
        round: 1,
        replies: [{ id: 'finding-1', outcome: 'wont-fix', reason: 'Not reproducible.' }],
      }),
    ).toMatchObject({ type: 'review.fixed' })
    expect(() =>
      EventBody.parse({ type: 'review.stopped', reason: 'unknown', unresolvedIds: [] }),
    ).toThrow()
  })
})
