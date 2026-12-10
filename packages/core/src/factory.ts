import type { Config } from './config.ts'
import { AgyHarness } from './drivers/harness/agy.ts'
import { ClaudeHarness } from './drivers/harness/claude.ts'
import { CodexHarness } from './drivers/harness/codex.ts'
import { OmpHarness } from './drivers/harness/omp.ts'
import { OpencodeHarness } from './drivers/harness/opencode.ts'
import { BeadsTracker } from './drivers/tracker/beads.ts'
import { ForgejoTracker, GithubTracker } from './drivers/tracker/forge.ts'
import type { AgentStartOptions, Harness, Tracker } from './drivers/types.ts'

export class NotImplementedDriverError extends Error {
  constructor(role: string, kind: string) {
    super(`${role} driver "${kind}" is configured but not implemented yet`)
    this.name = 'NotImplementedDriverError'
  }
}

export function makeTracker(config: Config, repoRoot: string, actor = 'amagi'): Tracker {
  switch (config.tracker.kind) {
    case 'beads':
      return new BeadsTracker({ cwd: repoRoot, actor })
    case 'github':
      return new GithubTracker({ cwd: repoRoot, remote: config.forge.remote })
    case 'forgejo':
      return new ForgejoTracker({ cwd: repoRoot, remote: config.forge.remote })
    default:
      throw new NotImplementedDriverError('tracker', config.tracker.kind)
  }
}

export function makeHarness(config: Config['harness']['implement']): Harness {
  switch (config.kind) {
    case 'claude':
      return new ClaudeHarness({
        bin: config.bin,
        ...(config.seat === undefined ? {} : { seat: config.seat }),
      })
    case 'opencode':
      return new OpencodeHarness({
        bin: config.bin,
        ...(config.seat === undefined ? {} : { seat: config.seat }),
      })
    case 'omp':
      return new OmpHarness({
        bin: config.bin,
        ...(config.seat === undefined ? {} : { seat: config.seat }),
      })
    case 'codex':
      return new CodexHarness({
        bin: config.bin,
        ...(config.seat === undefined ? {} : { seat: config.seat }),
      })
    case 'agy':
      return new AgyHarness({
        bin: config.bin,
        ...(config.seat === undefined ? {} : { seat: config.seat }),
      })
    default:
      throw new NotImplementedDriverError('harness', config.kind)
  }
}

/**
 * Maps the option fields of a harness config onto their AgentStartOptions
 * counterparts, dropping model/effort when unset. Shared by every
 * harness.start() call site so the spread stays in one place.
 */
export function harnessStartOpts(
  cfg: Pick<
    Config['harness']['implement'],
    'model' | 'effort' | 'permissions' | 'allowedTools' | 'extraArgs' | 'seat'
  >,
): Pick<
  AgentStartOptions,
  'model' | 'effort' | 'permissions' | 'allowedTools' | 'extraArgs' | 'seat'
> {
  return {
    model: cfg.model,
    effort: cfg.effort,
    ...(cfg.allowedTools === undefined ? {} : { allowedTools: cfg.allowedTools }),
    permissions: cfg.permissions,
    extraArgs: cfg.extraArgs,
    ...(cfg.seat === undefined ? {} : { seat: cfg.seat }),
  }
}
