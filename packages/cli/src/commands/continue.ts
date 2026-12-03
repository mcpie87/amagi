import { defineCommand } from 'citty'
import { workflowRunArgs, workOneTask } from './run.ts'

export const continueCommand = defineCommand({
  meta: {
    name: 'continue',
    description: 'Resume a named task in its recorded worktree with a newly approved plan',
  },
  args: {
    task: { type: 'positional', description: 'Task id to resume', required: true },
    ...workflowRunArgs,
  },
  async run({ args }) {
    await workOneTask(args)
  },
})
