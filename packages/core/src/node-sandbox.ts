import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ExecResult } from './exec.ts'
import type { NodeConfig } from './node-config.ts'
import type { NodeLease } from './node-registry.ts'

const NODE = 'io.amagi.node'
const STATE = 'io.amagi.node-state'
const ATTEMPT = 'io.amagi.attempt'
const OWNER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const ID = /^[a-f0-9]{64}$/
const CONTROL_MS = 30_000
const COMMAND_MS = 30 * 60_000
const MAX_OUTPUT = 256 * 1024
const HOST_ENV = [
  'HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'STORAGE_DRIVER',
] as const
const CANARY_ENV = ['AMAGI_NODE_CANARY_SECRET', 'OPENAI_API_KEY', 'HTTP_PROXY'] as const

type Project = NodeConfig['projects'][string]
type Labels = Record<string, string>
type Podman = (args: string[], signal?: AbortSignal, timeout?: number) => Promise<ExecResult>

export type NodeSandbox = {
  name: string
  label: string
  run(
    command: string,
    opts?: {
      readOnly?: boolean
      env?: Record<string, string>
      signal?: AbortSignal
      /** A local Podman image to run in instead of the node's tools image. */
      image?: string
    },
  ): Promise<ExecResult>
  stop(): Promise<void>
}

async function capture(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let output = ''
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (bytes < MAX_OUTPUT) {
        output += decoder.decode(value.subarray(0, MAX_OUTPUT - bytes), { stream: true })
      }
      bytes += value.length
    }
  } finally {
    reader.releaseLock()
  }
  return output + decoder.decode() + (bytes > MAX_OUTPUT ? '\n[output truncated]\n' : '')
}

function localPodman(source = process.env): Podman {
  if (process.platform !== 'linux') throw new Error('Node sandbox requires Linux')
  const search = source.PATH?.split(':').filter(isAbsolute).join(':') || '/usr/bin:/bin'
  const podman = Bun.which('podman', { PATH: search, cwd: '/' })
  if (!podman) throw new Error('Node sandbox requires local Podman')
  const env = { PATH: search, CONTAINERS_CONF: '/dev/null' } as Record<string, string>
  for (const key of HOST_ENV) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  return async (args, signal, timeout = CONTROL_MS) => {
    signal?.throwIfAborted()
    const proc = Bun.spawn(
      // A procfs FD directory cannot contain OCI hook definition files.
      [
        podman,
        '--remote=false',
        '--default-mounts-file=/dev/null',
        '--hooks-dir=/proc/self/fd',
        ...args,
      ],
      {
        env,
        cwd: '/',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        ...(signal ? { signal } : {}),
        timeout,
        killSignal: 'SIGKILL',
      },
    )
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      capture(proc.stdout),
      capture(proc.stderr),
    ])
    signal?.throwIfAborted()
    return { exitCode, stdout, stderr }
  }
}

function podmanDiagnostic(stderr: string): string {
  // Podman can echo environment values and credentials; only emit fixed diagnostics.
  if (/uid.?map|gid.?map|UID or GID mapping|subuid|subgid/i.test(stderr))
    return ': check Podman user namespace support and subordinate IDs for the node account'
  if (/unknown flag|flag provided but not defined|unknown option/i.test(stderr))
    return ': the installed Podman does not support a required sandbox option'
  if (/no such image|image not known|image not found/i.test(stderr))
    return ': make the configured image available in the local Podman store for the node account'
  if (/bind source|bind mount|invalid mount/i.test(stderr))
    return ': check that the sandbox bind sources and mount options are valid'
  if (/cgroup/i.test(stderr)) return ': check cgroup v2 delegation and resource limits'
  if (/netavark|aardvark|network/i.test(stderr))
    return ': check the rootless Podman network and DNS setup'
  if (/permission denied|operation not permitted/i.test(stderr))
    return ': check permissions and the rootless Podman setup for the node account'
  return ''
}

async function checked(podman: Podman, args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await podman(args)
  if (exitCode !== 0) {
    throw new Error(
      `Node sandbox Podman ${args[0]} failed (exit ${exitCode})${podmanDiagnostic(stderr)}`,
    )
  }
  return stdout.trim()
}

async function assertRuntime(podman: Podman): Promise<void> {
  const [rootless, cgroups, network, ...controllers] = (
    await checked(podman, [
      'info',
      '--format',
      '{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}} {{.Host.NetworkBackend}} {{range .Host.CgroupControllers}}{{.}} {{end}}',
    ])
  ).split(/\s+/)
  if (
    rootless !== 'true' ||
    cgroups !== 'v2' ||
    network !== 'netavark' ||
    !['cpu', 'memory', 'pids'].every((controller) => controllers.includes(controller))
  ) {
    throw new Error(
      'Node sandbox requires rootless Podman with Netavark and cgroup v2 CPU, memory and PID controllers',
    )
  }
}

async function localImage(podman: Podman, image: string): Promise<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9./_:@-]*$/.test(image) || image.includes(':/')) {
    throw new Error('Node sandbox image must name a local Podman image')
  }
  const { exitCode, stdout, stderr } = await podman([
    'image',
    'inspect',
    '--format={{.Id}}',
    '--',
    image,
  ])
  if (exitCode !== 0) {
    throw new Error(
      `Node sandbox Podman image "${image}" failed (exit ${exitCode})${podmanDiagnostic(stderr)}`,
    )
  }
  const id = stdout.trim().replace(/^sha256:/, '')
  if (!ID.test(id)) throw new Error('Node sandbox image did not resolve to a local image ID')
  return id
}

export function nodeSandboxOwner(config: Pick<NodeConfig, 'id' | 'stateDir'>): Labels {
  if (!OWNER_ID.test(config.id)) throw new Error('Invalid sandbox node ID')
  const state = createHash('sha256').update(realpathSync(config.stateDir)).digest('hex')
  return { [NODE]: config.id, [STATE]: state }
}

function ownedAttempt(config: NodeConfig, label: string): Labels {
  if (!ATTEMPT_ID.test(label)) throw new Error('Invalid sandbox attempt ID')
  return { ...nodeSandboxOwner(config), [ATTEMPT]: label }
}

function labelArgs(labels: Labels): string[] {
  return Object.entries(labels).map(([key, value]) => `--label=${key}=${value}`)
}

async function owned(
  podman: Podman,
  type: 'containers' | 'networks',
  labels: Labels,
): Promise<string[]> {
  const action = type === 'containers' ? ['ps', '--all'] : ['network', 'ls']
  const output = await checked(podman, [
    ...action,
    '--no-trunc',
    '--format=json',
    `--filter=label=${NODE}=${labels[NODE]}`,
    `--filter=label=${STATE}=${labels[STATE]}`,
  ])
  const rows = JSON.parse(output) as {
    Id?: string
    id?: string
    Labels?: Labels
    labels?: Labels
  }[]
  return rows.flatMap((row) => {
    const id = row.Id ?? row.id
    const found = row.Labels ?? row.labels
    if (!id || !ID.test(id)) throw new Error('Unexpected Podman resource listing')
    return found &&
      ATTEMPT_ID.test(found[ATTEMPT] ?? '') &&
      Object.entries(labels).every(([key, value]) => found[key] === value)
      ? [id]
      : []
  })
}

async function removeContainer(podman: Podman, id: string): Promise<void> {
  await checked(podman, ['rm', '--force', '--time=0', '--ignore', '--', id])
}

async function clean(podman: Podman, labels: Labels): Promise<void> {
  for (const id of await owned(podman, 'containers', labels)) await removeContainer(podman, id)
  // Network removal must not remove any container that lacks the ownership labels.
  for (const id of await owned(podman, 'networks', labels)) {
    await checked(podman, ['network', 'rm', '--ignore', '--', id])
  }
}

export async function reconcileNodeSandboxes(config: NodeConfig): Promise<void> {
  const labels = nodeSandboxOwner(config)
  const podman = localPodman()
  await assertRuntime(podman)
  await clean(podman, labels)
}

function pinnedDirectory(path: string): () => string {
  if (!isAbsolute(path) || /[,\p{Cc}]/u.test(path) || realpathSync(path) !== path) {
    throw new Error('Node sandbox bind source must be a canonical directory')
  }
  const original = lstatSync(path)
  if (!original.isDirectory() || original.uid !== process.getuid?.()) {
    throw new Error('Node sandbox bind source must be node-owned')
  }
  return () => {
    const stat = lstatSync(path)
    if (
      !stat.isDirectory() ||
      stat.dev !== original.dev ||
      stat.ino !== original.ino ||
      realpathSync(path) !== path
    ) {
      throw new Error('Node sandbox bind source was replaced')
    }
    return path
  }
}

const bind = (source: string, destination: string, readOnly: boolean) =>
  `--mount=type=bind,source=${source},destination=${destination},bind-nonrecursive,ro=${readOnly}`

class Attempt implements NodeSandbox {
  readonly name = `amagi-node-${randomUUID()}`
  readonly labels: Labels
  private readonly closing = new AbortController()
  private readonly workspace: () => string
  private readonly git: () => string
  private tail: Promise<unknown> = Promise.resolve()
  private stopping: Promise<void> | undefined
  private services?: Promise<void>
  private readonly onAbort = () => {
    void this.stop().catch(() => undefined)
  }

  constructor(
    private readonly podman: Podman,
    private readonly config: NodeConfig,
    readonly label: string,
    cwd: string,
    private readonly signal: AbortSignal,
    private readonly image: string,
    private readonly project?: Project,
  ) {
    this.labels = ownedAttempt(config, label)
    this.workspace = pinnedDirectory(cwd)
    this.git = pinnedDirectory(join(dirname(cwd), 'git'))
    this.mountpoint()
  }

  private mountpoint() {
    if (!lstatSync(join(this.workspace(), '.git')).isDirectory()) {
      throw new Error('Node sandbox workspace requires a real .git mountpoint')
    }
  }

  async start() {
    try {
      this.signal.throwIfAborted()
      await checked(this.podman, [
        'network',
        'create',
        '--driver=bridge',
        '--internal',
        ...labelArgs(this.labels),
        '--',
        this.name,
      ])
      this.signal.throwIfAborted()
      this.signal.addEventListener('abort', this.onAbort, { once: true })
      return this
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  private async create(network: string, args: string[]): Promise<string> {
    const { cpu, memoryMiB, pids } = this.config.limits
    const id = await checked(this.podman, [
      'create',
      '--pull=never',
      '--http-proxy=false',
      '--env-host=false',
      '--no-hosts',
      '--no-healthcheck',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      // Private namespace with root mapped to the node user, without overriding the image USER.
      '--uidmap=+0:0:1',
      '--gidmap=+0:0:1',
      '--pid=private',
      '--ipc=private',
      '--uts=private',
      '--cgroupns=private',
      '--cgroups=enabled',
      '--systemd=false',
      '--restart=no',
      '--log-driver=none',
      `--cpus=${cpu}`,
      `--memory=${memoryMiB}m`,
      `--memory-swap=${memoryMiB}m`,
      `--pids-limit=${pids}`,
      `--network=${network}`,
      ...labelArgs(this.labels),
      ...args,
    ])
    if (!ID.test(id)) throw new Error('Unexpected Podman container identifier')
    return id
  }

  private async startServices() {
    for (const [alias, service] of Object.entries(this.project?.services ?? {})) {
      this.closing.signal.throwIfAborted()
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(alias)) {
        throw new Error('Node sandbox service names must be DNS labels')
      }
      const image = await localImage(this.podman, service.image)
      const env = Object.entries(service.env).map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('\0')) {
          throw new Error('Invalid node sandbox service environment')
        }
        return `--env=${key}=${value}`
      })
      const id = await this.create(this.name, [
        `--network-alias=${alias}`,
        '--image-volume=tmpfs',
        ...env,
        '--',
        image,
        ...(service.command ?? []),
      ])
      this.closing.signal.throwIfAborted()
      await checked(this.podman, ['start', '--', id])
    }
  }

  run(command: string, opts: Parameters<NodeSandbox['run']>[1] = {}): Promise<ExecResult> {
    const pending = this.tail.then(() =>
      this.execute(command, opts.readOnly ?? false, opts.env, opts.signal, opts.image),
    )
    this.tail = pending.catch(() => undefined)
    return pending
  }

  private async execute(
    command: string,
    readOnly: boolean,
    env?: Record<string, string>,
    requested?: AbortSignal,
    image?: string,
  ): Promise<ExecResult> {
    const closing = this.closing.signal
    const signal = requested ? AbortSignal.any([closing, requested]) : closing
    signal.throwIfAborted()
    if (!readOnly) {
      this.services ??= this.startServices()
      await this.services
    }
    signal.throwIfAborted()
    this.mountpoint()
    const envArgs = Object.entries(env ?? {}).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('\0')) {
        throw new Error('Invalid node sandbox command environment')
      }
      return `--env=${key}=${value}`
    })
    const id = await this.create(readOnly ? 'none' : this.name, [
      '--image-volume=ignore',
      '--read-only',
      '--user=0:0',
      '--workdir=/workspace',
      '--env=HOME=/tmp',
      ...envArgs,
      `--timeout=${COMMAND_MS / 1000}`,
      bind(this.workspace(), '/workspace', readOnly),
      bind(this.git(), '/workspace/.git', true),
      '--entrypoint=/bin/sh',
      '--',
      image === undefined ? this.image : await localImage(this.podman, image),
      '-c',
      command,
    ])
    try {
      return await this.podman(
        ['start', '--attach', '--sig-proxy=false', '--', id],
        signal,
        COMMAND_MS,
      )
    } finally {
      await removeContainer(this.podman, id)
    }
  }

  stop(): Promise<void> {
    this.signal.removeEventListener('abort', this.onAbort)
    this.closing.abort()
    this.stopping ??= this.tail
      .then(() => clean(this.podman, this.labels))
      .catch((error) => {
        this.stopping = undefined
        throw error
      })
    return this.stopping
  }
}

export async function createNodeSandbox(
  config: NodeConfig,
  lease: NodeLease,
  cwd: string,
  signal: AbortSignal,
): Promise<NodeSandbox> {
  const state = realpathSync(config.stateDir)
  if (
    lease.nodeId !== config.id ||
    !Object.hasOwn(config.repos, lease.repo) ||
    basename(cwd) !== 'workspace' ||
    !basename(dirname(cwd)).startsWith('lease-') ||
    dirname(dirname(cwd)) !== join(state, 'node-attempts', config.id)
  ) {
    throw new Error('Invalid node sandbox workspace for lease')
  }
  signal.throwIfAborted()
  const podman = localPodman()
  await assertRuntime(podman)
  const image = await localImage(podman, config.image)
  const project = Object.hasOwn(config.projects, lease.repo)
    ? config.projects[lease.repo]
    : undefined
  return new Attempt(podman, config, lease.workspaceId, cwd, signal, image, project).start()
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export async function assertNodeSandbox(config: NodeConfig): Promise<void> {
  nodeSandboxOwner(config)
  const podman = localPodman({
    ...process.env,
    ...Object.fromEntries(CANARY_ENV.map((key) => [key, 'amagi-canary'])),
  })
  await assertRuntime(podman)
  const image = await localImage(podman, config.image)
  for (const project of Object.values(config.projects)) {
    for (const service of Object.values(project.services)) await localImage(podman, service.image)
  }
  const fixture = mkdtempSync(join(realpathSync(config.stateDir), '.sandbox-canary-'))
  const sockets = mkdtempSync(join(tmpdir(), 'amagi-sock-'))
  const server = createServer((connection) => connection.destroy())
  try {
    const socket = join(sockets, 'podman.sock')
    const listener = Promise.withResolvers<void>()
    server.once('error', listener.reject)
    server.listen(socket, listener.resolve)
    await listener.promise
    const cwd = join(fixture, 'workspace')
    mkdirSync(join(cwd, '.git'), { recursive: true })
    mkdirSync(join(fixture, 'git'))
    const gitMarker = join(fixture, 'git', 'marker')
    const privateMarker = join(fixture, 'host-secret')
    writeFileSync(gitMarker, 'canary')
    writeFileSync(privateMarker, 'private')
    const attempt = new Attempt(
      podman,
      config,
      `canary-${randomUUID()}`,
      cwd,
      AbortSignal.timeout(CONTROL_MS),
      image,
    )
    try {
      await attempt.start()
      if (
        (await owned(podman, 'networks', attempt.labels)).length !== 1 ||
        (await checked(podman, [
          'network',
          'inspect',
          '--format={{.Internal}} {{.DNSEnabled}}',
          '--',
          attempt.name,
        ])) !== 'true true'
      ) {
        throw new Error('Node sandbox canary did not find an owned internal DNS network')
      }
      const memory = config.limits.memoryMiB * 1024 * 1024
      const environment = CANARY_ENV.map((key) => `[ -z "\${${key}+set}" ]`).join('\n')
      const uid = process.getuid?.()
      const files = [
        privateMarker,
        socket,
        '/run/podman/podman.sock',
        '/var/run/docker.sock',
        `/run/user/${uid}/podman/podman.sock`,
      ]
      if (process.env.XDG_RUNTIME_DIR)
        files.push(join(process.env.XDG_RUNTIME_DIR, 'podman/podman.sock'))
      const common = `set -eu
${environment}
${files.map((file) => `test ! -e ${quote(file)}`).join('\n')}
test "$(cat .git/marker)" = canary
if touch .git/write-probe 2>/dev/null; then exit 1; fi
if touch /amagi-root-probe 2>/dev/null; then exit 1; fi
grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
grep -q '^CapEff:[[:space:]]*0[0]*$' /proc/self/status
grep -q '^Seccomp:[[:space:]]*2$' /proc/self/status
set -- $(cat /sys/fs/cgroup/cpu.max)
test "$1" -gt 0
test "$(( $1 * 100000 / $2 ))" -le ${Math.ceil(config.limits.cpu * 100000)}
test "$(cat /sys/fs/cgroup/memory.max)" = ${memory}
test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0
test "$(cat /sys/fs/cgroup/pids.max)" = ${config.limits.pids}
`
      const write = await attempt.run(`${common}
awk 'NR > 1 && $2 == "00000000" { exit 1 }' /proc/net/route
printf 'verified' > write-probe`)
      const probe = join(cwd, 'write-probe')
      if (
        write.exitCode !== 0 ||
        !lstatSync(probe, { throwIfNoEntry: false })?.isFile() ||
        lstatSync(probe).uid !== uid ||
        readFileSync(probe, 'utf8') !== 'verified'
      ) {
        throw new Error(
          `Node sandbox writable isolation canary failed (exit ${write.exitCode})${podmanDiagnostic(write.stderr)}`,
        )
      }
      const read = await attempt.run(
        `${common}
if touch write-probe 2>/dev/null; then exit 1; fi
set -- /sys/class/net/*
test "$#" = 1 && test "$1" = /sys/class/net/lo`,
        { readOnly: true },
      )
      if (read.exitCode !== 0) {
        throw new Error(
          `Node sandbox read-only isolation canary failed (exit ${read.exitCode})${podmanDiagnostic(read.stderr)}`,
        )
      }
    } finally {
      await attempt.stop()
    }
    if (
      (await owned(podman, 'containers', attempt.labels)).length ||
      (await owned(podman, 'networks', attempt.labels)).length
    ) {
      throw new Error('Node sandbox canary resources could not be removed')
    }
  } finally {
    if (server.listening) {
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      await closed.promise
    }
    rmSync(sockets, { recursive: true, force: true })
    rmSync(fixture, { recursive: true, force: true })
  }
}
