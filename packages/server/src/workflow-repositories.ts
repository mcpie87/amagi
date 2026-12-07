import {
  diffBase,
  errMsg,
  exec,
  execOk,
  isTerminal,
  type RunServiceApi,
  type TrackerTask,
  type Workspace,
  type Workspaces,
} from '@amagi/core'
import type { WorkflowCustomStep } from '@amagi/core/workflow'
import {
  createWorkflowAutomation,
  executeWorkflow,
  runWorkflowCommand,
  type WorkflowIssue,
  type WorkflowRepository,
  workflowTriggerPath,
} from './workflow-automation.ts'
import { type SavedWorkflow, workflowLibraryPath } from './workflow-library.ts'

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

function workflowRepository({
  config,
  root,
  tracker,
  forge,
  store,
  key,
  name,
}: Workspace): WorkflowRepository {
  return {
    key,
    name,
    ready: async () =>
      (await tracker.ready(0)).filter(({ id }) => store.task(id)?.prNumber == null).map(fromBeads),
    async claim(id) {
      const task = await tracker.claim(id)
      return task === null ? null : fromBeads(task)
    },
    release: (id) => tracker.release(id),
    runCommand: (command, options) => runWorkflowCommand(command, { ...options, cwd: root }),
    async openMergeRequest(issue, branch) {
      if (forge === null) throw new Error('This repository has no forge')
      const { baseBranch: base } = config.repo
      const { remote } = config.forge
      if (branch === base || branch.startsWith('-'))
        throw new Error('BRANCH must name a topic branch')
      const ref = `refs/heads/${branch}`
      await execOk(exec, ['git', 'show-ref', '--verify', '--', ref], { cwd: root })
      const baseRef = await diffBase(exec, root, remote, base)
      const diff = await exec(
        ['git', 'diff', '--quiet', '--no-ext-diff', '--no-textconv', `${baseRef}...${ref}`, '--'],
        { cwd: root },
      )
      if (diff.exitCode === 0) throw new Error(`${branch} has no changes against ${base}`)
      if (diff.exitCode !== 1)
        throw new Error(diff.stderr.trim() || `Could not compare ${branch} against ${base}`)
      return forge.createPr({
        cwd: root,
        branch,
        base,
        remote,
        title: issue.title,
        body: `${issue.description}\n\n${tracker.kind === 'beads' ? 'Beads issue' : 'Tracker issue'}: ${issue.id}`,
        labels: [],
        fastForwardOnly: true,
      })
    },
    closeIssue: (issue, url) =>
      tracker.close(issue.id, url ? `Workflow opened ${url}` : 'Workflow completed'),
  }
}

export async function runIssueWorkflow(
  ws: Workspace,
  task: TrackerTask,
  { workflow, name }: SavedWorkflow,
  steps: ReadonlyMap<string, WorkflowCustomStep>,
  inputs: Record<string, string>,
  signal: AbortSignal,
): Promise<void> {
  const { store, tracker } = ws
  const { id } = task
  const claim = store.append(id, {
    type: 'task.claimed',
    tracker: tracker.kind,
    title: task.title,
    description: task.description,
    url: task.url,
    priority: task.priority,
    taskType: task.type,
  })
  const runSeq = store.append(id, { type: 'workflow.started', name }).seq
  let stepSeq: number | undefined = store.append(id, {
    type: 'workflow.step.started',
    runSeq,
    nodeId: 'start',
    title: workflow.graph.titles?.start ?? 'Start',
    kind: 'entry',
  }).seq
  store.append(id, { type: 'workflow.step.finished', stepSeq, outcome: 'Ready' })
  stepSeq = undefined
  const repository = workflowRepository(ws)
  let issueClosed = false
  let openedPr = false
  let failed = false
  let reason: string | undefined
  try {
    const result = await executeWorkflow(
      workflow,
      steps,
      inputs,
      signal,
      repository.runCommand,
      {
        issue: fromBeads(task),
        repository,
        recordMergeRequest: ({ url, number }) => {
          store.append(id, { type: 'pr.created', url, number })
          openedPr = true
        },
        recordIssueClosed: () => {
          issueClosed = true
        },
      },
      {
        start(step) {
          stepSeq = store.append(id, {
            type: 'workflow.step.started',
            runSeq,
            nodeId: step.id,
            title: step.title,
            kind: step.kind,
          }).seq
        },
        output(text) {
          store.append(id, { type: 'checks.output', text })
        },
        finish(ok, message) {
          if (stepSeq !== undefined) {
            store.append(id, {
              type: 'workflow.step.finished',
              stepSeq,
              outcome: ok ? 'Completed' : 'Failed',
              message,
            })
            stepSeq = undefined
          }
          reason = message
        },
      },
    )
    failed = result.exitCode !== 0
  } catch (error) {
    failed = true
    reason = errMsg(error)
    if (stepSeq !== undefined) {
      store.append(id, {
        type: 'workflow.step.finished',
        stepSeq,
        outcome: signal.aborted ? 'Cancelled' : 'Failed',
        message: reason,
      })
    }
  }
  const current = store.task(id)
  const replaced = store.claimReplaced(id, claim.seq)
  if (!replaced && current !== null && !isTerminal(current.state)) {
    const to = issueClosed
      ? 'done'
      : openedPr
        ? 'pr_open'
        : signal.aborted
          ? 'cancelled'
          : failed
            ? 'needs_human'
            : 'no_pr'
    store.append(id, {
      type: 'task.state',
      from: current.state,
      to,
      reason: signal.aborted ? 'Operator stopped the workflow' : reason,
    })
    if (!issueClosed && !openedPr)
      await tracker
        .release(id)
        .catch((error: unknown) => console.warn(`release ${id}: ${errMsg(error)}`))
  }
  const status = replaced
    ? 'interrupted'
    : signal.aborted
      ? 'cancelled'
      : failed
        ? 'failed'
        : 'completed'
  store.append(id, { type: 'workflow.finished', runSeq, status })
}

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
        const runner = runnerForRepo(key)
        return [
          {
            ...workflowRepository(workspace),
            ...(runner === undefined
              ? {}
              : {
                  async startTask(id, workflow, workflowName, canStart) {
                    const { kind: harness, model, effort } = workspace.config.harness.implement
                    if (!model?.trim())
                      return {
                        ok: false,
                        status: 409,
                        error: 'Set an implementation model for this repository',
                      }
                    return runner.start(
                      id,
                      { harness, model, effort, workflow, workflowName },
                      canStart,
                    )
                  },
                }),
          },
        ]
      }),
  })
}
