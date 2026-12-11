import {
  BeadsTracker,
  CAPABILITY_WORDS,
  type ChatService,
  errMsg,
  type RunServiceApi,
  type Tracker,
  type TrackerCapabilities,
  type Workspace,
  type Workspaces,
} from '@amagi/core'
import { zValidator } from '@hono/zod-validator'
import type { ValidationTargets } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import * as z from 'zod'

/** Every validation failure uses the API's standard error response. */
export const valid = <T extends z.ZodType, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T,
) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) return c.json({ error: z.prettifyError(result.error) }, 400)
  })

/** The 501 reason for an operation the tracker cannot do, or null when it can. */
export function capabilityError(
  tracker: Tracker,
  capability: keyof TrackerCapabilities,
): string | null {
  return tracker.capabilities[capability]
    ? null
    : `${tracker.kind} tracker does not support ${CAPABILITY_WORDS[capability]}`
}

/** The beads tracker's issue browser and epic closer, or null for any other tracker. */
export function beadsTracker(ws: Workspace): BeadsTracker | null {
  return ws.tracker instanceof BeadsTracker ? ws.tracker : null
}

/** Thrown by repo resolution so handlers keep a single typed return. */
export class RepoError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    message: string,
  ) {
    super(message)
    this.name = 'RepoError'
  }
}

/** Resolves a repo param to its workspace, throwing a RepoError on failure. */
export function resolveWorkspace(workspaces: Workspaces, repo: string): Workspace {
  const lookup = workspaces.lookup(repo)
  if (lookup.status === 'unavailable') {
    throw new RepoError(500, `repo ${repo}: ${errMsg(lookup.error)}`)
  }
  if (lookup.status === 'missing') throw new RepoError(404, `unknown repository ${repo}`)
  return lookup.workspace
}

export const taskChatKey = (ws: Workspace, taskId: string): string => `${ws.key}/task/${taskId}`

/** Resolves a task param to its workspace and projected task, or throws the standard 404. */
export function resolveTask(workspaces: Workspaces, repo: string, id: string) {
  const ws = resolveWorkspace(workspaces, repo)
  const task = ws.store.task(id)
  if (!task) throw new RepoError(404, `unknown task ${id}`)
  return { ws, task }
}

/** Resolves a question that belongs to the task, or throws the standard 404s. */
export function resolveTaskQuestion(ws: Workspace, id: string, questionId: string) {
  const question = ws.store.question(questionId)
  if (!question) throw new RepoError(404, `unknown question ${questionId}`)
  if (question.taskId !== id) {
    throw new RepoError(404, `question ${questionId} does not belong to task ${id}`)
  }
  return question
}

/** Stops the runner for a task; a failure only logs, since the caller continues regardless. */
export async function stopRunner(
  runnerFor: (repo: string) => RunServiceApi | undefined,
  repo: string,
  id: string,
  label: string,
): Promise<void> {
  const runner = runnerFor(repo)
  if (runner === undefined) return
  try {
    await runner.stop(id)
  } catch (err) {
    console.warn(`stop on ${label} ${id}: ${errMsg(err)}`)
  }
}

/** Releases the tracker claim best effort; a failure only logs. */
export async function releaseTask(ws: Workspace, id: string, label: string): Promise<void> {
  try {
    await ws.tracker.release(id)
  } catch (err) {
    console.warn(`${label} ${id}: ${errMsg(err)}`)
  }
}

/** A chat agent works in the task worktree, so it must be gone before the worktree is. */
export async function stopTaskChats(
  chatFor: (ws: Workspace) => ChatService,
  liveTaskChats: Map<string, () => Promise<void>>,
  ws: Workspace,
  id: string,
): Promise<void> {
  await chatFor(ws).stop(id)
  await liveTaskChats.get(taskChatKey(ws, id))?.()
}

/** The workspace beads service, or throws the route's 501 when unavailable. */
export function requireBeads(ws: Workspace, message: string) {
  if (ws.beads === null) throw new RepoError(501, message)
  return ws.beads
}

/** Resolves configuration without opening a tracker, database, or runner. */
export function resolveSetup(workspaces: Workspaces, repo: string) {
  const setup = workspaces.setup(repo)
  if (setup === null) throw new RepoError(404, `unknown repository ${repo}`)
  return setup
}
