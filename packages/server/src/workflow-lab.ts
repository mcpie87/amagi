import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { exec, execOk } from '@amagi/core'
import { Hono, type MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import {
  hostAllowed,
  originMatchesHost,
  SAFE_METHODS,
  SESSION_HEADER,
  sameSecret,
} from './access.ts'
import {
  createWorkflowAutomation,
  type WorkflowIssue,
  type WorkflowRepository,
} from './workflow-automation.ts'
import { createLabSandbox } from './workflow-lab-sandbox.ts'
import { createWorkflowRoutes } from './workflow-routes.ts'

const hostname = '127.0.0.1'
const sessionCookie = 'amagi_workflow_lab_session'
const dashboardSource = resolve(import.meta.dir, '../../dashboard')
const baseBranch = 'main'

type LabIssue = { issue: WorkflowIssue; status: 'ready' }

export async function startWorkflowLab(startupSignal?: AbortSignal) {
  const scratch = mkdtempSync(join(tmpdir(), 'amagi-workflow-lab-'))
  const shutdown = new AbortController()
  const signal = startupSignal ? AbortSignal.any([startupSignal, shutdown.signal]) : shutdown.signal
  try {
    const dashboard = join(scratch, 'dashboard')
    await execOk(exec, [process.execPath, '--no-env-file', 'run', 'build', '--outDir', dashboard], {
      cwd: dashboardSource,
      env: { VITE_API_BASE: '' },
      signal,
    })
    const index = Bun.file(join(dashboard, 'index.html'))
    const repoPath = join(scratch, 'repo')
    mkdirSync(repoPath)
    const sandbox = createLabSandbox(repoPath, signal)
    const seed = await sandbox.runCommand(
      `set -eu
       git init --initial-branch=${baseBranch} --template=
       git config --local user.name 'Amagi Workflow Lab'
       git config --local user.email 'workflow-lab@localhost'
       git config --local core.hooksPath /dev/null
       printf '%s\\n' '# Mock workflow repository' > README.md
       git add README.md
       git commit -m 'Create mock repository'`,
      {},
    )
    if (seed.exitCode !== 0) {
      throw new Error(`Could not seed the workflow lab in bubblewrap: ${seed.stderr.trim()}`)
    }

    const issues = new Map<string, LabIssue>()
    const repository: WorkflowRepository = {
      key: 'workflow-lab',
      name: 'Mock workflow repository',
      async ready() {
        return [...issues.values()]
          .filter(({ status }) => status === 'ready')
          .map(({ issue }) => issue)
      },
      enqueue({ title, inputs, label }) {
        const id = `lab-${issues.size + 1}`
        const issue = { id, title, description: '', inputs, labels: label ? [label] : [] }
        issues.set(id, { issue, status: 'ready' })
        return id
      },
    }
    const workflowPath = join(scratch, 'workflows.json')
    const automation = createWorkflowAutomation({
      path: join(scratch, 'triggers.json'),
      workflowPath,
      repositories: () => [repository],
      lab: true,
    })

    const secret = randomBytes(32).toString('base64url')
    let loginToken: string | undefined = randomBytes(32).toString('base64url')
    const loginExpiresAt = Date.now() + 10 * 60_000
    const operatorOnly: MiddlewareHandler = async (c, next) => {
      const key = c.req.header(SESSION_HEADER)
      const cookie = getCookie(c, sessionCookie)
      const origin = c.req.header('origin')
      const host = c.req.header('host') ?? new URL(c.req.url).host
      const sameOrigin = origin?.startsWith('http://') && originMatchesHost(origin, host)
      const authenticated =
        key !== undefined
          ? sameSecret(key, secret)
          : cookie !== undefined &&
            sameSecret(cookie, secret) &&
            (SAFE_METHODS.has(c.req.method) || sameOrigin)
      if (authenticated) return next()
      return c.json({ error: 'operator session required' }, 401)
    }
    const app = new Hono()
      .use('*', async (c, next) => {
        if (!hostAllowed(c.req.header('host') ?? new URL(c.req.url).host)) {
          return c.json({ error: 'host not allowed' }, 403)
        }
        c.header('Content-Security-Policy', "connect-src 'self'; frame-ancestors 'none'")
        await next()
      })
      .get('/api/login', (c) => {
        c.header('Cache-Control', 'no-store')
        c.header('Referrer-Policy', 'no-referrer')
        const token = c.req.query('token')
        if (
          loginToken === undefined ||
          token === undefined ||
          Date.now() >= loginExpiresAt ||
          !sameSecret(token, loginToken)
        ) {
          return c.text(
            'Login link invalid or expired. Restart the workflow lab for a new link.',
            401,
          )
        }
        loginToken = undefined
        setCookie(c, sessionCookie, secret, { httpOnly: true, sameSite: 'Strict', path: '/' })
        return c.redirect('/workflows')
      })
      .get('/api/auth-status', (c) => {
        c.header('Cache-Control', 'no-store')
        const cookie = getCookie(c, sessionCookie)
        return c.json({
          authenticated: cookie !== undefined && sameSecret(cookie, secret),
          lab: true,
        })
      })
      .use('/api/*', operatorOnly)
      .route('/', createWorkflowRoutes(workflowPath, automation))
      .get('/api/workflow-lab/issues/:id', (c) => {
        const issue = issues.get(c.req.param('id'))
        return issue ? c.json(issue) : c.json({ error: 'Mock issue not found' }, 404)
      })
      .all('/api/*', (c) => c.json({ error: 'No workflow lab route' }, 404))
      .get('*', async (c) => {
        const path = resolve(dashboard, `.${c.req.path}`)
        if (path !== dashboard && !path.startsWith(dashboard + sep)) return c.notFound()
        const asset = Bun.file(path)
        return new Response(path !== dashboard && (await asset.exists()) ? asset : index)
      })
    signal.throwIfAborted()
    const server = Bun.serve({
      hostname,
      port: 0,
      development: false,
      idleTimeout: 0,
      fetch: app.fetch,
    })
    const url = server.url
    const stopAutomation = automation.start(250)
    let stopping: Promise<void> | undefined
    function stop(): Promise<void> {
      stopping ??= (async () => {
        shutdown.abort()
        try {
          await Promise.all([server.stop(true), stopAutomation()])
        } finally {
          rmSync(scratch, { recursive: true, force: true })
        }
      })()
      return stopping
    }
    return { url, secret, loginUrl: new URL(`/api/login?token=${loginToken}`, url), stop }
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) {
  const shutdown = new AbortController()
  const interrupted = Promise.withResolvers<void>()
  const interrupt = () => {
    shutdown.abort()
    interrupted.resolve()
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  let started = false
  try {
    const lab = await startWorkflowLab(shutdown.signal)
    started = true
    console.log(`Workflow lab: ${lab.url}`)
    console.log(`Login (single use, expires in 10 minutes): ${lab.loginUrl}`)
    console.log(`Operator key (${SESSION_HEADER}): ${lab.secret}`)
    console.log('Ctrl+C to stop')
    await interrupted.promise
    await lab.stop()
  } catch (error) {
    if (started || !shutdown.signal.aborted) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}
