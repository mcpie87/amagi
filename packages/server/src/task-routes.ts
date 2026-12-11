import { existsSync } from 'node:fs'
import {
  type ChatService,
  errMsg,
  HARDCODED_EFFORTS,
  HARDCODED_MODELS,
  type Harness,
  HarnessKind,
  isTerminal,
  type Notifier,
  prRedoInFlight,
  type Question,
  type RunServiceApi,
  reconcilePr,
  redoPr,
  type Store,
  type Tracker,
  type Workspace,
  type Workspaces,
} from '@amagi/core'
import { WorkflowIntervention } from '@amagi/core/workflow'
import { type Context, Hono } from 'hono'
import * as z from 'zod'
import { resolveTask, resolveWorkspace, valid } from './route-utils.ts'
import {
  AgentLogQuery,
  ChatBody,
  RepoParam,
  RepoTaskIdParam,
  RunBody,
  TaskListQuery,
} from './schemas.ts'
import { createTaskGitRoutes } from './task-git-routes.ts'
import { createTaskLifecycleRoutes } from './task-lifecycle-routes.ts'
import { createTaskQuestionRoutes } from './task-question-routes.ts'
import { WorkflowValues, workflowEnvironment } from './workflow-automation.ts'
import { readWorkflowLibrary, workflowLibraryPath } from './workflow-library.ts'

/** True while an operator chat or a PR redo is working on the task. */
function taskBusy(store: Store, taskId: string): boolean {
  return (
    store.activeChatAgents().some((agent) => agent.taskId === taskId) ||
    prRedoInFlight(store, taskId)
  )
}
const CreateTaskBody = z.strictObject({
  workflowId: z.uuid(),
  inputs: WorkflowValues.default({}),
})

export type TaskRouteDeps = {
  workspaces: Workspaces
  notify: Notifier[]
  runnerFor: (repo: string) => RunServiceApi | undefined
  chatFor: (ws: Workspace) => ChatService
  /** The implement harness for agent runs the routes start themselves. */
  harnessFor: (ws: Workspace) => Harness
  liveTaskChats: Map<string, () => Promise<void>>
  authorized: (c: Context, store: Store, id: string) => boolean
  operatorAuthorized: (c: Context) => boolean
  openQuestionGate: (
    tracker: Tracker | undefined,
    taskId: string,
    question: Question,
  ) => Promise<string | null>
  resolveQuestionGate: (tracker: Tracker | undefined, gateRef: string | null) => Promise<void>
  notifyChannels: (
    notifiers: Notifier[],
    store: Store,
    title: string,
    body: string,
    desktopFailureAlerts?: boolean,
  ) => Promise<void>
}

export function createTaskRoutes(deps: TaskRouteDeps) {
  const { workspaces, runnerFor, chatFor, harnessFor, operatorAuthorized, resolveQuestionGate } =
    deps
  return new Hono()
    .post('/api/repos/:repo/tasks/:id/stop', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const { ws, task } = resolveTask(workspaces, repo, id)
      const { store } = ws
      if (isTerminal(task.state)) {
        return c.json({ error: `task ${id} is already in terminal state ${task.state}` }, 409)
      }
      // Park the run in `cancelled`; a live runner watches the store, kills
      // the agent process and unwinds. A crashed runner leaves the task parked
      // for the operator to reclaim via the restart flow.
      store.append(id, {
        type: 'task.state',
        from: task.state,
        to: 'cancelled',
        reason: 'operator interrupt',
      })
      // A beads gate blocks its task, so an open one would keep the stopped
      // task out of the ready queue for good.
      for (const question of store.unansweredQuestions(id)) {
        void resolveQuestionGate(ws.tracker, question.gateRef)
      }
      void runnerFor(repo)?.stop(id)
      return c.json({ task: store.task(id) })
    })
    .post(
      '/api/repos/:repo/tasks',
      valid('param', RepoParam),
      valid('json', CreateTaskBody),
      async (c) => {
        const { repo } = c.req.valid('param')
        resolveWorkspace(workspaces, repo)
        const body = c.req.valid('json')
        const { workflowId, inputs } = body
        const saved = readWorkflowLibrary(workflowLibraryPath()).find(({ id }) => id === workflowId)
        if (saved === undefined) return c.json({ error: 'Saved workflow not found' }, 404)
        if (saved.category !== 'task') return c.json({ error: 'Select a Task workflow' }, 409)
        if (saved.workflow.inputs?.includes('TOPIC')) inputs.TOPIC ??= ''
        const env = workflowEnvironment(saved.workflow, inputs)
        if (typeof env === 'string') return c.json({ error: env }, 409)
        const extra = Object.keys(inputs).find((name) => !Object.hasOwn(env, name))
        if (extra !== undefined) return c.json({ error: `Unknown workflow input ${extra}` }, 409)
        const runner = runnerFor(repo)
        if (runner?.startWorkflow === undefined)
          return c.json({ error: 'runner service is unavailable' }, 501)
        const result = await runner.startWorkflow(saved.name, saved.workflow, env)
        if (!result.ok) return c.json({ error: result.error }, result.status)
        return c.json({ id: result.taskId }, 201)
      },
    )
    .get(
      '/api/repos/:repo/tasks',
      valid('param', RepoParam),
      valid('query', TaskListQuery),
      (c) => {
        const { repo } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        const { state, limit } = c.req.valid('query')
        return c.json(ws.store.tasks(state ? { states: state, limit } : { limit }))
      },
    )
    .get('/api/repos/:repo/tasks/:id', valid('param', RepoTaskIdParam), (c) => {
      const { repo, id } = c.req.valid('param')
      const { ws, task } = resolveTask(workspaces, repo, id)
      return c.json({ task, questions: ws.store.openQuestions(id) })
    })
    .get(
      '/api/repos/:repo/tasks/:id/agent-log',
      valid('param', RepoTaskIdParam),
      valid('query', AgentLogQuery),
      (c) => {
        const { repo, id } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        const { attempt, untilSeq, sinceSeq, limit } = c.req.valid('query')
        return c.json(ws.store.agentLog(id, attempt, untilSeq, limit, sinceSeq))
      },
    )
    .post('/api/repos/:repo/tasks/:id/retry', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const { task } = resolveTask(workspaces, repo, id)
      // The runner's backoff only reacts to a wake-up while the task is
      // actually deferring a retry; anything else would mislead the operator.
      if (task.state !== 'retrying') {
        return c.json({ error: `task ${id} is not deferring a retry` }, 409)
      }
      const runner = runnerFor(repo)
      if (runner === undefined) return c.json({ error: 'runner service is unavailable' }, 501)
      const result = await runner.retryNow(id)
      if (!result.ok) return c.json({ error: result.error }, result.status)
      return c.json({ taskId: result.taskId })
    })
    .post('/api/repos/:repo/tasks/:id/recheck', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const { ws, task } = resolveTask(workspaces, repo, id)
      // Only a task parked on its pull request has anything to re-check; the
      // sweep these states otherwise wait for is what this endpoint short-cuts.
      if (task.state !== 'pr_open' && task.state !== 'pr_flagged') {
        return c.json(
          { error: `task ${id} is not waiting on a pull request (state ${task.state})` },
          409,
        )
      }
      if (task.prNumber === null) {
        return c.json({ error: `task ${id} has no recorded pull request number` }, 409)
      }
      if (ws.prForge === null) {
        return c.json({ error: `forge driver unavailable for ${repo}` }, 501)
      }
      const { driver, config } = ws.prForge(task.prUrl)
      // The reconcile writes events the dashboard already streams, so the
      // caller's live state picks up a merge/close without a page reload.
      await reconcilePr(ws.store, driver, ws.tracker, ws.root, config.forge.remote, task)
      return c.json({ task: ws.store.task(id) })
    })
    .post('/api/repos/:repo/tasks/:id/redo-pr', valid('param', RepoTaskIdParam), (c) => {
      const { repo, id } = c.req.valid('param')
      const { ws, task } = resolveTask(workspaces, repo, id)
      if (task.state !== 'pr_open') {
        return c.json({ error: `task ${id} has no open pull request (state ${task.state})` }, 409)
      }
      if (task.prNumber === null || task.worktree === null || !existsSync(task.worktree)) {
        return c.json({ error: `task ${id} has no worktree or pull request number to redo` }, 409)
      }
      if (taskBusy(ws.store, id)) {
        return c.json({ error: `an agent is already working on ${id}` }, 409)
      }
      // The rewrite streams into the task log; a failure lands there as an error.
      void redoPr(
        {
          store: ws.store,
          tracker: ws.tracker,
          harness: harnessFor(ws),
          config: ws.config,
          repoRoot: ws.root,
        },
        id,
      ).catch((err) =>
        ws.store.append(id, { type: 'error', message: `PR redo: ${errMsg(err)}`, fatal: false }),
      )
      return c.json({ taskId: id }, 202)
    })
    .post(
      '/api/repos/:repo/tasks/:id/chat',
      valid('param', RepoTaskIdParam),
      valid('json', ChatBody),
      (c) => {
        const { repo, id } = c.req.valid('param')
        const { message } = c.req.valid('json')
        const ws = resolveWorkspace(workspaces, repo)
        const result = chatFor(ws).send(id, message)
        if (!result.ok) return c.json({ error: result.error }, result.status)
        // The answer streams back through the repo event stream like any agent
        // run, so the request returns before the run finishes.
        return c.json({ taskId: id }, 202)
      },
    )

    .route('/', createTaskLifecycleRoutes(deps))
    .route('/', createTaskQuestionRoutes(deps))
    .route('/', createTaskGitRoutes(deps))
    .get('/api/repos/:repo/runner', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const service = runnerFor(repo)
      if (service === undefined) return c.json({ error: 'runner service is unavailable' }, 501)
      return c.json(await service.status())
    })
    .get('/api/repos/:repo/runner/options', valid('param', RepoParam), (c) => {
      const { repo } = c.req.valid('param')
      resolveWorkspace(workspaces, repo)
      return c.json({
        harnesses: HarnessKind.options.map((kind) => ({ name: kind, kind })),
        models: HARDCODED_MODELS,
        efforts: HARDCODED_EFFORTS,
        default: null,
      })
    })
    .post('/api/repos/:repo/runs', valid('param', RepoParam), valid('json', RunBody), async (c) => {
      const { repo } = c.req.valid('param')
      const body = c.req.valid('json')
      const { taskId } = body
      const selection =
        'workflow' in body
          ? { workflow: body.workflow }
          : readWorkflowLibrary(workflowLibraryPath()).find(({ id }) => id === body.workflowId)
      if (selection === undefined) {
        return c.json(
          { error: 'Saved workflow no longer exists. Reload and select another workflow.' },
          409,
        )
      }
      const service = runnerFor(repo)
      if (service === undefined) return c.json({ error: 'runner service is unavailable' }, 501)
      const result = await service.start(taskId, {
        workflow: selection.workflow,
        ...('name' in selection ? { workflowName: selection.name } : {}),
        ...('inputs' in body && body.inputs !== undefined ? { inputs: body.inputs } : {}),
      })
      if (!result.ok) return c.json({ error: result.error }, result.status)
      return c.json({ taskId: result.taskId }, 201)
    })
    .post('/api/repos/:repo/runs/:id/stop', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const service = runnerFor(repo)
      if (service === undefined) return c.json({ error: 'runner service is unavailable' }, 501)
      const result = await service.stop(id)
      if (!result.ok) return c.json({ error: result.error }, result.status)
      return c.json({ taskId: result.taskId })
    })
    .post(
      '/api/repos/:repo/runs/:id/intervention',
      valid('param', RepoTaskIdParam),
      valid('json', WorkflowIntervention),
      (c) => {
        if (!operatorAuthorized(c)) return c.json({ error: 'operator session required' }, 401)
        const { repo, id } = c.req.valid('param')
        const runner = runnerFor(repo)
        if (runner?.intervene === undefined) {
          return c.json({ error: 'workflow intervention is unavailable' }, 501)
        }
        const result = runner.intervene(id, c.req.valid('json'))
        if (!result.ok) return c.json({ error: result.error }, result.status)
        return c.json({ taskId: result.taskId }, 202)
      },
    )
}
