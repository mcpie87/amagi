import {
  accessSync,
  constants as fsConstants,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import {
  addForgeCredential,
  errMsg,
  expandTilde,
  ForgeKind,
  forgeTokenStates,
  type GitIdentity,
  hasPinnedForgeRemote,
  hasStaleMaxParallel,
  LibnotifyNotifier,
  listForgeCredentials,
  loadConfig,
  NtfyNotifier,
  pickForgeCredential,
  removeForgeCredential,
  updateForgeCredential,
  type Workspaces,
  writeConfig,
} from '@amagi/core'
import { Hono } from 'hono'
import { resolveSetup, resolveWorkspace, valid } from './route-utils.ts'
import {
  ForgeCredentialCreateBody,
  ForgeCredentialParam,
  ForgeCredentialUpdateBody,
  GitIdentityBody,
  ParticipationBody,
  RepoParam,
  SettingsBody,
} from './schemas.ts'

export function validateGitIdentity(identity: GitIdentity | null): GitIdentity | null {
  if (identity === null) return null
  if (identity.mode === 'path') {
    const file = resolve(expandTilde(identity.value))
    try {
      accessSync(file, fsConstants.R_OK)
      if (!statSync(file).isFile()) throw new Error('not a file')
    } catch {
      throw new Error(`gitconfig file is not readable: ${file}`)
    }
    return { mode: 'path', value: file }
  }
  const dir = mkdtempSync(`${tmpdir()}/amagi-gitconfig-`)
  const file = `${dir}/identity.gitconfig`
  try {
    writeFileSync(file, identity.value)
    const result = Bun.spawnSync(['git', 'config', '--file', file, '--list'], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0)
      throw new Error(result.stderr.toString().trim() || 'invalid gitconfig')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return identity
}

function gitRemotes(root: string): string[] {
  try {
    const result = Bun.spawnSync(['git', 'remote'], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    return result.exitCode === 0 ? result.stdout.toString().split('\n').filter(Boolean) : []
  } catch {
    return []
  }
}

export type FleetRouteDeps = {
  workspaces: Workspaces
  validateGitIdentity: (identity: GitIdentity | null) => GitIdentity | null
}

function settingsBody(ws: ReturnType<typeof resolveSetup>, remotes: string[]) {
  return {
    autoQueue: false,
    epicCloseEnabled: ws.config.watchers.epicClose.enabled,
    epicCloseAvailable: ws.config.tracker.kind === 'beads',
    ntfyTopic: ws.config.notify.ntfyTopic,
    ntfyServer: ws.config.notify.ntfyServer,
    desktopFailureAlerts: ws.config.notify.desktopFailureAlerts,
    reviewMaxRounds: ws.config.review.maxRounds,
    forgeKind: ws.config.forge.kind,
    forgeRemote: ws.config.forge.remote,
    forgeRemotePinned: hasPinnedForgeRemote(ws.root),
    remotes,
    forgeCredentials: forgeTokenStates(ws.root),
  }
}

export function createFleetRoutes({ workspaces, validateGitIdentity }: FleetRouteDeps) {
  return new Hono()
    .get('/api/repos/:repo/settings', valid('param', RepoParam), (c) => {
      const ws = resolveSetup(workspaces, c.req.valid('param').repo)
      return c.json({
        ...settingsBody(ws, gitRemotes(ws.root)),
        staleMaxParallel: hasStaleMaxParallel(ws.root),
      })
    })

    .patch(
      '/api/repos/:repo/settings',
      valid('param', RepoParam),
      valid('json', SettingsBody),
      (c) => {
        const { repo } = c.req.valid('param')
        const ws = resolveSetup(workspaces, repo)
        const {
          epicCloseEnabled,
          ntfyTopic,
          ntfyServer,
          desktopFailureAlerts,
          reviewMaxRounds,
          forgeKind,
          forgeRemote,
          forgeCredentials,
        } = c.req.valid('json')
        const remotes = gitRemotes(ws.root)
        if (forgeRemote != null && !remotes.includes(forgeRemote)) {
          return c.json({ error: `no git remote named ${forgeRemote}` }, 400)
        }
        const known = listForgeCredentials()
        for (const kind of ForgeKind.options) {
          const id = forgeCredentials?.[kind]
          if (id != null && !known.some((cred) => cred.id === id && cred.kind === kind)) {
            return c.json({ error: `unknown ${kind} credential ${id}` }, 400)
          }
        }
        for (const kind of ForgeKind.options) {
          const id = forgeCredentials?.[kind]
          if (id !== undefined) pickForgeCredential(ws.root, kind, id)
        }
        writeConfig(ws.root, {
          ...(epicCloseEnabled === undefined
            ? {}
            : { watchers: { epicClose: { enabled: epicCloseEnabled } } }),
          ...(forgeKind === undefined && forgeRemote === undefined
            ? {}
            : {
                forge: {
                  ...(forgeKind === undefined ? {} : { kind: forgeKind }),
                  remote: forgeRemote ?? null,
                },
              }),
          ...(ntfyTopic === undefined &&
          ntfyServer === undefined &&
          desktopFailureAlerts === undefined
            ? {}
            : {
                notify: {
                  ...(ntfyTopic === undefined ? {} : { ntfyTopic }),
                  ...(ntfyServer === undefined ? {} : { ntfyServer }),
                  ...(desktopFailureAlerts === undefined ? {} : { desktopFailureAlerts }),
                },
              }),
          ...(reviewMaxRounds === undefined ? {} : { review: { maxRounds: reviewMaxRounds } }),
        })
        if (epicCloseEnabled !== undefined) ws.config.watchers.epicClose.enabled = epicCloseEnabled
        if (ntfyTopic !== undefined) ws.config.notify.ntfyTopic = ntfyTopic
        if (ntfyServer !== undefined) ws.config.notify.ntfyServer = ntfyServer
        if (desktopFailureAlerts !== undefined) {
          ws.config.notify.desktopFailureAlerts = desktopFailureAlerts
        }
        if (reviewMaxRounds !== undefined) ws.config.review.maxRounds = reviewMaxRounds
        if (
          forgeKind !== undefined ||
          forgeRemote !== undefined ||
          forgeCredentials !== undefined
        ) {
          const { kind, remote } = loadConfig(ws.root).config.forge
          ws.config.forge.kind = kind
          ws.config.forge.remote = remote
        }
        return c.json(settingsBody(ws, remotes))
      },
    )

    .get('/api/forge-credentials', (c) => c.json({ credentials: listForgeCredentials() }))

    .post('/api/forge-credentials', valid('json', ForgeCredentialCreateBody), (c) => {
      const { kind, name, token, url } = c.req.valid('json')
      return c.json(addForgeCredential(kind, name, token, url ?? null))
    })

    .patch(
      '/api/forge-credentials/:id',
      valid('param', ForgeCredentialParam),
      valid('json', ForgeCredentialUpdateBody),
      (c) => {
        const credential = updateForgeCredential(c.req.valid('param').id, c.req.valid('json'))
        return credential === null
          ? c.json({ error: 'unknown credential' }, 404)
          : c.json(credential)
      },
    )

    .delete('/api/forge-credentials/:id', valid('param', ForgeCredentialParam), (c) =>
      removeForgeCredential(c.req.valid('param').id)
        ? c.json({ ok: true })
        : c.json({ error: 'unknown credential' }, 404),
    )

    .post('/api/repos/:repo/settings/test-desktop', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      resolveWorkspace(workspaces, repo)
      try {
        await new LibnotifyNotifier().notify('Amagi desktop test', 'Desktop notifications work.')
        return c.json({ ok: true })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 500)
      }
    })

    .post('/api/repos/:repo/settings/test-ntfy', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const { ntfyTopic, ntfyServer } = ws.config.notify
      if (!ntfyTopic) return c.json({ error: 'Configure an ntfy topic first' }, 400)
      try {
        await new NtfyNotifier(ntfyTopic, ntfyServer).notify(
          'Amagi ntfy test',
          'ntfy notifications work.',
        )
        return c.json({ ok: true })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 500)
      }
    })

    .patch(
      '/api/repos/:repo/participation',
      valid('param', RepoParam),
      valid('json', ParticipationBody),
      async (c) => {
        const { repo } = c.req.valid('param')
        const body = c.req.valid('json')
        const existing = workspaces.list().find((e) => e.key === repo)
        if (existing === undefined) return c.json({ error: `unknown repository ${repo}` }, 404)
        if (
          (body.workers === true && !existing.workers) ||
          (body.watchers === true && !existing.watchers)
        ) {
          const blockers = (await workspaces.diagnose(existing)).filter(
            (check) => !check.ok && !check.advisory,
          )
          if (blockers.length > 0)
            return c.json(
              { error: 'Resolve readiness problems before activating this repository', blockers },
              409,
            )
        }
        const participation = {
          ...(body.workers === undefined ? {} : { workers: body.workers }),
          ...(body.watchers === undefined ? {} : { watchers: body.watchers }),
        }
        if (!workspaces.updateParticipation(repo, participation)) {
          return c.json({ error: `unknown repository ${repo}` }, 404)
        }
        const entry = workspaces.list().find((e) => e.key === repo)
        return c.json({ workers: entry?.workers ?? false, watchers: entry?.watchers ?? false })
      },
    )

    .get('/api/repos/:repo/git-identity', valid('param', RepoParam), (c) => {
      const { repo } = c.req.valid('param')
      const entry = workspaces.list().find((candidate) => candidate.key === repo)
      if (entry === undefined) return c.json({ error: `unknown repository ${repo}` }, 404)
      return c.json({ gitIdentity: entry.gitIdentity })
    })

    .patch(
      '/api/repos/:repo/git-identity',
      valid('param', RepoParam),
      valid('json', GitIdentityBody),
      (c) => {
        const { repo } = c.req.valid('param')
        let gitIdentity: GitIdentity | null
        try {
          gitIdentity = validateGitIdentity(c.req.valid('json'))
        } catch (err) {
          return c.json({ error: errMsg(err) }, 400)
        }
        if (!workspaces.updateGitIdentity(repo, gitIdentity)) {
          return c.json({ error: `unknown repository ${repo}` }, 404)
        }
        return c.json({ gitIdentity })
      },
    )
}
