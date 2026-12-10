import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_ROLES,
  FALLBACK_MODELS,
  HARDCODED_EFFORTS,
  HARDCODED_MODELS,
  loadGlobalConfig,
  type ProfileConfig,
  writeGlobalConfig,
} from '@amagi/core'
import { NODE_PROTOCOL_VERSION } from '@amagi/core/node-protocol'
import { NodeRegistry } from '@amagi/core/node-registry'
import { type AppType, createApp } from './app.ts'
import { type TestWorkspaces, testWorkspaces } from './test-util.ts'

describe('profile settings', () => {
  const savedXdg = process.env.XDG_CONFIG_HOME
  const savedCache = process.env.XDG_CACHE_HOME
  let home: string
  let cacheDir: string
  let workspaces: TestWorkspaces
  let app: AppType
  const secret = 'operator-secret-for-tests'
  const profile: ProfileConfig = {
    profile_name: 'Careful',
    harness: 'codex',
    model: 'custom-model',
    effort: 'high',
  }
  const save = (body: unknown) =>
    app.request('/api/profiles', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'X-Amagi-Secret': secret },
      body: JSON.stringify(body),
    })

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'amagi-profiles-'))
    cacheDir = mkdtempSync(join(tmpdir(), 'amagi-profiles-cache-'))
    process.env.XDG_CONFIG_HOME = home
    process.env.XDG_CACHE_HOME = cacheDir
    workspaces = testWorkspaces([])
    app = createApp({ workspaces: workspaces.workspaces, secret })
  })

  afterEach(() => {
    workspaces.cleanup()
    rmSync(home, { recursive: true, force: true })
    rmSync(cacheDir, { recursive: true, force: true })
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = savedXdg
    if (savedCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = savedCache
  })

  test('saves profile groups and rejects ones naming a missing profile', async () => {
    expect((await save({ profiles: [profile] })).status).toBe(200)
    const saveGroups = (body: unknown) =>
      app.request('/api/profile-groups', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'X-Amagi-Secret': secret },
        body: JSON.stringify(body),
      })
    const group = { group_name: 'solo', roles: { Tester: 'Careful' } }
    const saved = await saveGroups({ roles: ['Tester'], profileGroups: [group] })
    expect(saved.status).toBe(200)
    expect(loadGlobalConfig()).toMatchObject({ roles: ['Tester'], profile_groups: [group] })

    const rejected = await saveGroups({
      roles: ['Tester'],
      profileGroups: [{ ...group, roles: { Tester: 'Gone' } }],
    })
    expect(rejected.status).toBe(400)
    expect(loadGlobalConfig().profile_groups).toEqual([group])
    expect((await save({ profiles: [] })).status).toBe(400)
  })

  test('lists, creates, edits and removes global profiles without a repository', async () => {
    expect(await (await app.request('/api/profiles')).json()).toEqual({
      profiles: [],
      roles: DEFAULT_ROLES,
      profileGroups: [],
      models: {
        claude: HARDCODED_MODELS.claude,
        codex: HARDCODED_MODELS.codex,
        opencode: [],
        omp: [],
        agy: FALLBACK_MODELS.agy ?? [],
      },
      efforts: HARDCODED_EFFORTS,
      modelSources: {
        claude: { source: 'builtin' },
        codex: { source: 'builtin' },
        opencode: { source: 'builtin' },
        omp: { source: 'builtin' },
        agy: { source: 'builtin' },
      },
    })
    writeGlobalConfig({ server: { port: 9876 } })
    const created = await save({ profiles: [profile] })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({ profiles: [profile] })
    expect(loadGlobalConfig()).toMatchObject({
      profiles: [profile],
      server: { port: 9876 },
    })

    const restarted = createApp({ workspaces: workspaces.workspaces, secret })
    expect(await (await restarted.request('/api/profiles')).json()).toMatchObject({
      profiles: [profile],
    })
    const renamed = { ...profile, profile_name: 'Quick', model: 'another-model', effort: 'low' }
    expect((await save({ profiles: [renamed] })).status).toBe(200)
    expect(loadGlobalConfig().profiles).toEqual([renamed])
    expect((await save({ profiles: [] })).status).toBe(200)
    expect(loadGlobalConfig().profiles).toEqual([])
  })

  test('trims fields and rejects invalid replacements without losing saved profiles', async () => {
    expect(
      (
        await save({
          profiles: [
            { ...profile, profile_name: ' Careful ', model: ' custom-model ', effort: ' high ' },
          ],
        })
      ).status,
    ).toBe(200)
    expect(loadGlobalConfig().profiles).toEqual([profile])
    for (const body of [
      {},
      { profiles: null },
      { profiles: [profile, { ...profile, profile_name: ' Careful ' }] },
      ...['profile_name', 'model', 'effort'].flatMap((field) => [
        { profiles: [{ ...profile, [field]: ' ' }] },
        {
          profiles: [Object.fromEntries(Object.entries(profile).filter(([key]) => key !== field))],
        },
      ]),
      { profiles: [{ ...profile, harness: 'unknown' }] },
    ]) {
      const response = await save(body)
      expect(response.status).toBe(400)
      expect(await response.json()).toHaveProperty('error')
      expect(loadGlobalConfig().profiles).toEqual([profile])
    }
  })

  test('accepts agy profiles, prefers online node models, and refreshes models.dev', async () => {
    const agyProfile: ProfileConfig = {
      profile_name: 'Antigravity',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      effort: 'high',
    }
    expect((await save({ profiles: [agyProfile] })).status).toBe(200)
    expect(loadGlobalConfig().profiles).toEqual([agyProfile])

    const nodes = new NodeRegistry(':memory:')
    nodes.register({ id: 'box-1', repos: ['repo1'], workers: ['w1'] }, () => {})
    nodes.hello('box-1', {
      version: NODE_PROTOCOL_VERSION,
      repos: ['repo1'],
      workers: [{ id: 'w1', kind: 'agy', ready: true }],
      slots: 1,
      models: {
        agy: ['gemini-4-ultra-account'],
        omp: ['openrouter/custom-model'],
      },
    })

    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          anthropic: { models: { 'claude-sonnet-6': { id: 'claude-sonnet-6' } } },
          openrouter: { models: { 'qwen/qwen3-coder': { id: 'qwen/qwen3-coder' } } },
        }),
        { status: 200 },
      )) as unknown as typeof fetch

    const nodeApp = createApp({
      workspaces: workspaces.workspaces,
      secret,
      nodes,
      modelsFetch: fakeFetch,
      listLocalModels: async () => [],
    })
    const initial = (await (await nodeApp.request('/api/profiles')).json()) as {
      models: Record<string, string[]>
      modelSources: Record<string, { source: string; nodeIds?: string[] }>
    }
    expect(initial.models.agy).toEqual(['gemini-4-ultra-account'])
    expect(initial.modelSources.agy).toEqual({ source: 'node', nodeIds: ['box-1'] })
    expect(initial.models.omp).toEqual(['openrouter/custom-model'])

    const refreshed = await nodeApp.request('/api/profiles/models/refresh', {
      method: 'POST',
      headers: { 'X-Amagi-Secret': secret },
    })
    expect(refreshed.status).toBe(200)
    const refreshedBody = (await refreshed.json()) as {
      models: Record<string, string[]>
      modelSources: Record<string, { source: string; nodeIds?: string[] }>
    }
    expect(refreshedBody.models.claude).toContain('claude-sonnet-6')
    expect(refreshedBody.modelSources.claude).toEqual({ source: 'models.dev' })
    expect(refreshedBody.models.opencode).toContain('openrouter/qwen/qwen3-coder')
    // Node-reported models still win over models.dev.
    expect(refreshedBody.models.omp).toEqual(['openrouter/custom-model'])
    expect(refreshedBody.modelSources.omp).toEqual({ source: 'node', nodeIds: ['box-1'] })
    nodes.close()
  })
})
