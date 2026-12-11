import { afterEach, beforeEach, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentOutcome } from './drivers/types.ts'
import type { AgentEvent } from './events.ts'
import { exec, execOk } from './exec.ts'
import { createCommitBundle } from './node-checkout.ts'
import type { NodeConfig } from './node-config.ts'
import { makeNodeExecutor } from './node-executor.ts'
import type { NodeLease } from './node-registry.ts'
import type { NodeInteraction, WorkspaceCommand } from './node-workspace-wire.ts'
import type { SetupReport } from './worktree.ts'

let root: string
let base: string
let newest: string
let config: NodeConfig
let lease: NodeLease
let cwd: string
let stops: string[]
let calls: string[]
let emitted: (AgentEvent | SetupReport | NodeInteraction)[]
let testExecutor: ReturnType<typeof makeNodeExecutor>

const succeeded: AgentOutcome = {
  exitCode: 0,
  ok: true,
  sessionId: 'native-session',
  summary: 'done',
  usage: null,
  stderr: '',
}

const sandbox = async (_config: NodeConfig, active: NodeLease, path: string) => {
  cwd = path
  return {
    name: active.workspaceId,
    label: active.workspaceId,
    run: async (command: string) => {
      calls.push(command)
      return { exitCode: command === 'fails' ? 1 : 0, stdout: command, stderr: '' }
    },
    stop: async () => {
      stops.push(active.workspaceId)
    },
  }
}

const runtime = {
  ready: async () => {},
  sandbox,
  reconcile: async () => {
    stops.push('sandbox-reconcile')
  },
  removeHarnessState: (_config: NodeConfig, label?: string) => {
    stops.push(label === undefined ? 'harness-reconcile' : `harness:${label}`)
  },
  harnessStatus: async () => ({ ready: true }),
  startAgent: async () => ({
    pid: 123,
    model: null,
    effort: null,
    async *events() {
      yield { kind: 'text', text: 'observed' } as const
    },
    done: Promise.resolve(succeeded),
    async kill() {},
  }),
}

function run(command: WorkspaceCommand, active = lease, id: string = command.kind) {
  return testExecutor.command(
    active,
    id,
    command,
    async (event) => {
      emitted.push(event)
    },
    new AbortController().signal,
  )
}

async function git(path: string, ...args: string[]) {
  return (await execOk(exec, ['git', ...args], { cwd: path })).trim()
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'amagi-node-executor-'))
  const repository = join(root, 'repository')
  const mirror = join(root, 'mirror.git')
  mkdirSync(repository)
  await git(repository, 'init', '-q', '-b', 'main')
  await git(repository, 'config', 'user.name', 'Fixture')
  await git(repository, 'config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repository, 'pin.txt'), 'pinned\n')
  writeFileSync(join(repository, 'move.txt'), 'rename me\n')
  writeFileSync(join(repository, 'delete.txt'), 'delete me\n')
  writeFileSync(join(repository, '.gitignore'), 'ignored/\n')
  writeFileSync(join(repository, '.gitattributes'), '*.txt filter=external\n')
  writeFileSync(join(repository, 'package.json'), '{"scripts":{"check":"true"}}\n')
  await git(repository, 'add', '--all')
  await git(repository, 'commit', '-qm', 'Pinned base')
  base = await git(repository, 'rev-parse', 'HEAD')
  writeFileSync(join(repository, 'pin.txt'), 'new mirror head\n')
  await git(repository, 'commit', '-qam', 'New mirror head')
  newest = await git(repository, 'rev-parse', 'HEAD')
  await git(root, 'clone', '-q', '--bare', repository, mirror)
  config = {
    id: 'node-test',
    controller: 'https://controller.example.invalid',
    tokenFile: join(root, 'token'),
    slots: 1,
    maxParked: 4,
    stateDir: join(root, 'state'),
    image: 'tools',
    repos: { project: mirror },
    workers: { worker: 'trusted' },
    profiles: { trusted: { kind: 'codex', image: 'codex', loginDir: join(root, 'login') } },
    projects: { project: { setup: 'approved setup', checks: ['passes', 'fails'], services: {} } },
    limits: { cpu: 1, memoryMiB: 256, pids: 64 },
  }
  lease = {
    leaseId: 'lease-fixture',
    nodeId: config.id,
    repo: 'project',
    taskId: 'T-1',
    attempt: 1,
    workerId: 'worker',
    seat: 'local',
    seatKey: 'fixture-seat',
    base,
    workspaceId: 'workspace-1',
    expiresAt: 0,
    epoch: 1,
  }
  cwd = ''
  stops = []
  calls = []
  emitted = []
  testExecutor = makeNodeExecutor(config, runtime)
})

afterEach(() => rmSync(root, { force: true, recursive: true }))

const prepare = () => run({ kind: 'prepare', branch: 'amagi/T-1', setupCommand: 'approved setup' })

function attemptEntries() {
  return readdirSync(join(config.stateDir, 'node-attempts', config.id))
}

test('pins the exact mirror commit and never loads mirror or workspace Git config', async () => {
  const mirror = config.repos.project
  assert(mirror !== undefined)
  const invalidConfig = '[include]\n path = /dev/zero\n[unterminated\n'
  writeFileSync(join(mirror, 'config'), invalidConfig)
  const hello = await testExecutor.hello()
  expect(hello).toEqual({
    repos: ['project'],
    repoBases: { project: [newest, base] },
    repoSetup: { project: createHash('sha256').update('approved setup').digest('hex') },
    workers: [{ id: 'worker', kind: 'codex', ready: true }],
  })
  await expect(
    run({ kind: 'prepare', branch: 'amagi/t1', setupCommand: 'unapproved' }),
  ).rejects.toThrow('configured project')
  expect(attemptEntries()).toEqual([])
  expect(calls).toEqual([])
  await expect(
    run(
      { kind: 'prepare', branch: 'amagi/t1', setupCommand: 'approved setup' },
      { ...lease, base: 'a'.repeat(40) },
    ),
  ).rejects.toThrow('pinned Git base')
  expect(attemptEntries()).toEqual([])
  await prepare()
  expect(readFileSync(join(cwd, 'pin.txt'), 'utf8')).toBe('pinned\n')
  expect(calls).toEqual(['approved setup'])
  expect(emitted).toEqual([expect.objectContaining({ command: 'approved setup', exitCode: 0 })])
  writeFileSync(join(cwd, '.git', 'config'), invalidConfig)
  await expect(run({ kind: 'git', verb: 'merge-base' })).resolves.toBe(base)
  await expect(run({ kind: 'status' })).resolves.toBe('')
  await expect(run({ kind: 'check' })).resolves.toEqual([
    { command: 'passes', exitCode: 0, output: 'passes' },
    { command: 'fails', exitCode: 1, output: 'fails' },
  ])
  expect(calls).toEqual(['approved setup', 'passes', 'fails'])
  await run({ kind: 'release' })
  expect(stops).toEqual(['workspace-1', 'harness:workspace-1'])
  expect(attemptEntries()).toEqual([])
})

test('exports a bounded, applicable delta including binary, renames, and deletions but not scratch', async () => {
  await prepare()
  const before = (await run({ kind: 'snapshot' })) as string
  renameSync(join(cwd, 'move.txt'), join(cwd, 'moved.txt'))
  rmSync(join(cwd, 'delete.txt'))
  writeFileSync(join(cwd, 'pin.txt'), 'changed\n')
  const binary = Buffer.from([255, 254, 10, 128])
  writeFileSync(join(cwd, 'data.bin'), binary)
  mkdirSync(join(cwd, 'ignored'))
  writeFileSync(join(cwd, 'ignored', 'cache'), 'ignored')
  await run({
    kind: 'attach',
    entries: [{ path: 'docs/note.txt', content: Buffer.from('attachment').toString('base64') }],
  })
  const replies = await run({ kind: 'replies.prepare', round: 1, schema: { type: 'array' } })
  expect(replies).toEqual({ agentPath: '.amagi-tmp/review-replies-1.json' })
  writeFileSync(join(cwd, '.amagi-tmp', 'review-replies-1.json'), '[]')
  await expect(run({ kind: 'replies.read', round: 1 })).resolves.toBe('[]')
  await expect(run({ kind: 'attachments' })).resolves.toEqual(['.amagi-attachments/docs/'])
  const review = await run({ kind: 'review', previousSnapshot: before })
  expect(review).toEqual({
    diff: expect.any(String),
    changedFiles: ['data.bin', 'delete.txt', 'move.txt', 'moved.txt', 'pin.txt'],
  })
  await expect(run({ kind: 'delta', maxBytes: 16 })).rejects.toThrow('workspace limit')
  const delta = (await run({ kind: 'delta', maxBytes: 32_000 })) as {
    baseCommit: string
    patch: string
  }
  expect(delta.baseCommit).toBe(base)
  expect(delta.patch).toContain('GIT binary patch')
  expect(delta.patch).toContain('rename from move.txt')
  expect(delta.patch).not.toContain('.amagi-')
  expect(delta.patch).not.toContain('ignored/cache')
  const apply = join(root, 'apply')
  await git(root, 'clone', '-q', join(root, 'repository'), apply)
  await git(apply, 'checkout', '-q', '--detach', base)
  await execOk(exec, ['git', 'apply', '--index', '--binary', '-'], {
    cwd: apply,
    stdin: delta.patch,
  })
  expect(readFileSync(join(apply, 'data.bin'))).toEqual(binary)
  expect(readFileSync(join(apply, 'moved.txt'), 'utf8')).toBe('rename me\n')
  expect(readFileSync(join(apply, 'pin.txt'), 'utf8')).toBe('changed\n')
  expect(existsSync(join(apply, 'delete.txt'))).toBe(false)
  const checkpoint = await run({ kind: 'git', verb: 'commit', message: 'Save checkpoint' })
  expect(checkpoint).toMatch(/^[a-f0-9]{40}$/)
  expect(checkpoint).not.toBe(base)
  await expect(run({ kind: 'status' })).resolves.toBe('')
  await expect(run({ kind: 'delta', maxBytes: 32_000 })).resolves.toEqual(delta)
  await run({ kind: 'replies.remove', round: 1 })
  expect(existsSync(join(cwd, '.amagi-tmp', 'review-replies-1.json'))).toBe(false)
  await run({ kind: 'release' })
  expect(attemptEntries()).toEqual([])
})

test('never follows workspace links for reply, attachment, or tooling reads', async () => {
  await prepare()
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const target = join(outside, 'secret')
  writeFileSync(target, '{"scripts":{"check":"true"}}\n')
  await run({ kind: 'replies.prepare', round: 1, schema: { type: 'array' } })
  symlinkSync(target, join(cwd, '.amagi-tmp', 'review-replies-1.json'))
  await expect(run({ kind: 'replies.read', round: 1 })).rejects.toThrow('not a regular file')
  symlinkSync(outside, join(cwd, '.amagi-attachments'))
  await expect(
    run({ kind: 'attach', entries: [{ path: 'secret', content: 'eA==' }] }),
  ).rejects.toThrow()
  rmSync(join(cwd, 'package.json'))
  symlinkSync(target, join(cwd, 'package.json'))
  await expect(run({ kind: 'check' })).resolves.toEqual([
    expect.objectContaining({ command: 'amagi check-tooling guard', exitCode: 1 }),
  ])
  expect(calls).toEqual(['approved setup'])
  await run({ kind: 'release' })
  expect(readFileSync(target, 'utf8')).toBe('{"scripts":{"check":"true"}}\n')
})

test('pins sessions to role and attempt and kills only the matching process before cleanup', async () => {
  let starts = 0
  let kills = 0
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<AgentOutcome>()
  testExecutor = makeNodeExecutor(config, {
    ...runtime,
    startAgent: async (profile, ...args) => {
      expect(profile.kind).toBe('codex')
      if (++starts === 1) return runtime.startAgent()
      expect(args[3]).toBe('native-session')
      return {
        pid: 456,
        model: null,
        effort: null,
        done: finished.promise,
        async *events() {
          started.resolve()
          await finished.promise
          yield { kind: 'status', message: 'stopped' } as const
        },
        async kill() {
          kills++
          finished.resolve({ ...succeeded, ok: false, exitCode: 1 })
        },
      }
    },
  })
  await prepare()
  const request = {
    prompt: 'make the change',
    phase: 'implement',
    role: 'implement',
    permissions: 'workspace-write',
  } as const
  await expect(run({ kind: 'agent', sessionId: null, request })).resolves.toEqual(succeeded)
  expect(emitted).toContainEqual({ kind: 'text', text: 'observed' })
  await expect(
    run({ kind: 'agent', sessionId: 'native-session', request: { ...request, role: 'review' } }),
  ).rejects.toThrow('not available')
  const second = { ...lease, leaseId: 'second-lease', workspaceId: 'workspace-2' }
  await run({ kind: 'prepare', branch: 'amagi/T-2', setupCommand: 'approved setup' }, second)
  await expect(
    run({ kind: 'agent', sessionId: 'native-session', request }, second),
  ).rejects.toThrow('not available')
  const pending = run({ kind: 'agent', sessionId: 'native-session', request }, lease, 'live-agent')
  await started.promise
  await run({ kind: 'agent.kill', commandId: 'different' })
  await run({ kind: 'agent.kill', commandId: 'live-agent' }, second)
  expect(kills).toBe(0)
  await testExecutor.stop(lease)
  await expect(pending).resolves.toEqual(expect.objectContaining({ ok: false }))
  expect(kills).toBe(1)
  await testExecutor.stop(second)
  expect(attemptEntries()).toEqual([])
})

test('a live agent can only consume its correlated typed response', async () => {
  const pending = Promise.withResolvers<NodeInteraction>()
  const requestId = crypto.randomUUID()
  testExecutor = makeNodeExecutor(config, {
    ...runtime,
    startAgent: async (_profile, _cfg, _sandbox, _request, _session, signal, interact) => {
      assert(interact !== undefined)
      const done = interact(
        {
          kind: 'task.question',
          requestId,
          question: 'Choose a name',
          options: ['alpha', 'beta'],
        },
        signal,
      ).then((summary) => ({ ...succeeded, summary }))
      return {
        ...(await runtime.startAgent()),
        done,
        async *events() {
          yield { kind: 'text', text: (await done).summary } as const
        },
      }
    },
  })
  await prepare()
  const commandId = 'ask-agent'
  const running = testExecutor.command(
    lease,
    commandId,
    {
      kind: 'agent',
      sessionId: null,
      request: {
        role: 'implement',
        phase: 'implement',
        permissions: 'workspace-write',
        prompt: 'fixture',
      },
    },
    async (event) => {
      if ('kind' in event && event.kind === 'task.question') pending.resolve(event)
    },
    new AbortController().signal,
  )
  expect((await pending.promise).requestId).toBe(requestId)
  const answer = {
    kind: 'task.respond',
    commandId,
    requestId,
    response: { kind: 'answer', text: 'beta' },
  } as const
  await expect(run({ ...answer, requestId: crypto.randomUUID() })).rejects.toThrow(
    'No matching request',
  )
  await run(answer)
  await expect(running).resolves.toMatchObject({ summary: 'beta' })
  await expect(run(answer)).rejects.toThrow('No matching request')
  await testExecutor.stop(lease)
})

test('advertises host harness readiness for agy, opencode, and omp profiles', async () => {
  config.profiles.trusted = { kind: 'agy' }
  const executor = makeNodeExecutor(config, {
    ...runtime,
    harnessStatus: async (profile) => ({ ready: profile.kind === 'agy' }),
  })
  expect((await executor.hello()).workers).toEqual([
    {
      id: lease.workerId,
      kind: 'agy',
      ready: true,
    },
  ])
})

test('reconciles owned attempt and seed paths but no sibling resources', async () => {
  await testExecutor.hello()
  const attempts = join(config.stateDir, 'node-attempts', config.id)
  mkdirSync(join(attempts, 'lease-123456'))
  mkdirSync(join(attempts, 'seed-123456'))
  mkdirSync(join(attempts, 'unowned'))
  await testExecutor.reconcile()
  expect(stops).toEqual(['sandbox-reconcile', 'harness-reconcile'])
  expect(attemptEntries()).toEqual(['unowned'])
})

test('prepares a workspace from a controller Git bundle when no local mirror exists', async () => {
  const mirror = config.repos.project
  assert(mirror !== undefined)
  const sourceRepo = join(root, 'repository')
  writeFileSync(join(sourceRepo, 'untracked-secret.txt'), 'do not ship\n')
  rmSync(mirror, { recursive: true, force: true })

  const executor = makeNodeExecutor(config, {
    ...runtime,
    fetchBundle: async (_cfg, leaseId, signal) => {
      expect(leaseId).toBe(lease.leaseId)
      return createCommitBundle(sourceRepo, base, signal)
    },
  })

  const hello = await executor.hello()
  expect(hello.repos).toEqual(['project'])
  expect(hello.repoBases).toBeUndefined()

  await executor.command(
    lease,
    crypto.randomUUID(),
    { kind: 'prepare', branch: 'amagi/T-bundle', setupCommand: 'approved setup' },
    async (event) => {
      emitted.push(event)
    },
    new AbortController().signal,
  )
  expect(readFileSync(join(cwd, 'pin.txt'), 'utf8')).toBe('pinned\n')
  expect(existsSync(join(cwd, 'untracked-secret.txt'))).toBe(false)
  await expect(
    executor.command(
      lease,
      crypto.randomUUID(),
      { kind: 'git', verb: 'merge-base' },
      async () => {},
      new AbortController().signal,
    ),
  ).resolves.toBe(base)
  await executor.stop(lease)
})

test('runs a workflow terminal command inside the node sandbox with env', async () => {
  const seen: Array<{
    command: string
    env?: Record<string, string>
    image?: string
    readOnly?: boolean
  }> = []
  const executor = makeNodeExecutor(config, {
    ...runtime,
    sandbox: async (_cfg, current, workspaceDir) => {
      cwd = workspaceDir
      return {
        name: current.workspaceId,
        label: current.workspaceId,
        async run(command, opts) {
          const { env, image, readOnly } = opts ?? {}
          seen.push({
            command,
            ...(env === undefined ? {} : { env }),
            ...(image === undefined ? {} : { image, readOnly }),
          })
          return { exitCode: 0, stdout: 'hello from node\n', stderr: '' }
        },
        async stop() {},
      }
    },
  })
  await executor.command(
    lease,
    crypto.randomUUID(),
    { kind: 'prepare', branch: 'amagi/T-term', setupCommand: 'approved setup' },
    async () => {},
    new AbortController().signal,
  )
  const result = await executor.command(
    lease,
    crypto.randomUUID(),
    { kind: 'terminal', command: 'echo "$TOPIC"', env: { TOPIC: 'demo' } },
    async () => {},
    new AbortController().signal,
  )
  expect(result).toEqual({ exitCode: 0, output: 'hello from node\n' })
  expect(seen).toContainEqual({ command: 'echo "$TOPIC"', env: { TOPIC: 'demo' } })
  await executor.command(
    lease,
    crypto.randomUUID(),
    { kind: 'terminal', command: 'lint', image: 'localhost/step-tools:1' },
    async () => {},
    new AbortController().signal,
  )
  expect(seen).toContainEqual({ command: 'lint', image: 'localhost/step-tools:1', readOnly: true })
  await executor.stop(lease)
})
