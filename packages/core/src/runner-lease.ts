import type { Tracker } from './drivers/types.ts'
import type { Store } from './store/store.ts'

/**
 * Worker heartbeat cadence into the store, well under the default 1h stall
 * threshold so a live runner never looks stalled. Kept separate from the
 * tracker lease cadence: forge/github grant a 6h lease, which would make the
 * lease tick far too slow to serve as the stall watcher's activity signal.
 */
const WORKER_HEARTBEAT_MS = 60_000

/**
 * Keeps the tracker claim alive for as long as the task is in flight. bd hands
 * out a short lease and reverts the issue to ready once it lapses, so a long
 * agent run without this silently loses the task to `bd reclaim`.
 */
export class Lease {
  private timer: ReturnType<typeof setInterval> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lost = false

  constructor(
    private readonly tracker: Tracker | null,
    private readonly store: Store,
    private readonly taskId: string,
    private readonly heartbeatMs?: number,
  ) {}

  start(): void {
    const tracker = this.tracker
    if (tracker !== null) {
      const period = this.heartbeatMs ?? Math.max(30_000, Math.floor(tracker.leaseTtlMs / 3))
      this.timer = setInterval(() => {
        tracker.heartbeat(this.taskId).then(
          (alive) => {
            if (!alive) this.lost = true
          },
          (err) => console.warn(`lease heartbeat failed for ${this.taskId}: ${String(err)}`),
        )
      }, period)
    }
    this.heartbeatTimer = setInterval(() => {
      this.store.heartbeat(this.taskId)
    }, WORKER_HEARTBEAT_MS)
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  get isLost(): boolean {
    return this.lost
  }
}
