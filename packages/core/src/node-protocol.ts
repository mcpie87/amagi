import { z } from 'zod'
import { nodeHealth } from './node-health.ts'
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
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !/\p{Cc}/u.test(value))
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

const workerKind = z.enum(['claude', 'codex', 'opencode', 'omp', 'agy'])
const modelHarnessKind = workerKind
const reportedModelId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((value) => !/\p{Cc}/u.test(value))
const reportedModelList = z.array(reportedModelId).max(2000).refine(distinct)
const setupDigest = z
  .string()
  .regex(/^[0-9a-f]{64}(?![\s\S])/)
  .nullable()
const capabilityMap = <T extends z.ZodType>(value: T) =>
  z.record(repoId, value).refine((entries) => Object.keys(entries).length <= MAX_CAPABILITIES)

const NODE_ADJECTIVES = [
  'amber',
  'ash',
  'birch',
  'brisk',
  'calm',
  'cedar',
  'clear',
  'cobalt',
  'crisp',
  'dawn',
  'dusk',
  'fern',
  'flint',
  'frost',
  'gold',
  'hazel',
  'jade',
  'keen',
  'lush',
  'mist',
  'moss',
  'oak',
  'opal',
  'pine',
  'plum',
  'quiet',
  'reed',
  'sage',
  'slate',
  'swift',
  'teal',
  'warm',
] as const

const NODE_NOUNS = [
  'badger',
  'brook',
  'cairn',
  'cliff',
  'cloud',
  'crane',
  'creek',
  'crow',
  'dune',
  'finch',
  'fjord',
  'fox',
  'glade',
  'grove',
  'hawk',
  'heron',
  'isle',
  'lark',
  'lynx',
  'marsh',
  'meadow',
  'moth',
  'newt',
  'otter',
  'owl',
  'peak',
  'quail',
  'ridge',
  'robin',
  'shore',
  'sparrow',
  'wren',
] as const

function randomUint32(): number {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return buf[0] ?? 0
}

/** Generates a readable lowercase node ID matching `nodeId`, avoiding IDs in `taken`. */
export function randomNodeId(taken?: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const adj = NODE_ADJECTIVES[randomUint32() % NODE_ADJECTIVES.length]
    const noun = NODE_NOUNS[randomUint32() % NODE_NOUNS.length]
    const candidate = `${adj}-${noun}`
    if (!taken?.has(candidate)) return candidate
  }
  for (;;) {
    const adj = NODE_ADJECTIVES[randomUint32() % NODE_ADJECTIVES.length]
    const noun = NODE_NOUNS[randomUint32() % NODE_NOUNS.length]
    const suffix = (randomUint32() & 0xffff).toString(16).padStart(4, '0')
    const candidate = `${adj}-${noun}-${suffix}`
    if (!taken?.has(candidate)) return candidate
  }
}

export const nodeEnrollment = z.strictObject({
  id: nodeId,
  repos: z.array(repoId).max(MAX_CAPABILITIES).refine(distinct),
  workers: z.array(workerId).max(MAX_CAPABILITIES).refine(distinct),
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
  health: nodeHealth.optional(),
  models: z.partialRecord(modelHarnessKind, reportedModelList).optional(),
})

export const nodeAssignment = z.strictObject({
  nodeId,
  repo: repoId,
  taskId: opaqueId,
  attempt: sequence,
  workerId,
  workerKind: workerKind.optional(),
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
