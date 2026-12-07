import {
  classifyDifficulty,
  type TrackerTask,
  type UpdateTrackerTask,
  type Workspaces,
} from '@amagi/core'
import { HUMAN_ONLY_LABEL, PROPOSED_LABEL } from '@amagi/core/beads-labels'
import { Hono } from 'hono'
import { beadsTracker, capabilityError, resolveWorkspace, valid } from './route-utils.ts'
import {
  EpicCloseBody,
  IssueCreateBody,
  IssueListQuery,
  IssueUpdateBody,
  RepoParam,
  RepoTaskIdParam,
} from './schemas.ts'
import type { WorkflowAutomation } from './workflow-automation.ts'

export function createIssueRoutes(
  workspaces: Workspaces,
  workflowAutomation: WorkflowAutomation | undefined,
  busyChats: Set<string>,
) {
  return new Hono()
    .get('/api/repos/:repo/issues/:id', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      if (ws.store.task(id)?.tracker === 'amagi') {
        return c.json({ error: `unknown issue ${id}` }, 404)
      }
      const beads = ws.beads
      if (beads === null) {
        return c.json({ error: `issue detail is unavailable for ${repo}` }, 501)
      }
      const issue = await beads.getIssue(id)
      if (issue === null) return c.json({ error: `unknown issue ${id}` }, 404)
      return c.json({ ...issue, dependents: await beads.dependents(id) })
    })
    .get('/api/repos/:repo/issues/:id/children', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const beads = ws.beads
      if (beads === null) {
        return c.json({ error: `issue details are unavailable for ${repo}` }, 501)
      }
      return c.json(await beads.children(id))
    })
    .post(
      '/api/repos/:repo/issues/:id/close',
      valid('param', RepoTaskIdParam),
      valid('json', EpicCloseBody),
      async (c) => {
        const { repo, id } = c.req.valid('param')
        const { reason } = c.req.valid('json')
        const ws = resolveWorkspace(workspaces, repo)
        if (beadsTracker(ws) === null) {
          return c.json({ error: `issue closure is unavailable for ${repo}` }, 501)
        }
        await ws.tracker.close(id, reason)
        return c.json({ id, status: 'closed', reason })
      },
    )
    .post(
      '/api/repos/:repo/issues',
      valid('param', RepoParam),
      valid('json', IssueCreateBody),
      async (c) => {
        const { repo } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        const cap = capabilityError(ws.tracker, 'create')
        if (cap !== null) return c.json({ error: cap }, 501)
        const { queue, planSessionId, ...body } = c.req.valid('json')
        const target =
          queue === undefined && planSessionId === undefined
            ? null
            : workflowAutomation?.filingTarget(repo)
        const labels = body.labels.flatMap((label) => label.split(',').map((part) => part.trim()))
        const conversation =
          planSessionId === undefined ? null : ws.store.chatConversation(planSessionId)
        const chatKey = planSessionId === undefined ? null : `${repo}/${planSessionId}`
        if (chatKey !== null) {
          if (busyChats.has(chatKey)) return c.json({ error: 'The plan session is busy.' }, 409)
          if (!conversation?.plan || conversation.plan.tracker !== ws.tracker.kind) {
            return c.json({ error: 'Plan session unavailable for this tracker.' }, 409)
          }
          if (conversation.plan.issueId !== undefined) {
            return c.json(
              { error: `This plan session already filed ${conversation.plan.issueId}.` },
              409,
            )
          }
          if (conversation.plan.draft === null) {
            return c.json({ error: 'The plan session has no issue draft to file.' }, 409)
          }
          if (queue != null || (target && labels.includes(target.label))) {
            return c.json({ error: 'Plan sessions can file issues without queueing only.' }, 409)
          }
        }
        if (queue === null && target && labels.includes(target.label)) {
          return c.json({ error: `Remove ${target.label} or choose File and queue.` }, 409)
        }
        let workflowInputs: Record<string, string> | undefined
        if (queue != null) {
          if (
            ws.tracker.kind !== 'beads' ||
            !target ||
            target.workflowId !== queue.workflowId ||
            target.label !== queue.label ||
            target.inputs.length !== Object.keys(queue.inputs).length ||
            target.inputs.some((name) => !Object.hasOwn(queue.inputs, name) || !queue.inputs[name])
          ) {
            return c.json(
              { error: 'Review the trigger and its required inputs before queueing.' },
              409,
            )
          }
          if (labels.includes(HUMAN_ONLY_LABEL) || labels.includes(PROPOSED_LABEL)) {
            return c.json({ error: 'Issues labeled human or proposed cannot be queued.' }, 409)
          }
          if (!labels.includes(target.label)) body.labels.push(target.label)
          if (target.inputs.length > 0) workflowInputs = queue.inputs
        }
        if (chatKey !== null) busyChats.add(chatKey)
        try {
          const difficulty = ws.config.difficulty.enabled
            ? await classifyDifficulty(body.title, body.description, ws.config)
            : undefined
          const input = {
            ...body,
            ...(difficulty === undefined ? {} : { difficulty }),
            ...(workflowInputs === undefined ? {} : { workflowInputs }),
          }
          const created: TrackerTask = await ws.tracker.createTask(input)
          if (conversation?.plan !== undefined) {
            ws.store.saveChatConversation({
              ...conversation,
              plan: { ...conversation.plan, draft: null, issueId: created.id },
            })
            return c.json(created, 201)
          }
          const beads = ws.beads
          const issue = beads === null ? null : await beads.getIssue(created.id)
          return c.json(issue ?? created, 201)
        } finally {
          if (chatKey !== null) busyChats.delete(chatKey)
        }
      },
    )
    .patch(
      '/api/repos/:repo/issues/:id',
      valid('param', RepoTaskIdParam),
      valid('json', IssueUpdateBody),
      async (c) => {
        const { repo, id } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        const body = c.req.valid('json')
        const input: UpdateTrackerTask = {
          title: body.title,
          description: body.description,
          acceptanceCriteria: body.acceptanceCriteria,
          priority: body.priority,
          labels: body.labels,
        }
        const hasEditFields =
          input.title !== undefined ||
          input.description !== undefined ||
          input.acceptanceCriteria !== undefined ||
          input.priority !== undefined ||
          input.labels !== undefined
        if (hasEditFields) {
          const editCap = capabilityError(ws.tracker, 'edit')
          if (editCap !== null) return c.json({ error: editCap }, 501)
        }
        if (body.dependencies !== undefined) {
          const depCap = capabilityError(ws.tracker, 'dependencies')
          if (depCap !== null) return c.json({ error: depCap }, 501)
          const beads = ws.beads
          if (beads === null) {
            return c.json({ error: 'cannot resolve dependency changes without issue detail' }, 501)
          }
          const current = (await beads.getIssue(id))?.dependencies.map((d) => d.id) ?? []
          input.dependencies = {
            add: body.dependencies.filter((d) => !current.includes(d)),
            remove: current.filter((d) => !body.dependencies?.includes(d)),
          }
        }
        const updated = await ws.tracker.updateTask(id, input)
        const beads = ws.beads
        const issue = beads === null ? null : await beads.getIssue(updated.id)
        return c.json(issue ?? updated)
      },
    )
    .get(
      '/api/repos/:repo/issues',
      valid('param', RepoParam),
      valid('query', IssueListQuery),
      async (c) => {
        const { repo } = c.req.valid('param')
        const { label } = c.req.valid('query')
        const ws = resolveWorkspace(workspaces, repo)
        const beads = ws.beads
        if (beads === null) {
          return c.json({ error: `issue browser is unavailable for ${repo}` }, 501)
        }
        return c.json(await (label === undefined ? beads.list() : beads.openWithLabel(label)))
      },
    )
    .get('/api/repos/:repo/beads', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const beads = resolveWorkspace(workspaces, repo).beads
      if (beads === null) return c.json({ error: `${repo} does not track issues in beads` }, 501)
      return c.json(await beads.health())
    })
    .get('/api/repos/:repo/epics/close-eligible', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const beads = ws.beads
      if (beads === null) {
        return c.json({ error: `epic closure is unavailable for ${repo}` }, 501)
      }
      return c.json(await beads.eligibleEpics())
    })
    .post(
      '/api/repos/:repo/epics/close-eligible',
      valid('param', RepoParam),
      valid('json', EpicCloseBody),
      async (c) => {
        const { repo } = c.req.valid('param')
        const { reason } = c.req.valid('json')
        const ws = resolveWorkspace(workspaces, repo)
        const beads = beadsTracker(ws)
        if (beads === null) {
          return c.json({ error: `epic closure is unavailable for ${repo}` }, 501)
        }
        return c.json(await beads.closeEligibleEpics(reason))
      },
    )
}
