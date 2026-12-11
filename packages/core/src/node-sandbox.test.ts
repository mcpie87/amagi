import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { NodeConfig } from './node-config.ts'
import type { NodeLease } from './node-registry.ts'
import {
  assertNodeSandbox,
  createNodeSandbox,
  type NodeSandbox,
  nodeSandboxOwner,
  reconcileNodeSandboxes,
} from './node-sandbox.ts'

const attemptLabel = 'io.amagi.attempt'
const explicitImage = process.env.AMAGI_NODE_SANDBOX_TEST_IMAGE
const image = explicitImage || 'localhost/amagi-node-offline:tools'

function podman(args: string[]) {
  const binary = Bun.which('podman')
  if (!binary) return undefined
  return Bun.spawnSync([binary, '--remote=false', ...args], { timeout: 10_000 })
}

function realSandboxAvailable(): boolean {
  if (process.platform !== 'linux') return false
  const info = podman([
    'info',
    '--format',
    '{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}} {{.Host.NetworkBackend}} {{range .Host.CgroupControllers}}{{.}} {{end}}',
  ])
  const [user, cgroups, network, ...controllers] = info?.stdout.toString().trim().split(/\s+/) ?? []
  return (
    info?.exitCode === 0 &&
    user === 'true' &&
    cgroups === 'v2' &&
    network === 'netavark' &&
    ['cpu', 'memory', 'pids'].every((name) => controllers.includes(name)) &&
    podman(['image', 'exists', '--', image])?.exitCode === 0
  )
}

function config(stateDir: string): NodeConfig {
  return {
    id: `test-${randomUUID()}`,
    stateDir,
    image,
    controller: 'https://controller.example',
    tokenFile: join(stateDir, 'token'),
    slots: 2,
    maxParked: 4,
    repos: { repo: join(stateDir, 'mirror') },
    workers: {},
    profiles: {},
    limits: { cpu: 1, memoryMiB: 128, pids: 64 },
    projects: {
      repo: {
        checks: [],
        services: {
          cache: {
            image,
            env: { ROLE: 'attempt cache' },
            command: ['/bin/sh', '-c', 'test "$ROLE" = "attempt cache" && exec sleep 120'],
          },
        },
      },
    },
  }
}

function checkout(config: NodeConfig, n = 1): { cwd: string; lease: NodeLease } {
  const cwd = join(config.stateDir, 'node-attempts', config.id, `lease-${n}`, 'workspace')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const git = join(dirname(cwd), 'git')
  mkdirSync(git)
  writeFileSync(join(git, 'marker'), `metadata-${n}`)
  return {
    cwd,
    lease: {
      nodeId: config.id,
      repo: 'repo',
      taskId: 'task-1',
      attempt: n,
      workerId: 'worker',
      seat: 'seat',
      seatKey: 'seat',
      base: 'a'.repeat(40),
      workspaceId: `workspace-${n}`,
      leaseId: 'b'.repeat(43),
      expiresAt: 0,
      epoch: 1,
    },
  }
}

async function waitForFile(path: string) {
  const found = Promise.withResolvers<void>()
  const timeout = AbortSignal.timeout(10_000)
  const onTimeout = () => found.reject(new Error('Sandbox command did not start'))
  const check = () => {
    if (existsSync(path)) found.resolve()
  }
  const watcher = watch(dirname(path), check)
  watcher.on('error', found.reject)
  timeout.addEventListener('abort', onTimeout, { once: true })
  try {
    check()
    await found.promise
  } finally {
    timeout.removeEventListener('abort', onTimeout)
    watcher.close()
  }
}

function installedFixture(root: string, conf: NodeConfig) {
  const path = join(root, 'podman')
  const events = join(root, 'argv.jsonl')
  const storage = join(root, 'runtime.json')
  const owner = nodeSandboxOwner(conf)
  const labels = { ...owner, [attemptLabel]: 'orphan' }
  const bystander = {
    ...owner,
    'io.amagi.node-state': '0'.repeat(64),
    [attemptLabel]: 'workspace-1',
  }
  const harness = { ...owner, [attemptLabel]: 'workspace-1' }
  writeFileSync(
    storage,
    JSON.stringify({
      containers: [
        { Id: 'b'.repeat(64), Labels: labels },
        { Id: 'c'.repeat(64), Labels: bystander },
        { Id: 'f'.repeat(64), Labels: harness },
      ],
      networks: [
        { id: 'd'.repeat(64), labels },
        { id: 'e'.repeat(64), labels: bystander },
      ],
    }),
  )
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const file = ${JSON.stringify(storage)}
const db = JSON.parse(readFileSync(file, 'utf8'))
const args = Bun.argv.slice(2)
appendFileSync(${JSON.stringify(events)}, JSON.stringify(args) + '\\n')
if (args[0] !== '--remote=false' || !args.includes('--default-mounts-file=/dev/null') ||
    process.env.CONTAINER_HOST || process.env.HTTP_PROXY || process.env.OPENAI_API_KEY ||
    process.env.AMAGI_NODE_CANARY_SECRET) process.exit(1)
const action = args[3]
const verb = args[4]
const key = args.at(-1)
const labels = Object.fromEntries(args.filter((arg) => arg.startsWith('--label=')).map(arg => arg.slice(8).split('=')))
const id = () => createHash('sha256').update(randomUUID()).digest('hex')
if (action === 'info') console.log('true v2 netavark cpu memory pids')
else if (action === 'image' && verb === 'inspect') console.log('a'.repeat(64))
else if (action === 'ps') console.log(JSON.stringify(db.containers))
else if (action === 'network' && verb === 'ls') console.log(JSON.stringify(db.networks))
else if (action === 'network' && verb === 'inspect') console.log('true true')
else if (action === 'network' && verb === 'create' && args.includes('--internal')) {
  db.networks.push({ id: id(), labels, name: key }); console.log(key)
} else if (action === 'network' && verb === 'rm' && !args.includes('--force')) {
  db.networks = db.networks.filter((entry) => entry.id !== key)
} else if (action === 'create' && key === 'fixture-create-failure') {
  console.error('Error: invalid mount; OPENAI_API_KEY=fixture-secret https://user:password@example.invalid')
  process.exit(125)
} else if (action === 'create' && args.includes('--pull=never') && args.includes('--http-proxy=false') && args.includes('--env-host=false')) {
  const Id = id(); db.containers.push({ Id, Labels: labels }); console.log(Id)
} else if (action === 'rm') db.containers = db.containers.filter((entry) => entry.Id !== key)
else if (action !== 'start') process.exit(1)
writeFileSync(file, JSON.stringify(db))
`,
    { mode: 0o700 },
  )
  return {
    args: () =>
      readFileSync(events, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]),
    remaining: () =>
      JSON.parse(readFileSync(storage, 'utf8')) as {
        containers: { Id: string }[]
        networks: { id: string }[]
      },
  }
}

async function withFixture(root: string, conf: NodeConfig) {
  const fixture = installedFixture(root, conf)
  const overrides = {
    PATH: `${root}:${process.env.PATH}`,
    CONTAINER_HOST: 'ssh://unused',
    HTTP_PROXY: 'http://unused',
    OPENAI_API_KEY: 'synthetic',
  }
  const saved = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  try {
    const { cwd, lease } = checkout(conf)
    const sandbox = await createNodeSandbox(conf, lease, cwd, new AbortController().signal)
    try {
      await sandbox.run('read', { readOnly: true })
      const read = fixture.args().find((args) => args.at(-1) === 'read')
      expect(read).toContain('--network=none')
      expect(read).toContain('--uidmap=+0:0:1')
      expect(read).toContain('--gidmap=+0:0:1')
      expect(read).toContain(
        `--mount=type=bind,source=${cwd},destination=/workspace,bind-nonrecursive,ro=true`,
      )
      expect(read).toContain(
        `--mount=type=bind,source=${join(dirname(cwd), 'git')},destination=/workspace/.git,bind-nonrecursive,ro=true`,
      )
      expect(fixture.args().some((args) => args.includes('--network-alias=cache'))).toBe(false)
      await expect(sandbox.run('fixture-create-failure', { readOnly: true })).rejects.toThrow(
        /^Node sandbox Podman create failed \(exit 125\): check that the sandbox bind sources and mount options are valid$/,
      )
      await sandbox.run('write')
      const calls = fixture.args()
      expect(calls.find((args) => args.at(-1) === 'write')).toContain(`--network=${sandbox.name}`)
      expect(calls.find((args) => args.includes('--network-alias=cache'))).toContain(
        '--env=ROLE=attempt cache',
      )
    } finally {
      await sandbox.stop()
    }
    expect(fixture.remaining().containers.map(({ Id }) => Id)).toEqual([
      'b'.repeat(64),
      'c'.repeat(64),
    ])
    await reconcileNodeSandboxes(conf)
    expect(fixture.remaining().containers.map(({ Id }) => Id)).toEqual(['c'.repeat(64)])
    expect(fixture.remaining().networks.map(({ id }) => id)).toEqual(['e'.repeat(64)])
    // A CLI that only reports success cannot satisfy the real write canary.
    await expect(assertNodeSandbox(conf)).rejects.toThrow('writable isolation canary failed')
    expect(fixture.remaining().networks.map(({ id }) => id)).toEqual(['e'.repeat(64)])
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function withRealSandbox(conf: NodeConfig) {
  const sandboxes: NodeSandbox[] = []
  const create = async (n: number) => {
    const workspace = checkout(conf, n)
    const sandbox = await createNodeSandbox(
      conf,
      workspace.lease,
      workspace.cwd,
      new AbortController().signal,
    )
    sandboxes.push(sandbox)
    return { ...workspace, sandbox }
  }
  const bystander = `amagi-bystander-${randomUUID()}`
  const labels = Object.entries(nodeSandboxOwner(conf)).map(
    ([key, value]) => `--label=${key}=${value}`,
  )
  expect(podman(['network', 'create', '--internal', ...labels, bystander])?.exitCode).toBe(0)
  try {
    await assertNodeSandbox(conf)
    const one = await create(1)
    const two = await create(2)
    expect(one.sandbox.name).not.toBe(two.sandbox.name)
    expect(
      await one.sandbox.run('cat .git/marker; [ "$PWD" = /workspace ]', { readOnly: true }),
    ).toMatchObject({ exitCode: 0, stdout: 'metadata-1' })
    expect(
      (await one.sandbox.run('touch /workspace/result && ! touch /workspace/.git/marker')).exitCode,
    ).toBe(0)
    expect(readFileSync(join(dirname(one.cwd), 'git', 'marker'), 'utf8')).toBe('metadata-1')
    expect(
      (await two.sandbox.run('test ! -e result && ! touch failed', { readOnly: true })).exitCode,
    ).toBe(0)
    const cancelled = new AbortController()
    const pending = one.sandbox
      .run('touch started; exec sleep 120', { signal: cancelled.signal })
      .catch((error: unknown) => error)
    await waitForFile(join(one.cwd, 'started'))
    cancelled.abort(new Error('cancel sandbox command'))
    expect(await pending).toEqual(new Error('cancel sandbox command'))
    expect((await one.sandbox.run('printf usable')).stdout).toBe('usable')
    await one.sandbox.stop()
    expect(podman(['network', 'exists', one.sandbox.name])?.exitCode).toBe(1)
    expect(podman(['network', 'exists', two.sandbox.name])?.exitCode).toBe(0)
    await reconcileNodeSandboxes(conf)
    expect(podman(['network', 'exists', two.sandbox.name])?.exitCode).toBe(1)
    expect(podman(['network', 'exists', bystander])?.exitCode).toBe(0)
  } finally {
    try {
      await Promise.all(sandboxes.map((sandbox) => sandbox.stop()))
      await reconcileNodeSandboxes(conf)
    } finally {
      expect(podman(['network', 'rm', '--ignore', bystander])?.exitCode).toBe(0)
    }
  }
}

test.skipIf(process.platform !== 'linux')(
  'filters Podman diagnostics and reconciles only owned resources',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'amagi-sandbox-fixture-'))
    try {
      await withFixture(root, config(realpathSync(root)))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  90_000,
)

test.skipIf(process.platform !== 'linux')(
  'runs the Linux isolation canary and scopes sandbox lifecycle to its owner',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'amagi-sandbox-test-'))
    try {
      const conf = config(realpathSync(root))
      const available = realSandboxAvailable()
      if (explicitImage) expect(available).toBe(true)
      if (available) await withRealSandbox(conf)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  90_000,
)

test('rejects directories outside the node-owned attempt layout before invoking Podman', async () => {
  const root = mkdtempSync(join(tmpdir(), 'amagi-sandbox-path-'))
  try {
    const conf = config(realpathSync(root))
    const { lease } = checkout(conf)
    const outside = join(root, 'outside')
    symlinkSync(root, outside)
    await expect(
      createNodeSandbox(conf, lease, outside, new AbortController().signal),
    ).rejects.toThrow('Invalid node sandbox workspace for lease')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
