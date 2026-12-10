import { randomBytes } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import {
  ChatService,
  compactReplayEvent,
  errMsg,
  expandTilde,
  type GitIdentity,
  HARDCODED_EFFORTS,
  InteractionTimings,
  type LiveRun,
  loadConfig,
  loadGlobalConfig,
  makeHarness,
  type Notifier,
  PR_TASK_STATES,
  type PrForge,
  type PrInfo,
  pidAlive,
  type Question,
  type ReadyTask,
  type RegistryEntry,
  RequestTimings,
  type RunServiceApi,
  refreshLocalCliModels,
  refreshModelsDev,
  requestSource,
  resolveModelCatalog,
  type Store,
  setHarnessProcessCap,
  type Tracker,
  type Workspace,
  type Workspaces,
  writeGlobalConfig,
} from '@amagi/core'
import { isMissingBeadsDatabase } from '@amagi/core/drivers/tracker/beads'
import type { Harness } from '@amagi/core/drivers/types'
import type { NodeRegistry } from '@amagi/core/node-registry'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { routePath } from 'hono/route'
import {
  AGENT_ROUTE,
  hostAllowed,
  originMatchesHost,
  SAFE_METHODS,
  SESSION_COOKIE,
  SESSION_HEADER,
  sameSecret,
} from './access.ts'
import { createAttachmentRoutes } from './attachment-routes.ts'
import { createChatRoutes } from './chat-routes.ts'
import { createConfigRoutes } from './config-routes.ts'
import { createFleetRoutes } from './fleet-routes.ts'
import { createIssueRoutes } from './issues-routes.ts'
import { createNodeOperatorRoutes } from './node-operator-routes.ts'
import { createNodeRoutes, type NodeRouteEnv } from './node-routes.ts'
import { RepoError, resolveWorkspace, valid } from './route-utils.ts'
import {
  EventQuery,
  InteractionBatch,
  InteractionQuery,
  ProcessCapUpdateBody,
  ProfileGroupsUpdateBody,
  ProfilesUpdateBody,
  QuestionQuery,
  RepoCommitParam,
  RepoParam,
  RepoRegisterBody,
  StreamQuery,
  TimingQuery,
} from './schemas.ts'
import { eventStream } from './stream.ts'
import { createTaskRoutes } from './task-routes.ts'
import type { WorkflowAutomation } from './workflow-automation.ts'
import { createWorkflowRoutes } from './workflow-routes.ts'

export type ServerDeps = {
  workspaces: Workspaces
  notify?: Notifier[] | undefined
  /** When present, the launch/stop runner endpoints are live. */
  runner?: RunServiceApi | undefined
  /** The repo key the runner is bound to, so settings apply live only to it. */
  runnerRepo?: string | undefined
  /** Per-repository server runner, including workspaces registered at runtime. */
  runnerForRepo?: (repo: string) => RunServiceApi | undefined
  /** Synchronizes runner instances after registry changes. */
  syncRunners?: () => void
  /** Foreground CLI workers (`just run`) outside the server runner. */
  liveRuns?: () => LiveRun[]
  /** Overridable so tests stub the harness a workspace's chat uses. */
  chatHarnessFor?: (ws: Workspace) => Harness
  /** Shared with `serve` so its event-loop monitor lands in the same snapshot. */
  timings?: RequestTimings
  /** The bind host; a Host header naming it is accepted besides loopback. */
  host?: string
  /** The operator secret; generated per server when unset. */
  secret?: string
  loginToken?: string
  loginExpiresAt?: number
  /** Dashboard interaction timings; serve shares the diagnostics file with `timings`. */
  interactions?: InteractionTimings
  workflowAutomation?: WorkflowAutomation
  nodes?: NodeRegistry | undefined
  /** Overridable fetch for refreshing the public models.dev catalog in tests. */
  modelsFetch?: typeof fetch
  /** Overridable local CLI model lister for `/api/profiles/models/refresh` in tests. */
  listLocalModels?: (kind: 'opencode' | 'omp' | 'agy') => Promise<string[]>
}

const SLOW_REQUEST_MS = 1000

function validateGitIdentity(identity: GitIdentity | null): GitIdentity | null {
  if (identity === null) return null
  if (identity.mode === 'path') {
    const file = resolve(expandTilde(identity.value))
    try {
      accessSync(file, fsConstants.R_OK)
      if (!statSync(file).isFile()) throw new Error('not a file')
    } catch {
      throw new Error(`gitconfig file is not readable: ${file}`)
    }
    return { mode: 'path', value: file }
  }

  const dir = mkdtempSync(`${tmpdir()}/amagi-gitconfig-`)
  const file = `${dir}/identity.gitconfig`
  try {
    writeFileSync(file, identity.value)
    const result = Bun.spawnSync(['git', 'config', '--file', file, '--list'], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) {
      const message = result.stderr.toString().trim() || 'invalid gitconfig'
      throw new Error(message)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return identity
}

/**
 * The operator's secret comes from the session header or the dashboard cookie.
 * Cookie-authenticated writes also need a same-origin Origin.
 */
const operatorSession = (c: Context, secret: string): boolean => {
  const header = c.req.header(SESSION_HEADER)
  if (header !== undefined) return sameSecret(header, secret)
  const cookie = getCookie(c, SESSION_COOKIE)
  return (
    cookie !== undefined &&
    sameSecret(cookie, secret) &&
    (SAFE_METHODS.has(c.req.method) ||
      originMatchesHost(c.req.header('origin'), c.req.header('host') ?? new URL(c.req.url).host))
  )
}

/**
 * Best effort: a notifier (e.g. a missing notify-send) must never break the
 * ask request. Desktop failures are recorded separately when their dashboard
 * alert is enabled; other failures remain best effort.
 */
async function notifyChannels(
  notifiers: Notifier[],
  store: Store,
  title: string,
  body: string,
  desktopFailureAlerts = false,
): Promise<void> {
  for (const notifier of notifiers) {
    try {
      await notifier.notify(title, body)
    } catch (err) {
      const detail = errMsg(err)
      console.warn(`notify ${notifier.kind}: ${detail}`)
      if (notifier.kind === 'libnotify' && desktopFailureAlerts) {
        store.append(null, { type: 'notify.failed', channel: notifier.kind, title, detail })
        continue
      }
    }
    store.append(null, { type: 'notify.sent', channel: notifier.kind, title })
  }
}

/**
 * A gate is a courtesy, not a prerequisite: if the tracker cannot open one the
 * question still lands in the store and the notifiers still fire, so the agent
 * is never stranded by a tracker hiccup.
 */
async function openQuestionGate(
  tracker: Tracker | undefined,
  taskId: string,
  question: Question,
): Promise<string | null> {
  if (tracker === undefined) return null
  try {
    return (await tracker.openGate(taskId, question)).id
  } catch (err) {
    console.warn(`openGate ${taskId}: ${errMsg(err)}`)
    return null
  }
}

async function resolveQuestionGate(
  tracker: Tracker | undefined,
  gateRef: string | null,
): Promise<void> {
  if (tracker === undefined || gateRef === null) return
  try {
    await tracker.resolveGate({ id: gateRef, advisory: false })
  } catch (err) {
    console.warn(`resolveGate ${gateRef}: ${errMsg(err)}`)
  }
}

function gitOutput(root: string, args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString().trim() || 'git command failed')
  }
  return result.stdout.toString()
}

export function createApp({
  workspaces,
  notify = [],
  runner,
  runnerRepo,
  runnerForRepo,
  syncRunners,
  liveRuns,
  chatHarnessFor,
  timings = new RequestTimings(),
  host,
  secret = randomBytes(32).toString('hex'),
  loginToken,
  loginExpiresAt = Date.now() + 10 * 60_000,
  interactions = new InteractionTimings(),
  workflowAutomation,
  nodes,
  modelsFetch,
  listLocalModels,
}: ServerDeps) {
  const authorized = (c: Context, store: Store, id: string): boolean =>
    operatorSession(c, secret) || c.req.header('X-Amagi-Token') === store.token(id)
  // One ChatService per workspace, so the in-flight guard survives requests.
  const chats = new Map<string, ChatService>()
  const busyChats = new Set<string>()
  const liveTaskChats = new Map<string, () => Promise<void>>()
  const chatFor = (ws: Workspace): ChatService => {
    let chat = chats.get(ws.key)
    if (chat === undefined) {
      const harness = chatHarnessFor?.(ws) ?? makeHarness(ws.config.harness.implement)
      chat = new ChatService({ store: ws.store, harness, config: ws.config })
      chats.set(ws.key, chat)
    }
    return chat
  }
  const runnerFor = (repo: string): RunServiceApi | undefined => {
    const service = runnerForRepo?.(repo)
    if (service !== undefined) return service
    if (runnerRepo !== undefined) return runnerRepo === repo ? runner : undefined
    return workspaces.list().length === 1 ? runner : undefined
  }
  return new Hono<NodeRouteEnv>()
    .use('*', async (c, next) => {
      const requestHost = c.req.header('host')
      // A DNS-rebinding page arrives under its own hostname; refuse it before anything runs.
      if (
        !hostAllowed(requestHost ?? new URL(c.req.url).host, host) &&
        (requestHost === undefined || requestHost.toLowerCase() !== c.env?.trustedProxyHost)
      ) {
        return c.json({ error: 'host not allowed' }, 403)
      }
      await next()
    })
    .route(
      '/api/node',
      createNodeRoutes(
        nodes,
        (repo) => workspaces.list().find((entry) => entry.key === repo)?.path,
      ),
    )
    .use('/api/*', async (c, next) => {
      const start = performance.now()
      await next()
      if (c.req.path.startsWith('/api/diagnostics/') || c.req.path === '/api/login') return
      const ms = performance.now() - start
      const route = routePath(c, -1)
      const referer = c.req.header('referer') ?? null
      const userAgent = c.req.header('user-agent') ?? null
      const sample = {
        at: Date.now(),
        method: c.req.method,
        route: route === '/api/*' ? '(no route)' : route,
        path: c.req.path,
        query: new URL(c.req.url).search.slice(1),
        source: requestSource(referer ?? undefined, userAgent ?? undefined),
        referer,
        userAgent,
        status: c.res.status,
        ms,
      }
      timings.record(sample)
      if (ms >= SLOW_REQUEST_MS) {
        console.warn(
          `slow request ${sample.method} ${sample.path} ${Math.round(ms)}ms (${sample.source})`,
        )
      }
    })

    .get('/api/login', (c) => {
      const token = c.req.query('token')
      c.header('Cache-Control', 'no-store')
      c.header('Referrer-Policy', 'no-referrer')
      if (
        loginToken === undefined ||
        token === undefined ||
        Date.now() >= loginExpiresAt ||
        !sameSecret(token, loginToken)
      ) {
        return c.text('Login link invalid or expired. Restart amagi serve for a new link.', 401)
      }
      loginToken = undefined
      setCookie(c, SESSION_COOKIE, secret, {
        httpOnly: true,
        sameSite: 'Strict',
        path: '/',
        secure: c.env?.trustedProxyHttps === true,
      })
      return c.redirect('/')
    })

    .get('/api/auth-status', (c) => {
      const cookie = getCookie(c, SESSION_COOKIE)
      c.header('Cache-Control', 'no-store')
      return c.json({ authenticated: cookie !== undefined && sameSecret(cookie, secret) })
    })

    .use('/api/*', async (c, next) => {
      const safe = SAFE_METHODS.has(c.req.method)
      if (safe && c.env?.trustedProxyHttps !== true && !c.req.path.startsWith('/api/workflows')) {
        return next()
      }
      if (operatorSession(c, secret)) return next()
      // An agent's per-task token is checked by the handler itself, so it only gets through here.
      if (!safe && AGENT_ROUTE.test(c.req.path) && c.req.header('X-Amagi-Token') !== undefined) {
        return next()
      }
      return c.json({ error: 'operator session required' }, 401)
    })

    .route('/', createIssueRoutes(workspaces, workflowAutomation, busyChats))
    .route('/', createAttachmentRoutes(workspaces))
    .route('/', createWorkflowRoutes(undefined, workflowAutomation))
    .route(
      '/',
      createNodeOperatorRoutes({
        nodes,
        workspaces,
        runnerFor,
        operatorAuthorized: (c) => operatorSession(c, secret),
      }),
    )

    .route(
      '/',
      createChatRoutes({
        workspaces,
        busy: busyChats,
        liveTaskChats,
        harnessFor: (ws, config) => chatHarnessFor?.(ws) ?? makeHarness(config),
      }),
    )

    .get('/api/diagnostics/requests', valid('query', TimingQuery), (c) =>
      c.json(timings.snapshot(c.req.valid('query'))),
    )

    .post('/api/diagnostics/interactions', valid('json', InteractionBatch), (c) => {
      interactions.record(c.req.valid('json').interactions)
      return c.body(null, 204)
    })

    .get('/api/diagnostics/interactions', valid('query', InteractionQuery), (c) =>
      c.json(interactions.snapshot(c.req.valid('query'))),
    )

    .get('/api/health', (c) => c.json({ ok: true }))

    .get('/api/usage-rates', (c) => {
      const windowMs = 60_000
      const since = Date.now() - windowMs
      const groups = new Map<string, { seat: string; calls: number; tokens: number }>()
      for (const entry of workspaces.list()) {
        const lookup = workspaces.lookup(entry.key)
        if (lookup.status !== 'ready') continue
        for (const event of lookup.workspace.store.eventsSince(since)) {
          if (event.type !== 'agent.stream' || event.event.kind !== 'usage') continue
          const seat = event.event.seat ?? 'Unassigned / seat not recorded'
          const group = groups.get(seat) ?? { seat, calls: 0, tokens: 0 }
          group.calls++
          group.tokens += event.event.inputTokens + event.event.outputTokens
          groups.set(seat, group)
        }
      }
      return c.json({ windowSeconds: 60, rates: [...groups.values()] })
    })

    .get('/api/profiles', (c) => {
      const { models, sources } = resolveModelCatalog({ nodeModels: nodes?.reportedModels() })
      const { profiles, roles, profile_groups } = loadGlobalConfig()
      return c.json({
        profiles,
        roles,
        profileGroups: profile_groups,
        models,
        efforts: HARDCODED_EFFORTS,
        modelSources: sources,
      })
    })

    .post('/api/profiles/models/refresh', async (c) => {
      const cliKinds = ['opencode', 'omp', 'agy'] as const
      const listLocal = (kind: (typeof cliKinds)[number]) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const promise = (
          listLocalModels ??
          ((k: (typeof cliKinds)[number]) =>
            makeHarness({ kind: k, permissions: 'workspace-write', extraArgs: [] }).listModels())
        )(kind)
        return Promise.race([
          promise,
          new Promise<string[]>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${kind} models listing timed out`)), 5_000)
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })
      }
      const [, modelsDev] = await Promise.all([
        Promise.all(cliKinds.map((kind) => refreshLocalCliModels(kind, () => listLocal(kind)))),
        refreshModelsDev({
          force: true,
          ...(modelsFetch === undefined ? {} : { fetch: modelsFetch }),
        }),
      ])
      const { models, sources } = resolveModelCatalog({
        nodeModels: nodes?.reportedModels(),
        modelsDev,
      })
      return c.json({
        models,
        efforts: HARDCODED_EFFORTS,
        modelSources: sources,
      })
    })

    .put('/api/profiles', valid('json', ProfilesUpdateBody), (c) => {
      const { profiles } = c.req.valid('json')
      try {
        loadGlobalConfig({ profiles })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 400)
      }
      for (const entry of workspaces.list()) {
        try {
          loadConfig(entry.path, { globalPatch: { profiles } })
        } catch (err) {
          return c.json({ error: `${entry.key}: ${errMsg(err)}` }, 400)
        }
      }
      writeGlobalConfig({ profiles })
      for (const entry of workspaces.list()) {
        const lookup = workspaces.lookup(entry.key)
        if (lookup.status !== 'ready') continue
        lookup.workspace.config.profiles = profiles
      }
      return c.json({ profiles })
    })

    .put('/api/profile-groups', valid('json', ProfileGroupsUpdateBody), (c) => {
      const { roles, profileGroups } = c.req.valid('json')
      const patch = { roles, profile_groups: profileGroups }
      try {
        loadGlobalConfig(patch)
        for (const entry of workspaces.list()) loadConfig(entry.path, { globalPatch: patch })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 400)
      }
      writeGlobalConfig(patch)
      for (const entry of workspaces.list()) {
        const lookup = workspaces.lookup(entry.key)
        if (lookup.status !== 'ready') continue
        lookup.workspace.config.roles = roles
        lookup.workspace.config.profile_groups = profileGroups
      }
      return c.json({ roles, profileGroups })
    })

    .get('/api/harness-process-cap', (c) =>
      c.json({ maxProcesses: loadGlobalConfig().harness.maxProcesses }),
    )

    .put('/api/harness-process-cap', valid('json', ProcessCapUpdateBody), (c) => {
      const { maxProcesses } = c.req.valid('json')
      writeGlobalConfig({ harness: { maxProcesses } })
      setHarnessProcessCap(maxProcesses)
      return c.json({ maxProcesses })
    })

    .get('/api/seats', async (c) => {
      type Holder = {
        repo: string
        taskId?: string
        /** The task's current attempt, which keys its agent log. */
        attempt?: number
        title?: string
        watcher?: string
        status?: string
        since?: number | null
      }
      type QueuedTask = {
        repo: string
        taskId: string
        title: string
        status: string
        since: number | null
      }
      const workspace = (key: string): Workspace | null => {
        const lookup = workspaces.lookup(key)
        return lookup.status === 'ready' ? lookup.workspace : null
      }
      const configured = new Set<string>()
      for (const entry of workspaces.list()) {
        const ws = workspace(entry.key)
        if (ws === null) continue
        const implementSeat = ws.config.harness.implement.seat ?? ws.config.harness.implement.kind
        configured.add(implementSeat)
      }

      const holders = new Map<string, Holder>()
      const waiters = new Map<string, QueuedTask[]>()
      const setHolder = (seat: string | undefined, holder: Holder): void => {
        if (seat !== undefined && !holders.has(seat)) holders.set(seat, holder)
      }
      const addWaiter = (seat: string | undefined, waiter: QueuedTask): void => {
        if (seat === undefined) return
        const queue = waiters.get(seat) ?? []
        if (!queue.some((entry) => entry.repo === waiter.repo && entry.taskId === waiter.taskId)) {
          queue.push(waiter)
        }
        waiters.set(seat, queue)
      }

      const runners = workspaces.list().flatMap((entry) => {
        const service = runnerFor(entry.key)
        return service === undefined ? [] : [{ repo: entry.key, service }]
      })
      const statuses = await Promise.all(runners.map(({ service }) => service.status()))

      for (const [index, { repo }] of runners.entries()) {
        const status = statuses[index]
        if (status === undefined) continue
        for (const taskId of status.running) {
          const task = status.tasks[taskId]
          const ws = workspace(repo)
          const projected = ws?.store.task(taskId)
          const taskStatus = projected?.state ?? 'running'
          if (task?.waitingOnSeat) {
            addWaiter(task.seat, {
              repo,
              taskId,
              title: task?.title ?? projected?.title ?? taskId,
              status: taskStatus,
              since: task.waitingSince ?? status.startedAt[taskId] ?? null,
            })
          } else {
            setHolder(task?.seat, {
              repo,
              taskId,
              attempt: projected?.attempt ?? 1,
              title: task?.title ?? projected?.title ?? taskId,
              status: taskStatus,
              since: task?.agentStartedAt ?? status.startedAt[taskId] ?? null,
            })
          }
        }
      }
      for (const run of liveRuns?.() ?? []) {
        if (!pidAlive(run.pid)) continue
        const ws = workspace(run.repoKey)
        const projected = ws?.store.task(run.taskId)
        const events = ws?.store.events({ taskId: run.taskId, limit: 100_000 }) ?? []
        if (run.waitingOnSeat) {
          const waitingSince = events
            .filter(
              (event) =>
                event.type === 'agent.stream' &&
                event.event.kind === 'status' &&
                event.event.message.startsWith('waiting for seat '),
            )
            .at(-1)?.ts
          addWaiter(run.seat, {
            repo: run.repoKey,
            taskId: run.taskId,
            title: run.title,
            status: projected?.state ?? 'running',
            since: waitingSince ?? run.startedAt,
          })
        } else {
          const agentStartedAt = events.filter((event) => event.type === 'agent.started').at(-1)?.ts
          setHolder(run.seat, {
            repo: run.repoKey,
            taskId: run.taskId,
            attempt: projected?.attempt ?? 1,
            title: run.title,
            status: projected?.state ?? 'running',
            since: agentStartedAt ?? run.startedAt,
          })
        }
      }
      for (const { key: repo } of workspaces.list()) {
        const ws = workspace(repo)
        if (ws === null) continue
        for (const chat of ws.store.activeChatAgents()) {
          const startedAt = ws.store
            .events({ taskId: chat.taskId, limit: 100_000 })
            .filter((event) => event.type === 'agent.started' && event.role === 'chat')
            .at(-1)?.ts
          const task = ws.store.task(chat.taskId)
          setHolder(chat.seat, {
            repo,
            taskId: chat.taskId,
            attempt: task?.attempt ?? 1,
            title: task?.title ?? chat.taskId,
            status: 'chat',
            since: startedAt ?? null,
          })
        }
      }

      return c.json({
        seats: [...new Set([...configured, ...holders.keys(), ...waiters.keys()])]
          .sort()
          .map((seat) => ({
            seat,
            state: holders.has(seat) ? 'held' : 'free',
            holder: holders.get(seat) ?? null,
            waiters: waiters.get(seat) ?? [],
          })),
      })
    })

    .get('/api/repos', (c) =>
      c.json(
        workspaces.list().map(({ key, name, path, workers, watchers }) => ({
          key,
          name,
          path,
          workers,
          watchers,
        })),
      ),
    )

    .get('/api/repos/readiness', async (c) => {
      const out = []
      for (const entry of workspaces.list()) {
        const { key, path } = entry
        try {
          out.push([key, { path, ready: await workspaces.diagnose(entry) }] as const)
        } catch (err) {
          out.push([
            key,
            { path, ready: [{ name: 'workspace', ok: false, detail: errMsg(err) }] },
          ] as const)
        }
      }
      return c.json(Object.fromEntries(out))
    })

    .get('/api/repos/:repo/git/log', valid('param', RepoParam), (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      try {
        const output = gitOutput(ws.root, ['log', '-100', '--format=%H%x00%s%x00%ct%x1e'])
        const commits = output
          .split('\x1e')
          .map((record) => record.trim())
          .filter(Boolean)
          .map((record) => {
            const [hash, title, timestamp] = record.split('\x00')
            return { hash, title, timestamp: Number(timestamp) }
          })
        return c.json({ commits })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 500)
      }
    })

    .get('/api/repos/:repo/git/commits/:hash', valid('param', RepoCommitParam), (c) => {
      const { repo, hash } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      try {
        const resolved = gitOutput(ws.root, ['rev-parse', '--verify', `${hash}^{commit}`]).trim()
        const [title, timestamp, authorName, authorEmail, ...bodyParts] = gitOutput(ws.root, [
          'show',
          '-s',
          '--format=%s%x00%ct%x00%an%x00%ae%x00%b',
          resolved,
        ]).split('\x00')
        const parents = gitOutput(ws.root, ['show', '-s', '--format=%P', resolved]).trim()
        const patch =
          parents === ''
            ? gitOutput(ws.root, [
                'diff-tree',
                '--root',
                '--no-commit-id',
                '-p',
                '--no-renames',
                '-r',
                resolved,
              ])
            : gitOutput(ws.root, [
                'diff',
                '--no-ext-diff',
                '--no-renames',
                `${resolved}^`,
                resolved,
                '--',
              ])
        return c.json({
          hash: resolved,
          title,
          timestamp: Number(timestamp),
          author: authorEmail === '' ? authorName : `${authorName} <${authorEmail}>`,
          message: bodyParts.join('\x00').trim(),
          patch,
        })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 404)
      }
    })

    .post('/api/repos', valid('json', RepoRegisterBody), async (c) => {
      const { path, key } = c.req.valid('json')
      let entry: RegistryEntry
      try {
        entry = workspaces.add(path, key)
      } catch (err) {
        return c.json({ error: errMsg(err) }, 400)
      }
      syncRunners?.()
      const ready = await workspaces.diagnose(entry)
      return c.json({ ...entry, ready }, 201)
    })

    .delete('/api/repos/:repo', valid('param', RepoParam), (c) => {
      const repo = c.req.valid('param').repo
      if (!workspaces.remove(repo)) {
        return c.json({ error: `unknown repository ${repo}` }, 404)
      }
      syncRunners?.()
      return c.json({ ok: true })
    })

    .get('/api/repos/:repo/ready', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const entry = workspaces.list().find((e) => e.key === repo)
      if (!entry) return c.json({ error: `unknown repository ${repo}` }, 404)
      return c.json(await workspaces.diagnose(entry))
    })

    .get('/api/repos/:repo/ready-queue', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const service = runnerFor(repo)
      // The tracker orders the queue FCFS (bd ready --sort oldest).
      const ready: ReadyTask[] = (await ws.tracker.ready(0)).map((task) => {
        const claimSkip = service?.claimSkip?.(task.id) ?? null
        return claimSkip === null ? task : { ...task, claimSkip }
      })
      return c.json(ready)
    })

    .get('/api/repos/:repo/mergeable-prs', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      if (ws.forge === null) {
        return c.json({ error: `forge driver unavailable for ${repo}` }, 501)
      }
      const forges = new Map<string, PrForge>()
      if (ws.prForge !== null) {
        const selected = ws.prForge(null)
        forges.set(selected.key, selected)
        for (const task of ws.store.tasks({ states: PR_TASK_STATES })) {
          const attached = ws.prForge(task.prUrl)
          forges.set(attached.key, attached)
        }
      }
      const drivers = forges.size === 0 ? [ws.forge] : [...forges.values()].map((f) => f.driver)
      const results = await Promise.allSettled(drivers.map((driver) => driver.listOpenPrs(ws.root)))
      const open: PrInfo[] = []
      for (const result of results) {
        if (result.status === 'fulfilled') open.push(...result.value)
        else console.warn(`mergeable PR refresh: ${errMsg(result.reason)}`)
      }
      if (results.every((result) => result.status === 'rejected')) {
        throw new Error('mergeable PR refresh failed on every forge')
      }
      return c.json({
        prs: open.filter((p) => p.mergeable === 'MERGEABLE' || p.mergeStateStatus === 'CLEAN'),
      })
    })

    .get('/api/repos/:repo/open-prs', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      if (ws.forge === null) {
        return c.json({ error: `forge driver unavailable for ${repo}` }, 501)
      }
      return c.json({ prs: await ws.forge.listOpenPrs(ws.root) })
    })

    .route(
      '/',
      createTaskRoutes({
        workspaces,
        notify,
        runnerFor,
        liveRuns,
        chatFor,
        harnessFor: (ws) => chatHarnessFor?.(ws) ?? makeHarness(ws.config.harness.implement),
        liveTaskChats,
        authorized,
        operatorAuthorized: (c) => operatorSession(c, secret),
        openQuestionGate,
        resolveQuestionGate,
        notifyChannels,
      }),
    )

    .route('/', createFleetRoutes({ workspaces, validateGitIdentity }))
    .route('/', createConfigRoutes({ workspaces, runnerFor }))

    .get('/api/repos/:repo/events', valid('param', RepoParam), valid('query', EventQuery), (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const { taskId, sinceSeq, limit, compact } = c.req.valid('query')
      const replayHead = compact ? ws.store.latestSeq() : sinceSeq
      const events = ws.store.events({
        taskId,
        sinceSeq,
        limit,
        withoutAgentLog: compact,
      })
      if (!compact) return c.json(events)
      const next = events.at(-1)?.seq ?? sinceSeq
      c.header(
        'x-amagi-next-seq',
        String(events.length < limit ? Math.max(next, replayHead) : next),
      )
      return c.json(events.map((event) => compactReplayEvent(event) ?? event))
    })

    .get('/api/repos/:repo/stream', valid('param', RepoParam), valid('query', StreamQuery), (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const { taskId, sinceSeq, compact } = c.req.valid('query')
      // A browser resends the last id it saw on reconnect; that beats whatever
      // sinceSeq was baked into the EventSource url when it first connected.
      const resumed = Number(c.req.header('Last-Event-ID'))
      const isResume = Number.isInteger(resumed) && resumed >= 0
      const from = isResume ? resumed : sinceSeq
      // The url still asks for compact on a resume, but the client counts on
      // the log lines it missed since the first replay.
      const opts = { sinceSeq: from, compact: compact && !isResume }
      return eventStream(c, ws.store, taskId === undefined ? opts : { taskId, ...opts })
    })

    .get(
      '/api/repos/:repo/questions',
      valid('param', RepoParam),
      valid('query', QuestionQuery),
      (c) => {
        const { repo } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        const { taskId } = c.req.valid('query')
        return c.json(ws.store.openQuestions(taskId))
      },
    )

    .notFound((c) => c.json({ error: `no route for ${c.req.method} ${c.req.path}` }, 404))

    .onError((err, c) => {
      if (err instanceof RepoError) return c.json({ error: err.message }, err.status)
      if (isMissingBeadsDatabase(err)) {
        return c.json({ error: 'No Beads database found', code: 'beads_database_missing' }, 503)
      }
      console.error(err)
      return c.json({ error: err.message }, 500)
    })
}

export type AppType = ReturnType<typeof createApp>
