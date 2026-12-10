import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activeReviewerConfig,
  Config,
  hasPinnedForgeRemote,
  hasStaleMaxParallel,
  loadConfig,
  loadGlobalConfig,
  type ProfileConfig,
  resolveGroupProfile,
  resolveProfileHarness,
  reviewerHarnessConfig,
  severityAtOrAbove,
  writeConfig,
  writeGlobalConfig,
} from './config.ts'

let home: string
let repo: string
const savedXdg = process.env.XDG_CONFIG_HOME
const savedPath = process.env.PATH
const savedState = process.env.XDG_STATE_HOME

const writeGlobal = (toml: string) => {
  mkdirSync(join(home, 'amagi'), { recursive: true })
  writeFileSync(join(home, 'amagi', 'config.toml'), toml)
}

const writeRepo = (toml: string) => {
  mkdirSync(join(repo, '.amagi'), { recursive: true })
  writeFileSync(join(repo, '.amagi', 'config.toml'), toml)
}

const loadRepoConfig = () => loadConfig(repo)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'amagi-cfg-'))
  repo = mkdtempSync(join(tmpdir(), 'amagi-repo-'))
  process.env.XDG_CONFIG_HOME = home
  process.env.XDG_STATE_HOME = home
})

afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
  if (savedPath === undefined) delete process.env.PATH
  else process.env.PATH = savedPath
  if (savedState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = savedState
  rmSync(home, { recursive: true, force: true })
  rmSync(repo, { recursive: true, force: true })
})

describe('loadConfig', () => {
  test('works with no files at all', () => {
    const { config, sources } = loadRepoConfig()
    expect(sources).toEqual([])
    expect(config.tracker.kind).toBe('beads')
    expect(config.forge.kind).toBe('github')
    expect(config.harness.implement.kind).toBe('claude')
    expect(config.review).toEqual({
      enabled: false,
      maxRounds: 3,
      threshold: 'major',
      finalPass: false,
      maxTokens: 2_000_000,
      lenses: [],
    })
    expect(config.watchers).toMatchObject({
      epicClose: { enabled: true },
      beadsGc: { enabled: true },
    })
    expect(config.loop.questionTimeoutSec).toBe(540)
    expect(config.loop.questionParkTimeoutSec).toBe(3600)
    expect(config.loop.epicCloseIntervalSec).toBe(300)
    expect(config.loop.beadsGcIntervalSec).toBe(3600)
    expect(config.loop.contextWarnTokens).toBe(160_000)
    expect(config.loop.contextMaxTokens).toBe(200_000)
    expect(config.loop.contextMaxRestarts).toBe(1)
    expect(config.loop.contextOverrides).toEqual({})
    expect(config.loop.maxRunMinutes).toBe(0)
    expect(config.loop.maxCostUsd).toBe(0)
  })

  test('ignores legacy check settings at both layers without rewriting either file', () => {
    const globalToml = '[checks]\ncommands = ["make verify"]\n'
    const repoToml = '[loop]\nmaxCheckRounds = -1\n\n[checks]\ncommands = ["python smoke.py"]\n'
    writeGlobal(globalToml)
    writeRepo(repoToml)
    const { config } = loadRepoConfig()
    expect(config).not.toHaveProperty('checks')
    expect(config.loop).not.toHaveProperty('maxCheckRounds')
    expect(loadGlobalConfig()).not.toHaveProperty('checks')
    expect(readFileSync(join(home, 'amagi', 'config.toml'), 'utf8')).toBe(globalToml)
    expect(readFileSync(join(repo, '.amagi', 'config.toml'), 'utf8')).toBe(repoToml)
  })

  test('the question timeout stays under the 600s harness Bash cap', () => {
    expect(loadRepoConfig().config.loop.questionTimeoutSec).toBeLessThan(600)
  })

  test('stale maxParallel is ignored while other config resolves', () => {
    writeGlobal('[forge]\nkind = "github"\n\n[loop]\nmaxParallel = 4\n')
    writeRepo('[forge]\nkind = "forgejo"\n')
    const { config, sources } = loadRepoConfig()
    expect(config.forge.kind).toBe('forgejo')
    expect(hasStaleMaxParallel(repo)).toBe(true)
    expect(sources).toHaveLength(2)
  })

  test('arrays are replaced wholesale, not merged', () => {
    writeGlobal('[review]\nlenses = ["bun test", "bun lint"]\n')
    writeRepo('[review]\nlenses = ["just check"]\n')
    expect(loadRepoConfig().config.review.lenses).toEqual(['just check'])
  })

  test('worktreeRoot is tilde expanded', () => {
    writeRepo('[repo]\nworktreeRoot = "~/wt"\n')
    const root = loadRepoConfig().config.repo.worktreeRoot
    expect(root.startsWith('~')).toBe(false)
    expect(root.endsWith('/wt')).toBe(true)
  })

  test('harness permissions default to the narrow setting', () => {
    expect(loadRepoConfig().config.harness.implement.permissions).toBe('workspace-write')
  })

  test('repo persona defaults to none', () => {
    expect(loadRepoConfig().config.repo.persona).toBeNull()
  })

  test('accepts a repo persona', () => {
    writeRepo('[repo]\npersona = "agent-chise"\n')
    expect(loadRepoConfig().config.repo.persona).toBe('agent-chise')
  })

  test('an unset forge remote is the one pointing at the selected forge', () => {
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repo })
    Bun.spawnSync(['git', 'remote', 'add', 'origin', 'git@github.com:me/app.git'], { cwd: repo })
    Bun.spawnSync(['git', 'remote', 'add', 'lab', 'ssh://git@gitlab.com:2222/me/app.git'], {
      cwd: repo,
    })
    writeRepo('[forge]\nkind = "gitlab"\n')
    expect(loadRepoConfig().config.forge.remote).toBe('lab')
    expect(hasPinnedForgeRemote(repo)).toBe(false)
    writeRepo('[forge]\nkind = "github"\n')
    expect(loadRepoConfig().config.forge.remote).toBe('origin')
    writeRepo('[forge]\nkind = "forgejo"\n')
    expect(loadRepoConfig().config.forge.remote).toBe('origin')
    writeRepo('[forge]\nkind = "gitlab"\nremote = "origin"\n')
    expect(loadRepoConfig().config.forge.remote).toBe('origin')
    expect(hasPinnedForgeRemote(repo)).toBe(true)
  })

  test('accepts omp as a harness kind', () => {
    writeRepo('[harness.implement]\nkind = "omp"\n')
    expect(loadRepoConfig().config.harness.implement.kind).toBe('omp')
  })

  test('accepts a per-harness binary override', () => {
    writeRepo('[harness.implement]\nkind = "opencode"\nbin = "opencode-unconfined"\n')
    expect(loadRepoConfig().config.harness.implement.bin).toBe('opencode-unconfined')
  })

  test('accepts a harness bin given as an argv prefix, but not an empty one', () => {
    writeRepo(
      '[harness.implement]\nkind = "claude"\nbin = ["bwrap", "--ro-bind", "/", "/", "claude"]\n',
    )
    expect(loadRepoConfig().config.harness.implement.bin).toEqual([
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      'claude',
    ])
    writeRepo('[harness.implement]\nkind = "claude"\nbin = []\n')
    expect(() => loadRepoConfig()).toThrow(/bin/)
  })

  test('repo review harness settings override the fleet settings', () => {
    writeGlobal('[review.harness]\nkind = "codex"\nmodel = "global-review"\n')
    writeRepo('[review.harness]\nkind = "opencode"\nmodel = "repo-review"\n')
    expect(loadRepoConfig().config.review.harness).toMatchObject({
      kind: 'opencode',
      model: 'repo-review',
    })
  })

  test('defaults the reviewer to an installed kind different from implement', () => {
    const binDir = join(home, 'bin')
    mkdirSync(binDir)
    writeFileSync(join(binDir, 'codex'), '')
    chmodSync(join(binDir, 'codex'), 0o755)
    process.env.PATH = binDir
    const config = loadRepoConfig().config
    expect(reviewerHarnessConfig(config)).toMatchObject({ kind: 'codex' })
    writeRepo('[review]\nenabled = true\n')
    expect(loadRepoConfig().config.review.enabled).toBe(true)
  })

  test('repository review switch gates reviewer harness and overrides global defaults', () => {
    process.env.PATH = home
    writeGlobal(`
[review]
enabled = true
[review.harness]
kind = "codex"
model = "review-model"
`)
    writeRepo('[review]\nenabled = false\n')
    expect(activeReviewerConfig(loadRepoConfig().config)).toBeUndefined()
    writeRepo('[review]\nenabled = true\n')
    expect(activeReviewerConfig(loadRepoConfig().config)).toMatchObject({
      kind: 'codex',
      model: 'review-model',
    })
  })

  test('legacy review settings do not require a separate installed reviewer', () => {
    process.env.PATH = home
    writeRepo('[review]\nenabled = true\n')
    expect(loadRepoConfig().config.review.enabled).toBe(true)
  })

  test('severity threshold comparison follows the schema ordering', () => {
    expect(severityAtOrAbove('blocker', 'major')).toBe(true)
    expect(severityAtOrAbove('major', 'major')).toBe(true)
    expect(severityAtOrAbove('minor', 'major')).toBe(false)
    expect(severityAtOrAbove('nit', 'blocker')).toBe(false)
  })

  test('accepts named harness definitions for the interactive picker', () => {
    writeRepo(
      '[harness.definitions.fast]\nkind = "opencode"\npermissions = "bypass"\nmodel = "local/x"\n',
    )
    const config = loadRepoConfig().config
    expect(config.harness.definitions.fast).toMatchObject({
      kind: 'opencode',
      permissions: 'bypass',
      model: 'local/x',
    })
    expect(config.harness.implement.kind).toBe('claude')
  })

  test('accepts a per-harness tool allowlist', () => {
    writeRepo('[harness.implement]\nkind = "claude"\nallowedTools = ["Read", "Bash"]\n')
    expect(loadRepoConfig().config.harness.implement.allowedTools).toEqual(['Read', 'Bash'])
  })

  test('an unknown enum value fails loudly and names the file', () => {
    writeRepo('[tracker]\nkind = "jira"\n')
    expect(() => loadRepoConfig()).toThrow(/config\.toml/)
  })

  test('malformed toml is not swallowed', () => {
    writeRepo('[tracker\nkind = "beads"\n')
    expect(() => loadRepoConfig()).toThrow()
  })

  test('ignores stale maxParallel above the former ceiling', () => {
    writeRepo('[loop]\nmaxParallel = 100\n')
    expect(hasStaleMaxParallel(repo)).toBe(true)
  })

  test('epic close watcher keys are overridable', () => {
    writeRepo('[loop]\nepicCloseIntervalSec = 90\n\n[watchers.epicClose]\nenabled = false\n')
    const config = loadRepoConfig().config
    expect(config.loop.epicCloseIntervalSec).toBe(90)
    expect(config.watchers.epicClose.enabled).toBe(false)
  })

  test('context budget keys are overridable, including per-harness', () => {
    writeRepo(
      '[loop]\ncontextWarnTokens = 90000\ncontextMaxTokens = 120000\ncontextMaxRestarts = 3\n\n' +
        '[loop.contextOverrides.codex]\nmaxTokens = 110000\n',
    )
    const config = loadRepoConfig().config
    expect(config.loop.contextWarnTokens).toBe(90_000)
    expect(config.loop.contextMaxTokens).toBe(120_000)
    expect(config.loop.contextMaxRestarts).toBe(3)
    expect(config.loop.contextOverrides).toEqual({ codex: { maxTokens: 110_000 } })
  })

  test('per-task budget keys are overridable', () => {
    writeRepo('[loop]\nmaxRunMinutes = 90\nmaxCostUsd = 4.5\n')
    const config = loadRepoConfig().config
    expect(config.loop.maxRunMinutes).toBe(90)
    expect(config.loop.maxCostUsd).toBe(4.5)
  })
})

describe('writeConfig', () => {
  test('merges a patch into the repo config and preserves other keys', () => {
    writeRepo('[forge]\nkind = "forgejo"\n\n[loop]\nmaxParallel = 1\n')
    writeConfig(repo, { loop: { maxRunMinutes: 45 } })
    const { config } = loadRepoConfig()
    expect(config.loop.maxRunMinutes).toBe(45)
    expect(config.forge.kind).toBe('forgejo')
  })

  test('creates the repo config file when absent', () => {
    writeConfig(repo, { loop: { maxRunMinutes: 45 } })
    expect(readFileSync(join(repo, '.amagi', 'config.toml'), 'utf8')).toContain(
      'maxRunMinutes = 45',
    )
    expect(loadRepoConfig().config.loop.maxRunMinutes).toBe(45)
  })
})

describe('execution profiles', () => {
  const profiles: ProfileConfig[] = [
    { profile_name: 'Careful', harness: 'codex', model: 'custom-model', effort: 'high' },
  ]

  test('defaults to no profiles and round-trips global profiles into repository config', () => {
    expect(loadGlobalConfig().profiles).toEqual([])
    writeGlobalConfig({ profiles })
    expect(loadGlobalConfig().profiles).toEqual(profiles)
    expect(loadRepoConfig().config.profiles).toEqual(profiles)
  })

  test('rejects invalid profiles loaded from global TOML', () => {
    writeGlobalConfig({ profiles: [profiles[0], profiles[0]] })
    expect(() => loadGlobalConfig()).toThrow(/profile names must be unique/)
    writeGlobalConfig({ profiles: [{ ...profiles[0], effort: ' ' }] })
    expect(() => loadGlobalConfig()).toThrow(/effort/)
  })

  test('rejects repository-local profiles', () => {
    writeRepo(
      '[[profiles]]\nprofile_name = "Local"\nharness = "claude"\nmodel = "opus"\neffort = "high"\n',
    )
    expect(() => loadConfig(repo)).toThrow(/profiles belongs in the global config/)
  })
})

describe('profile groups', () => {
  const profiles = [
    { profile_name: 'Opus', harness: 'claude', model: 'opus', effort: 'high' },
    { profile_name: 'Sonnet', harness: 'claude', model: 'sonnet', effort: 'medium' },
  ]

  test('maps a role to its profile, no role to the repository harness, and fails unmapped roles', () => {
    const config = Config.parse({
      profiles,
      profile_groups: [{ group_name: 'claude', roles: { Reviewer: 'Sonnet' } }],
    })
    expect(resolveGroupProfile(config, 'claude', 'Reviewer')?.profile_name).toBe('Sonnet')
    expect(resolveGroupProfile(config, 'claude', undefined)).toBeUndefined()
    expect(() => resolveGroupProfile(config, 'claude', 'Implementer')).toThrow(
      'profile group claude has no profile for role Implementer',
    )
    expect(() => resolveGroupProfile(config, 'missing', undefined)).toThrow(
      'unknown profile group missing',
    )
  })

  test('rejects groups naming unknown profiles or roles', () => {
    const parse = (roles: Record<string, string>) =>
      Config.safeParse({ profiles, profile_groups: [{ group_name: 'g', roles }] }).error?.message
    expect(parse({ Reviewer: 'Gone' })).toContain('names unknown profile Gone')
    expect(parse({ Nobody: 'Opus' })).toContain('maps unknown role Nobody')
  })
})

describe('resolveProfileHarness', () => {
  test('resolves a named profile and preserves matching implement harness settings', () => {
    const config = Config.parse({
      profiles: [
        { profile_name: 'Careful', harness: 'claude', model: 'claude-opus', effort: 'high' },
        { profile_name: 'Fast', harness: 'codex', model: 'gpt-5', effort: 'low' },
      ],
      harness: {
        implement: { kind: 'claude', permissions: 'bypass', allowedTools: ['Read'] },
      },
    })
    expect(resolveProfileHarness(config, 'Careful')).toMatchObject({
      kind: 'claude',
      model: 'claude-opus',
      effort: 'high',
      permissions: 'bypass',
      allowedTools: ['Read'],
    })
    expect(resolveProfileHarness(config, 'Fast')).toMatchObject({
      kind: 'codex',
      model: 'gpt-5',
      effort: 'low',
      permissions: 'workspace-write',
    })
    expect(resolveProfileHarness(config, 'Missing')).toBeUndefined()
  })
})
