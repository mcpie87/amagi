import { expect, test } from 'bun:test'
import { hostSlots } from './node-config.ts'

test('caps configured slots by the CPUs and RAM each slot is limited to', () => {
  const config = { slots: 8, limits: { cpu: 2, memoryMiB: 1024, pids: 64 } }
  const GiB = 1024 ** 3
  expect(hostSlots(config, 64, 64 * GiB)).toBe(8)
  expect(hostSlots(config, 7, 64 * GiB)).toBe(3)
  expect(hostSlots(config, 64, 2.5 * GiB)).toBe(2)
  expect(hostSlots(config, 1, 64 * GiB)).toBe(0)
})
