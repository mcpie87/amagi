import {
  errMsg,
  HARDCODED_EFFORTS,
  loadConfig,
  loadGlobalConfig,
  makeHarness,
  refreshLocalCliModels,
  refreshModelsDev,
  resolveModelCatalog,
  setHarnessProcessCap,
  type Workspace,
  type Workspaces,
  writeGlobalConfig,
} from '@amagi/core'
import type { NodeRegistry } from '@amagi/core/node-registry'
import { Hono } from 'hono'
import { valid } from './route-utils.ts'
import { ProcessCapUpdateBody, ProfileGroupsUpdateBody, ProfilesUpdateBody } from './schemas.ts'

export type ProfileRouteDeps = {
  workspaces: Workspaces
  nodes?: NodeRegistry | undefined
  modelsFetch?: typeof fetch | undefined
  listLocalModels?: ((kind: 'opencode' | 'omp' | 'agy') => Promise<string[]>) | undefined
}

export function createProfileRoutes({
  workspaces,
  nodes,
  modelsFetch,
  listLocalModels,
}: ProfileRouteDeps) {
  /** Validates a global patch against every repo, persists it, then applies it live. */
  const applyGlobalPatch = (
    patch: Parameters<typeof writeGlobalConfig>[0],
    apply: (config: Workspace['config']) => void,
  ): string | null => {
    try {
      loadGlobalConfig(patch)
      for (const entry of workspaces.list()) loadConfig(entry.path, { globalPatch: patch })
    } catch (err) {
      return errMsg(err)
    }
    writeGlobalConfig(patch)
    for (const entry of workspaces.list()) {
      const lookup = workspaces.lookup(entry.key)
      if (lookup.status !== 'ready') continue
      apply(lookup.workspace.config)
    }
    return null
  }
  return new Hono()
    .get('/api/profiles', (c) => {
      const { models, sources } = resolveModelCatalog({ nodeModels: nodes?.reportedModels() })
      const { profiles, roles, profile_groups } = loadGlobalConfig()
      return c.json({
        profiles,
        roles,
        profileGroups: profile_groups,
        models,
        efforts: HARDCODED_EFFORTS,
        modelSources: sources,
      })
    })

    .post('/api/profiles/models/refresh', async (c) => {
      const cliKinds = ['opencode', 'omp', 'agy'] as const
      const listLocal = (kind: (typeof cliKinds)[number]) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const promise = (
          listLocalModels ??
          ((k: (typeof cliKinds)[number]) =>
            makeHarness({ kind: k, permissions: 'workspace-write', extraArgs: [] }).listModels())
        )(kind)
        return Promise.race([
          promise,
          new Promise<string[]>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${kind} models listing timed out`)), 5_000)
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })
      }
      const [, modelsDev] = await Promise.all([
        Promise.all(cliKinds.map((kind) => refreshLocalCliModels(kind, () => listLocal(kind)))),
        refreshModelsDev({
          force: true,
          ...(modelsFetch === undefined ? {} : { fetch: modelsFetch }),
        }),
      ])
      const { models, sources } = resolveModelCatalog({
        nodeModels: nodes?.reportedModels(),
        modelsDev,
      })
      return c.json({
        models,
        efforts: HARDCODED_EFFORTS,
        modelSources: sources,
      })
    })

    .put('/api/profiles', valid('json', ProfilesUpdateBody), (c) => {
      const { profiles } = c.req.valid('json')
      const error = applyGlobalPatch({ profiles }, (config) => {
        config.profiles = profiles
      })
      if (error !== null) return c.json({ error }, 400)
      return c.json({ profiles })
    })

    .put('/api/profile-groups', valid('json', ProfileGroupsUpdateBody), (c) => {
      const { roles, profileGroups } = c.req.valid('json')
      const patch = { roles, profile_groups: profileGroups }
      const error = applyGlobalPatch(patch, (config) => {
        config.roles = roles
        config.profile_groups = profileGroups
      })
      if (error !== null) return c.json({ error }, 400)
      return c.json({ roles, profileGroups })
    })

    .get('/api/harness-process-cap', (c) =>
      c.json({ maxProcesses: loadGlobalConfig().harness.maxProcesses }),
    )

    .put('/api/harness-process-cap', valid('json', ProcessCapUpdateBody), (c) => {
      const { maxProcesses } = c.req.valid('json')
      writeGlobalConfig({ harness: { maxProcesses } })
      setHarnessProcessCap(maxProcesses)
      return c.json({ maxProcesses })
    })
}
