import {
  CHECKPOINT_COMMIT_SUMMARY,
  checkWorktreeTooling,
  diffBase,
  errMsg,
  exec,
  mergeBaseForChat,
  runApprovedGitRequest,
  type StoredEvent,
  stageAndCommit,
} from '@amagi/core'
import { Hono } from 'hono'
import { resolveTask, valid } from './route-utils.ts'
import { GitDecisionBody, GitRequestBody, RepoGitRequestParam, RepoTaskIdParam } from './schemas.ts'
import type { TaskRouteDeps } from './task-routes.ts'

export function createTaskGitRoutes(deps: TaskRouteDeps) {
  const { workspaces, authorized } = deps
  /** Git requests being carried out, so a double click cannot push or comment twice. */
  const deciding = new Set<string>()
  return new Hono()
    .post(
      '/api/repos/:repo/tasks/:id/git-requests',
      valid('param', RepoTaskIdParam),
      valid('json', GitRequestBody),
      async (c) => {
        const { repo, id } = c.req.valid('param')
        const { verb, message } = c.req.valid('json')
        const { ws, task } = resolveTask(workspaces, repo, id)
        if (!authorized(c, ws.store, id)) {
          return c.json({ error: 'task token mismatch' }, 401)
        }
        if (task.worktree === null) {
          return c.json({ error: `task ${id} has no worktree to commit` }, 409)
        }
        if (verb === 'merge-base') {
          try {
            const result = await mergeBaseForChat(
              { config: ws.config, exec, repoRoot: ws.root },
              task.worktree,
            )
            return c.json({ verb, result })
          } catch (err) {
            return c.json({ error: errMsg(err) }, 500)
          }
        }
        if (verb !== 'commit') {
          // Outward-facing: the operator approves it in the chat, and the
          // result reaches the agent as its next chat message.
          const requestId = crypto.randomUUID()
          ws.store.append(id, {
            type: 'git.request',
            requestId,
            verb,
            ...(message === undefined ? {} : { message }),
          })
          return c.json(
            {
              verb,
              requestId,
              result: `requested ${verb}; it waits for the operator's approval in the chat. End your turn now: the decision and its result arrive as the next message.`,
            },
            202,
          )
        }
        // The commit is synchronous, so it runs here and the sha returns in
        // the same response; a separate await endpoint would add a round trip.
        try {
          const base = await diffBase(
            exec,
            task.worktree,
            ws.config.forge.remote,
            ws.config.repo.baseBranch,
          )
          const results = await checkWorktreeTooling(exec, task.worktree, base)
          const ok = results.length === 0
          ws.store.append(id, { type: 'checks.finished', ok, results })
          if (!ok) {
            return c.json(
              { error: 'check tooling guard failed; repair and retry the commit', results },
              409,
            )
          }
          const staged = await stageAndCommit(
            exec,
            task,
            task.worktree,
            message ?? CHECKPOINT_COMMIT_SUMMARY,
            {
              harness: ws.config.harness.implement.kind,
              model: ws.config.harness.implement.model ?? null,
              effort: ws.config.harness.implement.effort ?? null,
            },
          )
          if (!staged.committed) {
            return c.json({ error: 'nothing to commit; the worktree is clean' }, 500)
          }
          ws.store.append(id, {
            type: 'commit.created',
            sha: staged.sha,
            subject: `[${task.id}] ${task.title}`,
          })
          return c.json({ verb, sha: staged.sha })
        } catch (err) {
          return c.json({ error: errMsg(err) }, 500)
        }
      },
    )
    .post(
      '/api/repos/:repo/tasks/:id/git-requests/:requestId/decision',
      valid('param', RepoGitRequestParam),
      valid('json', GitDecisionBody),
      async (c) => {
        const { repo, id, requestId } = c.req.valid('param')
        const { approve } = c.req.valid('json')
        const { ws, task } = resolveTask(workspaces, repo, id)
        let request: Extract<StoredEvent, { type: 'git.request' }> | null = null
        for (const event of ws.store.events({
          taskId: id,
          limit: 100_000,
          withoutAgentLog: true,
        })) {
          if (event.type === 'git.request' && event.requestId === requestId) request = event
          if (event.type === 'git.request.decided' && event.requestId === requestId) {
            return c.json({ error: `git request ${requestId} was already decided` }, 409)
          }
        }
        if (request === null) return c.json({ error: `unknown git request ${requestId}` }, 404)
        if (deciding.has(requestId)) {
          return c.json({ error: `git request ${requestId} is already being carried out` }, 409)
        }
        let result: string
        let ok = true
        if (!approve) {
          result = `the operator declined ${request.verb}`
        } else {
          deciding.add(requestId)
          try {
            result = await runApprovedGitRequest(
              {
                store: ws.store,
                tracker: ws.tracker,
                config: ws.config,
                repoRoot: ws.root,
                repoName: ws.name,
                exec,
                forge: ws.forge,
              },
              task,
              request.verb,
              request.message,
            )
          } catch (err) {
            ok = false
            result = `${request.verb} failed: ${errMsg(err)}`
          } finally {
            deciding.delete(requestId)
          }
        }
        ws.store.append(id, { type: 'git.request.decided', requestId, approved: approve, result })
        return c.json({ requestId, approved: approve, ok, result })
      },
    )
}
