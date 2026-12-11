import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { z } from 'zod'
import type { HarnessKind } from './config.ts'
import { codexHome } from './drivers/harness/codex.ts'
import { sandboxProjectCommand } from './drivers/harness/sandbox.ts'
import type { AgentProcess, AgentStartOptions } from './drivers/types.ts'
import { type ExecResult, exec } from './exec.ts'
import { makeHarness } from './factory.ts'
import { listModelsCached } from './models.ts'
import { nodeMirrorBases } from './node-checkout.ts'
import { type NodeConfig, type NodeProfile, readNodeToken } from './node-config.ts'
import type { NodeInteraction } from './node-protocol.ts'
import type { NodeLease } from './node-registry.ts'
import type { WorkspaceAgentRequest } from './task-workspace.ts'
import { WorkflowSandbox } from './workflow-sandbox.ts'

export type NodeSandbox = {
  label: string
  run(
    command: string,
    opts?: {
      readOnly?: boolean
      env?: Record<string, string>
      signal?: AbortSignal
      /** A local Podman image to run in instead of the node's tools image. */
      image?: string
    },
  ): Promise<ExecResult>
  stop(): Promise<void>
}

export type RequestNodeInteraction = (
  request: NodeInteraction,
  signal: AbortSignal,
) => Promise<string>
export const MAX_REPORT_TEXT = 4000
export const SNAPSHOT_INTERVAL_MS = 30_000
export const MAX_EVENT_BYTES = 48 * 1024
export const MAX_REPLIES_BYTES = 1024 * 1024

export type NodeHarnessKind = z.infer<typeof HarnessKind>

export type Runtime = {
  ready: (config: NodeConfig) => Promise<void>
  sandbox: (
    config: NodeConfig,
    lease: NodeLease,
    cwd: string,
    signal: AbortSignal,
  ) => Promise<NodeSandbox>
  reconcile: (config: NodeConfig) => Promise<void>
  startAgent: (
    profile: NodeProfile,
    config: NodeConfig,
    sandbox: NodeSandbox,
    request: WorkspaceAgentRequest,
    sessionId: string | null,
    signal: AbortSignal,
    onInteraction?: RequestNodeInteraction,
    cwd?: string,
  ) => Promise<AgentProcess>
  harnessStatus: (
    profile: NodeProfile,
    config: NodeConfig,
  ) => Promise<{ ready: boolean; reason?: string }>
  removeHarnessState: (config: NodeConfig, attemptLabel?: string) => void
  listModels?: (kind: NodeHarnessKind) => Promise<string[]>
  /** Downloads the lease's pinned base bundle, or the named file of the snapshot it resumes from. */
  fetchBundle?: (
    config: NodeConfig,
    leaseId: string,
    signal: AbortSignal,
    snapshot?: string,
  ) => Promise<Uint8Array>
  /** Where the harness keeps a session's transcript, named as a snapshot file. */
  sessionFile?: (
    kind: NodeHarnessKind,
    cwd: string,
    sessionId: string,
  ) => { name: string; path: string } | null
  /** Installs a snapshot's session file so the harness can resume it from `cwd`. */
  restoreSession?: (
    cwd: string,
    name: string,
    bytes: Uint8Array,
  ) => { kind: NodeHarnessKind; sessionId: string } | null
}

// shortcut: only Claude Code and Codex sessions move between nodes (verified by copying their files), other harnesses rerun the step with a handoff, add theirs once their session stores are known.
const claudeProjectDir = (cwd: string) =>
  join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    'projects',
    cwd.replace(/[^A-Za-z0-9]/g, '-'),
  )

const hostSessionFile: NonNullable<Runtime['sessionFile']> = (kind, cwd, sessionId) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,100}$/.test(sessionId)) return null
  if (kind === 'claude')
    return {
      name: `claude.${sessionId}.jsonl`,
      path: join(claudeProjectDir(cwd), `${sessionId}.jsonl`),
    }
  const sessions = join(codexHome(), 'sessions')
  if (kind !== 'codex' || !existsSync(sessions)) return null
  for (const path of new Bun.Glob(`**/rollout-*-${sessionId}.jsonl`).scanSync({
    cwd: sessions,
    absolute: true,
  }))
    return { name: `codex.${basename(path)}`, path }
  return null
}

const hostRestoreSession: NonNullable<Runtime['restoreSession']> = (cwd, name, bytes) => {
  const claude = /^claude\.([A-Za-z0-9-]+)\.jsonl$/.exec(name)
  const codex = /^codex\.(rollout-(\d{4})-(\d{2})-(\d{2})T[\d-]+-([0-9a-f-]{36})\.jsonl)$/.exec(
    name,
  )
  if (claude === null && codex === null) return null
  const dir = claude
    ? claudeProjectDir(cwd)
    : join(codexHome(), 'sessions', codex?.[2] ?? '', codex?.[3] ?? '', codex?.[4] ?? '')
  const file = claude ? `${claude[1]}.jsonl` : (codex?.[1] ?? '')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, file), bytes, { mode: 0o600 })
  return {
    kind: claude ? 'claude' : 'codex',
    sessionId: claude ? (claude[1] as string) : (codex?.[5] as string),
  }
}

const hostSandbox: Runtime['sandbox'] = async (_config, lease, cwd, signal) => {
  signal.throwIfAborted()
  const closing = new AbortController()
  return {
    label: lease.workspaceId,
    async run(command, opts) {
      const runSignal = opts?.signal
        ? AbortSignal.any([closing.signal, opts.signal])
        : closing.signal
      runSignal.throwIfAborted()
      if (opts?.image !== undefined) {
        await using box = new WorkflowSandbox(exec)
        return await box.run(opts.image, command, {
          ...(opts.env === undefined ? {} : { env: opts.env }),
          signal: runSignal,
          timeoutMs: 30 * 60_000,
        })
      }
      const { command: argv, env } = await sandboxProjectCommand(command, cwd)
      return exec(argv, {
        cwd,
        env: opts?.env === undefined ? env : { ...env, ...opts.env },
        signal: runSignal,
        timeoutMs: 30 * 60_000,
      })
    },
    async stop() {
      closing.abort()
    },
  }
}

const hostHarnessStatus: Runtime['harnessStatus'] = async (profile) => {
  if (Bun.which(profile.kind) === null) {
    return { ready: false, reason: `${profile.kind} CLI is not on PATH` }
  }
  return { ready: true }
}

const hostStartAgent: Runtime['startAgent'] = async (
  profile,
  _config,
  _sandbox,
  request,
  sessionId,
  signal,
  _onInteraction,
  cwd,
) => {
  signal.throwIfAborted()
  if (cwd === undefined) throw new Error('node workspace directory is required')
  const harness = makeHarness({
    kind: profile.kind,
    permissions: 'workspace-write',
    extraArgs: [],
  })
  const schema =
    request.outputSchema === undefined
      ? undefined
      : join(tmpdir(), `amagi-node-schema-${randomUUID()}.json`)
  if (schema !== undefined) {
    writeFileSync(schema, JSON.stringify(request.outputSchema, null, 2), { mode: 0o600 })
  }
  const cleanup = () => {
    if (schema !== undefined) rmSync(schema, { force: true })
  }
  const opts: AgentStartOptions = {
    cwd,
    prompt: request.prompt,
    ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.effort === undefined ? {} : { effort: request.effort }),
    permissions: request.permissions,
    ...(schema === undefined ? {} : { outputSchema: schema }),
    seat: null,
  }
  try {
    const proc = sessionId === null ? harness.start(opts) : harness.resume(sessionId, opts)
    if (schema !== undefined) void proc.done.then(cleanup, cleanup).catch(() => undefined)
    return proc
  } catch (error) {
    cleanup()
    throw error
  }
}

const fetchControllerBundle: NonNullable<Runtime['fetchBundle']> = async (
  config,
  leaseId,
  signal,
  snapshot,
) => {
  const token = readNodeToken(config.tokenFile)
  const url = new URL(`/api/node/v1/${config.id}/bundle`, config.controller)
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(snapshot === undefined ? { leaseId } : { leaseId, snapshot }),
    signal,
  })
  if (!response.ok) {
    throw new Error(`controller bundle request failed (HTTP ${response.status})`)
  }
  return new Uint8Array(await response.arrayBuffer())
}

export const realRuntime: Runtime = {
  ready: async () => {},
  sandbox: hostSandbox,
  reconcile: async () => {},
  startAgent: hostStartAgent,
  harnessStatus: hostHarnessStatus,
  removeHarnessState: () => {},
  listModels: (kind) =>
    listModelsCached(kind, () =>
      makeHarness({ kind, permissions: 'workspace-write', extraArgs: [] }).listModels(),
    ).catch(() => []),
  fetchBundle: fetchControllerBundle,
  sessionFile: hostSessionFile,
  restoreSession: hostRestoreSession,
}

export async function nodeHello(config: NodeConfig, runtime: Runtime, directory: string) {
  const repoSetup = Object.fromEntries(
    Object.keys(config.repos).map((repo) => {
      const setup = config.projects[repo]?.setup
      return [repo, setup === undefined ? null : createHash('sha256').update(setup).digest('hex')]
    }),
  )
  const [baseEntries, workers] = await Promise.all([
    Promise.all(
      Object.entries(config.repos).map(async ([repo, mirror]) => {
        const bases = await nodeMirrorBases(mirror, directory, AbortSignal.timeout(30_000)).catch(
          () => [],
        )
        return [repo, bases] as const
      }),
    ),
    Promise.all(
      Object.entries(config.workers).map(async ([id, name]) => {
        const profile = config.profiles[name]
        if (profile === undefined)
          return { id, ready: false, reason: 'Worker profile is not configured' }
        const status = await runtime.harnessStatus(profile, config).catch(() => ({
          ready: false,
          reason: 'Harness readiness check failed',
        }))
        const reason = status.reason
          ?.replace(/\p{Cc}/gu, ' ')
          .trim()
          .slice(0, 256)
        return { id, kind: profile.kind, ready: status.ready, ...(reason ? { reason } : {}) }
      }),
    ),
  ])
  const repoBases = Object.fromEntries(baseEntries.filter(([, bases]) => bases.length > 0))
  const modelKinds = [
    ...new Set(Object.values(config.profiles).map((profile) => profile.kind)),
  ] as NodeHarnessKind[]
  const models = Object.fromEntries(
    (
      await Promise.all(
        modelKinds.map(
          async (kind) => [kind, (await runtime.listModels?.(kind).catch(() => [])) ?? []] as const,
        ),
      )
    ).filter(([, listed]) => listed.length > 0),
  )
  const repos =
    runtime.fetchBundle !== undefined ? Object.keys(config.repos) : Object.keys(repoBases)
  return {
    repos,
    ...(Object.keys(repoBases).length > 0 ? { repoBases } : {}),
    repoSetup,
    workers,
    ...(Object.keys(models).length > 0 ? { models } : {}),
  }
}
