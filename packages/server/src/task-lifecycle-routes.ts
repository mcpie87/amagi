import {
  canReset,
  errMsg,
  HUMAN_ONLY_LABEL,
  isTerminal,
  removeWorktree,
  type StoredEvent,
} from '@amagi/core'
import { acquireSeat } from '@amagi/core/seat-lock'
import { WorktreePool } from '@amagi/core/worktree-pool'
import { Hono } from 'hono'
import {
  capabilityError,
  releaseTask,
  resolveTask,
  stopRunner,
  stopTaskChats,
  valid,
} from './route-utils.ts'
import { CloseTaskBody, RepoTaskIdParam } from './schemas.ts'
import type { TaskRouteDeps } from './task-routes.ts'

export function createTaskLifecycleRoutes(deps: TaskRouteDeps) {
  const { workspaces, runnerFor, chatFor, liveTaskChats, resolveQuestionGate } = deps
  return new Hono()
    .post('/api/repos/:repo/tasks/:id/reclaim', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const { ws, task } = resolveTask(workspaces, repo, id)
      if (task.tracker === 'amagi')
        return c.json({ error: 'Task has no tracker issue to reclaim' }, 409)
      // A completed or abandoned run cannot come back: the tracker issue is
      // closed and the runner will never claim it again. Everything else is
      // restartable: the runner resumes the recorded worktree when present
      // and starts from a fresh worktree otherwise.
      if (task.state === 'done' || task.state === 'abandoned') {
        return c.json({ error: `task ${id} is in terminal state ${task.state}` }, 409)
      }
      if (task.prNumber !== null) {
        return c.json({ error: `task ${id} already has a pull request` }, 409)
      }
      // Stop any live run before making the task available for a manual launch.
      await stopRunner(runnerFor, repo, id, 'reclaim')
      // Best effort: the runner only re-claims issues the tracker sees as
      // ready, so a lapsed or still-live claim is released for it to pick up.
      await releaseTask(ws, id, 'release')
      ws.store.append(id, { type: 'task.reclaimed' })
      return c.json({ task: ws.store.task(id) })
    })
    .post('/api/repos/:repo/tasks/:id/reset', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const { ws, task } = resolveTask(workspaces, repo, id)
      if (task.tracker === 'amagi')
        return c.json({ error: 'Start a new task to run this workflow again' }, 409)
      if (!canReset(task.state, task.worktree !== null)) {
        return c.json({ error: `task ${id} cannot be reset from state ${task.state}` }, 409)
      }
      await stopRunner(runnerFor, repo, id, 'reset')
      const worktreeLease = await acquireSeat(`amagi-worktree:${ws.root}:${id}`)
      try {
        const current = ws.store.task(id)
        if (!current) return c.json({ error: `unknown task ${id}` }, 404)
        if (!canReset(current.state, current.worktree !== null)) {
          return c.json({ error: `task ${id} cannot be reset from state ${current.state}` }, 409)
        }
        await stopTaskChats(chatFor, liveTaskChats, ws, id)
        // Unlike close, the worktree removal is not best effort: a surviving
        // worktree or branch would be resumed by the next run, which is exactly
        // what the reset promises not to do.
        const pool = new WorktreePool({
          repoRoot: ws.root,
          worktreeRoot: ws.config.repo.worktreeRoot,
          baseBranch: ws.config.repo.baseBranch,
        })
        const reserved = pool.reservation(id, current.title)
        const resetWorktree =
          current.worktree !== null ? { path: current.worktree, branch: current.branch } : reserved
        if (resetWorktree !== null) {
          try {
            await removeWorktree(ws.store, id, {
              repoRoot: ws.root,
              path: resetWorktree.path,
              branch: resetWorktree.branch,
            })
            if (reserved !== null && reserved.path === resetWorktree.path)
              pool.recorded(reserved.branch)
          } catch (err) {
            return c.json({ error: `failed to remove worktree: ${errMsg(err)}` }, 500)
          }
        }
        // The runner only claims ready issues, so a reset of a closed one would
        // sit in claimed until the stall watcher parks it as closed remotely.
        try {
          const issue = await ws.tracker.get(id)
          if (issue?.status === 'closed') await ws.tracker.setStatus(id, 'open')
        } catch (err) {
          return c.json({ error: `failed to reopen tracker issue: ${errMsg(err)}` }, 500)
        }
        await releaseTask(ws, id, 'release on reset')
        // A beads gate blocks its task: one left open would keep the reset task
        // out of the ready queue, so it could never be claimed again.
        for (const question of ws.store.unansweredQuestions(id)) {
          await resolveQuestionGate(ws.tracker, question.gateRef)
        }
        ws.store.append(id, { type: 'task.reset', reason: 'operator reset' })
        return c.json({ task: ws.store.task(id) })
      } finally {
        worktreeLease.release()
      }
    })
    .post(
      '/api/repos/:repo/tasks/:id/filed-as-error',
      valid('param', RepoTaskIdParam),
      async (c) => {
        const { repo, id } = c.req.valid('param')
        const { ws, task } = resolveTask(workspaces, repo, id)
        if (task.tracker === 'amagi')
          return c.json({ error: 'Task has no tracker issue to link to an error issue' }, 409)
        // The error-task retry path applies to a task parked for attention with
        // an error to carry; a bare park (e.g. no_pr) has nothing to rerun from.
        if (task.state !== 'needs_human') {
          return c.json({ error: `task ${id} is not waiting for human attention` }, 409)
        }
        const reason = task.statusReason
        if (reason === null || reason.trim() === '') {
          return c.json({ error: `task ${id} has no recorded error to file` }, 409)
        }
        const createCap = capabilityError(ws.tracker, 'create')
        if (createCap !== null) return c.json({ error: createCap }, 501)
        const depCap = capabilityError(ws.tracker, 'dependencies')
        if (depCap !== null) return c.json({ error: depCap }, 501)
        // The same failure on the same task must not stack a second error bead:
        // filing twice (a repeated recovery, a double-click) reuses the open
        // error task already recorded for this exact reason.
        const prior = ws.store
          .events({ taskId: id })
          .filter(
            (e): e is Extract<StoredEvent, { type: 'retry.filed_as_error' }> =>
              e.type === 'retry.filed_as_error',
          )
          .findLast((e) => e.reason === reason)
        const priorTask = prior === undefined ? null : await ws.tracker.get(prior.errorTaskId)
        const errorTask =
          priorTask !== null && priorTask.status !== 'closed'
            ? priorTask
            : await ws.tracker.createTask({
                title: `Error: ${task.title}`,
                description:
                  `The task ${id} errored out while the agent was implementing it.\n\n` +
                  `${reason}\n\n` +
                  `Resolve this task to rerun ${id} once its root cause is fixed.`,
                acceptanceCriteria: null,
                priority: null,
                // The error task is the operator's to resolve, not the agent's.
                labels: [HUMAN_ONLY_LABEL],
                dependencies: [],
                parent: null,
              })
        // The original blocks on the error task, so the runner skips it until
        // the error task resolves, then reruns it from its preserved worktree.
        await ws.tracker.updateTask(id, { dependencies: { add: [errorTask.id], remove: [] } })
        // Best effort: release the tracker claim so the unblocked task re-enters
        // the ready queue once the error task is closed and the auto-pick loop
        // reruns it. A hiccup here only delays the rerun, never loses the work.
        await releaseTask(ws, id, 'release on filed-as-error')
        ws.store.append(id, {
          type: 'retry.filed_as_error',
          errorTaskId: errorTask.id,
          reason,
        })
        return c.json({ task: ws.store.task(id), errorTask })
      },
    )
    .post(
      '/api/repos/:repo/tasks/:id/close',
      valid('param', RepoTaskIdParam),
      valid('json', CloseTaskBody),
      async (c) => {
        const { repo, id } = c.req.valid('param')
        const { reason, to } = c.req.valid('json')
        const { ws, task } = resolveTask(workspaces, repo, id)
        // Instant close retires any in-flight or parked task; only a task
        // already settled (done/abandoned) has nothing left to close.
        if (
          isTerminal(task.state) &&
          task.state !== 'needs_human' &&
          task.state !== 'no_pr' &&
          task.state !== 'cancelled'
        ) {
          return c.json({ error: `task ${id} cannot be closed from state ${task.state}` }, 409)
        }
        // Only a parked no_pr/needs_human task can be marked done: the agent
        // left no changes because the work was already satisfied.
        if (to === 'done' && task.state !== 'needs_human' && task.state !== 'no_pr') {
          return c.json({ error: `task ${id} cannot be marked done from state ${task.state}` }, 409)
        }
        // Closing a pr_flagged task retires its pointless pull request too: the
        // watcher parked it because the diff is empty and a human is the only
        // one who closes it. This is the one step that must not be best effort,
        // else the task retires with the PR still open on the forge.
        if (task.state === 'pr_flagged') {
          if (ws.prForge === null) {
            return c.json(
              {
                error: `task ${id} is pr_flagged but no forge driver is available to close its PR`,
              },
              501,
            )
          }
          if (task.prNumber === null) {
            return c.json({ error: `task ${id} is pr_flagged without a pull request number` }, 409)
          }
          try {
            await ws.prForge(task.prUrl).driver.closePr(ws.root, task.prNumber, reason)
          } catch (err) {
            return c.json({ error: `failed to close pull request: ${errMsg(err)}` }, 502)
          }
        }
        // Shut the worker down first: stop() kills the owned agent process and
        // parks a live run in cancelled, releasing the tracker claim, so the
        // close below retires it without racing the run. A task not running on
        // this server's runner (CLI run, another server) is simply not stopped.
        await stopRunner(runnerFor, repo, id, 'close')
        await stopTaskChats(chatFor, liveTaskChats, ws, id)
        const afterStop = ws.store.task(id)
        ws.store.append(id, {
          type: 'task.state',
          from: afterStop?.state ?? task.state,
          to,
          reason,
        })
        // Best effort like reconcile: the store is authoritative, so a git or
        // tracker hiccup logs the failure instead of losing the operator's close.
        if (afterStop !== null && afterStop.worktree !== null) {
          const { worktree, branch } = afterStop
          try {
            await removeWorktree(ws.store, id, {
              repoRoot: ws.root,
              path: worktree,
              branch: branch ?? null,
            })
          } catch (err) {
            console.warn(`worktree removal on close ${id}: ${errMsg(err)}`)
          }
        }
        try {
          await ws.tracker.close(id, reason)
        } catch (err) {
          console.warn(`close ${id}: ${errMsg(err)}`)
        }
        if (task.state === 'pr_flagged' && ws.forge !== null && task.branch !== null) {
          try {
            await ws.forge.deleteBranch(ws.root, ws.config.forge.remote, task.branch)
          } catch (err) {
            console.warn(`branch removal on close ${id}: ${errMsg(err)}`)
          }
        }
        return c.json({ task: ws.store.task(id) })
      },
    )
}
