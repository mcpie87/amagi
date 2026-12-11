import type { RunServiceApi, TrackerTask, Workspaces } from '@amagi/core'
import {
  createWorkflowAutomation,
  type WorkflowIssue,
  type WorkflowRepository,
  workflowTriggerPath,
} from './workflow-automation.ts'
import { workflowLibraryPath } from './workflow-library.ts'

const fromBeads = ({
  id,
  title,
  description,
  workflowInputs,
  labels,
}: TrackerTask): WorkflowIssue => ({
  id,
  title,
  description,
  labels: labels ?? [],
  inputs: workflowInputs ?? {},
})

export function liveWorkflowAutomation(
  workspaces: Workspaces,
  runnerForRepo: (key: string) => RunServiceApi | undefined,
) {
  return createWorkflowAutomation({
    path: workflowTriggerPath(),
    workflowPath: workflowLibraryPath(),
    repositories: () =>
      workspaces.list().flatMap(({ key, workers }): WorkflowRepository[] => {
        if (!workers) return []
        const lookup = workspaces.lookup(key)
        if (lookup.status !== 'ready') return []
        const workspace = lookup.workspace
        if (workspace.tracker.kind !== 'beads') return []
        const { tracker, store, name } = workspace
        const runner = runnerForRepo(key)
        return [
          {
            key,
            name,
            ready: async () =>
              (await tracker.ready(0))
                .filter(({ id }) => store.task(id)?.prNumber == null)
                .map(fromBeads),
            ...(runner && {
              startTask: (id, workflow, workflowName, canStart) =>
                runner.start(id, { workflow, workflowName }, canStart),
            }),
          },
        ]
      }),
  })
}
