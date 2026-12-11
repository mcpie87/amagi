import { loadConfig, repoRoot } from '@amagi/core'
import { TaskWorkflow } from '@amagi/core/workflow'
import { fetchOperatorSecret } from '@amagi/tui/answer'
import { defineCommand } from 'citty'
import { bold, dim } from '../format.ts'
import { currentRepo } from '../repo.ts'

export const runCommand = defineCommand({
  meta: {
    name: 'run',
    description: 'Queue a workflow for a named task on the amagi server; an execution node runs it',
  },
  args: {
    task: { type: 'positional', description: 'Task id to run', required: true },
    workflow: { type: 'string', description: 'Path to a task workflow JSON file', required: true },
  },
  async run({ args }) {
    const taskId = args.task.trim()
    if (taskId === '') throw new Error('A task id is required')
    const workflow = TaskWorkflow.parse(await Bun.file(args.workflow).json())
    const { config } = loadConfig(repoRoot())
    const { key, store } = currentRepo()
    store.close()
    const baseUrl = `http://${config.server.host}:${config.server.port}`
    const secret = await fetchOperatorSecret(baseUrl)
    if (!secret) throw new Error(`could not get the operator secret from amagi at ${baseUrl}`)
    const res = await fetch(`${baseUrl}/api/repos/${encodeURIComponent(key)}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Amagi-Secret': secret },
      body: JSON.stringify({ taskId, workflow }),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? `HTTP ${res.status}`)
    }
    console.log(`${bold(taskId)}  queued for an execution node`)
    console.log(dim('Follow it with amagi status or in the dashboard.'))
  },
})
