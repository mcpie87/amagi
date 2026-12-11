import { expect, test } from 'bun:test'
import type { ProjectedQuestion } from '@amagi/core/view'
import { WORKFLOW_PLAN_QUESTION_PREFIX } from '@amagi/core/workflow-schema'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AlertDialogProvider } from '../components/ui/alert-dialog.tsx'
import { AnswerBox, ReclaimButton, ResetButton } from './task-actions.tsx'

const render = (ui: ReactNode) =>
  renderToStaticMarkup(<AlertDialogProvider>{ui}</AlertDialogProvider>)

const question = (patch: Partial<ProjectedQuestion> = {}): ProjectedQuestion => ({
  id: 'question',
  taskId: 'task',
  question: 'Continue?',
  options: ['Continue'],
  askedAt: 0,
  gateRef: null,
  answer: null,
  answeredVia: null,
  resolvedAt: null,
  ...patch,
})

test('operator answer controls render without fetching an agent task token', () => {
  const markup = render(<AnswerBox repo="repo" taskId="task" question={question()} />)
  expect(markup).toContain('Continue')
  expect(markup).toContain('Answer')
  expect(markup).toContain('placeholder="answer"')
  expect(markup).not.toContain('unavailable')
})

test('a workflow plan requires an explicit approval or rejection', () => {
  const plan = question({
    id: `${WORKFLOW_PLAN_QUESTION_PREFIX}1`,
    question: 'Plan proposal',
    options: ['Approve', 'Reject'],
  })
  const markup = render(<AnswerBox repo="repo" taskId="task" question={plan} />)
  expect(markup).toContain('>Approve</button>')
  expect(markup).toContain('>Reject</button>')
  expect(markup).not.toContain('<form')
  expect(
    render(<AnswerBox repo="repo" taskId="task" question={{ ...plan, resolvedAt: 1 }} />),
  ).toBe('')
})

test('parked tasks can be reclaimed before a worktree exists', () => {
  expect(render(<ReclaimButton repo="enilex" taskId="enilex-5bl" state="needs_human" />)).toContain(
    'Reclaim',
  )
})

test('completed tasks cannot be reclaimed', () => {
  expect(render(<ReclaimButton repo="enilex" taskId="enilex-5bl" state="done" />)).not.toContain(
    'Reclaim',
  )
})

test('reset prepares a new attempt without starting it', () => {
  const button = (worktree: string | null) => (
    <ResetButton repo="enilex" taskId="enilex-5bl" state="needs_human" worktree={worktree} />
  )
  expect(render(button(null))).toContain('prepare a new attempt without starting it')
  expect(render(button('/wt'))).toContain('without starting a new run')
})
