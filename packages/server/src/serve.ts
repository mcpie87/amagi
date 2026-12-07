import { resolve, sep } from 'node:path'
import type { Notifier, RunServiceApi, WorkerActivity, Workspace, Workspaces } from '@amagi/core'
import { BeadsTracker, errMsg, InteractionTimings, loadLiveRuns, RequestTimings } from '@amagi/core'
import type { NodeRegistry } from '@amagi/core/node-registry'
import { hostAllowed } from './access.ts'
import { createApp } from './app.ts'
import { startBeadsGcPoller } from './beads-gc-poller.ts'
import { type EpicClosePoller, startEpicClosePoller } from './epic-close-poller.ts'
import { type GatePoller, startGatePoller } from './gate-poller.ts'
import { type MentionWatcher, startMentionWatcher } from './mention-watcher.ts'
import { loopbackNodeBindings } from './node-routes.ts'
import { type OrphanRecovery, recoverOrphanedRuns } from './orphan-recovery.ts'
import type { Poller } from './poller.ts'
import {
  type ConflictQueueResult,
  type PrConflictWatcher,
  startPrConflictWatcher,
} from './pr-conflict-watcher.ts'
import { type PrPoller, startPrPoller } from './pr-poller.ts'
import { type StallWatcher, startStallWatcher } from './stall-watcher.ts'
import { liveWorkflowAutomation } from './workflow-repositories.ts'

export type ServeOptions = {
  workspaces: Workspaces
  secret?: string
  loginToken?: string
  host: string
  port: number
  notify?: Notifier[] | undefined
  /** Called once per distinct reason a repo's runner cannot start, not on every retry. */
  onRunnerUnavailable?: (repo: string, detail: string) => void
  gatePollIntervalMs?: number
  prPollIntervalMs?: number
  mentionWatchIntervalMs?: number
  prConflictWatchIntervalMs?: number
  stallWatchIntervalMs?: number
  epicCloseIntervalMs?: number
  /** Poller supervisor interval, overridable for tests. */
  repoPollerSupervisorIntervalMs?: number
  /** Directory holding the built dashboard, served as an SPA behind the API. */
  staticDir?: string
  /** SQLite file holding API request and dashboard interaction timings; in memory when unset. */
  timingsPath?: string
  /** Honor saved ready-issue triggers. The CLI enables this for its server. */
  workflowTriggers?: boolean
  /** Builds a runner from each registered workspace, including repos added live. */
  runnerFactory?: (workspace: Workspace) => RunServiceApi
  /** Legacy single-runner injection for server tests and embedders. */
  runner?: RunServiceApi | undefined
  /** The repo key the runner is bound to; its settings apply live to it. */
  runnerRepo?: string | undefined
  nodes?: NodeRegistry | undefined
}

/**
 * Serves one built asset, falling back to index.html so router paths like
 * /tasks/:id deep-link. Traversal is refused: a served path must stay inside
 * staticDir, which matters once host is anything other than loopback.
 */
async function staticAsset(dir: string, pathname: string): Promise<Response> {
  const root = resolve(dir)
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const target = resolve(root, rel)
  if (!target.startsWith(root + sep)) {
    return new Response('not found', { status: 404 })
  }
  const file = Bun.file(target)
  if (await file.exists()) return new Response(file)
  const index = Bun.file(resolve(root, 'index.html'))
  if (await index.exists()) return new Response(index)
  return new Response('dashboard not built', { status: 404 })
}

/**
 * Gate and PR pollers are per repo, plus agent-mention and PR-conflict
 * watchers where a forge driver exists, and stall, epic-close and beads GC
 * watchers as configured. A supervisor checks the registry every few seconds so a repo
 * added (or removed) after startup gets (or loses) its pollers without
 * restarting the server.
 */
function startRepoPollers(
  workspaces: Workspaces,
  {
    gateIntervalMs,
    prIntervalMs,
    mentionIntervalMs,
    prConflictIntervalMs,
    stallIntervalMs,
    epicCloseIntervalMs,
    supervisorIntervalMs,
    workflowHoldsClaim,
  }: {
    gateIntervalMs?: number | undefined
    prIntervalMs?: number | undefined
    mentionIntervalMs?: number | undefined
    prConflictIntervalMs?: number | undefined
    stallIntervalMs?: number | undefined
    epicCloseIntervalMs?: number | undefined
    supervisorIntervalMs?: number
    workflowHoldsClaim?: ((repo: string, id: string) => boolean) | undefined
  },
) {
  const pollers = new Map<
    string,
    {
      gate: GatePoller
      mention: MentionWatcher | null
      conflict: PrConflictWatcher | null
      stall: StallWatcher | null
      epicClose: EpicClosePoller | null
      beadsGc: Poller | null
    }
  >()
  const prPollers = new Map<string, PrPoller>()

  function ensure(): void {
    const entries = workspaces.list()
    const registered = new Set(entries.map((entry) => entry.key))
    const keys = new Set(entries.filter((entry) => entry.watchers).map((e) => e.key))
    for (const [key, poller] of prPollers) {
      if (registered.has(key)) continue
      poller.stop()
      prPollers.delete(key)
    }
    for (const key of registered) {
      if (prPollers.has(key)) continue
      const lookup = workspaces.lookup(key)
      if (lookup.status !== 'ready') continue
      const { store, prForge, tracker, root } = lookup.workspace
      if (prForge === null) continue
      prPollers.set(
        key,
        startPrPoller({ store, forgeFor: prForge, tracker, cwd: root, intervalMs: prIntervalMs }),
      )
    }
    for (const key of [...pollers.keys()]) {
      if (keys.has(key)) continue
      const p = pollers.get(key)
      p?.gate.stop()
      p?.mention?.stop()
      p?.conflict?.stop()
      p?.stall?.stop()
      p?.epicClose?.stop()
      p?.beadsGc?.stop()
      pollers.delete(key)
    }
    for (const key of keys) {
      let ws: Workspace | null
      try {
        ws = workspaces.refreshWatcherConfig(key)
      } catch (err) {
        console.warn(`repo ${key}: watcher config refresh failed: ${errMsg(err)}`)
        continue
      }
      if (!ws) continue
      const forge = ws.forge
      const prForge = ws.prForge
      const mentionEnabled = forge !== null && ws.config.watchers.mention.enabled
      const conflictEnabled =
        forge !== null && (ws.config.watchers.prConflict.enabled || ws.config.loop.autoRebase)
      const stallEnabled = ws.config.watchers.stall.enabled
      const epicCloseEnabled =
        ws.tracker instanceof BeadsTracker && ws.config.watchers.epicClose.enabled
      const beads = ws.beads
      const beadsGcEnabled = beads !== null && ws.config.watchers.beadsGc.enabled
      const startMention = () =>
        forge === null
          ? null
          : startMentionWatcher({
              repo: ws.key,
              root: ws.root,
              repoName: ws.name,
              config: ws.config,
              driver: forge,
              tracker: ws.tracker,
              store: ws.store,
              intervalMs: mentionIntervalMs ?? ws.config.loop.mentionWatchIntervalSec * 1000,
            })
      const startConflict = () =>
        forge === null
          ? null
          : startPrConflictWatcher({
              repo: ws.key,
              root: ws.root,
              repoName: ws.name,
              config: ws.config,
              store: ws.store,
              tracker: ws.tracker,
              driver: forge,
              ...(prForge === null ? {} : { forgeFor: prForge }),
              intervalMs: prConflictIntervalMs ?? ws.config.loop.prCheckIntervalSec * 1000,
            })
      const startStall = () =>
        startStallWatcher({
          repo: ws.key,
          store: ws.store,
          tracker: ws.tracker,
          timeoutMs: ws.config.loop.stallTimeoutSec * 1000,
          intervalMs: stallIntervalMs ?? ws.config.loop.stallWatchIntervalSec * 1000,
          ...(workflowHoldsClaim === undefined
            ? {}
            : { workflowHoldsClaim: (id: string) => workflowHoldsClaim(ws.key, id) }),
          ...(ws.config.loop.doomEnabled
            ? {
                doom: {
                  toolWindowMs: ws.config.loop.doomToolWindowSec * 1000,
                  toolRepeat: ws.config.loop.doomToolRepeat,
                  diffWindowMs: ws.config.loop.doomDiffWindowSec * 1000,
                },
              }
            : {}),
        })
      const startEpicClose = () =>
        startEpicClosePoller({
          repo: ws.key,
          tracker: ws.tracker,
          intervalMs: epicCloseIntervalMs ?? ws.config.loop.epicCloseIntervalSec * 1000,
        })
      const startBeadsGc = () =>
        beads === null
          ? null
          : startBeadsGcPoller({
              repo: ws.key,
              beads,
              intervalMs: ws.config.loop.beadsGcIntervalSec * 1000,
            })
      const existing = pollers.get(key)
      if (existing === undefined) {
        pollers.set(key, {
          gate: startGatePoller({
            store: ws.store,
            tracker: ws.tracker,
            intervalMs: gateIntervalMs,
          }),
          mention: mentionEnabled ? startMention() : null,
          conflict: conflictEnabled ? startConflict() : null,
          stall: stallEnabled ? startStall() : null,
          epicClose: epicCloseEnabled ? startEpicClose() : null,
          beadsGc: beadsGcEnabled ? startBeadsGc() : null,
        })
        continue
      }
      if (mentionEnabled && existing.mention === null) existing.mention = startMention()
      else if (!mentionEnabled && existing.mention !== null) {
        existing.mention.stop()
        existing.mention = null
      }
      if (conflictEnabled && existing.conflict === null) existing.conflict = startConflict()
      else if (!conflictEnabled && existing.conflict !== null) {
        existing.conflict.stop()
        existing.conflict = null
      }
      if (stallEnabled && existing.stall === null) existing.stall = startStall()
      else if (!stallEnabled && existing.stall !== null) {
        existing.stall.stop()
        existing.stall = null
      }
      if (epicCloseEnabled && existing.epicClose === null) {
        existing.epicClose = startEpicClose()
      } else if (!epicCloseEnabled && existing.epicClose !== null) {
        existing.epicClose.stop()
        existing.epicClose = null
      }
      if (beadsGcEnabled && existing.beadsGc === null) existing.beadsGc = startBeadsGc()
      else if (!beadsGcEnabled && existing.beadsGc !== null) {
        existing.beadsGc.stop()
        existing.beadsGc = null
      }
    }
  }

  ensure()
  const supervisor = setInterval(ensure, supervisorIntervalMs ?? 10_000)
  const workers = (): WorkerActivity[] =>
    [...pollers.values()].flatMap((p) => [
      ...(p.mention ? [p.mention.activity()] : []),
      ...(p.conflict ? [p.conflict.activity()] : []),
      ...(p.stall ? [p.stall.activity()] : []),
    ])
  return {
    workers,
    queueConflictResolution(
      repo: string,
      prNumber: number,
      prUrl: string | null,
    ): ConflictQueueResult {
      const watcher = pollers.get(repo)?.conflict
      if (watcher === null || watcher === undefined) return false
      return watcher.queue(prNumber, prUrl) ? 'queued' : 'pending'
    },
    stop() {
      clearInterval(supervisor)
      for (const p of pollers.values()) {
        p.gate.stop()
        p.mention?.stop()
        p.conflict?.stop()
        p.stall?.stop()
        p.epicClose?.stop()
        p.beadsGc?.stop()
      }
      pollers.clear()
      for (const poller of prPollers.values()) poller.stop()
      prPollers.clear()
    },
  }
}

/**
 * Probes the bind up front so callers can refuse before doing expensive setup.
 * A free port here can still be taken by the time the real bind happens, so
 * this is a better error message, not a guarantee.
 */
export function portInUse(host: string, port: number): boolean {
  try {
    Bun.serve({ hostname: host, port, fetch: () => new Response('') }).stop(true)
    return false
  } catch {
    return true
  }
}

export function serve({
  workspaces,
  secret,
  loginToken,
  host,
  port,
  notify,
  onRunnerUnavailable,
  gatePollIntervalMs,
  prPollIntervalMs,
  mentionWatchIntervalMs,
  prConflictWatchIntervalMs,
  stallWatchIntervalMs,
  epicCloseIntervalMs,
  repoPollerSupervisorIntervalMs,
  staticDir,
  timingsPath,
  runner,
  runnerRepo,
  runnerFactory,
  workflowTriggers = false,
  nodes,
}: ServeOptions) {
  const runners = new Map<string, RunServiceApi>()
  const runnerErrors = new Map<string, string>()
  const retiredRunners = new Set<Promise<void>>()
  let starting = true
  const recoveries: OrphanRecovery[] = []
  const syncRunners = () => {
    const entries = workspaces.list()
    const keys = new Set(entries.map((entry) => entry.key))
    for (const [key, service] of runners) {
      if (keys.has(key)) continue
      const cleanup = Promise.resolve(service.dispose?.())
        .catch((err: unknown) => console.warn(`runner cleanup: ${String(err)}`))
        .finally(() => retiredRunners.delete(cleanup))
      retiredRunners.add(cleanup)
      runners.delete(key)
      runnerErrors.delete(key)
    }
    for (const entry of entries) {
      if (runners.has(entry.key)) continue
      if (runnerFactory === undefined) continue
      try {
        const lookup = workspaces.lookup(entry.key)
        if (lookup.status === 'unavailable') throw lookup.error
        if (lookup.status === 'ready') {
          const workspace = lookup.workspace
          const service = runnerFactory(workspace)
          runners.set(entry.key, service)
          runnerErrors.delete(entry.key)
          // A runner created later may share the repo with a retiring one whose runs are still live.
          if (starting) {
            const recovery = recoverOrphanedRuns(workspace)
            recovery.ready.catch((err: unknown) =>
              console.warn(`recover ${entry.key}: ${errMsg(err)}`),
            )
            recoveries.push(recovery)
          }
        }
      } catch (err) {
        const detail = errMsg(err)
        if (runnerErrors.get(entry.key) !== detail) {
          runnerErrors.set(entry.key, detail)
          console.warn(`runner for ${entry.key} unavailable: ${detail}`)
          onRunnerUnavailable?.(entry.key, detail)
        }
      }
    }
  }
  syncRunners()
  starting = false
  const runnerSupervisor = runnerFactory === undefined ? null : setInterval(syncRunners, 1000)
  const runnerForRepo = (repo: string) => {
    const service = runners.get(repo)
    if (service !== undefined) return service
    if (runnerRepo !== undefined) return runnerRepo === repo ? runner : undefined
    return workspaces.list().length === 1 ? runner : undefined
  }
  const workflowAutomation = workflowTriggers
    ? liveWorkflowAutomation(workspaces, runnerForRepo)
    : undefined
  const repoPollers = startRepoPollers(workspaces, {
    gateIntervalMs: gatePollIntervalMs,
    prIntervalMs: prPollIntervalMs,
    mentionIntervalMs: mentionWatchIntervalMs,
    prConflictIntervalMs: prConflictWatchIntervalMs,
    stallIntervalMs: stallWatchIntervalMs,
    epicCloseIntervalMs,
    ...(repoPollerSupervisorIntervalMs === undefined
      ? {}
      : { supervisorIntervalMs: repoPollerSupervisorIntervalMs }),
    workflowHoldsClaim: workflowAutomation?.holdsClaim,
  })
  const timings = new RequestTimings(timingsPath)
  const interactions = new InteractionTimings(timingsPath)
  const stopLoopWatch = timings.watchEventLoop()
  const app = createApp({
    workspaces,
    ...(secret === undefined ? {} : { secret }),
    ...(loginToken === undefined ? {} : { loginToken }),
    host,
    notify,
    timings,
    interactions,
    runner,
    runnerRepo,
    runnerForRepo,
    syncRunners,
    workers: repoPollers.workers,
    queueConflictResolution: repoPollers.queueConflictResolution,
    liveRuns: () => loadLiveRuns(),
    ...(workflowAutomation === undefined ? {} : { workflowAutomation }),
    nodes,
  })
  const allowNodeHttp = process.env.AMAGI_NODE_ALLOW_HTTP === '1'
  const trustNodeProxy = process.env.AMAGI_NODE_TRUST_LOOPBACK_PROXY === '1'
  const proxyHost = process.env.AMAGI_HTTPS_PROXY_HOST?.toLowerCase()
  const server = Bun.serve({
    hostname: host,
    port,
    // Bun cuts a connection after 10 idle seconds by default, which kills the `amagi ask`
    // long-poll, the SSE streams and a chat turn whose agent is thinking.
    idleTimeout: 0,
    async fetch(req, server) {
      const url = new URL(req.url)
      const nodeRequest = nodes !== undefined && url.pathname.startsWith('/api/node/')
      const bindings =
        (nodeRequest && allowNodeHttp) ||
        (trustNodeProxy && req.headers.get('x-forwarded-proto') === 'https')
          ? loopbackNodeBindings(
              req,
              server.hostname,
              server.requestIP(req)?.address,
              allowNodeHttp,
              trustNodeProxy,
              proxyHost,
            )
          : undefined
      // Static assets are refused too: the index page is what a rebinding page would read.
      if (
        !hostAllowed(req.headers.get('host') ?? url.host, host) &&
        bindings?.trustedProxyHost === undefined
      ) {
        return new Response('host not allowed', { status: 403 })
      }
      if (staticDir !== undefined && !url.pathname.startsWith('/api')) {
        return staticAsset(staticDir, url.pathname)
      }
      const nodeSecureTransport =
        bindings?.nodeSecureTransport === true ||
        (server.protocol === 'https' && url.protocol === 'https:')
      return app.fetch(req, { ...bindings, nodeSecureTransport })
    },
  })
  nodes?.fenceOrphanedLeases()
  const stopWorkflowTriggers = workflowAutomation?.start()
  return {
    hostname: server.hostname,
    port: server.port,
    url: server.url,
    stop(closeActiveConnections?: boolean): Promise<void> {
      repoPollers.stop()
      for (const recovery of recoveries) recovery.stop()
      stopLoopWatch()
      if (runnerSupervisor !== null) clearInterval(runnerSupervisor)
      const workflowStopped = stopWorkflowTriggers?.() ?? Promise.resolve()
      const cleanup = [
        ...retiredRunners,
        workflowStopped,
        ...[...runners.values()].map((service) =>
          workflowStopped.finally(() => service.dispose?.()),
        ),
      ]
      runners.clear()
      if (runnerFactory === undefined)
        cleanup.push(workflowStopped.finally(() => runner?.dispose?.()))
      return Promise.allSettled(cleanup)
        .then((results) => {
          for (const result of results) {
            if (result.status === 'rejected')
              console.warn(`runner cleanup: ${String(result.reason)}`)
          }
          return server.stop(closeActiveConnections)
        })
        .finally(() => {
          timings.close()
          interactions.close()
        })
    },
  }
}
