import { randomBytes } from 'node:crypto'
import {
  ChatService,
  compactReplayEvent,
  InteractionTimings,
  makeHarness,
  type Notifier,
  RequestTimings,
  type RunServiceApi,
  requestSource,
  type Store,
  type Workspace,
  type Workspaces,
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
import { createFleetRoutes, validateGitIdentity } from './fleet-routes.ts'
import { createIssueRoutes } from './issues-routes.ts'
import { createNodeOperatorRoutes } from './node-operator-routes.ts'
import { createNodeRoutes, type NodeRouteEnv } from './node-routes.ts'
import { createProfileRoutes } from './profile-routes.ts'
import { notifyChannels, openQuestionGate, resolveQuestionGate } from './question-notify.ts'
import { createRepoRoutes } from './repo-routes.ts'
import { RepoError, resolveWorkspace, valid } from './route-utils.ts'
import {
  EventQuery,
  InteractionBatch,
  InteractionQuery,
  QuestionQuery,
  RepoParam,
  StreamQuery,
  TimingQuery,
} from './schemas.ts'
import { createSeatRoutes } from './seat-routes.ts'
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

export function createApp({
  workspaces,
  notify = [],
  runner,
  runnerRepo,
  runnerForRepo,
  syncRunners,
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

    .route('/', createProfileRoutes({ workspaces, nodes, modelsFetch, listLocalModels }))
    .route('/', createSeatRoutes({ workspaces, runnerFor }))
    .route('/', createRepoRoutes({ workspaces, syncRunners, runnerFor }))

    .route(
      '/',
      createTaskRoutes({
        workspaces,
        notify,
        runnerFor,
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
