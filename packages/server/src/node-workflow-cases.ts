import type { Config, TaskState, TrackerTask } from '@amagi/core'
import { TaskWorkflow } from '@amagi/core/workflow'
import { WORKFLOW_ROLE_NODES, type WorkflowCustomStep } from '@amagi/core/workflow-schema'

export const secret = 'fixture-operator-session'
export const nodeId = 'fixture-node'
export const workerId = 'fixture-worker'
export const reviewerId = 'fixture-reviewer'
export const repo = 'project'
export const task: TrackerTask = {
  id: 'bd-1',
  title: 'Update the fixture',
  description: 'Update the enclosed fixture.',
  status: 'open',
  priority: null,
  type: 'task',
  url: null,
}
export const graph = TaskWorkflow.parse({
  plan: 'Plan an update',
  planReview: 'Review the plan',
  implement: 'Make the change',
  review: 'Review the edit',
  maxReviewRounds: 1,
  pullRequest: 'Summarize the update',
  profileGroup: 'fixture',
  roles: Object.fromEntries(
    WORKFLOW_ROLE_NODES.map((node) => [node, node === 'review' ? 'Reviewer' : 'Implementer']),
  ),
})
export const profiles = [workerId, reviewerId].map((profile_name) => ({
  profile_name,
  harness: 'codex' as const,
  model: 'fixture-model',
  effort: 'medium' as const,
}))
export const workflow = {
  ...graph,
  graph: { ...graph.graph, routes: { clean: 'pullRequest' as const } },
}
export const step = (
  kind: WorkflowCustomStep['kind'],
  title: string,
  next?: string,
  more: Partial<WorkflowCustomStep> = {},
): WorkflowCustomStep => ({
  id: crypto.randomUUID(),
  kind,
  title,
  prompt: `${title} for the fixture`,
  position: { x: 0, y: 0 },
  ...(next === undefined ? {} : { next }),
  ...more,
})
// A human step, then an agent step pinned to the reviewer's profile, before the built-in plan.
export const survey = step('agent', 'Survey', 'plan', { role: 'Implementer', profile: reviewerId })
export const confirm = step('human', 'Confirm scope', survey.id)
export const stepsWorkflow = TaskWorkflow.parse({
  ...workflow,
  graph: {
    ...workflow.graph,
    routes: { ...workflow.graph.routes, start: confirm.id },
    steps: [confirm, survey],
  },
})
// An operator discussion before the built-in plan.
export const discuss = step('agent', 'Discuss scope', 'plan', {
  role: 'Implementer',
  discussion: 'read-only',
})
export const discussionWorkflow = TaskWorkflow.parse({
  ...workflow,
  graph: {
    ...workflow.graph,
    routes: { ...workflow.graph.routes, start: discuss.id },
    steps: [discuss],
  },
})
export const closeIssue = step('closeIssue', 'Close issue')
export const openMergeRequest = step('openMergeRequest', 'Open merge request', closeIssue.id)
export const check = step('terminal', 'Check branch', openMergeRequest.id, {
  command: 'fixture-check',
})
export const issueWorkflow = TaskWorkflow.parse({
  ...graph,
  inputs: ['BRANCH'],
  graph: {
    ...graph.graph,
    routes: { start: check.id },
    steps: [check, openMergeRequest, closeIssue],
  },
})
export const cases = [
  ['apply', 'pr_open', 'gitlab'],
  ['apply', 'pr_open', 'github'],
  ['apply', 'pr_open', 'forgejo'],
  ['question', 'pr_open', 'gitlab'],
  ['checks', 'needs_human', 'gitlab'],
  ['reject', 'needs_human', 'gitlab'],
  ['empty', 'no_pr', 'gitlab'],
  ['unsafe', 'needs_human', 'gitlab'],
  ['stop', 'cancelled', 'gitlab'],
  ['disconnect', 'pr_open', 'gitlab'],
  ['steps', 'pr_open', 'gitlab'],
  ['discussion', 'pr_open', 'gitlab'],
  ['issue', 'done', 'gitlab'],
] as const satisfies readonly (readonly [string, TaskState, Config['forge']['kind']])[]
