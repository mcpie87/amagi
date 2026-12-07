import {
  BeadsTracker,
  dropLiveRun,
  fmtDuration,
  HarnessKind,
  isTerminal,
  loadConfig,
  makeHarness,
  makeTracker,
  PROPOSED_LABEL,
  Runner,
  recordLiveRun,
  repoName,
  repoRoot,
  resolveHarnessKind,
  type Tracker,
  updateLiveRun,
} from '@amagi/core'
import {
  expandWorkflowGraph,
  TaskWorkflow,
  usesIssueWorkflowFeatures,
  WORKFLOW_PLAN_QUESTION_PREFIX,
  workflowDemoStep,
} from '@amagi/core/workflow'
import { defineCommand } from 'citty'
import { bold, dim, green, printBlock, red, yellow } from '../format.ts'
import { interactive, picker } from '../picker.ts'
import { currentRepo } from '../repo.ts'

export const workflowRunArgs = {
  harness: {
    type: 'string',
    description: 'Harness kind to use (claude/codex/opencode/omp)',
    required: true,
  },
  model: { type: 'string', description: 'Model to pass to the harness', required: true },
  effort: { type: 'string', description: 'Reasoning effort to pass to the harness' },
  workflow: { type: 'string', description: 'Path to a task workflow JSON file', required: true },
} as const

/** Run one named task and print the live event feed. */
export async function workOneTask(flags: {
  task: string
  harness: string
  model: string
  effort?: string
  workflow: string
}): Promise<void> {
  const taskId = flags.task.trim()
  const harness = HarnessKind.parse(flags.harness)
  const model = flags.model.trim()
  const effort = flags.effort?.trim()
  if (taskId === '') throw new Error('A task id is required')
  if (model === '') throw new Error('--model must not be empty')
  if (!interactive() || process.stdout.isTTY !== true) {
    throw new Error('Plan approval requires an interactive terminal')
  }
  const workflow = TaskWorkflow.parse(await Bun.file(flags.workflow).json())
  if (usesIssueWorkflowFeatures(workflow)) {
    throw new Error('Start workflows with inputs or issue actions from Tasks')
  }
  if (workflowDemoStep(workflow.graph)) {
    throw new Error('Start demo workflows from Workflows')
  }
  if (
    expandWorkflowGraph(workflow.graph).steps?.some(({ discussion }) => discussion !== undefined)
  ) {
    throw new Error('Start workflows with Discussion steps from the dashboard')
  }
  if (workflow.graph.customOnly) {
    throw new Error('Choose a workflow with a task runner pipeline')
  }
  const root = repoRoot()
  const { config } = loadConfig(root)
  const base = resolveHarnessKind(config, harness)
  const implement = { ...base, model, effort: effort ?? base.effort }
  const bin = [implement.bin ?? implement.kind].flat()[0] ?? implement.kind
  if (Bun.which(bin) === null) throw new Error(`${bin} is not on PATH`)
  const { key, name, store } = currentRepo()
  const effortLabel = implement.effort ? `, effort ${implement.effort}` : ''
  console.log(dim(`harness: ${harness} (model ${model}${effortLabel})`))

  const tracker = makeTracker(config, root)
  const runner = new Runner({
    store,
    tracker,
    harness: makeHarness(implement),
    config: { ...config, harness: { ...config.harness, implement } },
    repoRoot: root,
    repoName: repoName(root),
    workflow,
    approvePlan: async (proposal, signal) => {
      printBlock(proposal)
      const answer = await picker.input(
        'Type Approve to proceed. Any other answer rejects the plan.',
        signal,
      )
      return answer === 'Approve'
    },
  })

  // Record the claim so the dashboard shows this foreground run.
  let liveTaskId: string | null = null
  const recordLive = (claimedTaskId: string, title: string) => {
    liveTaskId = claimedTaskId
    recordLiveRun({
      pid: process.pid,
      repoKey: key,
      repoName: name,
      taskId: claimedTaskId,
      title,
      harness: implement.kind,
      model,
      effort: implement.effort ?? null,
      workerId: null,
      workerName: null,
      seat: implement.seat ?? implement.kind,
      waitingOnSeat: false,
      startedAt: Date.now(),
    })
  }

  const unsubscribe = store.subscribe((event) => {
    switch (event.type) {
      case 'task.claimed': {
        if (event.taskId !== null) recordLive(event.taskId, event.title)
        console.log(`\n${bold(event.taskId ?? '')}  ${event.title}`)
        const details = [
          event.priority === null || event.priority === undefined ? null : `P${event.priority}`,
          event.taskType,
          event.difficulty,
        ].filter(Boolean)
        if (details.length > 0) console.log(dim(`  ${details.join('  ')}`))
        if (event.url) console.log(dim(`  ${event.url}`))
        if (event.description?.trim()) printBlock(event.description)
        break
      }
      case 'claim.rejected':
        console.log(
          yellow(
            `  skipped ${event.title}${event.difficulty ? ` (${event.difficulty})` : ''}: ${event.reason}`,
          ),
        )
        break
      case 'task.state':
        console.log(dim(`  -> ${event.to}${event.reason ? `: ${event.reason}` : ''}`))
        break
      case 'worktree.created':
        console.log(dim(`  worktree: ${event.path} (${event.branch ?? 'detached'})`))
        break
      case 'setup.started':
        console.log(dim(`  setup: ${event.command}`))
        break
      case 'setup.finished':
        if (event.exitCode === 0) {
          console.log(dim(`  setup done in ${fmtDuration(event.durationMs)}`))
        } else {
          console.log(
            red(`  setup failed (exit ${event.exitCode}) after ${fmtDuration(event.durationMs)}`),
          )
          if (event.output.trim()) printBlock(event.output)
        }
        break
      case 'agent.started':
        if (liveTaskId !== null) updateLiveRun(key, liveTaskId, { waitingOnSeat: false })
        console.log(dim(`  agent: ${event.harness}${event.model ? ` (${event.model})` : ''}`))
        break
      case 'agent.stream':
        if (event.event.kind === 'status' && liveTaskId !== null) {
          updateLiveRun(key, liveTaskId, {
            waitingOnSeat: event.event.message.startsWith('waiting for seat '),
          })
        }
        if (event.event.kind === 'tool_use') console.log(dim(`  ${event.event.name}`))
        if (event.event.kind === 'text' && event.event.text.trim()) {
          printBlock(event.event.text)
        }
        if (event.event.kind === 'error') console.log(red(`  ${event.event.message}`))
        break
      case 'checks.output':
        printBlock(event.text.trimEnd())
        break
      case 'checks.finished':
        for (const check of event.results) {
          console.log(`${check.exitCode === 0 ? green('  pass') : red('  fail')}  ${check.command}`)
          if (check.exitCode !== 0 && check.output.trim()) printBlock(check.output)
        }
        if (event.results.length === 0) console.log(dim('  worktree safety: passed'))
        break
      case 'question.asked': {
        console.log(`\n${bold(red('  AWAITING YOUR ANSWER'))}`)
        if (event.questionId.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX)) break
        printBlock(yellow(event.question))
        if (event.options.length > 0) printBlock(dim(`options: ${event.options.join(' | ')}`))
        break
      }
      case 'pr.created':
        console.log(green(`  pull request: ${event.url}`))
        break
      case 'error':
        console.log(red(`  ${event.message}`))
        break
    }
  })

  try {
    if (store.task(taskId)?.prNumber != null) {
      throw new Error(`task ${taskId} already has a pull request`)
    }
    if (!(await tracker.ready(0)).some((task) => task.id === taskId)) {
      console.log(dim(`task ${taskId} is not ready to run`))
      process.exitCode = 1
      return
    }
    const result = await runner.runOnce(taskId)
    if (result === null) {
      console.log(dim(await unclaimableReason(tracker, taskId)))
      process.exitCode = 1
      return
    }

    const { task, state } = result
    const needsHuman = state === 'needs_human' || state === 'no_pr'
    const paint = needsHuman ? red : isTerminal(state) ? green : yellow
    console.log(`\n${bold(task.id)}  ${paint(state)}  ${task.title}`)
    if (needsHuman) process.exitCode = 1
  } finally {
    unsubscribe()
    if (liveTaskId !== null) dropLiveRun(key, liveTaskId)
    store.close()
  }
}

export const runCommand = defineCommand({
  meta: { name: 'run', description: 'Start a workflow for a named task in its own worktree' },
  args: {
    task: { type: 'positional', description: 'Task id to run', required: true },
    ...workflowRunArgs,
  },
  async run({ args }) {
    await workOneTask(args)
  },
})

/** Why claiming a named task gave nothing back. Forge trackers do not expose labels here. */
async function unclaimableReason(tracker: Tracker, taskId: string): Promise<string> {
  if (tracker instanceof BeadsTracker) {
    const issue = await tracker.getIssue(taskId).catch(() => null)
    if (issue === null) return `unknown task ${taskId}`
    if (issue.labels.includes(PROPOSED_LABEL))
      return `task ${taskId} is a proposal, accept it first`
    return `task ${taskId} is held by someone else`
  }
  if ((await tracker.get(taskId).catch(() => null)) === null) return `unknown task ${taskId}`
  return `task ${taskId} is held by someone else or still a proposal`
}
