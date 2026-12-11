import { isForgeAuthError } from './drivers/forge-api.ts'
import {
  amagiLabels,
  type CreatePrOptions,
  makePrDriver,
  type PrDriver,
  type PullRequest,
} from './drivers/pr.ts'
import { PROPOSED_LABEL } from './drivers/tracker/beads.ts'
import type { Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import type { Exec } from './exec.ts'
import { changesSinceBase, formatPrBody, withAgentSections } from './pr-body.ts'
import { prTitle } from './prompt.ts'
import {
  type AgentRunDeps,
  LeaseLostError,
  type TaskBudget,
  throwIfCancelled,
} from './runner-agent.ts'
import type { ReviewPrSummary } from './runner-review.ts'
import type { NodeTaskWorkspace } from './task-workspace.ts'
import { withVerdictLine } from './verdict.ts'
import type { WorkflowCustomRoute, WorkflowCustomStep, WorkflowNode } from './workflow.ts'

export type PullRequestDeps = AgentRunDeps & {
  tracker: Tracker
  forge?: PrDriver | undefined
  exec: Exec
  baseCommit: string
  publish?:
    | ((
        forge: PrDriver,
        opts: CreatePrOptions,
        exec: Exec,
        assertLive: () => void,
      ) => Promise<PullRequest>)
    | undefined
  workflowSummary: (
    taskId: string,
    workspace: NodeTaskWorkspace,
    prompt: string,
    nodeId: 'plan' | 'planReview' | 'pullRequest',
    phase: string,
    budget: TaskBudget,
  ) => Promise<string>
  runCustomWorkflowSteps: (
    taskId: string,
    workspace: NodeTaskWorkspace,
    route: WorkflowCustomRoute,
    context: string,
    budget: TaskBudget,
    reason?: string,
  ) => Promise<string | null>
  startWorkflowStep: (taskId: string, node: WorkflowNode | WorkflowCustomStep) => void
  finishWorkflowStep: (taskId: string, outcome: string, message?: string, output?: string) => void
  markWorkflowCompleted: () => void
  markWorkflowFailed: () => void
}

export async function fileFollowUps(
  deps: Pick<PullRequestDeps, 'store' | 'tracker'>,
  task: TrackerTask,
  review: ReviewPrSummary,
): Promise<void> {
  if (!deps.tracker.capabilities.create) return
  for (const followUp of review.followUps) {
    if (followUp.covers !== undefined) continue
    const finding = review.findings.find((entry) => entry.id === followUp.id)
    if (finding === undefined) continue
    const suggested = finding.suggestedPriority
    const priority =
      typeof suggested === 'number'
        ? suggested
        : typeof suggested === 'string'
          ? (suggested.match(/^(?:P)?([0-4])$/i)?.[1] ?? null)
          : null
    const description = [
      `Finding: ${finding.path}:${finding.line}`,
      '',
      `Evidence: ${finding.evidence}`,
      '',
      `Failure scenario: ${finding.failureScenario}`,
      '',
      'Why this is outside the source task: this is a follow-up finding outside the scope of the implemented task.',
      '',
      `Source task: ${task.id}`,
      'Source PR: added when the pull request is opened.',
    ].join('\n')
    try {
      const created = await deps.tracker.createTask({
        title: finding.title,
        description,
        acceptanceCriteria: null,
        priority: priority === null ? null : Number(priority),
        labels: [PROPOSED_LABEL],
        dependencies: [],
        parent: task.id,
      })
      followUp.proposalId = created.id
      followUp.proposalUrl = created.url
      deps.store.append(task.id, {
        type: 'review.proposal-filed',
        findingId: finding.id,
        issueId: created.id,
        title: created.title,
        url: created.url,
      })
    } catch (error) {
      deps.store.append(task.id, {
        type: 'error',
        message: `filing follow-up finding ${finding.id} failed: ${errMsg(error)}`,
        fatal: false,
      })
    }
  }
}

async function updateProposalPrLinks(
  deps: Pick<PullRequestDeps, 'store' | 'tracker'>,
  taskId: string,
  review: ReviewPrSummary | null | undefined,
  prUrl: string,
): Promise<void> {
  if (review === null || review === undefined || !deps.tracker.capabilities.edit) return
  for (const followUp of review.followUps) {
    if (followUp.proposalId === undefined) continue
    const finding = review.findings.find((entry) => entry.id === followUp.id)
    if (finding === undefined) continue
    try {
      const proposal = await deps.tracker.get(followUp.proposalId)
      if (proposal === null) continue
      const description = proposal.description.replace(
        'Source PR: added when the pull request is opened.',
        `Source PR: ${prUrl}`,
      )
      await deps.tracker.updateTask(followUp.proposalId, { description })
    } catch (error) {
      deps.store.append(taskId, {
        type: 'error',
        message: `adding source PR ${prUrl} to proposal ${followUp.proposalId} failed: ${errMsg(error)}`,
        fatal: false,
      })
    }
  }
}

export async function openPullRequest(
  deps: PullRequestDeps,
  task: TrackerTask,
  cwd: string,
  workspace: NodeTaskWorkspace,
  branch: string,
  budget: TaskBudget,
  model: string | null,
  effort: string | null,
  fallbackSummary?: string | null,
  reviewSummary?: ReviewPrSummary | null,
  publishExec?: Exec,
): Promise<void> {
  const { store, config } = deps
  publishExec ??= deps.exec
  const forge = deps.forge ?? makePrDriver(config.forge.kind, config.forge.remote, publishExec)
  const changes = await changesSinceBase(
    publishExec,
    cwd,
    config.forge.remote,
    deps.baseCommit ?? config.repo.baseBranch,
  )
  if (changes.length === 0) {
    // The worktree was dirty and a commit was made, yet the three-dot diff
    // against the base is empty: the agent re-applied change already on the
    // base. Nothing to push, so no PR. Distinct from the 'produced no
    // changes' reason: that agent did nothing, this one duplicated existing
    // work.
    deps.transition(
      task.id,
      'no_pr',
      withVerdictLine(
        `the agent committed, but the diff against ${config.repo.baseBranch} is empty; ` +
          `the work is probably already on ${config.repo.baseBranch}`,
        'close-task',
      ),
    )
    return
  }
  // The agent may have appended a how-to-use section to the task description
  // while implementing; re-read it so the PR body is not built from the stale
  // claim. Best effort: a failed re-read falls back to the claimed task.
  let current = task
  try {
    current = (await deps.tracker.get(task.id)) ?? task
  } catch {
    current = task
  }
  let summary = fallbackSummary
  const sections = withAgentSections(current.description, fallbackSummary)
  if (sections !== null) {
    summary = sections.summary
    current = { ...current, description: sections.description }
    if (deps.tracker.capabilities.edit) {
      try {
        await deps.tracker.updateTask(task.id, { description: sections.description })
      } catch (err) {
        store.append(task.id, {
          type: 'error',
          message: `writing the PR sections into ${task.id} failed: ${errMsg(err)}`,
          fatal: false,
        })
      }
    }
  }
  throwIfCancelled(deps, task.id)
  const { workflow } = deps
  const opts: CreatePrOptions = {
    cwd,
    branch,
    base: config.repo.baseBranch,
    remote: config.forge.remote,
    title: prTitle(current),
    body: formatPrBody(
      current,
      changes,
      {
        harness: config.harness.implement.kind,
        // Fall back to the configured implement model/effort when the run
        // reports none (fix/resume rounds do not carry one), mirroring the
        // comment footer so the PR body always carries the same provenance.
        model: model ?? config.harness.implement.model ?? null,
        effort: effort ?? config.harness.implement.effort ?? null,
      },
      summary,
      reviewSummary === undefined || reviewSummary === null
        ? undefined
        : {
            followUps: reviewSummary.followUps,
            proposalCreationSupported: reviewSummary.proposalCreationSupported,
            history: reviewSummary.history,
          },
    ),
    labels: amagiLabels(current.type),
  }
  const notes = await deps.workflowSummary(
    task.id,
    workspace,
    [
      `Pull request preparation instructions:\n${workflow.pullRequest}`,
      `Draft for ${opts.title}:\n${opts.body}`,
      'Return only additional Markdown for the pull request body. The runner will publish it.',
    ].join('\n\n'),
    'pullRequest',
    'pull request preparation',
    budget,
  )
  opts.body += `\n\n### Pull request notes\n\n${notes}`
  const customNotes = await deps.runCustomWorkflowSteps(
    task.id,
    workspace,
    'prPrepared',
    `Draft for ${opts.title}:\n${opts.body}`,
    budget,
  )
  if (customNotes === null) return
  opts.body += customNotes
  throwIfCancelled(deps, task.id)
  deps.assertWorkflowClaim(task.id)
  deps.startWorkflowStep(task.id, 'publish')
  try {
    const pr =
      deps.publish === undefined
        ? await forge.createPr(opts)
        : await deps.publish(forge, opts, publishExec, () => deps.assertWorkflowClaim(task.id))
    store.append(task.id, { type: 'pr.created', url: pr.url, number: pr.number })
    deps.transition(task.id, 'pr_open')
    deps.markWorkflowCompleted()
    deps.finishWorkflowStep(task.id, 'Published', pr.url)
    await updateProposalPrLinks(deps, task.id, reviewSummary, pr.url)
  } catch (err) {
    if (err instanceof LeaseLostError) throw err
    throwIfCancelled(deps, task.id)
    const message = errMsg(err)
    const hint = isForgeAuthError(err)
      ? ` (forge needs a token: set it in the repository settings, or GH_TOKEN, GITLAB_TOKEN or FORGEJO_TOKEN in the amagi process environment)`
      : ''
    store.append(task.id, {
      type: 'error',
      message: `pull request: ${message}${hint}`,
      fatal: false,
    })
    deps.markWorkflowFailed()
    deps.finishWorkflowStep(task.id, 'Failed', `${message}${hint}`)
    deps.transition(task.id, 'needs_human', `${message}${hint}`)
  }
}
