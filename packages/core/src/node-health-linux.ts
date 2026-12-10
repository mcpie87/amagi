import { readFileSync, statfsSync } from 'node:fs'
import { cpus, freemem, hostname, networkInterfaces, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { type NodeHealth, nodeHealth } from './node-health.ts'

const cgroupRoot = '/sys/fs/cgroup'

function read(path: string) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function limitingCgroups() {
  const path = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup'))?.[1]
  let cpu: { dir: string; cores: number } | undefined
  let memory: { dir: string; totalBytes: number } | undefined
  if (path === undefined) return { cpu, memory }
  for (let dir = join(cgroupRoot, path); dir.startsWith(`${cgroupRoot}/`); dir = dirname(dir)) {
    const [quota, period] = read(join(dir, 'cpu.max')).trim().split(/\s+/)
    const cores = Number(quota) / Number(period)
    if (Number.isFinite(cores) && cores > 0 && (cpu === undefined || cores < cpu.cores)) {
      cpu = { dir, cores }
    }
    const totalBytes = Number(read(join(dir, 'memory.max')).trim())
    if (
      Number.isSafeInteger(totalBytes) &&
      totalBytes > 0 &&
      (memory === undefined || totalBytes < memory.totalBytes)
    ) {
      memory = { dir, totalBytes }
    }
  }
  return { cpu, memory }
}

export function sampleNodeHealth(stateDir: string): () => NodeHealth | undefined {
  let previousHost: { cores: number; total: number; idle: number } | undefined
  let previousGroup: { dir: string; usedMicros: number; at: number } | undefined
  return () => {
    try {
      const addresses = new Set<string>()
      for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) if (!entry.internal) addresses.add(entry.address)
      }
      const sample: NodeHealth = {
        hostname: hostname().slice(0, 255),
        addresses: [...addresses].slice(0, 32),
      }
      const processors = cpus()
      let idle = 0
      let total = 0
      for (const { times } of processors) {
        idle += times.idle
        total += times.idle + times.user + times.nice + times.sys + times.irq
      }
      const cores = processors.length
      if (cores > 0) {
        sample.cpu = { cores }
        if (previousHost?.cores === cores && total > previousHost.total) {
          const fraction = 1 - (idle - previousHost.idle) / (total - previousHost.total)
          sample.cpu.usedCores = cores * Math.max(0, Math.min(1, fraction))
        }
      }
      previousHost = { cores, total, idle }

      const totalBytes = totalmem()
      if (totalBytes > 0) {
        const availableKiB = /^MemAvailable:\s+(\d+) kB$/m.exec(read('/proc/meminfo'))?.[1]
        const available = availableKiB === undefined ? freemem() : Number(availableKiB) * 1024
        sample.memory = { totalBytes, usedBytes: Math.max(0, totalBytes - available) }
      }
      try {
        const { bsize, blocks, bfree, bavail } = statfsSync(stateDir)
        if (bsize > 0 && blocks > 0) {
          sample.storage = {
            totalBytes: blocks * bsize,
            usedBytes: (blocks - bfree) * bsize,
            availableBytes: bavail * bsize,
          }
        }
      } catch {
        // Filesystem stats are not required for readiness.
      }

      const limits = limitingCgroups()
      if (limits.cpu !== undefined) {
        const { dir, cores } = limits.cpu
        sample.cgroupCpu = { cores }
        const usedMicros = Number(/^usage_usec (\d+)$/m.exec(read(join(dir, 'cpu.stat')))?.[1])
        const at = performance.now()
        if (
          previousGroup?.dir === dir &&
          usedMicros >= previousGroup.usedMicros &&
          at > previousGroup.at
        ) {
          sample.cgroupCpu.usedCores =
            (usedMicros - previousGroup.usedMicros) / ((at - previousGroup.at) * 1000)
        }
        previousGroup = Number.isFinite(usedMicros) ? { dir, usedMicros, at } : undefined
      } else {
        previousGroup = undefined
      }
      if (limits.memory !== undefined) {
        const { dir, totalBytes } = limits.memory
        const used = read(join(dir, 'memory.current')).trim()
        if (used !== '') sample.cgroupMemory = { totalBytes, usedBytes: Number(used) }
      }
      return nodeHealth.safeParse(sample).data
    } catch {
      return undefined
    }
  }
}
