import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { nodeId, nodeToken } from './node-protocol.ts'

const repoKey = z
  .string()
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/)
const workerKey = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !/\p{Cc}/u.test(value))
const localName = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?![\s\S])/)
const serviceName = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?![\s\S])/)
const localPath = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'))
const image = z
  .string()
  .max(512)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*(?![\s\S])/)
const command = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'))
const DEFAULT_STATE_DIR = 'state'
export const DEFAULT_TOOLS_IMAGE = 'localhost/amagi-project-tools:1'
export const defaultProfileImage = (kind: 'codex' | 'claude'): string => `localhost/amagi-${kind}:1`
const DEFAULT_LIMITS = { cpu: 2, memory_mib: 2048, pids: 256 }

const profileKind = z.enum(['claude', 'codex', 'opencode', 'omp', 'agy'])
const profile = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.enum(['codex', 'claude']),
    image: image.optional(),
    login_dir: localPath.optional(),
  }),
  z.strictObject({ kind: z.enum(['agy', 'opencode', 'omp']) }),
])
const profileWorker = z.strictObject({
  name: workerKey,
  model: z.string().trim().min(1).max(256).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  profile: localName.optional(),
})
const profileEntry = z.union([profile, z.array(profileWorker)])
const service = z.strictObject({
  image,
  env: z
    .record(
      z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*(?![\s\S])/),
      z.string().refine((value) => !value.includes('\0')),
    )
    .default({}),
  command: z.array(command).min(1).optional(),
})
const project = z.strictObject({
  setup: command.optional(),
  checks: z.array(command).max(256).default([]),
  services: z.record(serviceName, service).default({}),
})
const nodeYaml = z.strictObject({
  id: nodeId,
  controller: z.string(),
  allow_http: z.boolean().default(true),
  token_file: localPath,
  slots: z.number().int().min(1).max(128).default(1),
  /** Parked workspaces kept on disk; at this count the node takes no new tasks. */
  max_parked: z.number().int().min(0).max(1024).default(4),
  state_dir: localPath.default(DEFAULT_STATE_DIR),
  image: image.default(DEFAULT_TOOLS_IMAGE),
  repos: z.record(repoKey, localPath).default({}),
  workers: z.record(workerKey, localName).default({}),
  profiles: z.record(localName, profileEntry).default({}),
  projects: z.record(repoKey, project).default({}),
  limits: z
    .strictObject({
      cpu: z.number().positive().max(1024).default(DEFAULT_LIMITS.cpu),
      memory_mib: z
        .number()
        .int()
        .positive()
        .max(1024 * 1024)
        .default(DEFAULT_LIMITS.memory_mib),
      pids: z.number().int().positive().max(1_000_000).default(DEFAULT_LIMITS.pids),
    })
    .default(DEFAULT_LIMITS),
})

export type NativeNodeProfile = { kind: 'codex' | 'claude'; image: string; loginDir: string }
export type NodeProfile = NativeNodeProfile | { kind: 'agy' | 'opencode' | 'omp' }

export type NodeConfig = {
  id: string
  controller: string
  tokenFile: string
  slots: number
  maxParked: number
  stateDir: string
  image: string
  repos: Record<string, string>
  workers: Record<string, string>
  profiles: Record<string, NodeProfile>
  projects: Record<
    string,
    {
      setup?: string
      checks: string[]
      services: Record<string, { image: string; env: Record<string, string>; command?: string[] }>
    }
  >
  limits: { cpu: number; memoryMiB: number; pids: number }
}

function controllerOrigin(value: string, allowHttp: boolean): string {
  // Match the raw authority first so URL normalization cannot hide query, user info or path.
  const originPattern =
    /^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\p{Cc}\s\\:/?#@%]+)(?::[0-9]+)?\/?(?![\s\S])/u
  const url = URL.parse(value)
  if (!url || !originPattern.test(value))
    throw new Error('Node controller must be an HTTP(S) origin')
  if (!allowHttp && url.protocol === 'http:') {
    throw new Error('Node controller must be an HTTPS origin when allow_http is false')
  }
  return url.origin
}

export function loadNodeConfig(path: string): NodeConfig {
  let input: unknown
  try {
    input = Bun.YAML.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('Cannot read node configuration as YAML')
  }
  const parsed = nodeYaml.safeParse(input)
  if (!parsed.success) throw new Error('Invalid node configuration fields')
  const config = parsed.data
  const relative = (file: string) => resolve(dirname(path), file)
  const repos = Object.entries(config.repos)
  const runtimeProfiles: NodeConfig['profiles'] = {}
  const workers: Record<string, string> = { ...config.workers }

  for (const [key, entry] of Object.entries(config.profiles)) {
    if (Array.isArray(entry)) continue
    runtimeProfiles[key] =
      entry.kind === 'codex' || entry.kind === 'claude'
        ? {
            kind: entry.kind,
            image: entry.image ?? defaultProfileImage(entry.kind),
            loginDir: relative(entry.login_dir ?? `login-${entry.kind}`),
          }
        : { kind: entry.kind }
  }

  for (const [key, entry] of Object.entries(config.profiles)) {
    if (!Array.isArray(entry)) continue
    const parsedKind = profileKind.safeParse(key)
    if (!parsedKind.success) throw new Error('Invalid node configuration fields')
    const kind = parsedKind.data
    const defaultName = `native-${kind}`
    for (const item of entry) {
      if (Object.hasOwn(workers, item.name)) {
        throw new Error(`Duplicate node worker: ${item.name}`)
      }
      const target = item.profile ?? defaultName
      if (item.profile === undefined && !Object.hasOwn(runtimeProfiles, target)) {
        runtimeProfiles[target] =
          kind === 'codex' || kind === 'claude'
            ? {
                kind,
                image: defaultProfileImage(kind),
                loginDir: relative(`login-${kind}`),
              }
            : { kind }
      }
      workers[item.name] = target
    }
  }

  const workerEntries = Object.entries(workers)
  if (repos.length > 128 || workerEntries.length > 128) {
    throw new Error('Configure at most 128 node repositories and workers')
  }
  if (workerEntries.some(([, name]) => !Object.hasOwn(runtimeProfiles, name))) {
    throw new Error('Node workers must reference configured profiles')
  }
  if (Object.keys(config.projects).some((repo) => !Object.hasOwn(config.repos, repo))) {
    throw new Error('Node projects must reference configured repositories')
  }
  const projects: NodeConfig['projects'] = Object.fromEntries(
    Object.entries(config.projects).map(([key, { setup, checks, services }]) => [
      key,
      {
        ...(setup === undefined ? {} : { setup }),
        checks,
        services: Object.fromEntries(
          Object.entries(services).map(([name, { image, env, command }]) => [
            name,
            { image, env, ...(command === undefined ? {} : { command }) },
          ]),
        ),
      },
    ]),
  )
  return {
    id: config.id,
    controller: controllerOrigin(config.controller, config.allow_http),
    tokenFile: relative(config.token_file),
    slots: config.slots,
    maxParked: config.max_parked,
    stateDir: relative(config.state_dir),
    image: config.image,
    repos: Object.fromEntries(repos.map(([key, path]) => [key, relative(path)])),
    workers,
    profiles: runtimeProfiles,
    projects,
    limits: {
      cpu: config.limits.cpu,
      memoryMiB: config.limits.memory_mib,
      pids: config.limits.pids,
    },
  }
}

/** The slots the host can run: configured slots capped by CPUs and RAM, each slot needing its `limits`. */
export function hostSlots(
  config: Pick<NodeConfig, 'slots' | 'limits'>,
  cpus = availableParallelism(),
  memoryBytes = totalmem(),
): number {
  return Math.min(
    config.slots,
    Math.floor(cpus / config.limits.cpu),
    Math.floor(memoryBytes / (config.limits.memoryMiB * 1024 * 1024)),
  )
}

export function readNodeToken(path: string): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      const mode = stat.mode & 0o7777
      if (!stat.isFile() || stat.uid !== process.getuid?.() || ![0o400, 0o600].includes(mode)) {
        throw new Error()
      }
      const buffer = Buffer.alloc(46)
      let bytes = 0
      while (bytes < buffer.length) {
        const count = readSync(fd, buffer, bytes, buffer.length - bytes, null)
        if (count === 0) break
        bytes += count
      }
      const token = buffer.toString('utf8', 0, bytes).replace(/\r?\n$/, '')
      return nodeToken.parse(token)
    } finally {
      closeSync(fd)
    }
  } catch {
    throw new Error(
      'Node token must be a regular, owned 0400 or 0600 file containing one valid token',
    )
  }
}
