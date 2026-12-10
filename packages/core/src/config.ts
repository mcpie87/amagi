import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import * as z from 'zod'
import { matchForgeRemote } from './drivers/forge-cred.ts'
import { FindingSeverity, findingSeverityAtOrAbove } from './events.ts'
import { MAX_HARNESS_PROCESSES } from './limits.ts'
import { cacheHome, expandTilde, globalConfigPath, repoConfigPath } from './paths.ts'

export const TrackerKind = z.enum(['beads', 'github', 'forgejo'])
export const HarnessKind = z.enum(['claude', 'codex', 'opencode', 'omp', 'agy'])
export const ForgeKind = z.enum(['github', 'gitlab', 'forgejo'])

export const ProfileConfig = z.object({
  profile_name: z.string().trim().min(1),
  harness: HarnessKind,
  model: z.string().trim().min(1),
  effort: z.string().trim().min(1),
})
export type ProfileConfig = z.infer<typeof ProfileConfig>

const name = z.string().trim().min(1)

/** One profile per role, no fallback: a busy or broken profile never silently swaps models. */
export const ProfileGroupConfig = z.object({
  group_name: name,
  roles: z.record(name, name).default({}),
})
export type ProfileGroupConfig = z.infer<typeof ProfileGroupConfig>

export const DEFAULT_ROLES = ['Planner', 'Implementer', 'Reviewer', 'Tester']

export const DifficultyConfig = z.object({
  /**
   * Master switch: when off, no LLM pass runs at task creation and no claim is
   * gated. Defaults off so the feature is opt-in.
   */
  enabled: z.boolean().default(false),
  /** Difficulty levels a task can be classified into, easiest first. */
  levels: z.array(z.string().min(1)).default(['low', 'medium', 'high']),
})

export const HarnessConfig = z.object({
  kind: HarnessKind,
  /** Credential seat shared by every process using this subscription. */
  seat: z.string().min(1).optional(),
  /**
   * Command used to invoke the harness, or an argv prefix ending in it (a
   * wrapper such as bwrap). Defaults to the harness name.
   */
  bin: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  model: z.string().optional(),
  /** Reasoning effort (e.g. low/medium/high/xhigh for claude), passed through. */
  effort: z.string().optional(),
  /**
   * Least blast radius that still lets an unattended agent work. Raising this
   * to 'bypass' disables the harness permission system entirely; a worktree is
   * isolation, not a sandbox.
   */
  permissions: z.enum(['workspace-write', 'bypass']).default('workspace-write'),
  /**
   * Tool allowlist handed to the harness (claude) in place of the default.
   * Leave unset to use the harness's own default set.
   */
  allowedTools: z.array(z.string()).optional(),
  extraArgs: z.array(z.string()).default([]),
})

export const ReviewConfig = z.object({
  enabled: z.boolean().default(false),
  harness: HarnessConfig.optional(),
  maxRounds: z.number().int().min(1).default(3),
  threshold: FindingSeverity.default('major'),
  finalPass: z.boolean().default(false),
  maxTokens: z.number().int().min(0).default(2_000_000),
  lenses: z.array(z.string().min(1)).default([]),
})

export { findingSeverityAtOrAbove as severityAtOrAbove }

/** Resolves a harness kind while preserving repo-specific settings for the configured implement kind. */
export function resolveHarnessKind(
  config: Config,
  kind: z.infer<typeof HarnessKind>,
): Config['harness']['implement'] {
  return kind === config.harness.implement.kind
    ? config.harness.implement
    : HarnessConfig.parse({ kind })
}

/**
 * The profile a workflow role runs on; undefined for no role, which runs on the repository harness.
 * Throws when the group is gone or does not map the role: there is no fallback profile.
 */
export function resolveGroupProfile(
  config: Config,
  group: string,
  role: string | undefined,
): ProfileConfig | undefined {
  const entry = config.profile_groups.find(({ group_name }) => group_name === group)
  if (entry === undefined) throw new Error(`unknown profile group ${group}`)
  if (role === undefined) return undefined
  const target = entry.roles[role]
  if (target === undefined)
    throw new Error(`profile group ${group} has no profile for role ${role}`)
  const profile = config.profiles.find(({ profile_name }) => profile_name === target)
  if (profile === undefined)
    throw new Error(`profile group ${group} names unknown profile ${target}`)
  return profile
}

/** Resolves a named profile into a harness config, preserving repo-specific settings for matching kinds. */
export function resolveProfileHarness(
  config: Config,
  profile: ProfileConfig | string,
): Config['harness']['implement'] | undefined {
  const entry =
    typeof profile === 'string'
      ? config.profiles.find(({ profile_name }) => profile_name === profile)
      : profile
  if (entry === undefined) return undefined
  const base = resolveHarnessKind(config, entry.harness)
  return {
    ...base,
    model: entry.model,
    effort: entry.effort,
  }
}

export const Config = z
  .object({
    profiles: z
      .array(ProfileConfig)
      .refine(
        (profiles) =>
          new Set(profiles.map(({ profile_name }) => profile_name)).size === profiles.length,
        { message: 'profile names must be unique' },
      )
      .default([]),
    /** Role names workflow steps pick from; a profile group maps each to at most one profile. */
    roles: z
      .array(name)
      .refine((roles) => new Set(roles).size === roles.length, {
        message: 'role names must be unique',
      })
      .default(DEFAULT_ROLES),
    profile_groups: z
      .array(ProfileGroupConfig)
      .refine(
        (groups) => new Set(groups.map(({ group_name }) => group_name)).size === groups.length,
        {
          message: 'profile group names must be unique',
        },
      )
      .default([]),
    repo: z
      .object({
        baseBranch: z.string().default('main'),
        worktreeRoot: z.string().default(join(cacheHome(), 'amagi', 'worktrees')),
        setupCmd: z.string().nullable().default(null),
        /**
         * Git persona applied to fresh worktrees: the name of a gitconfig
         * fragment under ~/.config/git/personas/<name>.gitconfig, included via
         * the worktree's own config so commits and PRs carry that identity.
         */
        persona: z.string().nullable().default(null),
      })
      .prefault({}),
    tracker: z.object({ kind: TrackerKind.default('beads') }).prefault({}),
    forge: z
      .object({
        kind: ForgeKind.default('github'),
        /**
         * Git remote pushes and forge CLI calls go through. Left unset, loadConfig
         * fills in the remote whose host matches `kind`, falling back to origin.
         */
        remote: z.string().default('origin'),
      })
      .prefault({}),
    harness: z
      .object({
        /**
         * Named harness definitions offered by the `amagi run` interactive
         * picker, e.g. `[harness.definitions.fast]`. Each is a full harness
         * config; the picker falls back to the three known kinds when empty.
         */
        definitions: z.record(z.string().min(1), HarnessConfig).default({}),
        implement: HarnessConfig.prefault({ kind: 'claude' }),
        triage: HarnessConfig.prefault({ kind: 'claude' }),
        /**
         * Hard cap on harness processes running at once across every amagi on
         * the host, chats included. Global config only; each agent costs memory.
         */
        maxProcesses: z.number().int().min(1).max(MAX_HARNESS_PROCESSES).default(5),
      })
      .prefault({}),
    review: ReviewConfig.prefault({}),
    watchers: z
      .object({
        epicClose: z.object({ enabled: z.boolean().default(true) }).prefault({ enabled: true }),
        beadsGc: z.object({ enabled: z.boolean().default(true) }).prefault({ enabled: true }),
      })
      .prefault({}),
    loop: z
      .object({
        /** How often the server closes beads epics whose children are all complete. */
        epicCloseIntervalSec: z.number().int().min(1).default(300),
        /**
         * How often the server garbage-collects a beads store. Every bd write
         * grows Dolt's journal and every bd call replays it on start, so an
         * uncollected store gets slower by the day.
         */
        beadsGcIntervalSec: z.number().int().min(60).default(3600),
        /** Kept under the 600s Bash timeout the harnesses impose on `amagi ask`. */
        questionTimeoutSec: z.number().int().min(10).default(540),
        /** How long the runner waits for an answer once the agent parks on a question. */
        questionParkTimeoutSec: z.number().int().min(1).default(3600),
        /**
         * Retries for transient harness failures (quota, rate limit, overloaded
         * model, flaky network). Backoff starts at retryBaseMs and doubles per
         * attempt, capped at retryMaxMs; the task escalates once maxRetries is
         * spent.
         */
        maxRetries: z.number().int().min(0).default(3),
        retryBaseMs: z.number().int().min(0).default(10_000),
        retryMaxMs: z.number().int().min(0).default(300_000),
        /**
         * Input context at which a run is flagged: the runner appends a
         * `context.warn` event once the run's peak context (the input, cached
         * tokens included, of its largest single model request) reaches it. Kept under `contextMaxTokens` so there is a
         * breathing room between warning and acting.
         */
        contextWarnTokens: z.number().int().min(0).default(160_000),
        /**
         * Input context at which a run is stopped: crossing it kills the current
         * agent process and restarts it with a fresh session instead of letting
         * the harness degrade. Defaults to the claude 200k window; harnesses with
         * a different window override it via `contextOverrides`.
         */
        contextMaxTokens: z.number().int().min(0).default(200_000),
        /**
         * How many fresh-context restarts a task gets after a run trips the hard
         * context limit, before escalating to needs_human. Each restart reuses
         * the worktree and claim and hands the new session a synthesized handoff
         * of what was done so far. 0 keeps the historical hard-kill behavior.
         */
        contextMaxRestarts: z.number().int().min(0).default(1),
        /**
         * Per-harness context budget overrides, keyed by harness kind
         * (claude/codex/opencode/omp), since context windows differ between them.
         * Unset fields fall back to contextWarnTokens/contextMaxTokens.
         */
        contextOverrides: z
          .record(
            z.string(),
            z.object({
              warnTokens: z.number().int().min(0).optional(),
              maxTokens: z.number().int().min(0).optional(),
            }),
          )
          .default({}),
        /**
         * Hard ceiling on how long a task may run, in minutes, counted from
         * first claim and spanning every round and reclaim. 0 disables the
         * wall-clock budget (the historical unbounded behavior).
         */
        maxRunMinutes: z.number().int().min(0).default(0),
        /**
         * Hard ceiling on how much a task may spend, in USD, accumulated from
         * usage cost across every round and reclaim. Harnesses that report no
         * cost (codex) skip the budget rather than treating cost as zero. 0
         * disables the cost budget.
         */
        maxCostUsd: z.number().min(0).default(0),
      })
      .prefault({}),
    /**
     * Containers a worktree's setup and workflow commands need (databases, queues). `start`
     * and `stop` run on the host from the repository checkout with
     * COMPOSE_PROJECT_NAME set per worktree and AMAGI_PORT_<port> naming a free
     * host port per entry of `ports`; `start` must publish each port there.
     * Setup and workflow commands then reach them as 127.0.0.1:<port> in their own network.
     */
    services: z
      .object({
        start: z.string().trim().min(1).nullable().default(null),
        stop: z.string().trim().min(1).nullable().default(null),
        ports: z.array(z.number().int().min(1).max(65_535)).default([]),
      })
      .refine((services) => (services.start === null) === (services.stop === null), {
        message: 'services.start and services.stop must be set together',
      })
      .prefault({}),
    difficulty: DifficultyConfig.prefault({}),
    notify: z
      .object({
        desktop: z.boolean().default(true),
        desktopFailureAlerts: z.boolean().default(false),
        ntfyTopic: z.string().nullable().default(null),
        ntfyServer: z.string().default('https://ntfy.sh'),
      })
      .prefault({}),
    server: z
      .object({
        host: z.string().default('127.0.0.1'),
        port: z.number().int().default(7777),
      })
      .prefault({}),
  })
  .superRefine(({ profiles, roles, profile_groups }, ctx) => {
    const known = new Set(profiles.map(({ profile_name }) => profile_name))
    profile_groups.forEach((group, index) => {
      for (const [role, profile] of Object.entries(group.roles)) {
        if (!roles.includes(role))
          ctx.addIssue({
            code: 'custom',
            path: ['profile_groups', index, 'roles', role],
            message: `profile group ${group.group_name} maps unknown role ${role}`,
          })
        if (!known.has(profile))
          ctx.addIssue({
            code: 'custom',
            path: ['profile_groups', index, 'roles', role],
            message: `profile group ${group.group_name} names unknown profile ${profile}`,
          })
      }
    })
  })
export type Config = z.infer<typeof Config>

function harnessInstalled(kind: z.infer<typeof HarnessKind>): boolean {
  const path = process.env.PATH ?? ''
  return path.split(delimiter).some((dir) => {
    try {
      accessSync(join(dir, kind), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

function defaultReviewerKind(
  implementKind: z.infer<typeof HarnessKind>,
): z.infer<typeof HarnessKind> | undefined {
  return HarnessKind.options.find(
    (candidate) => candidate !== implementKind && harnessInstalled(candidate),
  )
}

/** Resolve the review harness, choosing an installed kind other than implement by default. */
export function reviewerHarnessConfig(config: Config): Config['harness']['implement'] {
  const configured = config.review.harness
  if (configured) return configured
  const kind = defaultReviewerKind(config.harness.implement.kind)
  if (!kind) {
    throw new Error(
      `review.enabled is true but no reviewer harness is configured or installed with a kind different from ${config.harness.implement.kind}`,
    )
  }
  return HarnessConfig.parse({ kind })
}

/** The repository must enable review. */
export function activeReviewerConfig(config: Config): Config['harness']['implement'] | undefined {
  if (!config.review.enabled) return undefined
  return reviewerHarnessConfig(config)
}

type Json = Record<string, unknown>

const isPlainObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Later sources win. Arrays are replaced wholesale, never concatenated. A null
 * in the overlay deletes the key: TOML has no null, so a patch uses it to clear
 * an optional setting back to its default.
 */
function deepMerge(base: Json, overlay: Json): Json {
  const out: Json = { ...base }
  for (const [k, v] of Object.entries(overlay)) {
    const prev = out[k]
    if (v === null) delete out[k]
    else out[k] = isPlainObject(v) ? deepMerge(isPlainObject(prev) ? prev : {}, v) : v
  }
  return out
}

function readToml(path: string): Json {
  if (!existsSync(path)) return {}
  const parsed = parseToml(readFileSync(path, 'utf8'))
  if (!isPlainObject(parsed)) throw new Error(`${path}: top level must be a table`)
  return parsed
}

export type LoadedConfig = {
  config: Config
  sources: string[]
}

export function hasStaleMaxParallel(repoRoot: string): boolean {
  const paths = [globalConfigPath(), repoConfigPath(repoRoot)]
  return paths.some((path) => {
    const raw = readToml(path)
    return isPlainObject(raw.loop) && 'maxParallel' in raw.loop
  })
}

/** Whether either config names `forge.remote`, instead of leaving loadConfig to match it to the forge. */
export function hasPinnedForgeRemote(repoRoot: string): boolean {
  const paths = [globalConfigPath(), repoConfigPath(repoRoot)]
  return paths.some((path) => {
    const raw = readToml(path)
    return isPlainObject(raw.forge) && 'remote' in raw.forge
  })
}

/** Reads repository services from the repository checkout, never from a worktree. */
export function readRepoServices(repoRoot: string): Config['services'] {
  return Config.shape.services.parse(readToml(repoConfigPath(repoRoot)).services)
}

export function configSettingOrigins(repoRoot: string | null, paths: readonly string[]) {
  const repo = repoRoot === null ? {} : readToml(repoConfigPath(repoRoot))
  const global = readToml(globalConfigPath())
  const has = (source: Json, path: string): boolean => {
    let node: unknown = source
    for (const key of path.split('.')) {
      if (!isPlainObject(node) || !(key in node)) return false
      node = node[key]
    }
    return true
  }
  return Object.fromEntries(
    paths.map((path) => [
      path,
      has(repo, path) ? 'repo' : has(global, path) ? 'global' : 'default',
    ]),
  ) as Record<string, 'repo' | 'global' | 'default'>
}

export function loadConfig(
  repoRoot: string,
  options: { repoPatch?: Json; globalPatch?: Json } = {},
): LoadedConfig {
  const candidates = [globalConfigPath(), repoConfigPath(repoRoot)]
  const sources = candidates.filter((p) => existsSync(p))
  const globalToml = deepMerge(readToml(globalConfigPath()), options.globalPatch ?? {})
  const repoToml = deepMerge(readToml(repoConfigPath(repoRoot)), options.repoPatch ?? {})
  for (const key of ['profiles', 'roles', 'profile_groups']) {
    if (key in repoToml) {
      throw new Error(
        `${repoConfigPath(repoRoot)}: ${key} belongs in the global config (${globalConfigPath()}), not a repo config`,
      )
    }
  }
  const merged = deepMerge(globalToml, repoToml)

  const parsed = Config.safeParse(merged)
  if (!parsed.success) {
    const where = sources.length ? sources.join(', ') : '<defaults>'
    throw new Error(`invalid amagi config (${where}):\n${z.prettifyError(parsed.error)}`)
  }

  const config = parsed.data
  config.repo.worktreeRoot = expandTilde(config.repo.worktreeRoot)
  if (!(isPlainObject(merged.forge) && 'remote' in merged.forge)) {
    config.forge.remote = matchForgeRemote(repoRoot, config.forge.kind) ?? 'origin'
  }
  return { config, sources }
}

/**
 * The server-wide settings (host, port) come from the global config alone,
 * because `serve` now hosts every registered repo, not just the cwd one.
 */
export function loadGlobalConfig(patch: Json = {}): Config {
  const path = globalConfigPath()
  const merged = deepMerge(existsSync(path) ? readToml(path) : {}, patch)
  const parsed = Config.safeParse(merged)
  if (!parsed.success) {
    throw new Error(`invalid amagi config (${path}):\n${z.prettifyError(parsed.error)}`)
  }
  const config = parsed.data
  config.repo.worktreeRoot = expandTilde(config.repo.worktreeRoot)
  return config
}

/** Global-config twin of `writeConfig`; arrays in the patch replace wholesale, nulls delete. */
export function writeGlobalConfig(patch: Json): void {
  const path = globalConfigPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, stringifyToml(deepMerge(readToml(path), patch)))
}

/**
 * Merges a patch into the repo's own `.amagi/config.toml` and writes it back,
 * preserving every other key. Creates the file (and directory) when absent.
 * `loadConfig` re-reads it on next use, so persisted settings survive restarts.
 */
export function writeConfig(repoRoot: string, patch: Json): void {
  const path = repoConfigPath(repoRoot)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, stringifyToml(deepMerge(readToml(path), patch)))
}
