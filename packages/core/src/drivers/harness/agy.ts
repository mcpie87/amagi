import { z } from 'zod'
import type { AgentEvent } from '../../events.ts'
import { CommandError, exec } from '../../exec.ts'
import { parseModelLines } from '../../models.ts'
import type { AgentProcess, AgentStartOptions, AgentUsage, Harness } from '../types.ts'
import { renderToolResult, spawnAgent } from './spawn.ts'

const tokenCount = z.number().int().nonnegative()
const streamEvent = z.discriminatedUnion('event', [
  z.object({ event: z.literal('init'), conversation_id: z.string().min(1) }),
  z.object({
    event: z.literal('step_update'),
    step_update: z.object({
      step_index: tokenCount,
      state: z.enum(['ACTIVE', 'DONE']),
      step_type: z.string(),
      text_delta: z.string().optional(),
      tool_name: z.string().optional(),
      tool_info: z
        .object({
          name: z.string().optional(),
          parameters: z.unknown().optional(),
          output: z.unknown().optional(),
          error: z.object({ message: z.string().optional() }).optional(),
        })
        .optional(),
    }),
  }),
  z.object({
    event: z.literal('result'),
    result: z.object({
      conversation_id: z.string().min(1).optional(),
      status: z.string(),
      response: z.string().optional(),
      error: z.string().optional(),
      usage: z
        .object({
          input_tokens: tokenCount,
          output_tokens: tokenCount,
          cache_read_tokens: tokenCount.optional(),
        })
        .optional(),
    }),
  }),
])

// Parses documented NDJSON without starting the native CLI or accessing credentials.
export class AgyTranslator {
  sessionId: string | null = null
  summary: string | null = null
  usage: AgentUsage | null = null
  ok = false
  private finished = false
  private readonly activeTools = new Set<number>()

  push(raw: unknown): AgentEvent[] {
    if (this.finished) return []
    const parsed = streamEvent.safeParse(raw)
    if (!parsed.success) return []
    const event = parsed.data
    switch (event.event) {
      case 'init':
        this.sessionId = event.conversation_id
        return []
      case 'step_update': {
        const step = event.step_update
        if (step.step_type === 'agent_response' && step.text_delta) {
          return [{ kind: 'text', text: step.text_delta }]
        }
        const tool = step.tool_info
        const name = step.tool_name ?? tool?.name
        if (step.step_type !== 'tool' || name === undefined || tool === undefined) return []
        const events: AgentEvent[] = []
        if (!this.activeTools.has(step.step_index)) {
          events.push({ kind: 'tool_use', name, input: tool.parameters ?? null })
        }
        if (step.state === 'ACTIVE') this.activeTools.add(step.step_index)
        else {
          this.activeTools.delete(step.step_index)
          events.push({
            kind: 'tool_result',
            name,
            ok: tool.error === undefined,
            output: tool.error?.message ?? renderToolResult(tool.output),
          })
        }
        return events
      }
      case 'result': {
        const result = event.result
        this.finished = true
        this.sessionId = result.conversation_id ?? this.sessionId
        this.ok = result.status === 'SUCCESS'
        this.summary = this.ok ? (result.response ?? null) : (result.error ?? result.status)
        const events: AgentEvent[] = []
        if (result.usage !== undefined) {
          const { input_tokens, output_tokens, cache_read_tokens } = result.usage
          const tokens = {
            inputTokens: input_tokens,
            outputTokens: output_tokens,
            cachedTokens: cache_read_tokens ?? 0,
          }
          this.usage = { ...tokens, costUsd: null }
          events.push({ kind: 'usage', ...tokens })
        }
        events.push({
          kind: 'result',
          ok: this.ok,
          ...(this.summary === null ? {} : { summary: this.summary }),
        })
        return events
      }
    }
  }
}

export type AgyHarnessOptions = {
  bin?: string | string[] | undefined
  seat?: string
}

const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export class AgyHarness implements Harness {
  readonly kind = 'agy'
  readonly replacesSystemPromptOnResume = false
  private readonly bin: string[]
  private readonly seat: string | undefined

  constructor(opts: AgyHarnessOptions = {}) {
    this.bin = [opts.bin ?? 'agy'].flat()
    this.seat = opts.seat
  }

  start(opts: AgentStartOptions): AgentProcess {
    return this.spawn(this.argv(opts, null), opts)
  }

  resume(sessionId: string, opts: AgentStartOptions): AgentProcess {
    return this.spawn(this.argv(opts, sessionId), opts)
  }

  async listModels(): Promise<string[]> {
    const cmd = [...this.bin, 'models']
    const result = await exec(cmd)
    if (result.exitCode !== 0) throw new CommandError(cmd, result)
    return parseModelLines(result.stdout)
  }

  async listEfforts(): Promise<string[]> {
    return [...AGY_EFFORTS]
  }

  argv(opts: AgentStartOptions, sessionId: string | null): string[] {
    const argv = [...this.bin, '-p', '--output-format', 'stream-json']
    if (sessionId !== null) argv.push('--resume', sessionId)
    if (opts.model) argv.push('--model', opts.model)
    if (opts.effort) argv.push('--effort', opts.effort)
    argv.push('--disable-slash-commands')
    if (opts.permissions === 'bypass') argv.push('--dangerously-skip-permissions')
    else if (opts.permissions === 'read-only') argv.push('--mode', 'plan')
    else if (opts.permissions === 'workspace-write') argv.push('--mode', 'accept-edits')
    if (opts.outputSchema) argv.push('--json-schema', opts.outputSchema)
    argv.push(...(opts.extraArgs ?? []))
    return argv
  }

  private static message(opts: AgentStartOptions): string {
    return opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt
  }

  private spawn(argv: string[], opts: AgentStartOptions): AgentProcess {
    const seat = opts.seat === null ? null : (opts.seat ?? this.seat ?? this.kind)
    opts = { ...opts, seat }
    const translator = new AgyTranslator()
    return spawnAgent(argv, opts, translator, {
      seat,
      model: () => opts.model ?? null,
      effort: opts.effort ?? null,
      stdin: AgyHarness.message(opts),
    })
  }
}
