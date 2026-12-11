import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, repoConfigPath } from '@amagi/core'
import { h, operatorApp, postJson, reqJson, stubRunner } from './app-test-fixture.ts'
import { testWorkspaces } from './test-util.ts'

afterEach(() => {
  h.ws.cleanup()
})

describe('repository activation', () => {
  beforeEach(() => {
    h.ws = testWorkspaces(['repo1', 'repo2'])
    h.store = h.ws.store('repo1')
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('opens a workspace without a legacy checks section', () => {
    const entry = h.ws.workspaces.list().find((repo) => repo.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing')
    writeFileSync(join(entry.path, '.amagi', 'config.toml'), '[repo]\nbaseBranch = "custom"\n')
    h.ws.workspaces.close()
    expect(h.ws.workspaces.get('repo1')?.config.repo.baseBranch).toBe('custom')
  })

  test('activation checks readiness before persisting participation', async () => {
    h.ws.workspaces.updateParticipation('repo1', { workers: false, watchers: false })
    h.ws.workspaces.diagnose = async () => [{ name: 'config', ok: false, detail: 'Invalid config' }]
    const activate = () =>
      reqJson('PATCH', '/api/repos/repo1/participation', { workers: true, watchers: true })
    expect((await activate()).status).toBe(409)
    expect(h.ws.workspaces.list().find((entry) => entry.key === 'repo1')).toMatchObject({
      workers: false,
      watchers: false,
    })
    h.ws.workspaces.diagnose = async () => [{ name: 'config', ok: true }]
    expect((await activate()).status).toBe(200)
    expect(h.ws.workspaces.list().find((entry) => entry.key === 'repo1')).toMatchObject({
      workers: true,
      watchers: true,
    })
  })
})
describe('repo settings endpoints', () => {
  const patch = (repo: string, body: object) =>
    reqJson('PATCH', `/api/repos/${repo}/settings`, body)
  const patchIdentity = (repo: string, body: unknown) =>
    reqJson('PATCH', `/api/repos/${repo}/git-identity`, body)

  beforeEach(() => {
    h.ws = testWorkspaces(['repo1', 'repo2'])
    h.store = h.ws.store('repo1')
    h.app = operatorApp({ workspaces: h.ws.workspaces })
  })

  test('GET returns the auto-queue and ntfy settings and stale maxParallel notice flag', async () => {
    const res = await h.app.request('/api/repos/repo1/settings')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      autoQueue: false,
      epicCloseEnabled: true,
      epicCloseAvailable: true,
      ntfyTopic: null,
      ntfyServer: 'https://ntfy.sh',
      desktopFailureAlerts: false,
      reviewMaxRounds: 3,
      staleMaxParallel: false,
      forgeKind: 'github',
      forgeRemote: 'origin',
      forgeRemotePinned: false,
      remotes: expect.any(Array),
      forgeCredentials: expect.any(Object),
    })
  })

  test('PATCH persists epic closure per repository and updates the workspace config', async () => {
    const res = await patch('repo1', { epicCloseEnabled: false })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      epicCloseEnabled: false,
      epicCloseAvailable: true,
    })
    expect(h.ws.workspaces.get('repo1')?.config.watchers.epicClose.enabled).toBe(false)
    expect(h.ws.workspaces.get('repo2')?.config.watchers.epicClose.enabled).toBe(true)
    const entry = h.ws.workspaces.list().find((candidate) => candidate.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing from registry')
    expect(loadConfig(entry.path).config.watchers.epicClose.enabled).toBe(false)
    expect(await (await h.app.request('/api/repos/repo2/settings')).json()).toMatchObject({
      epicCloseEnabled: true,
    })
  })

  test('PATCH cannot enable auto-queue or persist accompanying settings', async () => {
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    const configPath = repoConfigPath(workspace.root)
    const before = readFileSync(configPath, 'utf8')
    const res = await patch('repo1', { autoQueue: true, epicCloseEnabled: false })
    expect(res.status).toBe(400)
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(await (await h.app.request('/api/repos/repo1/settings')).json()).toMatchObject({
      autoQueue: false,
      epicCloseEnabled: true,
    })
  })

  test('PATCH picks the forge remote only among the repo remotes', async () => {
    const entry = h.ws.workspaces.list().find((e) => e.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing from registry')
    mkdirSync(entry.path, { recursive: true })
    Bun.spawnSync(['git', 'init', '-q'], { cwd: entry.path })
    Bun.spawnSync(['git', 'remote', 'add', 'gitlab', 'git@gitlab.com:me/h.app.git'], {
      cwd: entry.path,
    })
    expect((await patch('repo1', { forgeRemote: 'nope' })).status).toBe(400)
    const res = await patch('repo1', { forgeRemote: 'gitlab' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ forgeRemote: 'gitlab', remotes: ['gitlab'] })
    expect(loadConfig(entry.path).config.forge.remote).toBe('gitlab')
  })

  test('PATCH switching the forge unpins the remote and matches it to the new forge', async () => {
    const entry = h.ws.workspaces.list().find((e) => e.key === 'repo1')
    if (entry === undefined) throw new Error('repo1 missing from registry')
    const savedState = process.env.XDG_STATE_HOME
    // Credential URLs decide the forge host, so the operator's token h.store must not leak in.
    process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), 'amagi-state-'))
    try {
      mkdirSync(entry.path, { recursive: true })
      Bun.spawnSync(['git', 'init', '-q'], { cwd: entry.path })
      Bun.spawnSync(['git', 'remote', 'add', 'origin', 'git@github.com:me/h.app.git'], {
        cwd: entry.path,
      })
      Bun.spawnSync(['git', 'remote', 'add', 'lab', 'git@gitlab.com:me/h.app.git'], {
        cwd: entry.path,
      })
      expect(await (await patch('repo1', { forgeRemote: 'origin' })).json()).toMatchObject({
        forgeRemote: 'origin',
        forgeRemotePinned: true,
      })
      expect(await (await patch('repo1', { forgeKind: 'gitlab' })).json()).toMatchObject({
        forgeKind: 'gitlab',
        forgeRemote: 'lab',
        forgeRemotePinned: false,
      })
      expect(h.ws.workspaces.get('repo1')?.config.forge.remote).toBe('lab')
    } finally {
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
    }
  })

  test('PATCH persists ntfy settings and applies them to the workspace', async () => {
    const res = await patch('repo1', {
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      autoQueue: false,
      epicCloseEnabled: true,
      epicCloseAvailable: true,
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
      desktopFailureAlerts: false,
      reviewMaxRounds: 3,
      forgeKind: 'github',
      forgeRemote: 'origin',
      forgeRemotePinned: false,
      remotes: expect.any(Array),
      forgeCredentials: expect.any(Object),
    })
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    expect(workspace.config.notify.ntfyTopic).toBe('queue-alerts')
    expect(loadConfig(workspace.root).config.notify).toMatchObject({
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
    })
    expect((await patch('repo1', { epicCloseEnabled: false })).status).toBe(200)
    expect(loadConfig(workspace.root).config.notify).toMatchObject({
      ntfyTopic: 'queue-alerts',
      ntfyServer: 'https://ntfy.example',
    })
    expect((await patch('repo1', { ntfyTopic: '' })).status).toBe(200)
    expect(loadConfig(workspace.root).config.notify).toMatchObject({
      ntfyTopic: '',
      ntfyServer: 'https://ntfy.example',
    })
    expect(loadConfig(workspace.root).config.watchers.epicClose.enabled).toBe(false)
    expect((await patch('repo1', { ntfyServer: '' })).status).toBe(400)
  })

  test('PATCH persists the desktop failure alert setting for this repository', async () => {
    const res = await patch('repo1', { desktopFailureAlerts: true })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ desktopFailureAlerts: true })
    expect(h.ws.workspaces.get('repo1')?.config.notify.desktopFailureAlerts).toBe(true)
    expect(h.ws.workspaces.get('repo2')?.config.notify.desktopFailureAlerts).toBe(false)
    expect(await (await h.app.request('/api/repos/repo1/settings')).json()).toMatchObject({
      desktopFailureAlerts: true,
    })
  })

  test('PATCH persists the maximum review rounds and updates the workspace config', async () => {
    const res = await patch('repo1', { reviewMaxRounds: 5 })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ reviewMaxRounds: 5 })
    expect(h.ws.workspaces.get('repo1')?.config.review.maxRounds).toBe(5)
    const workspace = h.ws.workspaces.get('repo1')
    if (workspace === null) throw new Error('repo1 missing')
    expect(loadConfig(workspace.root).config.review.maxRounds).toBe(5)
    expect((await patch('repo1', { reviewMaxRounds: 0 })).status).toBe(400)
  })

  test('test-ntfy sends to the saved topic and rejects an unset topic', async () => {
    const originalFetch = globalThis.fetch
    const requests: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      requests.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    try {
      expect(
        (await h.app.request('/api/repos/repo1/settings/test-ntfy', { method: 'POST' })).status,
      ).toBe(400)
      await patch('repo1', { ntfyTopic: 'saved-topic' })
      const response = await postJson('/api/repos/repo1/settings/test-ntfy')
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      expect(requests).toEqual(['https://ntfy.sh/saved-topic'])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('PATCH switches the PR forge and picks shared credentials without exposing them', async () => {
    const savedState = process.env.XDG_STATE_HOME
    const tokenVars = ['GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN']
    const savedEnv = Object.fromEntries(tokenVars.map((name) => [name, process.env[name]]))
    const state = mkdtempSync(join(tmpdir(), 'amagi-forge-state-'))
    process.env.XDG_STATE_HOME = state
    for (const name of tokenVars) delete process.env[name]
    try {
      const created = await postJson('/api/forge-credentials', {
        kind: 'gitlab',
        name: 'bot',
        token: 'glpat-secret',
      })
      expect(created.status).toBe(200)
      const bot = (await created.json()) as { id: string }
      await postJson('/api/forge-credentials', {
        kind: 'gitlab',
        name: 'other',
        token: 'glpat-other',
      })
      const res = await patch('repo1', {
        forgeKind: 'gitlab',
        forgeCredentials: { gitlab: bot.id },
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body).toMatchObject({
        forgeKind: 'gitlab',
        forgeRemote: 'origin',
        forgeRemotePinned: false,
        remotes: expect.any(Array),
        forgeCredentials: {
          github: { credential: null, source: null },
          gitlab: { credential: bot.id, source: 'picked' },
        },
      })
      expect(JSON.stringify(body)).not.toContain('glpat-')
      const listed = await (await h.app.request('/api/forge-credentials')).text()
      expect(listed).toContain('bot')
      expect(listed).not.toContain('glpat-')
      const workspace = h.ws.workspaces.get('repo1')
      if (workspace === null) throw new Error('repo1 missing')
      expect(workspace.config.forge.kind).toBe('gitlab')
      expect(loadConfig(workspace.root).config.forge.kind).toBe('gitlab')
      expect(readFileSync(repoConfigPath(workspace.root), 'utf8')).not.toContain('glpat-')
      expect(h.ws.workspaces.get('repo2')?.config.forge.kind).toBe('github')

      expect((await patch('repo1', { forgeCredentials: { github: bot.id } })).status).toBe(400)
      expect(
        (await h.app.request(`/api/forge-credentials/${bot.id}`, { method: 'DELETE' })).status,
      ).toBe(200)
      expect(await (await h.app.request('/api/repos/repo1/settings')).json()).toMatchObject({
        forgeCredentials: { gitlab: { source: 'only' } },
      })
      expect((await patch('repo1', { forgeKind: 'bitbucket' })).status).toBe(400)
    } finally {
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      if (savedState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = savedState
      rmSync(state, { recursive: true, force: true })
    }
  })

  test('PATCH rejects an empty body', async () => {
    expect((await patch('repo1', {})).status).toBe(400)
  })

  test('PATCH rejects unknown settings instead of persisting a worker count', async () => {
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner(),
      runnerRepo: 'repo1',
    })
    expect((await patch('repo1', { maxParallel: 3 })).status).toBe(400)
  })

  test('404s for an unknown repo', async () => {
    expect((await h.app.request('/api/repos/nope/settings')).status).toBe(404)
  })

  test('persists inline identities and rejects invalid gitconfig text', async () => {
    expect(await (await h.app.request('/api/repos/repo1/git-identity')).json()).toEqual({
      gitIdentity: null,
    })
    const identity = {
      mode: 'inline' as const,
      value: '[user]\n\tname = Test\n\temail = test@example.com\n',
    }
    const saved = await patchIdentity('repo1', identity)
    expect({ status: saved.status, body: await saved.text() }).toEqual({
      status: 200,
      body: JSON.stringify({ gitIdentity: identity }),
    })
    expect(h.ws.workspaces.list().find((entry) => entry.key === 'repo1')?.gitIdentity).toEqual(
      identity,
    )

    const invalid = await patchIdentity('repo1', { mode: 'inline', value: '[user\nname = bad' })
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error).toMatch(/bad config line|invalid/i)
  })

  test('rejects a missing path and accepts a readable gitconfig file', async () => {
    const missing = await patchIdentity('repo1', {
      mode: 'path',
      value: join(tmpdir(), 'amagi-missing-identity.gitconfig'),
    })
    expect(missing.status).toBe(400)

    const dir = mkdtempSync(join(tmpdir(), 'amagi-identity-'))
    try {
      const file = join(dir, 'identity.gitconfig')
      writeFileSync(file, '[user]\nname = Test\n')
      const valid = await patchIdentity('repo1', { mode: 'path', value: file })
      expect(valid.status).toBe(200)
      expect(await valid.json()).toEqual({ gitIdentity: { mode: 'path', value: file } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
describe('fleet endpoints', () => {
  const savedXdg = process.env.XDG_CONFIG_HOME
  let home: string

  const send = (method: string, path: string, body?: unknown) =>
    h.app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'amagi-fleet-home-'))
    process.env.XDG_CONFIG_HOME = home
    h.ws = testWorkspaces(['repo1', 'repo2'])
    h.store = h.ws.store('repo1')
    h.app = operatorApp({
      workspaces: h.ws.workspaces,
      runner: stubRunner({ status: { fleet: [] } }),
      runnerRepo: 'repo1',
    })
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = savedXdg
  })

  test('participation flags persist and show on the repo list', async () => {
    const res = await send('PATCH', '/api/repos/repo1/participation', { workers: false })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ workers: false, watchers: true })
    await send('PATCH', '/api/repos/repo2/participation', { watchers: false })
    const repos = (await (await h.app.request('/api/repos')).json()) as {
      key: string
      workers: boolean
      watchers: boolean
    }[]
    expect(repos.map(({ key, workers, watchers }) => ({ key, workers, watchers }))).toEqual([
      { key: 'repo1', workers: false, watchers: true },
      { key: 'repo2', workers: true, watchers: false },
    ])
    expect((await send('PATCH', '/api/repos/nope/participation', { workers: true })).status).toBe(
      404,
    )
  })
})
