import { z } from 'zod'
import { EventBody } from './events.ts'
import { nodeHealth } from './node-health.ts'
import { MAX_WORKSPACE_DELTA_BYTES, type WorkspaceAgentRequest } from './task-workspace.ts'
import { WorkflowIntervention } from './workflow.ts'

export const NODE_PROTOCOL_VERSION = 6
export const NODE_MAX_POLL_MS = 25_000
const MAX_CAPABILITIES = 128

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
const noControl = (value: string): boolean => !/\p{Cc}/u.test(value)
const trimmedText = (max: number) => z.string().trim().min(1).max(max).refine(noControl)
const workerId = trimmedText(128)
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

const NODE_MAX_INLINE_BYTES = 64 * 1024

export const nodeCommit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})(?![\s\S])/)

type NodeJson = null | boolean | number | string | NodeJson[] | { [key: string]: NodeJson }

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

export function isNodeJson(input: unknown): input is NodeJson {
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
}

const workerKind = z.enum(['claude', 'codex', 'opencode', 'omp', 'agy'])
const reportedModelId = trimmedText(200)
const reportedModelList = z.array(reportedModelId).max(2000).refine(distinct)
const setupDigest = z
  .string()
  .regex(/^[0-9a-f]{64}(?![\s\S])/)
  .nullable()
const capabilityMap = <T extends z.ZodType>(value: T) =>
  z.record(repoId, value).refine((entries) => Object.keys(entries).length <= MAX_CAPABILITIES)

const NODE_ADJECTIVES =
  'amber ash birch brisk calm cedar clear cobalt crisp dawn dusk fern flint frost gold hazel jade keen lush mist moss oak opal pine plum quiet reed sage slate swift teal warm'.split(
    ' ',
  )

const NODE_NOUNS =
  'badger brook cairn cliff cloud crane creek crow dune finch fjord fox glade grove hawk heron isle lark lynx marsh meadow moth newt otter owl peak quail ridge robin shore sparrow wren'.split(
    ' ',
  )

function randomUint32(): number {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return buf[0] ?? 0
}

/** Generates a readable lowercase node ID matching `nodeId`, avoiding IDs in `taken`. */
export function randomNodeId(taken?: ReadonlySet<string>): string {
  const pick = () =>
    `${NODE_ADJECTIVES[randomUint32() % NODE_ADJECTIVES.length]}-${NODE_NOUNS[randomUint32() % NODE_NOUNS.length]}`
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = pick()
    if (!taken?.has(candidate)) return candidate
  }
  for (;;) {
    const candidate = `${pick()}-${(randomUint32() & 0xffff).toString(16).padStart(4, '0')}`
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
  models: z.partialRecord(workerKind, reportedModelList).optional(),
})

/** A task waiting on the controller for a qualified node: one with every listed profile ready and the repo prepared. */
export const nodeQueuedTask = z.strictObject({
  repo: repoId,
  taskId: opaqueId,
  attempt: sequence,
  workerId,
  workerKind: workerKind.optional(),
  profiles: z
    .array(z.strictObject({ id: workerId, kind: workerKind }))
    .max(MAX_CAPABILITIES)
    .refine((profiles) => distinct(profiles.map(({ id }) => id))),
  setupDigest: setupDigest.optional(),
  seat: seatName,
  base: nodeCommit,
  workspaceId: opaqueId,
})

const nodeLease = nodeQueuedTask.omit({ profiles: true }).extend({
  nodeId,
  leaseId: nodeToken,
  seatKey: seatName,
  expiresAt: sequence,
  /** Grows with every lease of the task, so the controller can reject an older lease's work. */
  epoch: sequence,
})
export type NodeLease = z.infer<typeof nodeLease>

/** The workflow agent step a leased run is on, so the controller can offer interventions on it. */
const stepBase = { id: z.uuid(), phase: z.string().max(256) }
const nodeAgentStep = z.union([
  z.strictObject({ ...stepBase, state: z.enum(['running', 'pausing', 'paused']) }),
  z.strictObject({
    ...stepBase,
    state: z.enum(['discussing', 'waitingForOpening', 'waitingForReply']),
    stepSeq: sequence,
  }),
])

export const nodePoll = z.strictObject({
  leaseId: nodeToken.optional(),
  waitMs: z.number().int().min(0).max(NODE_MAX_POLL_MS).optional(),
  step: nodeAgentStep.nullable().optional(),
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
    interventions: z.array(WorkflowIntervention).max(32).optional(),
  }),
  z.strictObject({
    kind: z.literal('cancel'),
    leaseId: nodeToken,
    reason: nodeCancelReason.or(z.literal('finished')),
  }),
])
export type NodePollResult = z.infer<typeof nodePollResult>

/** Task events the node's workflow run appended, mirrored into the controller store in order. */
export const nodeEvents = z.strictObject({
  leaseId: nodeToken,
  events: z
    .array(
      z.strictObject({
        seq: sequence,
        // shortcut: the node may append any event but an answer, upgrade to a per-type allowlist when nodes are less trusted.
        event: EventBody.refine((event) => event.type !== 'question.answered'),
      }),
    )
    .min(1)
    .max(32)
    .refine((events) => jsonBytes(events) <= 800 * 1024),
})

export const nodeLeaseRequest = z.strictObject({ leaseId: nodeToken })

/** A harness session file in a snapshot: `claude.<session>.jsonl` or `codex.<rollout file>`. */
export const SNAPSHOT_SESSION = /^(?:claude|codex)\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.jsonl$/
const snapshotSession = z.string().regex(SNAPSHOT_SESSION)
/** The worktree bundle a snapshot upload carries, stored by the controller as `NNNN.bundle`. */
export const SNAPSHOT_BUNDLE = 'wip.bundle'
/** A stored snapshot file a resuming node downloads. */
export const nodeSnapshotFile = z.union([z.string().regex(/^\d{4}\.bundle$/), snapshotSession])

/** What a node needs to run the leased task's workflow, and the task's controller events so far. */
export const nodeTaskSpec = z.strictObject({
  task: z.record(z.string(), z.unknown()),
  workflow: z.record(z.string(), z.unknown()).optional(),
  workflowName: z.string().max(256).optional(),
  config: z.record(z.string(), z.unknown()),
  events: z.array(EventBody),
  tracker: z.strictObject({ create: z.boolean(), edit: z.boolean() }).optional(),
  /** The lost attempt's last snapshot to restore before continuing: its bundle count and session files. */
  snapshot: z
    .strictObject({
      bundles: z.number().int().min(1).max(9999),
      sessions: z.array(snapshotSession).max(16),
      handoff: z.string().max(64 * 1024),
    })
    .optional(),
})
export type NodeTaskSpec = z.infer<typeof nodeTaskSpec>

const text = (max: number, min = 0) => z.string().min(min).max(max)
/** A committed delta the controller imports, commits and opens as a pull request. */
export const nodePublish = z.strictObject({
  leaseId: nodeToken,
  patch: z.string().min(1).max(MAX_WORKSPACE_DELTA_BYTES),
  message: text(64 * 1024, 1),
  branch: text(256, 1),
  title: text(1024, 1),
  body: text(1024 * 1024, 1),
  labels: z.array(text(128, 1)).max(32),
})
export type NodePublish = z.infer<typeof nodePublish>
export const nodePublished = z.strictObject({
  number: z.number().int().positive(),
  url: z.string().min(1).max(2048),
})

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024
/**
 * The next chunk of a snapshot file, sent in order from offset 0. The last chunk
 * stores the file for the task.
 */
export const nodeUpload = z.strictObject({
  leaseId: nodeToken,
  name: z.union([z.literal(SNAPSHOT_BUNDLE), snapshotSession]),
  offset: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
  data: z.base64().max((UPLOAD_CHUNK_BYTES / 3) * 4 + 4),
  done: z.boolean(),
})
export type NodeUpload = z.infer<typeof nodeUpload>
/** Acknowledgement of an upload chunk; `url` stays null for stored snapshot files. */
export const nodeUploaded = z.strictObject({ url: z.null() })
export type NodeUploaded = z.infer<typeof nodeUploaded>

/** A tracker call a node run makes; the controller applies it to the leased task or its own proposals. */
export const nodeTrackerCall = z.strictObject({
  leaseId: nodeToken,
  call: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('get'), id: opaqueId }),
    z.strictObject({ op: z.literal('comment'), id: opaqueId, body: text(64 * 1024, 1) }),
    z.strictObject({
      op: z.literal('createTask'),
      input: z.strictObject({
        title: text(1024, 1),
        description: text(256 * 1024),
        acceptanceCriteria: text(64 * 1024).nullable(),
        priority: z.number().int().min(0).max(4).nullable(),
        labels: z.array(text(128, 1)).max(32),
        dependencies: z.array(opaqueId).max(0),
        parent: opaqueId,
      }),
    }),
    z.strictObject({
      op: z.literal('updateTask'),
      id: opaqueId,
      input: z.strictObject({ description: text(256 * 1024) }),
    }),
    z.strictObject({
      op: z.literal('openMergeRequest'),
      id: opaqueId,
      branch: text(255, 1),
      // The node's work against the lease base, published by the controller under `branch`.
      patch: z.string().min(1).max(MAX_WORKSPACE_DELTA_BYTES),
    }),
    z.strictObject({ op: z.literal('closeIssue'), id: opaqueId }),
  ]),
})
export type NodeTrackerCall = z.infer<typeof nodeTrackerCall>['call']
/** What an issue action answers: the opened merge request, null after a close, or why it failed. */
export const nodeIssueActionResult = z.union([
  nodePublished,
  z.strictObject({ error: z.string().max(64 * 1024) }),
  z.null(),
])

export const nodeCompletion = z.strictObject({
  leaseId: nodeToken,
  status: z.enum(['stopped', 'finished']),
})

export class NodeProtocolError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 426,
    message: string,
  ) {
    super(message)
    this.name = 'NodeProtocolError'
  }
}

export type NodeInteraction =
  | { kind: 'task.question'; requestId: string; question: string; options: string[] }
  | {
      kind: 'task.git'
      requestId: string
      verb: 'merge-base' | 'commit'
      message?: string | undefined
    }

export type WorkspaceCommand =
  | { kind: 'prepare'; branch: string; setupCommand: string | null }
  | { kind: 'attach'; entries: Array<{ path: string; content: string | null }> }
  | { kind: 'attachments' }
  | { kind: 'status' }
  | { kind: 'snapshot' }
  | { kind: 'check' }
  | {
      kind: 'terminal'
      command: string
      env?: Record<string, string> | undefined
      image?: string | undefined
    }
  | { kind: 'review'; previousSnapshot?: string | undefined }
  | { kind: 'replies.prepare'; round: number; schema: object }
  | { kind: 'replies.read'; round: number }
  | { kind: 'replies.remove'; round: number }
  | { kind: 'agent'; sessionId: string | null; request: WorkspaceAgentRequest }
  | { kind: 'agent.kill'; commandId: string }
  | {
      kind: 'task.respond'
      commandId: string
      requestId: string
      response:
        | { kind: 'answer'; text: string }
        | { kind: 'git'; verb: 'merge-base' | 'commit'; message?: string | undefined }
    }
  | { kind: 'delta'; maxBytes: number }
  | { kind: 'git'; verb: 'merge-base' }
  | { kind: 'git'; verb: 'commit'; message: string }
  | { kind: 'release' }
