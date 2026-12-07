import { z } from 'zod'
import {
  jsonBytes,
  NODE_MAX_COMMAND_BYTES,
  NODE_MAX_PENDING_COMMANDS,
  nodeCommand,
  nodeCommit,
  nodeJson,
  nodeObservation,
} from './node-workspace-wire.ts'

export const NODE_PROTOCOL_VERSION = 1
export const NODE_MAX_POLL_MS = 25_000
const MAX_CAPABILITIES = 128
const MAX_EVENT_BATCH_BYTES = 96 * 1024

export const nodeId = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/)
export const nodeToken = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]+$/)
const repoId = z
  .string()
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const workerId = z
  .string()
  .max(128)
  .regex(/^[a-z0-9-]+$/)
const opaqueId = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
const seatName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}]+$/u)
const sequence = z.number().int().positive()
const distinct = <T>(values: T[]): boolean => new Set(values).size === values.length

const workerKind = z.enum(['codex', 'claude', 'agy'])
const setupDigest = z
  .string()
  .regex(/^[0-9a-f]{64}(?![\s\S])/)
  .nullable()
const capabilityMap = <T extends z.ZodType>(value: T) =>
  z.record(repoId, value).refine((entries) => Object.keys(entries).length <= MAX_CAPABILITIES)

export const nodeEnrollment = z.strictObject({
  id: nodeId,
  repos: z.array(repoId).min(1).max(MAX_CAPABILITIES).refine(distinct),
  workers: z.array(workerId).min(1).max(MAX_CAPABILITIES).refine(distinct),
})

export const nodeHello = z.strictObject({
  version: sequence,
  repos: z.array(repoId).max(MAX_CAPABILITIES).refine(distinct),
  workers: z
    .array(
      z.strictObject({
        id: workerId,
        ready: z.boolean(),
        kind: workerKind.optional(),
        reason: z
          .string()
          .min(1)
          .max(256)
          .refine((value) => !/\p{Cc}/u.test(value))
          .optional(),
      }),
    )
    .max(MAX_CAPABILITIES)
    .refine((workers) => distinct(workers.map(({ id }) => id))),
  repoBases: capabilityMap(z.array(nodeCommit).max(16).refine(distinct)).optional(),
  repoSetup: capabilityMap(setupDigest).optional(),
  slots: z.number().int().min(0).max(MAX_CAPABILITIES),
  draining: z.boolean().optional(),
})

export const nodeAssignment = z.strictObject({
  nodeId,
  repo: repoId,
  taskId: opaqueId,
  attempt: sequence,
  workerId,
  workerKind: workerKind.exclude(['agy']).optional(),
  setupDigest: setupDigest.optional(),
  seat: seatName,
  slotKeys: z.array(seatName).min(1).max(MAX_CAPABILITIES).refine(distinct).optional(),
  base: nodeCommit,
  workspaceId: opaqueId,
})

export const nodeLease = nodeAssignment.omit({ slotKeys: true }).extend({
  leaseId: nodeToken,
  seatKey: seatName,
  expiresAt: sequence,
})
export type NodeLease = z.infer<typeof nodeLease>

export const nodePoll = z.strictObject({
  leaseId: nodeToken.optional(),
  waitMs: z.number().int().min(0).max(NODE_MAX_POLL_MS).optional(),
})

export const nodeCancelReason = z.enum(['cancelled', 'expired', 'revoked', 'permissions-changed'])
export const nodePollResult = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('idle'),
    reason: z.enum(['ready', 'hello-required', 'draining', 'revoked']),
  }),
  z.strictObject({ kind: z.literal('run'), lease: nodeLease }),
  z.strictObject({
    kind: z.literal('heartbeat'),
    leaseId: nodeToken,
    expiresAt: sequence,
    commands: z
      .array(nodeCommand)
      .max(NODE_MAX_PENDING_COMMANDS)
      .refine((commands) => jsonBytes(commands) <= NODE_MAX_COMMAND_BYTES),
  }),
  z.strictObject({
    kind: z.literal('cancel'),
    leaseId: nodeToken,
    reason: nodeCancelReason.or(z.literal('finished')),
  }),
])
export type NodePollResult = z.infer<typeof nodePollResult>

export const nodeEvents = z.strictObject({
  leaseId: nodeToken,
  events: z
    .array(z.strictObject({ seq: sequence, event: nodeObservation }))
    .min(1)
    .max(32)
    .refine((events) => jsonBytes(events) <= MAX_EVENT_BATCH_BYTES),
})

export const nodeStopCompletion = z.strictObject({
  leaseId: nodeToken,
  status: z.literal('stopped'),
})
export const nodeCompletion = z.discriminatedUnion('status', [
  nodeStopCompletion,
  z.strictObject({ leaseId: nodeToken, status: z.enum(['succeeded', 'failed']), result: nodeJson }),
])

export class NodeProtocolError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 426,
    message: string,
  ) {
    super(message)
    this.name = 'NodeProtocolError'
  }
}
