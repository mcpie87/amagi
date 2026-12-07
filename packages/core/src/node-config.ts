import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { dirname, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { nodeId, nodeToken } from './node-protocol.ts'

const repoKey = z
  .string()
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/)
const workerKey = z
  .string()
  .max(128)
  .regex(/^[a-z0-9-]+(?![\s\S])/)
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
const profile = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['codex', 'claude']), image, login_dir: localPath }),
  z.strictObject({ kind: z.literal('agy') }),
])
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
const nodeToml = z.strictObject({
  id: nodeId,
  controller: z.string(),
  allow_http: z.boolean().default(false),
  token_file: localPath,
  slots: z.number().int().min(1).max(128),
  state_dir: localPath,
  image,
  repos: z.record(repoKey, localPath),
  workers: z.record(workerKey, localName),
  profiles: z.record(localName, profile),
  projects: z.record(repoKey, project).default({}),
  limits: z.strictObject({
    cpu: z.number().positive().max(1024),
    memory_mib: z
      .number()
      .int()
      .positive()
      .max(1024 * 1024),
    pids: z.number().int().positive().max(1_000_000),
  }),
})

export type NativeNodeProfile = { kind: 'codex' | 'claude'; image: string; loginDir: string }

export type NodeConfig = {
  id: string
  controller: string
  tokenFile: string
  slots: number
  stateDir: string
  image: string
  repos: Record<string, string>
  workers: Record<string, string>
  profiles: Record<string, NativeNodeProfile | { kind: 'agy' }>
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
  const match =
    /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[^\p{Cc}\s\\:/?#@%]+)(?::[0-9]+)?\/?(?![\s\S])/u.exec(value)
  const url = URL.parse(value)
  if (match && url) {
    if (url.protocol === 'https:') return url.origin
    const host = match[2] ?? ''
    if (allowHttp && (host === '[::1]' || (host.startsWith('127.') && isIPv4(host)))) {
      return url.origin
    }
  }
  throw new Error(
    'Node controller must be an HTTPS origin (allow_http permits literal loopback only)',
  )
}

export function loadNodeConfig(path: string): NodeConfig {
  let input: unknown
  try {
    input = parseToml(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('Cannot read node configuration as TOML')
  }
  const parsed = nodeToml.safeParse(input)
  if (!parsed.success) throw new Error('Invalid node configuration fields')
  const config = parsed.data
  const repos = Object.entries(config.repos)
  const workers = Object.entries(config.workers)
  if (repos.length === 0 || repos.length > 128 || workers.length === 0 || workers.length > 128) {
    throw new Error('Configure between 1 and 128 node repositories and workers')
  }
  if (workers.some(([, name]) => !Object.hasOwn(config.profiles, name))) {
    throw new Error('Node workers must reference configured profiles')
  }
  if (Object.keys(config.projects).some((repo) => !Object.hasOwn(config.repos, repo))) {
    throw new Error('Node projects must reference configured repositories')
  }
  const relative = (file: string) => resolve(dirname(path), file)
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
    stateDir: relative(config.state_dir),
    image: config.image,
    repos: Object.fromEntries(repos.map(([key, path]) => [key, relative(path)])),
    workers: config.workers,
    profiles: Object.fromEntries(
      Object.entries(config.profiles).map(([key, profile]) => [
        key,
        profile.kind === 'agy'
          ? profile
          : { kind: profile.kind, image: profile.image, loginDir: relative(profile.login_dir) },
      ]),
    ),
    projects,
    limits: {
      cpu: config.limits.cpu,
      memoryMiB: config.limits.memory_mib,
      pids: config.limits.pids,
    },
  }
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
