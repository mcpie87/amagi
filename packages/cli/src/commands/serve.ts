import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  addRegistryEntry,
  killDescendantsSync,
  loadGlobalConfig,
  loadRegistry,
  makeNotifiers,
  migrateFleet,
  operatorSessionPath,
  RunService,
  repoRoot,
  requestTimingsPath,
  Workspaces,
} from '@amagi/core'
import { NodeRegistry } from '@amagi/core/node-registry'
import { portInUse, serve } from '@amagi/server'
import { defineCommand } from 'citty'
import { bold, dim } from '../format.ts'

/**
 * Rebuilds the dashboard dist so the served UI always matches the current
 * source (transition rules, components). A stale dist is what blanked the
 * dashboard in the past when a merge added a new task transition.
 */
async function buildDashboard(dashboardDir: string): Promise<void> {
  const proc = Bun.spawn(['bun', 'run', 'build'], {
    cwd: dashboardDir,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const exit = await proc.exited
  if (exit !== 0) {
    throw new Error(`dashboard build failed (exit ${exit}); refusing to serve a stale UI`)
  }
}

export const serveCommand = defineCommand({
  meta: {
    name: 'serve',
    description: 'Serve the API and dashboard for every registered repository',
  },
  async run() {
    // Out of the box, register the repo the operator is standing in so the
    // dashboard has a workspace on first run.
    if (loadRegistry().length === 0) {
      try {
        addRegistryEntry(repoRoot())
      } catch {
        // not inside a repo; the dashboard can onboard one
      }
    }
    for (const worker of migrateFleet()) {
      console.log(
        `${bold('amagi')} created worker ${worker.name} (${worker.id}) on seat ${worker.seat}`,
      )
    }
    const config = loadGlobalConfig()
    // Checked before the dashboard build so a second `amagi serve` fails in a
    // second instead of rebuilding the UI and only then dying on the bind.
    if (portInUse(config.server.host, config.server.port)) {
      console.error(
        `${bold('amagi')} cannot bind ${config.server.host}:${config.server.port} - it is already in use.`,
      )
      console.error(
        dim(
          'Another `amagi serve` is probably running; stop it, or set server.port in the global config.',
        ),
      )
      process.exit(1)
    }
    const dashboardDir = join(import.meta.dir, '..', '..', '..', 'dashboard')
    await buildDashboard(dashboardDir)
    const workspaces = new Workspaces()
    const nodes = new NodeRegistry()
    const secret = randomBytes(32).toString('hex')
    const loginToken = randomBytes(32).toString('hex')
    const server = serve({
      secret,
      loginToken,
      workspaces,
      nodes,
      host: config.server.host,
      port: config.server.port,
      staticDir: join(dashboardDir, 'dist'),
      workflowTriggers: true,
      timingsPath: requestTimingsPath(),
      onRunnerUnavailable: (repo, detail) => {
        // No repo config loads here, so the global channels carry the alert.
        for (const notifier of makeNotifiers(config)) {
          notifier
            .notify(`${repo} cannot run work`, detail)
            .catch((err: unknown) => console.warn(`notify ${notifier.kind}: ${String(err)}`))
        }
      },
      runnerFactory: (ws) => {
        return new RunService({
          store: ws.store,
          tracker: ws.tracker,
          config: ws.config,
          repoRoot: ws.root,
          repoName: ws.name,
          repoKey: ws.key,
          nodes,
          readiness: async (implement) => {
            const checks = await workspaces.readiness(ws.key)
            const bin = [implement.bin ?? implement.kind].flat()[0] ?? implement.kind
            const executable = Bun.which(bin)
            return [
              ...checks.filter((check) => !check.name.startsWith('harness ')),
              {
                name: `harness ${bin}`,
                ok: executable !== null,
                detail: executable ?? `${bin} not on PATH`,
              },
            ]
          },
          seats: nodes.seats,
          onTaskFinished: async ({ task }) => {
            if (task.state !== 'pr_open' || task.prUrl === null) return
            const title = `${task.id} PR opened`
            const body = `${task.title}\n${task.prUrl}`
            for (const notifier of makeNotifiers(ws.config)) {
              try {
                await notifier.notify(title, body)
              } catch (err) {
                console.warn(`notify ${notifier.kind}: ${String(err)}`)
              }
              ws.store.append(null, { type: 'notify.sent', channel: notifier.kind, title })
            }
          },
          ...(ws.forge === null ? {} : { forge: ws.forge }),
        })
      },
    })
    const statePath = operatorSessionPath()
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
    writeFileSync(
      statePath,
      JSON.stringify({ secret, port: server.port, host: config.server.host }),
      { mode: 0o600 },
    )
    chmodSync(statePath, 0o600)
    console.log(`${bold('amagi')} dashboard + api: ${server.url}`)
    console.log(
      `${bold('amagi')} login (single use, expires in 10 minutes): ${server.url}api/login?token=${loginToken}`,
    )
    const devDashboardUrl = process.env.AMAGI_DEV_DASHBOARD_URL
    if (devDashboardUrl !== undefined) {
      console.log(dim(`  dev dashboard: ${devDashboardUrl}api/login?token=${loginToken}`))
    }
    for (const entry of workspaces.list()) {
      console.log(dim(`  repo ${entry.key}: ${entry.path}`))
    }
    console.log(dim('ctrl-c to stop'))
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      killDescendantsSync(process.pid)
      void server.stop(true).finally(() => {
        try {
          nodes.close()
        } finally {
          process.exit(0)
        }
      })
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  },
})
