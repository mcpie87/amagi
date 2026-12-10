import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Config,
  type CreatePrOptions,
  exec,
  execOk,
  makePrDriver,
  RunService,
  type TaskState,
  type Tracker,
  type TrackerTask,
  writeGlobalConfig,
} from '@amagi/core'
import { NODE_LEASE_TTL_MS, NodeRegistry } from '@amagi/core/node-registry'
import { TaskWorkflow, WORKFLOW_PLAN_QUESTION_PREFIX } from '@amagi/core/workflow'
import { createApp } from './app.ts'
import { testWorkspaces } from './test-util.ts'
import { workflowLibraryPath, writeWorkflowLibrary } from './workflow-library.ts'

const secret = 'fixture-operator-session'
const nodeId = 'fixture-node'
const workerId = 'fixture-worker'
const repo = 'project'
const task: TrackerTask = {
  id: 'bd-1',
  title: 'Update the fixture',
  description: 'Update the enclosed fixture.',
  status: 'open',
  priority: null,
  type: 'task',
  url: null,
}
const graph = TaskWorkflow.parse({
  plan: 'Plan an update',
  planReview: 'Review the plan',
  implement: 'Make the change',
  review: 'Review the edit',
  maxReviewRounds: 1,
  demo: 'Do not record a demo',
  pullRequest: 'Summarize the update',
})
const workflow = { ...graph, graph: { ...graph.graph, routes: { clean: 'pullRequest' as const } } }
const fixtureFile = fileURLToPath(new URL('./node-workflow-fixture.ts', import.meta.url))

async function waitFor<T>(
  description: string,
  probe: () => T | null | undefined | Promise<T | null | undefined>,
): Promise<T> {
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline) {
    const value = await probe()
    if (value != null) return value
    // The controller and the child process poll independently.
    await Bun.sleep(30)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

const cases = [
  ['apply', 'pr_open', 'gitlab'],
  ['apply', 'pr_open', 'github'],
  ['apply', 'pr_open', 'forgejo'],
  ['checks', 'needs_human', 'gitlab'],
  ['reject', 'needs_human', 'gitlab'],
  ['empty', 'no_pr', 'gitlab'],
  ['unsafe', 'needs_human', 'gitlab'],
  ['stop', 'cancelled', 'gitlab'],
  ['disconnect', 'needs_human', 'gitlab'],
] as const satisfies readonly (readonly [string, TaskState, Config['forge']['kind']])[]

test.each(cases)(
  'isolated node workflow: %s (%s on %s)',
  async (scenario, expected, kind) => {
    const root = mkdtempSync(join(tmpdir(), 'amagi-node-workflow-'))
    const outside = { ...process.env }
    Object.assign(process.env, {
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_STATE_HOME: join(root, 'controller'),
      AMAGI_DEV_HOME: join(root, 'dev'),
      AMAGI_SEAT_LOCK_DIR: join(root, 'seats'),
      GITLAB_TOKEN: 'controller-only-fixture-token',
    })
    let claimed = false
    let claims = 0
    let released = false
    const tracker: Tracker = {
      kind: 'fixture',
      leaseTtlMs: 300_000,
      capabilities: { create: false, edit: false, dependencies: false },
      async ready() {
        return claimed ? [] : [task]
      },
      async claim(id) {
        if (claimed || id !== task.id) return null
        claimed = true
        claims++
        return task
      },
      async get() {
        return task
      },
      async createTask() {
        throw new Error('Unexpected follow-up')
      },
      async updateTask() {
        throw new Error('Unexpected tracker edit')
      },
      async heartbeat() {
        return claimed
      },
      async comment() {},
      async setStatus() {},
      async release() {
        released = true
      },
      async close() {},
      async openGate() {
        return { id: 'fixture-gate', advisory: true }
      },
      async gateResolved() {
        return false
      },
      async resolveGate() {},
    }
    const publications: CreatePrOptions[] = []
    const worktreeRoot = join(root, 'publish')
    const nodeRoot = join(root, 'node')
    const forge = {
      ...makePrDriver(kind, 'origin', exec),
      async listOpenPrs() {
        return []
      },
      async findPublishedPr() {
        return null
      },
      async createPr(opts: CreatePrOptions) {
        opts.beforeWrite?.()
        expect(opts.cwd.startsWith(`${worktreeRoot}/`)).toBe(true)
        expect(opts.cwd.startsWith(`${nodeRoot}/`)).toBe(false)
        expect(process.env.GITLAB_TOKEN).toBe('controller-only-fixture-token')
        expect(readFileSync(join(opts.cwd, 'README.md'), 'utf8')).toBe('Updated on the node\n')
        expect(readFileSync(join(opts.cwd, 'binary.data'))).toEqual(Buffer.from([0, 0xff, 1, 0]))
        publications.push(opts)
        return { number: 7, url: 'https://example.invalid/project/publication/7' }
      },
    }
    const ws = testWorkspaces([repo], { trackerFor: () => tracker, forgeFor: () => forge })
    const store = ws.store(repo)
    const workspace = ws.workspaces.get(repo)
    if (!workspace) throw new Error('Missing fixture workspace')
    let offset = 0
    const nodes = new NodeRegistry(join(root, 'controller', 'nodes.db'), () => Date.now() + offset)
    const config = Config.parse({
      repo: { baseBranch: 'main', worktreeRoot },
      forge: { kind },
      review: { enabled: true },
      profiles: [
        {
          profile_name: workerId,
          harness: 'codex',
          model: 'fixture-model',
          effort: 'medium',
        },
      ],
    })
    const runner = new RunService({
      repoRoot: workspace.root,
      repoName: 'Fixture display name',
      repoKey: repo,
      config,
      tracker,
      store,
      forge,
      nodes,
      seats: nodes.seats,
      makeHarness() {
        throw new Error('Explicit node run reached the local harness')
      },
    })
    const app = createApp({ workspaces: ws.workspaces, runner, runnerRepo: repo, nodes, secret })
    let replayed = false
    const server = Bun.serve({
      hostname: 'localhost',
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        if (scenario === 'apply' && !replayed && request.url.endsWith('/events')) {
          const body = await request.clone().text()
          if (body.includes('Fixture implementation progress')) {
            replayed = true
            const first = await app.fetch(request.clone())
            const retry = await app.fetch(request)
            expect(await retry.json()).toEqual(await first.clone().json())
            return first
          }
        }
        return app.fetch(request)
      },
    })
    const base = server.url.origin
    const operator = (path: string, method: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          cookie: `amagi_session=${secret}`,
          origin: base,
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const post = (path: string, body?: unknown) => operator(path, 'POST', body)
    const nodeConfig = join(root, 'node.yaml')
    const startNode = () =>
      Bun.spawn([process.execPath, '--no-env-file', fixtureFile, nodeConfig, scenario], {
        env: { HOME: root, PATH: process.env.PATH ?? '/usr/bin:/bin', XDG_STATE_HOME: nodeRoot },
        stderr: 'pipe',
        stdout: 'pipe',
      })
    let node: ReturnType<typeof startNode> | undefined
    try {
      const git = (...args: string[]) =>
        execOk(exec, ['git', '-c', 'commit.gpgSign=false', ...args], { cwd: workspace.root })
      await git('init', '-q', '-b', 'main')
      await git('config', 'user.name', 'Fixture')
      await git('config', 'user.email', 'fixture@example.invalid')
      writeFileSync(join(workspace.root, 'README.md'), 'Original fixture\n')
      await git('add', 'README.md')
      await git('commit', '-qm', 'Fixture base')
      const mirror = join(nodeRoot, 'mirror.git')
      mkdirSync(nodeRoot, { recursive: true })
      await git('clone', '--quiet', '--mirror', workspace.root, mirror)
      const tokenFile = join(nodeRoot, 'token')
      const enrollment = { id: nodeId, repos: [repo], workers: [workerId] }
      if (scenario === 'apply') {
        writeGlobalConfig({
          profiles: [
            {
              profile_name: workerId,
              harness: 'codex',
              model: 'fixture-model',
              effort: 'medium',
            },
          ],
        })
        ws.workspaces.refreshConfig(new Set(['profiles']), repo)
        expect((await post('/api/fleet/nodes', { ...enrollment, repos: ['unknown'] })).status).toBe(
          400,
        )
        const enrolled = await post('/api/fleet/nodes', enrollment)
        expect(enrolled.status).toBe(201)
        expect(enrolled.headers.get('cache-control')).toBe('no-store')
        expect(enrolled.headers.get('content-disposition')).toBeNull()
        const { token } = (await enrolled.json()) as { id: string; token: string }
        expect(nodes.authenticate(nodeId, token)).toBe(true)
        expect((await post('/api/fleet/nodes', enrollment)).status).toBe(409)
        expect(
          (
            await fetch(`${base}/api/fleet/nodes`, {
              headers: { authorization: `Bearer ${token}` },
            })
          ).status,
        ).toBe(401)
        const fleet = await operator('/api/fleet/nodes', 'GET')
        expect(fleet.status).toBe(200)
        expect(await fleet.json()).toMatchObject({
          nodes: [
            { id: nodeId, token, status: 'Offline', allowedRepos: [repo], lastHeartbeat: null },
          ],
          workers: [{ id: workerId, seat: '', repos: [repo] }],
        })
        writeFileSync(tokenFile, `${token}\n`, { flag: 'wx', mode: 0o600 })
      } else {
        nodes.register(enrollment, (token) => {
          writeFileSync(tokenFile, `${token}\n`, { flag: 'wx', mode: 0o600 })
        })
      }
      writeFileSync(
        nodeConfig,
        `id: ${nodeId}
controller: ${JSON.stringify(base)}
token_file: ${JSON.stringify(tokenFile)}
slots: 1
state_dir: ${JSON.stringify(join(nodeRoot, 'state'))}
image: fixture-tools
repos:
  ${repo}: ${JSON.stringify(mirror)}
workers:
  ${workerId}: fixture-profile
profiles:
  fixture-profile:
    kind: codex
    image: fixture-codex
    login_dir: ${JSON.stringify(join(nodeRoot, 'login'))}
projects:
  ${repo}:
    checks:
      - fixture-check
limits:
  cpu: 1
  memory_mib: 256
  pids: 64
`,
      )
      const workflowId = crypto.randomUUID()
      writeWorkflowLibrary(workflowLibraryPath(), [
        { id: workflowId, name: 'Fixture coding workflow', category: 'task', workflow },
      ])
      node = startNode()
      await waitFor('node readiness', () => {
        const report = nodes.readCapabilities(nodeId)
        return report?.online && report.workers[0]?.ready ? report : null
      }).catch(async (error: unknown) => {
        if (node?.exitCode != null)
          throw new Error(await new Response(node.stderr).text(), { cause: error })
        throw error
      })
      if (scenario === 'apply') {
        const path = `/api/repos/${repo}/node-workers?workflowId=${workflowId}`
        const response = await operator(path, 'GET')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
          choices: [{ nodeId, workerId, name: workerId, seat: null, reason: null }],
        })
      }
      const started = await post(`/api/repos/${repo}/runs`, {
        taskId: task.id,
        workflowId,
        assignment: { nodeId, workerId },
      })
      expect({ status: started.status, body: await started.json() }).toEqual({
        status: 201,
        body: { taskId: task.id },
      })
      const plan = await waitFor('operator plan approval', () =>
        store.openQuestions(task.id).find(({ id }) => id.startsWith(WORKFLOW_PLAN_QUESTION_PREFIX)),
      )
      expect(plan.question).toContain('Update the enclosed fixture.')
      expect(store.task(task.id)?.executionNode).toMatchObject({
        nodeId,
        workerId,
        seat: 'codex',
      })
      expect(publications).toHaveLength(0)
      if (scenario === 'apply') {
        const response = await operator('/api/fleet/nodes', 'GET')
        expect(await response.json()).toMatchObject({
          nodes: [
            {
              id: nodeId,
              status: 'Busy',
              slots: 1,
              lastHeartbeat: expect.any(Number),
              health: {
                hostname: hostname(),
                reportedAt: expect.any(Number),
                cpu: { cores: expect.any(Number) },
                memory: { totalBytes: expect.any(Number), usedBytes: expect.any(Number) },
                storage: { totalBytes: expect.any(Number), usedBytes: expect.any(Number) },
              },
              assignments: [{ repo, taskId: task.id, workerId, seat: 'codex' }],
            },
          ],
        })
      }

      if (scenario === 'stop') {
        expect((await post(`/api/repos/${repo}/runs/${task.id}/stop`)).status).toBe(200)
        expect(released).toBe(true)
      } else if (scenario === 'disconnect') {
        node.kill('SIGKILL')
        await node.exited
        offset = NODE_LEASE_TTL_MS + 1_000
      } else {
        const answer = await post(
          `/api/repos/${repo}/tasks/${task.id}/questions/${plan.id}/answer`,
          {
            answer: scenario === 'reject' ? 'Reject' : 'Approve',
          },
        )
        expect(answer.status).toBe(200)
      }

      const result = await waitFor(expected, () => {
        const current = store.task(task.id)
        return current?.state === expected ? current : null
      })
      expect(result.worktree).toBeNull()
      await waitFor('runner cleanup', async () =>
        (await runner.status()).running.length === 0 ? true : null,
      )
      if (scenario === 'apply') {
        expect(publications).toHaveLength(1)
        expect(result.prNumber).toBe(7)
        expect(replayed).toBe(true)
        expect(
          store
            .events({ taskId: task.id })
            .filter(
              (event) =>
                event.type === 'agent.stream' &&
                event.event.kind === 'text' &&
                event.event.text === 'Fixture implementation progress',
            ),
        ).toHaveLength(1)
        expect(result.checks).toEqual([
          { command: 'fixture-check', exitCode: 0, output: 'Fixture check' },
        ])
        expect(
          (
            await operator(`/api/fleet/nodes/${nodeId}/permissions`, 'PUT', {
              repos: [repo],
              workers: [workerId],
            })
          ).status,
        ).toBe(204)
        expect((await operator(`/api/fleet/nodes/${nodeId}`, 'DELETE')).status).toBe(204)
        expect((await post('/api/fleet/nodes', enrollment)).status).toBe(409)
      } else {
        expect(publications).toHaveLength(0)
        expect(result.prNumber).toBeNull()
      }
      if (scenario === 'checks') expect(result.checksOk).toBe(false)
      if (scenario === 'unsafe') expect(result.statusReason).toContain('protected path')
      if (scenario === 'disconnect') {
        expect(result.statusReason).toContain('lost its lease: expired')
        expect(nodes.listAssignments()[0]?.state).toBe('quarantined')
        node = startNode()
        await waitFor('reconnected node cleanup', () =>
          nodes.listAssignments().length === 0 ? true : null,
        )
        expect(claims).toBe(1)
        expect(publications).toHaveLength(0)
      }
    } finally {
      await runner.dispose()
      if (node && node.exitCode === null) {
        node.kill('SIGTERM')
        await node.exited
      }
      server.stop(true)
      nodes.close()
      ws.cleanup()
      rmSync(root, { recursive: true, force: true })
      for (const name of [
        'XDG_CONFIG_HOME',
        'XDG_STATE_HOME',
        'AMAGI_DEV_HOME',
        'AMAGI_SEAT_LOCK_DIR',
        'GITLAB_TOKEN',
      ]) {
        if (outside[name] === undefined) delete process.env[name]
        else process.env[name] = outside[name]
      }
    }
  },
  35_000,
)
