import { resolve, sep } from 'node:path'
import type { Notifier, RunServiceApi, Workspace, Workspaces } from '@amagi/core'
import { BeadsTracker, errMsg, InteractionTimings, loadLiveRuns, RequestTimings } from '@amagi/core'
import type { NodeRegistry } from '@amagi/core/node-registry'
import { hostAllowed } from './access.ts'
import { createApp } from './app.ts'
import { startBeadsGcPoller } from './beads-gc-poller.ts'
import { type EpicClosePoller, startEpicClosePoller } from './epic-close-poller.ts'
import { type GatePoller, startGatePoller } from './gate-poller.ts'
import { loopbackNodeBindings } from './node-routes.ts'
import { type OrphanRecovery, recoverOrphanedRuns } from './orphan-recovery.ts'
import type { Poller } from './poller.ts'
import { type PrPoller, startPrPoller } from './pr-poller.ts'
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
 * Gate and PR pollers are per repo, plus epic-close and beads GC pollers as
 * configured. A supervisor checks the registry every few seconds so a repo
 * added (or removed) after startup gets (or loses) its pollers without
 * restarting the server.
 */
function startRepoPollers(
  workspaces: Workspaces,
  {
    gateIntervalMs,
    prIntervalMs,
    epicCloseIntervalMs,
    supervisorIntervalMs,
  }: {
    gateIntervalMs?: number | undefined
    prIntervalMs?: number | undefined
    epicCloseIntervalMs?: number | undefined
    supervisorIntervalMs?: number
  },
) {
  const pollers = new Map<
    string,
    {
      gate: GatePoller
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
      const epicCloseEnabled =
        ws.tracker instanceof BeadsTracker && ws.config.watchers.epicClose.enabled
      const beads = ws.beads
      const beadsGcEnabled = beads !== null && ws.config.watchers.beadsGc.enabled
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
          epicClose: epicCloseEnabled ? startEpicClose() : null,
          beadsGc: beadsGcEnabled ? startBeadsGc() : null,
        })
        continue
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
  return {
    stop() {
      clearInterval(supervisor)
      for (const p of pollers.values()) {
        p.gate.stop()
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
    epicCloseIntervalMs,
    ...(repoPollerSupervisorIntervalMs === undefined
      ? {}
      : { supervisorIntervalMs: repoPollerSupervisorIntervalMs }),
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
    liveRuns: () => loadLiveRuns(),
    ...(workflowAutomation === undefined ? {} : { workflowAutomation }),
    nodes,
  })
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
      const bindings =
        trustNodeProxy && req.headers.get('x-forwarded-proto') === 'https'
          ? loopbackNodeBindings(
              req,
              server.hostname,
              server.requestIP(req)?.address,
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
      return app.fetch(req, bindings)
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
