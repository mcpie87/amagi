import { agentLogKey, agentLogStore } from '@amagi/core/agent-log'
import { fmtDuration } from '@amagi/core/format'
import type { ProjectedTask } from '@amagi/core/view'

const REPORT_LOG_LINES = 100

/** Markdown summary of a task, ready to feed an LLM for bug-report generation. */
export function taskReport(task: ProjectedTask, elapsedMs: number, repo: string): string {
  const buffer = agentLogStore.get(agentLogKey(repo, task.id, task.attempt))
  const start = Math.max(0, buffer.length - REPORT_LOG_LINES)
  const log: string[] = []
  for (let i = start; i < buffer.length; i++) {
    const line = buffer.at(i)
    if (line !== undefined) log.push(line.text)
  }
  const checks =
    task.checks === null
      ? 'none'
      : task.checks.length === 0
        ? 'protected tooling unchanged'
        : task.checksOk
          ? `passed (${task.checks.length} checks)`
          : `failed (${task.checks.length} checks)`
  const pr = task.prUrl ?? 'none'
  const branch = task.branch ?? 'none'
  const needsHuman = task.state === 'needs_human' ? ' (needs human attention)' : ''
  return [
    `# ${task.title}`,
    '',
    `- **ID**: ${task.id}`,
    `- **State**: ${task.state}${needsHuman}`,
    `- **Tracker**: ${task.tracker}`,
    `- **Branch**: ${branch}`,
    `- **PR**: ${pr}`,
    `- **Checks**: ${checks}`,
    `- **Elapsed**: ${fmtDuration(elapsedMs)}`,
    '',
    '## Summary',
    '',
    task.statusReason ?? 'none',
    '',
    `## Log (last ${log.length} lines)`,
    '',
    '```',
    ...log,
    '```',
    '',
  ].join('\n')
}
