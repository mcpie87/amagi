import { issueWorkflowSteps, type TaskWorkflow, workflowRouteTarget } from '@amagi/core/workflow'

export function copyWorkflowSteps(
  workflow: TaskWorkflow,
  continuation: string | undefined,
  newId: () => string,
) {
  const steps = issueWorkflowSteps(workflow.graph)
  if (steps === undefined) return undefined
  const copies = new Map(Array.from(steps, ([id, step]) => [id, { ...step, id: newId() }] as const))
  const entry = copies.get(workflowRouteTarget(workflow.graph, 'start'))
  if (entry === undefined) return undefined
  const cloned = Array.from(copies.values(), (step) => ({
    ...step,
    next: step.next === undefined ? continuation : copies.get(step.next)?.id,
    failed: step.failed === undefined ? undefined : copies.get(step.failed)?.id,
  }))
  return { entry: entry.id, steps: cloned }
}
