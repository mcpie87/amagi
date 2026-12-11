const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Workflows saved before demo recording was removed may still carry its prompt,
 * node, routes and standalone recording step. Drop them so old files load as
 * ordinary workflows: a clean review that pointed at the demo node goes where
 * the demo outcome pointed, or to PR preparation.
 */
export function stripRemovedDemo(input: unknown): unknown {
  if (!isRecord(input)) return input
  const workflow = { ...input }
  delete workflow.demo
  if (isRecord(workflow.roles)) {
    const roles = { ...workflow.roles }
    delete roles.demo
    workflow.roles = roles
  }
  if (!isRecord(workflow.graph)) return workflow
  const graph = { ...workflow.graph }
  for (const key of ['positions', 'titles', 'widths'] as const) {
    const section = graph[key]
    if (!isRecord(section)) continue
    const copy = { ...section }
    delete copy.demo
    graph[key] = copy
  }
  const removedSteps = new Set<string>()
  if (Array.isArray(graph.steps)) {
    const steps: unknown[] = []
    for (const step of graph.steps) {
      if (isRecord(step) && step.kind === 'recordDemo') {
        if (typeof step.id === 'string') removedSteps.add(step.id)
        continue
      }
      if (isRecord(step)) {
        const copy = { ...step }
        for (const key of ['next', 'failed'] as const)
          if (copy[key] === 'demo') copy[key] = 'pullRequest'
        steps.push(copy)
      } else steps.push(step)
    }
    graph.steps = steps
  }
  if (isRecord(graph.routes)) {
    const routes = { ...graph.routes }
    const demoDone = routes.demoDone
    delete routes.demoDone
    for (const [route, target] of Object.entries(routes)) {
      if (target === 'demo') routes[route] = typeof demoDone === 'string' ? demoDone : 'pullRequest'
      else if (typeof target === 'string' && removedSteps.has(target)) delete routes[route]
    }
    graph.routes = routes
  }
  workflow.graph = graph
  return workflow
}
