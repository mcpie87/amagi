import { removeWorktree } from './clean.ts'
import { ForgeApiError, isForgeAuthError } from './drivers/forge-api.ts'
import type { PrDriver, PrState } from './drivers/pr.ts'
import type { PrForge } from './drivers/pr-route.ts'
import { REWORK_LABEL } from './drivers/pr-shared.ts'
import type { Tracker } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import type { TaskState } from './events.ts'
import { backoffDelayMs } from './retry.ts'
import type { ProjectedTask, Store } from './store/store.ts'

/** States a task sits in while its PR is open on the forge. */
export const PR_TASK_STATES: readonly TaskState[] = [
  'pr_open',
  'pr_flagged',
  'pr_merge_conflict',
  'pr_conflict_fixing',
]

export type ReconcileResult = {
  taskId: string
  to: 'done' | 'needs_human' | 'requeued'
}

function reportForgeReadError(
  taskId: string,
  err: unknown,
  onAuthFailure: ((err: unknown) => void) | undefined,
  prefix = '',
): void {
  if (onAuthFailure !== undefined && isForgeAuthError(err)) {
    onAuthFailure(err)
  } else {
    console.warn(`pr reconcile ${taskId}: ${prefix}${errMsg(err)}`)
  }
}

/**
 * Reconciles a tracked PR with the forge. Only a merge closes the tracker
 * issue. A PR closed unmerged releases the claim for a manual launch and keeps
 * its worktree and branch unless a human explicitly marked it for rework.
 * Returns null if the PR is still open or settlement needs to be retried.
 */
export async function reconcilePr(
  store: Store,
  forge: PrDriver,
  tracker: Tracker,
  cwd: string,
  remote: string,
  task: ProjectedTask,
  onAuthFailure?: (err: unknown) => void,
): Promise<ReconcileResult | null> {
  if (task.prNumber === null) return null
  let state: PrState
  try {
    state = await forge.getPr(cwd, task.prNumber)
  } catch (err) {
    reportForgeReadError(task.id, err, onAuthFailure)
    return null
  }
  if (state === 'open') {
    try {
      const mergeStatus = await forge.getMergeStatus(cwd, task.prNumber)
      if (task.prMergeStatus !== mergeStatus) {
        store.append(task.id, { type: 'pr.status', mergeStatus })
      }
      if (
        (task.state === 'pr_merge_conflict' || task.state === 'pr_conflict_fixing') &&
        mergeStatus === 'mergeable'
      ) {
        store.append(task.id, {
          type: 'task.state',
          from: task.state,
          to: 'pr_open',
          reason: `PR #${task.prNumber} is no longer conflicted`,
        })
      }
    } catch (err) {
      reportForgeReadError(task.id, err, onAuthFailure, 'merge status: ')
    }
    return null
  }
  if (state === 'closed') {
    let labels: string[]
    try {
      labels = await forge.getPrLabels(cwd, task.prNumber)
    } catch (err) {
      reportForgeReadError(task.id, err, onAuthFailure, 'labels: ')
      return null
    }
    return settleClosedPr(store, forge, tracker, cwd, remote, task, labels.includes(REWORK_LABEL))
  }

  if (currentPrState(store, task) === null) return null
  const reason = 'PR merged'
  try {
    await tracker.close(task.id, reason)
  } catch (err) {
    console.warn(`pr reconcile ${task.id}: tracker close failed: ${errMsg(err)}`)
    return null
  }
  const from = currentPrState(store, task)
  if (from === null) return null
  store.append(task.id, { type: 'task.state', from, to: 'done', reason })
  await closeErrorTasks(store, tracker, task.id)
  await deletePrBranch(forge, cwd, remote, task)
  return { taskId: task.id, to: 'done' }
}

// The poller and operator recheck can see the same PR while a tracker call is pending.
function currentPrState(store: Store, task: ProjectedTask): TaskState | null {
  const current = store.task(task.id)
  if (current === null || current.prNumber !== task.prNumber || current.attempt !== task.attempt) {
    return null
  }
  return PR_TASK_STATES.includes(current.state) ? current.state : null
}

async function settleClosedPr(
  store: Store,
  forge: PrDriver,
  tracker: Tracker,
  cwd: string,
  remote: string,
  task: ProjectedTask,
  rework: boolean,
): Promise<ReconcileResult | null> {
  if (currentPrState(store, task) === null) return null
  // Clean before releasing the claim so a manual restart cannot pick up rejected work.
  if (rework && task.worktree !== null) {
    try {
      await removeWorktree(store, task.id, {
        repoRoot: cwd,
        path: task.worktree,
        branch: task.branch,
      })
    } catch (err) {
      console.warn(`pr reconcile ${task.id}: ${errMsg(err)}`)
      return null
    }
  }
  if (rework) await deletePrBranch(forge, cwd, remote, task)
  try {
    await tracker.release(task.id)
  } catch (err) {
    console.warn(`pr reconcile ${task.id}: tracker release failed: ${errMsg(err)}`)
    return null
  }
  if (currentPrState(store, task) === null) return null
  const pr = task.prUrl ?? `#${task.prNumber}`
  if (!rework) {
    store.append(task.id, {
      type: 'pr.closed',
      reason: `PR ${pr} closed without merge. Start a new run manually when ready.`,
    })
    return { taskId: task.id, to: 'needs_human' }
  }
  store.append(task.id, { type: 'task.reset', reason: `PR ${pr} closed with ${REWORK_LABEL}` })
  try {
    await tracker.comment(
      task.id,
      `PR ${pr} was closed for rework. Start a new run manually when ready.`,
    )
  } catch (err) {
    console.warn(`pr reconcile ${task.id}: tracker comment failed: ${errMsg(err)}`)
  }
  return { taskId: task.id, to: 'requeued' }
}

async function deletePrBranch(
  forge: PrDriver,
  cwd: string,
  remote: string,
  task: ProjectedTask,
): Promise<void> {
  if (task.branch === null) return
  try {
    await forge.deleteBranch(cwd, remote, task.branch)
  } catch (err) {
    console.warn(`pr reconcile ${task.id}: ${errMsg(err)}`)
  }
}

/**
 * A finished task resolves whatever the operator filed as an error for it;
 * left open, those `human` beads sit in the queue with nothing left to gate.
 */
async function closeErrorTasks(store: Store, tracker: Tracker, taskId: string): Promise<void> {
  const ids = new Set<string>()
  for (const e of store.events({ taskId })) {
    if (e.type === 'retry.filed_as_error') ids.add(e.errorTaskId)
  }
  for (const id of ids) {
    try {
      const errorTask = await tracker.get(id)
      if (errorTask !== null && errorTask.status !== 'closed') {
        await tracker.close(id, `${taskId} done`)
      }
    } catch (err) {
      console.warn(`pr reconcile ${taskId}: closing error task ${id} failed: ${errMsg(err)}`)
    }
  }
}

/** Creates a workspace sweep that backs off each forge independently on auth failure. */
export function createPrReconciler(
  store: Store,
  forgeFor: (prUrl: string | null) => PrForge,
  tracker: Tracker,
  cwd: string,
  intervalMs: number,
  now: () => number = Date.now,
): () => Promise<ReconcileResult[]> {
  const cooldowns = new Map<string, { attempt: number; retryAt: number }>()

  return async () => {
    const startedAt = now()
    const probes = new Map<string, 'retrying' | 'failed'>()
    const moved: ReconcileResult[] = []
    for (const task of store.tasks({ states: PR_TASK_STATES })) {
      if (task.prNumber === null) continue
      const { driver, config } = forgeFor(task.prUrl)
      const { kind, remote } = config.forge
      const scope = `${kind}:${remote}`
      const cooldown = cooldowns.get(scope)
      if (cooldown !== undefined) {
        if (probes.get(scope) === 'failed' || cooldown.retryAt > startedAt) continue
        probes.set(scope, 'retrying')
      }
      const result = await reconcilePr(store, driver, tracker, cwd, remote, task, (err) => {
        const attempt = (cooldown?.attempt ?? 0) + 1
        const delayMs = backoffDelayMs(2 * intervalMs, 15 * 60_000, attempt)
        cooldowns.set(scope, { attempt, retryAt: now() + delayMs })
        probes.set(scope, 'failed')
        const reason = err instanceof ForgeApiError ? `HTTP ${err.status}` : 'token missing'
        console.warn(
          `pr reconcile ${JSON.stringify(cwd)} ${JSON.stringify(scope)}: authentication failed (${reason}); check the forge token in repository settings or environment; retry in ${delayMs}ms`,
        )
      })
      if (result !== null) moved.push(result)
    }

    for (const [scope, probe] of probes) {
      if (probe === 'retrying') cooldowns.delete(scope)
    }
    return moved
  }
}
