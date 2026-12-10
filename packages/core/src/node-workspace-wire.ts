import { z } from 'zod'
import { AgentEvent, AgentRole, CheckResult } from './events.ts'
import { MAX_WORKSPACE_DELTA_BYTES, type WorkspaceAgentRequest } from './task-workspace.ts'

export const NODE_MAX_COMMAND_BYTES = 23 * 1024 * 1024
export const NODE_MAX_PENDING_COMMANDS = 16
export const NODE_MAX_INLINE_BYTES = 64 * 1024
export const NODE_MAX_CHUNK_BYTES = 64 * 1024
export const NODE_MAX_RESULT_BYTES = 2 * MAX_WORKSPACE_DELTA_BYTES

export const nodeCommit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})(?![\s\S])/)
const commandId = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+(?![\s\S])/)
const singleLine = z
  .string()
  .min(1)
  .refine((value) => !/\p{Cc}/u.test(value))
const relativePath = singleLine.max(4096).refine((path) => {
  return (
    !path.includes('\\') && path.split('/').every((part) => part && part !== '.' && part !== '..')
  )
})

export type NodeJson = null | boolean | number | string | NodeJson[] | { [key: string]: NodeJson }

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

export const nodeJson = z.custom<NodeJson>((input) => {
  let budget = NODE_MAX_INLINE_BYTES
  function visit(value: unknown, depth: number): value is NodeJson {
    if (depth > 16 || --budget < 0) return false
    if (value === null || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value === 'string') {
      budget -= Buffer.byteLength(value)
      return budget >= 0
    }
    if (Array.isArray(value)) {
      for (const item of value) if (!visit(item, depth + 1)) return false
      return true
    }
    if (typeof value !== 'object') return false
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    for (const [key, item] of Object.entries(value)) {
      budget -= Buffer.byteLength(key)
      if (!visit(item, depth + 1)) return false
    }
    return true
  }
  return visit(input, 0) && jsonBytes(input) <= NODE_MAX_INLINE_BYTES
})

const jsonSchema = z.custom<object>(
  (input) =>
    input !== null &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    nodeJson.safeParse(input).success,
)

const base64 = (bytes: number) =>
  z
    .string()
    .max(4 * Math.ceil(bytes / 3))
    .refine((data) => {
      return (
        data.length % 4 === 0 &&
        /^[A-Za-z0-9+/]*={0,2}(?![\s\S])/.test(data) &&
        Buffer.byteLength(data, 'base64') <= bytes
      )
    })
const attachment = z.strictObject({
  path: relativePath,
  content: base64(MAX_WORKSPACE_DELTA_BYTES).nullable(),
})
const resumeId = singleLine.max(256)
const round = z.number().int().positive()
const request = z
  .strictObject({
    prompt: z
      .string()
      .min(1)
      .max(1024 * 1024),
    systemPrompt: z
      .string()
      .max(256 * 1024)
      .optional(),
    model: singleLine.max(256).optional(),
    effort: singleLine.max(128).optional(),
    role: AgentRole,
    phase: singleLine.max(128),
    permissions: z.enum(['read-only', 'workspace-write']),
    outputSchema: jsonSchema.optional(),
  })
  .transform((value) => value as WorkspaceAgentRequest)

const requestId = z.uuid()
const gitVerb = z.enum(['merge-base', 'commit'])
const gitMessage = singleLine.max(4096)
const interactionText = z.string().trim().min(1).max(8192)
export const nodeInteraction = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('task.question'),
    requestId,
    question: interactionText,
    options: z.array(singleLine.max(500)).max(16),
  }),
  z.strictObject({
    kind: z.literal('task.git'),
    requestId,
    verb: gitVerb,
    message: gitMessage.optional(),
  }),
])
export type NodeInteraction = z.infer<typeof nodeInteraction>

export const workspaceCommand = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('prepare'),
      branch: singleLine.max(256).refine((branch) => !branch.startsWith('-')),
      setupCommand: z
        .string()
        .max(16 * 1024)
        .nullable(),
    }),
    z.strictObject({
      kind: z.literal('attach'),
      entries: z
        .array(attachment)
        .max(4096)
        .refine((entries) => {
          let bytes = 0
          const paths = new Set<string>()
          for (const { path, content } of entries) {
            if (paths.has(path)) return false
            paths.add(path)
            if (content !== null) bytes += Buffer.byteLength(content, 'base64')
            if (bytes > MAX_WORKSPACE_DELTA_BYTES) return false
          }
          return true
        }),
    }),
    z.strictObject({ kind: z.literal('attachments') }),
    z.strictObject({ kind: z.literal('status') }),
    z.strictObject({ kind: z.literal('snapshot') }),
    z.strictObject({ kind: z.literal('check') }),
    z.strictObject({
      kind: z.literal('terminal'),
      command: z
        .string()
        .min(1)
        .max(16 * 1024),
      env: z
        .record(
          z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
          z
            .string()
            .max(8192)
            .refine((value) => !value.includes('\0')),
        )
        .optional(),
    }),
    z.strictObject({ kind: z.literal('review'), previousSnapshot: nodeCommit.optional() }),
    z.strictObject({ kind: z.literal('replies.prepare'), round, schema: jsonSchema }),
    z.strictObject({ kind: z.literal('replies.read'), round }),
    z.strictObject({ kind: z.literal('replies.remove'), round }),
    z.strictObject({ kind: z.literal('agent'), sessionId: resumeId.nullable(), request }),
    z.strictObject({ kind: z.literal('agent.kill'), commandId }),
    z.strictObject({
      kind: z.literal('task.respond'),
      commandId,
      requestId,
      response: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('answer'), text: interactionText }),
        z.strictObject({ kind: z.literal('git'), verb: gitVerb, message: gitMessage.optional() }),
      ]),
    }),
    z.strictObject({
      kind: z.literal('delta'),
      maxBytes: z.number().int().positive().max(MAX_WORKSPACE_DELTA_BYTES),
    }),
    z.discriminatedUnion('verb', [
      z.strictObject({ kind: z.literal('git'), verb: z.literal('merge-base') }),
      z.strictObject({
        kind: z.literal('git'),
        verb: z.literal('commit'),
        message: z
          .string()
          .min(1)
          .max(16 * 1024),
      }),
    ]),
    z.strictObject({ kind: z.literal('release') }),
  ])
  .refine((command) => jsonBytes(command) <= NODE_MAX_COMMAND_BYTES)

export type WorkspaceCommand = z.infer<typeof workspaceCommand>
export const nodeCommand = z.strictObject({ id: commandId, command: workspaceCommand })

export const nodeSetupReport = z.strictObject({
  command: z.string(),
  exitCode: z.number().int(),
  durationMs: z.number().nonnegative(),
  output: z.string(),
})
const observationValue = z
  .union([AgentEvent, nodeSetupReport, nodeInteraction])
  .refine((value) => nodeJson.safeParse(value).success)
export const nodeObservation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('command.event'), commandId, value: observationValue }),
  z.strictObject({
    kind: z.literal('command.chunk'),
    commandId,
    data: base64(NODE_MAX_CHUNK_BYTES).min(4),
  }),
  z.strictObject({ kind: z.literal('command.done'), commandId, value: nodeJson.optional() }),
  z.strictObject({
    kind: z.literal('command.failed'),
    commandId,
    message: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value) <= 4096),
  }),
])
export type NodeObservation = z.infer<typeof nodeObservation>

const noResult = z.null().optional()
const agentOutcome = z.strictObject({
  exitCode: z.number().int(),
  ok: z.boolean(),
  sessionId: resumeId.nullable(),
  summary: z.string().nullable(),
  usage: z
    .strictObject({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cachedTokens: z.number().int().nonnegative(),
      costUsd: z.number().nonnegative().nullable(),
    })
    .nullable(),
  stderr: z.string(),
})
const resultSchemas = {
  prepare: noResult,
  attach: noResult,
  attachments: z
    .array(z.string().refine((path) => relativePath.safeParse(path.replace(/\/$/, '')).success))
    .max(4096),
  status: z.string(),
  snapshot: nodeCommit,
  check: z.array(CheckResult).max(256),
  terminal: z.strictObject({ exitCode: z.number().int(), output: z.string() }),
  review: z.strictObject({ diff: z.string(), changedFiles: z.array(z.string()) }),
  'replies.prepare': z.strictObject({ agentPath: singleLine.max(4096) }),
  'replies.read': z.string(),
  'replies.remove': noResult,
  agent: agentOutcome,
  'agent.kill': noResult,
  'task.respond': nodeCommit.or(noResult),
  delta: z.strictObject({ baseCommit: nodeCommit, patch: z.string() }),
  git: nodeCommit,
  release: noResult,
} satisfies Record<WorkspaceCommand['kind'], z.ZodType>

export function workspaceCommandResult(
  command:
    | { kind: Exclude<WorkspaceCommand['kind'], 'delta'> }
    | Extract<WorkspaceCommand, { kind: 'delta' }>,
  value: unknown,
  base: string,
): boolean {
  if (command.kind === 'delta') {
    const delta = resultSchemas.delta.safeParse(value)
    return (
      delta.success &&
      delta.data.baseCommit === base &&
      Buffer.byteLength(delta.data.patch) <= command.maxBytes
    )
  }
  return resultSchemas[command.kind].safeParse(value).success
}
