import { createPrReconciler, errMsg, type PrForge, type Store, type Tracker } from '@amagi/core'
import { startPoller } from './poller.ts'

export type PrPollerOptions = {
  store: Store
  /** Routes each task's PR URL to the forge the PR lives on. */
  forgeFor: (prUrl: string | null) => PrForge
  /** Closes tracker issues for merged PRs and releases claims for unmerged closures. */
  tracker: Tracker
  /** Repo the open PRs live in, so the forge CLI can resolve them. */
  cwd: string
  intervalMs?: number | undefined
}

export type PrPoller = {
  stop(): void
}

const DEFAULT_INTERVAL_MS = 60_000

/**
 * Pull requests are closed or merged out of band, so the runner (which only
 * lives during a task run) never sees it. Polling the remote state here keeps
 * tasks from sitting in pr_open forever. It does not launch task runs.
 */
export function startPrPoller({
  store,
  forgeFor,
  tracker,
  cwd,
  intervalMs = DEFAULT_INTERVAL_MS,
}: PrPollerOptions): PrPoller {
  const reconcile = createPrReconciler(store, forgeFor, tracker, cwd, intervalMs)
  return startPoller(intervalMs, async () => {
    try {
      await reconcile()
    } catch (err) {
      console.warn(`pr reconcile: ${errMsg(err)}`)
    }
  })
}
