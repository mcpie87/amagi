import {
  type BeadsService,
  BeadsTracker,
  createPrReconciler,
  errMsg,
  fmtBytes,
  type PrForge,
  type Store,
  type Tracker,
} from '@amagi/core'
import { recordAnswer } from '@amagi/core/questions'

export type Poller = {
  stop(): void
  trigger(): void
}

/**
 * Runs an async tick every intervalMs, re-arming with setTimeout after each
 * tick resolves unless stopped. A tick never overlaps the previous one.
 */
export function startPoller(
  intervalMs: number,
  tick: () => Promise<void>,
  runImmediately = false,
): Poller {
  let stopped = false
  let running = false
  let triggerRequested = false
  let timer: ReturnType<typeof setTimeout> | null = null

  async function run(): Promise<void> {
    if (stopped || running) return
    running = true
    try {
      await tick()
    } catch (err) {
      // Rethrown, it would end the poller and, unhandled, the whole process.
      console.warn(`poller tick failed: ${errMsg(err)}`)
    } finally {
      running = false
    }
    if (!stopped) {
      const delay = triggerRequested ? 0 : intervalMs
      triggerRequested = false
      timer = setTimeout(() => void run(), delay)
    }
  }

  if (runImmediately) void run()
  else timer = setTimeout(() => void run(), intervalMs)
  return {
    trigger() {
      if (stopped) return
      if (running) {
        triggerRequested = true
        return
      }
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => void run(), 0)
    },
    stop() {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}

export type BeadsGcPollerOptions = {
  repo: string
  beads: BeadsService
  intervalMs: number
}

/**
 * Collects a repo's beads garbage on start and then every interval, so a
 * store that bloated while the server was down is fixed straight away.
 */
export function startBeadsGcPoller({ repo, beads, intervalMs }: BeadsGcPollerOptions): Poller {
  return startPoller(
    intervalMs,
    async () => {
      const run = await beads.gc()
      if (run === null) return
      if (!run.ok) {
        console.warn(`beads gc ${repo}: ${run.error}`)
        return
      }
      if (run.sizeAfterBytes < run.sizeBeforeBytes) {
        console.info(
          `repo ${repo}: beads gc ${fmtBytes(run.sizeBeforeBytes)} -> ${fmtBytes(run.sizeAfterBytes)}`,
        )
      }
    },
    true,
  )
}

export type EpicClosePollerOptions = {
  repo: string
  tracker: Tracker
  intervalMs?: number | undefined
}

/** Closes epics that bd reports eligible after all their children complete. */
export function startEpicClosePoller({
  repo,
  tracker,
  intervalMs = 300_000,
}: EpicClosePollerOptions): Poller {
  if (!(tracker instanceof BeadsTracker)) return { stop: () => undefined, trigger: () => undefined }

  return startPoller(intervalMs, async () => {
    try {
      const result = await tracker.closeEligibleEpics('All children completed')
      if (result.closed.length > 0) {
        console.info(`repo ${repo}: closed eligible epics ${result.closed.join(', ')}`)
      }
    } catch (err) {
      console.warn(`epic close poll ${repo}: ${errMsg(err)}`)
    }
  })
}

export type GatePollerOptions = {
  store: Store
  tracker: Tracker
  intervalMs?: number | undefined
}

/**
 * A human who answers through amagi resolves the gate in the answer handler,
 * but one who closes the gate directly with `bd gate resolve` only shows up
 * as a resolved gate here. Reconciling that out-of-band resolution is what
 * lets answering outside amagi still unblock the waiting agent.
 */
export function startGatePoller({ store, tracker, intervalMs = 5_000 }: GatePollerOptions): Poller {
  return startPoller(intervalMs, async () => {
    // unansweredQuestions, not openQuestions: a question whose await poll timed
    // out is still unanswered, and the parked runner must be able to resume on
    // a gate the human resolves out of band.
    for (const question of store.unansweredQuestions()) {
      if (question.gateRef === null) continue
      try {
        const resolved = await tracker.gateResolved({
          id: question.gateRef,
          advisory: false,
        })
        if (!resolved) continue
        // The web answer handler resolves the gate right after recording the real answer.
        if (!store.unansweredQuestions().some((q) => q.id === question.id)) continue
        recordAnswer(store, question, '', 'gate')
      } catch (err) {
        console.warn(`gate poll ${question.id}: ${errMsg(err)}`)
      }
    }
  })
}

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
  intervalMs = 60_000,
}: PrPollerOptions): Poller {
  const reconcile = createPrReconciler(store, forgeFor, tracker, cwd, intervalMs)
  return startPoller(intervalMs, async () => {
    try {
      await reconcile()
    } catch (err) {
      console.warn(`pr reconcile: ${errMsg(err)}`)
    }
  })
}
