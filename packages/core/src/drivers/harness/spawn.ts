import { AsyncQueue } from '../../async-queue.ts'
import { errMsg } from '../../errors.ts'
import type { AgentEvent } from '../../events.ts'
import { CommandError, exec, readText } from '../../exec.ts'
import { jsonLines } from '../../jsonl.ts'
import { killTree } from '../../process.ts'
import { findRegistryEntryByPath, repoKey } from '../../registry.ts'
import { acquireSeat, type SeatLease } from '../../seat-lock.ts'
import type { AgentOutcome, AgentProcess, AgentStartOptions, AgentUsage } from '../types.ts'
import { harnessEnv, stripHarnessCredentials } from './env.ts'
import { sandboxArgv } from './sandbox.ts'

const PROCESS_CAP_SEAT = 'amagi:harness-processes'
let processCap: number | null = null

/**
 * Caps concurrently running harness processes across every amagi on the host.
 * Each spawn holds one slot from launch to exit; null lifts the cap.
 */
export function setHarnessProcessCap(cap: number | null): void {
  processCap = cap
}

/**
 * Renders a harness tool_result payload into a single string: strings pass
 * through, arrays of content blocks join their `text` fields, anything else
 * falls back to JSON. Shared by every translator.
 */
export const binOf = (bin: string | string[] | undefined, fallback: string): string[] =>
  [bin ?? fallback].flat()

export const resultEvent = (ok: boolean, summary: string | null): AgentEvent => ({
  kind: 'result',
  ok,
  ...(summary === null ? {} : { summary }),
})

export const usageEvent = (usage: AgentUsage, omitZeroCached = true): AgentEvent => ({
  kind: 'usage',
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  ...(usage.cachedTokens === 0 && omitZeroCached ? {} : { cachedTokens: usage.cachedTokens }),
  ...(usage.costUsd === null ? {} : { costUsd: usage.costUsd }),
})

export async function execList(
  bin: string[],
  args: string[],
  parse: (stdout: string) => string[],
  env?: Record<string, string>,
): Promise<string[]> {
  const cmd = [...bin, ...args]
  const result = await exec(cmd, env === undefined ? undefined : { env })
  if (result.exitCode !== 0) throw new CommandError(cmd, result)
  return parse(result.stdout)
}

/** The credential seat for a spawn: an explicit null opts out, else the per-run, per-harness, then kind default. */
export function seatFor(
  opts: AgentStartOptions,
  fallback: string | undefined,
  kind: string,
): string | null {
  return opts.seat === null ? null : (opts.seat ?? fallback ?? kind)
}

/** The message fed over stdin: the system prompt rides in it where the harness has no separate flag. */
export function stdinPrompt(opts: AgentStartOptions): string {
  return opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt
}

export function renderToolResult(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' && part !== null && 'text' in part
          ? String((part as { text: unknown }).text)
          : JSON.stringify(part),
      )
      .join('\n')
  }
  return JSON.stringify(content ?? '')
}

/**
 * Everything the spawn loop reads off the translator after the stream ends.
 * Each harness's translator class satisfies this structurally.
 */
type Translator = {
  push(raw: unknown): AgentEvent[]
  sessionId: string | null
  summary: string | null
  usage: AgentUsage | null
  ok: boolean
}

export type SpawnAgentOptions = {
  /** Podman is the sandbox boundary; its client needs the operator's Podman state. */
  podman?: true
  /** Resolved credential seat, or null to skip the seat lock. Every harness resolves it before entering this path. */
  seat?: string | null
  /** Extra env vars, layered over harnessEnv and opts.env (claude's CLAUDE_EFFORT). */
  env?: Record<string, string>
  /** Emits the closing events once stdout ends, for streams without a terminal message. */
  finalize?: () => AgentEvent[]
  /** Resolved model, read lazily since claude only reports it over the stream. */
  model?: () => string | null
  /** Reasoning effort in effect, or null when unknown. */
  effort?: string | null
  /** Content to pipe into the child's stdin, which is otherwise ignored. */
  stdin?: string
}

/**
 * Shared harness process wiring: Bun.spawn with piped stdout/stderr, the
 * jsonLines translator loop, stderr collection, the done promise, killTree,
 * and the AgentProcess wrapper. Only argv, the translator, and a few
 * harness-specific options differ between codex, claude, and opencode.
 */
export function spawnAgent(
  argv: string[],
  opts: AgentStartOptions,
  translator: Translator,
  options: SpawnAgentOptions = {},
): AgentProcess {
  const seat = options.seat === undefined ? opts.seat : options.seat
  if (seat === undefined || seat?.trim() === '') throw new Error('harness spawn requires a seat')
  const queue = new AsyncQueue<AgentEvent>()
  const abort = new AbortController()
  let child: AgentProcess | undefined
  let cancelled = false

  const done: Promise<AgentOutcome> = (async () => {
    const leases: SeatLease[] = []
    const waitOptions = {
      maxWaitMs: opts.seatMaxWaitMs ?? null,
      ...(opts.seatPriority === undefined ? {} : { priority: opts.seatPriority }),
      signal: abort.signal,
    }
    try {
      if (seat !== null) {
        leases.push(
          await acquireSeat(seat, {
            ...waitOptions,
            onWaiting: (message) => queue.push({ kind: 'status', message }),
          }),
        )
      }
      // Taken after the seat so a run queued on its seat does not idle in a slot.
      const cap = processCap
      if (cap !== null && !cancelled) {
        leases.push(
          await acquireSeat(PROCESS_CAP_SEAT, {
            ...waitOptions,
            capacity: cap,
            onWaiting: () =>
              queue.push({
                kind: 'status',
                message: `waiting for a harness slot (${cap} running)`,
              }),
          }),
        )
      }
      if (cancelled) return cancelledOutcome()
      child = spawnUnlocked(argv, opts, translator, options)
      for (const lease of leases) lease.bind(child.pid)
      for await (const event of child.events()) queue.push(event)
      return await child.done
    } catch (err) {
      if (!cancelled) queue.push({ kind: 'error', message: errMsg(err) })
      return cancelled ? cancelledOutcome() : failedOutcome(errMsg(err))
    } finally {
      for (const lease of leases) lease.release()
      queue.close()
    }
  })()

  return {
    get pid() {
      return child?.pid ?? 0
    },
    events: () => queue,
    done,
    kill: async () => {
      cancelled = true
      abort.abort()
      await child?.kill()
    },
    get model() {
      return child?.model ?? (options.model ? options.model() : null)
    },
    effort: options.effort ?? null,
    get sessionId() {
      return child?.sessionId ?? null
    },
  }
}

/** spawnAgent with the seat/model/effort defaults every harness repeats. */
export function spawnHarness(
  argv: string[],
  opts: AgentStartOptions,
  fallbackSeat: string | undefined,
  kind: string,
  translator: Translator,
  options: SpawnAgentOptions = {},
): AgentProcess {
  const seat = seatFor(opts, fallbackSeat, kind)
  return spawnAgent(argv, { ...opts, seat }, translator, {
    model: () => opts.model ?? null,
    effort: opts.effort ?? null,
    stdin: opts.prompt,
    ...options,
    seat,
  })
}

function cancelledOutcome(): AgentOutcome {
  return { exitCode: 130, ok: false, sessionId: null, summary: null, usage: null, stderr: '' }
}

function failedOutcome(message: string): AgentOutcome {
  return { exitCode: 1, ok: false, sessionId: null, summary: message, usage: null, stderr: message }
}

function spawnUnlocked(
  argv: string[],
  opts: AgentStartOptions,
  translator: Translator,
  options: SpawnAgentOptions,
): AgentProcess {
  const env = options.podman
    ? ({ ...process.env } as Record<string, string>)
    : { ...harnessEnv(), ...opts.env, ...options.env }
  stripHarnessCredentials(env)
  if (options.podman) {
    delete env.CODEX_API_KEY
    delete env.OPENAI_API_KEY
  } else if (env.AMAGI_REPO_ROOT !== undefined) {
    env.AMAGI_REPO_KEY =
      findRegistryEntryByPath(env.AMAGI_REPO_ROOT)?.key ?? repoKey(env.AMAGI_REPO_ROOT)
  }
  const proc = Bun.spawn(options.podman ? argv : sandboxArgv(argv, undefined, opts.cwd, env), {
    cwd: opts.cwd,
    env,
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const queue = new AsyncQueue<AgentEvent>()
  const exitCode = proc.exited
  const streams = new AbortController()
  void exitCode.then(() => streams.abort())
  const stderr = readText(proc.stderr, streams.signal)

  const done: Promise<AgentOutcome> = (async () => {
    try {
      for await (const raw of jsonLines(proc.stdout, streams.signal)) {
        for (const event of translator.push(raw)) queue.push(event)
      }
      for (const event of options.finalize?.() ?? []) queue.push(event)
    } catch (err) {
      queue.push({ kind: 'error', message: errMsg(err) })
    } finally {
      queue.close()
    }

    const code = await exitCode
    return {
      exitCode: code,
      ok: translator.ok && code === 0,
      sessionId: translator.sessionId,
      summary: translator.summary,
      usage: translator.usage,
      stderr: await stderr,
    }
  })()

  return {
    pid: proc.pid,
    events: () => queue,
    done,
    kill: async () => {
      await killTree(proc.pid)
    },
    get model() {
      return options.model ? options.model() : null
    },
    effort: options.effort ?? null,
    get sessionId() {
      return translator.sessionId
    },
  }
}
