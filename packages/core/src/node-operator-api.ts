import { z } from 'zod'
import { nodeHealth } from './node-health.ts'

const assignment = z.object({ nodeId: z.string(), workerId: z.string() })
export const nodeWorkerChoices = z.object({
  choices: z.array(
    assignment.extend({
      name: z.string(),
      seat: z.string().nullable(),
      reason: z.string().nullable(),
    }),
  ),
})

const nodeFleetEntry = z.object({
  id: z.string(),
  token: z.string().nullable().default(null),
  status: z.enum([
    'Revoked',
    'Offline',
    'Draining',
    'Busy',
    'Ready',
    'Sign-in required',
    'Not ready',
  ]),
  lastHeartbeat: z.number().nullable(),
  health: nodeHealth.extend({ reportedAt: z.number().int().nonnegative() }).nullable(),
  slots: z.number().int().nonnegative(),
  allowedRepos: z.array(z.string()),
  allowedWorkers: z.array(z.string()),
  workers: z.array(
    z.object({
      id: z.string(),
      kind: z.string().optional(),
      ready: z.boolean(),
      reason: z.string().optional(),
    }),
  ),
  assignments: z.array(
    assignment.extend({
      repo: z.string(),
      taskId: z.string(),
      attempt: z.number().int(),
      seat: z.string(),
      state: z.enum(['offered', 'active', 'quarantined']),
    }),
  ),
})
export type NodeFleetEntry = z.infer<typeof nodeFleetEntry>
export const nodeFleet = z.object({
  nodes: z.array(nodeFleetEntry),
  repos: z.array(z.object({ key: z.string(), name: z.string() })),
  workers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      model: z.string().optional(),
      effort: z.string().optional(),
      seat: z.string(),
      repos: z.array(z.string()),
    }),
  ),
})
