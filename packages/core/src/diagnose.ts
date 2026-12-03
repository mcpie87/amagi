import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { type Config, loadConfig, watcherHarnessConfig } from './config.ts'
import { forgeJson, resolveForge } from './drivers/forge-api.ts'
import { forgeHostname, gitRemoteUrls, remoteHostname } from './drivers/forge-cred.ts'
import { makePrDriver } from './drivers/pr.ts'
import { isMissingBeadsDatabase } from './drivers/tracker/beads.ts'
import { errMsg } from './errors.ts'
import { exec, execOk } from './exec.ts'
import { expandTilde } from './paths.ts'
import { isRepoRoot, type RegistryEntry } from './registry.ts'

/** `advisory` marks a check whose failure is shown but does not stop the repo claiming tasks. */
export type Diagnostic = { name: string; ok: boolean; detail?: string; advisory?: true }

/** How long a successful forge probe answers without another request. */
const PROBE_TTL_MS = 5 * 60_000
/** When each forge API root and token pair last answered the probe. */
const probedAt = new Map<string, number>()

function binaryExists(bin: string): boolean {
  const r = Bun.spawnSync(['which', bin], { stdout: 'pipe', stderr: 'pipe' })
  return r.exitCode === 0
}

/**
 * The forge remote exists and points at the selected forge, so a push never
 * carries one forge's token to another. Passes when the forge host is unknown.
 */
function forgeRemoteCheck(root: string, kind: Config['forge']['kind'], remote: string): Diagnostic {
  const name = 'forge remote'
  const url = gitRemoteUrls(root).find((r) => r.name === remote)?.url
  if (url === undefined) return { name, ok: false, detail: `no git remote named ${remote}` }
  const want = forgeHostname(kind, root)
  const got = remoteHostname(url)
  if (want !== null && got !== want) {
    return {
      name,
      ok: false,
      detail: `${remote} points at ${got ?? url}, not the ${kind} forge at ${want}`,
    }
  }
  return { name, ok: true, detail: `${remote} (${url})` }
}

/**
 * Authenticated `GET user` against the forge the repo resolves to, so a token
 * passes only when the forge accepts it. A missing token or remote fails with
 * the resolver's error. Successes are cached per API root and token, since
 * the dashboard refreshes readiness periodically; failures are not, so a
 * fixed token shows up at the next check.
 */
async function forgeAuthCheck(
  name: string,
  kind: Config['forge']['kind'],
  root: string,
  remote: string,
): Promise<Diagnostic> {
  try {
    const forge = await resolveForge(kind, root, remote)
    const key = `${forge.apiRoot}\n${createHash('sha256').update(forge.token).digest('hex')}`
    const last = probedAt.get(key)
    if (last === undefined || Date.now() - last >= PROBE_TTL_MS) {
      await forgeJson(forge, 'GET', 'user')
      probedAt.set(key, Date.now())
    }
    return { name, ok: true, detail: forge.base }
  } catch (err) {
    return { name, ok: false, detail: errMsg(err) }
  }
}

/** Manual launches validate their selected binary. The repository inventory is advisory. */
function harnessChecks(config: Config): Diagnostic[] {
  const uses = [
    { user: 'harness.implement', harness: config.harness.implement },
    ...(['mention', 'prConflict'] as const)
      .filter((watcher) => config.watchers[watcher].enabled)
      .map((watcher) => ({
        user: `${watcher} watcher`,
        harness: watcherHarnessConfig(config, watcher),
      })),
  ]

  const byBin = new Map<string, string[]>()
  for (const { user, harness } of uses) {
    const bin = [harness.bin ?? harness.kind].flat()[0] ?? harness.kind
    const users = byBin.get(bin) ?? []
    users.push(user)
    byBin.set(bin, users)
  }
  return [...byBin].map(([bin, users]) => {
    const name = `harness ${bin}`
    const found = Bun.which(bin)
    if (found !== null) return { name, ok: true, detail: found }
    return {
      name,
      ok: false,
      detail: `${bin} not on PATH (used by ${users.join(', ')}); shell aliases and functions are not visible, point bin at an executable or an argv list starting with one`,
      advisory: true,
    }
  })
}

/**
 * Readiness checks for a registered repo: git root resolves, config parses,
 * the Beads CLI and database are available or the forge accepts its token,
 * the forge driver is implemented, every harness binary resolves, the Linux sandbox
 * tools are on PATH, and the worktree root can be created. Everything here
 * runs without constructing the workspace, so onboarding never needs a server
 * restart.
 */
export async function diagnoseRepo(entry: RegistryEntry): Promise<Diagnostic[]> {
  const checks: Diagnostic[] = []

  if (!isRepoRoot(entry.path)) {
    return [
      { name: 'git root', ok: false, detail: `${entry.path} is not inside a git working tree` },
    ]
  }
  checks.push({ name: 'git root', ok: true })

  let config: Config
  try {
    const loaded = loadConfig(entry.path)
    config = loaded.config
    checks.push({ name: 'config', ok: true, detail: loaded.sources.join(', ') || 'defaults' })
  } catch (err) {
    return [...checks, { name: 'config', ok: false, detail: errMsg(err) }]
  }

  if (config.tracker.kind === 'beads') {
    const found = binaryExists('bd')
    checks.push({
      name: 'tracker beads',
      ok: found,
      ...(found ? {} : { detail: 'bd not on PATH' }),
    })
    if (found) {
      try {
        await execOk(
          exec,
          ['bd', '--readonly', 'list', '--all', '--brief', '--limit', '1', '--json'],
          { cwd: entry.path, timeoutMs: 3000 },
        )
      } catch (err) {
        if (isMissingBeadsDatabase(err)) {
          checks.push({
            name: 'Beads database',
            ok: false,
            advisory: true,
            detail: 'No Beads database found. Run bd where in this repository to check its setup.',
          })
        }
      }
    }
  } else {
    checks.push(
      await forgeAuthCheck(
        `tracker ${config.tracker.kind}`,
        config.tracker.kind,
        entry.path,
        config.forge.remote,
      ),
    )
  }

  try {
    makePrDriver(config.forge.kind, config.forge.remote)
    checks.push(
      await forgeAuthCheck(
        `forge ${config.forge.kind} token`,
        config.forge.kind,
        entry.path,
        config.forge.remote,
      ),
    )
    checks.push(forgeRemoteCheck(entry.path, config.forge.kind, config.forge.remote))
  } catch (err) {
    checks.push({
      name: `forge ${config.forge.kind}`,
      ok: false,
      detail: errMsg(err),
    })
  }

  checks.push(...harnessChecks(config))

  if (process.platform === 'linux') {
    const missing = ['bwrap', 'pasta'].filter(
      (bin) => Bun.which(bin, { PATH: process.env.PATH ?? '' }) === null,
    )
    checks.push({
      name: 'sandbox',
      ok: missing.length === 0,
      ...(missing.length === 0
        ? {}
        : {
            detail: `${missing.join(', ')} not on the server's PATH; agents need bwrap, setup and workflow Terminal steps need pasta (from passt)`,
          }),
    })
  }

  const worktreeRoot = expandTilde(config.repo.worktreeRoot)
  try {
    mkdirSync(worktreeRoot, { recursive: true })
    checks.push({ name: 'worktree root', ok: true, detail: worktreeRoot })
  } catch (err) {
    checks.push({
      name: 'worktree root',
      ok: false,
      detail: `${worktreeRoot}: ${errMsg(err)}`,
    })
  }

  return checks
}
