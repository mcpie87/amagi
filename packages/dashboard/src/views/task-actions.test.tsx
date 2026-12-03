import { expect, test } from 'bun:test'
import type { ProjectedQuestion } from '@amagi/core/view'
import { WORKFLOW_PLAN_QUESTION_PREFIX } from '@amagi/core/workflow'
import { renderToStaticMarkup } from 'react-dom/server'
import { AlertDialogProvider } from '../components/ui/alert-dialog.tsx'
import { AnswerBox, ReclaimButton, ResetButton } from './task-actions.tsx'

test('operator answer controls render without fetching an agent task token', () => {
  const markup = renderToStaticMarkup(
    <AnswerBox
      repo="repo"
      taskId="task"
      question={{
        id: 'question',
        taskId: 'task',
        question: 'Continue?',
        options: ['Continue'],
        askedAt: 0,
        gateRef: null,
        answer: null,
        answeredVia: null,
        resolvedAt: null,
      }}
    />,
  )
  expect(markup).toContain('Continue')
  expect(markup).toContain('Answer')
  expect(markup).toContain('placeholder="answer"')
  expect(markup).not.toContain('unavailable')
})

test('a workflow plan requires an explicit approval or rejection', () => {
  const question: ProjectedQuestion = {
    id: `${WORKFLOW_PLAN_QUESTION_PREFIX}1`,
    taskId: 'task',
    question: 'Plan proposal',
    options: ['Approve', 'Reject'],
    askedAt: 0,
    gateRef: null,
    answer: null,
    answeredVia: null,
    resolvedAt: null,
  }
  const markup = renderToStaticMarkup(<AnswerBox repo="repo" taskId="task" question={question} />)
  expect(markup).toContain('>Approve</button>')
  expect(markup).toContain('>Reject</button>')
  expect(markup).not.toContain('<form')
  expect(
    renderToStaticMarkup(
      <AnswerBox repo="repo" taskId="task" question={{ ...question, resolvedAt: 1 }} />,
    ),
  ).toBe('')
})

test('parked tasks can be reclaimed before a worktree exists', () => {
  const markup = renderToStaticMarkup(
    <AlertDialogProvider>
      <ReclaimButton repo="enilex" taskId="enilex-5bl" state="needs_human" />
    </AlertDialogProvider>,
  )
  expect(markup).toContain('Reclaim')
})

test('completed tasks cannot be reclaimed', () => {
  const markup = renderToStaticMarkup(
    <AlertDialogProvider>
      <ReclaimButton repo="enilex" taskId="enilex-5bl" state="done" />
    </AlertDialogProvider>,
  )
  expect(markup).not.toContain('Reclaim')
})

test('reset prepares a new attempt without starting it', () => {
  const withoutWorktree = renderToStaticMarkup(
    <AlertDialogProvider>
      <ResetButton repo="enilex" taskId="enilex-5bl" state="needs_human" worktree={null} />
    </AlertDialogProvider>,
  )
  const withWorktree = renderToStaticMarkup(
    <AlertDialogProvider>
      <ResetButton repo="enilex" taskId="enilex-5bl" state="needs_human" worktree="/wt" />
    </AlertDialogProvider>,
  )
  expect(withoutWorktree).toContain('prepare a new attempt without starting it')
  expect(withWorktree).toContain('without starting a new run')
})
