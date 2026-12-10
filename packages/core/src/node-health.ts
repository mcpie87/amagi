import { z } from 'zod'

const bytes = z.number().int().nonnegative()
const cpu = z.strictObject({
  cores: z.number().positive(),
  usedCores: z.number().nonnegative().optional(),
})
const memory = z.strictObject({
  totalBytes: bytes.positive(),
  usedBytes: bytes,
})

export const nodeHealth = z.strictObject({
  hostname: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}]+$/u),
  addresses: z.array(z.union([z.ipv4(), z.ipv6()])).max(32),
  cpu: cpu.optional(),
  memory: memory.optional(),
  storage: memory.extend({ availableBytes: bytes }).optional(),
  cgroupCpu: cpu.optional(),
  cgroupMemory: memory.optional(),
})

export type NodeHealth = z.infer<typeof nodeHealth>
