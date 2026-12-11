import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import {
  type CreatePrOptions,
  makePrDriver,
  type PrDriver,
  type PullRequest,
} from './drivers/pr.ts'
import type { Tracker, TrackerTask } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import { canTransition, type EventBody, isTerminal } from './events.ts'
import { type Exec, execOk } from './exec.ts'
import {
  MAX_UPLOAD_BYTES,
  type NodeTrackerCall,
  nodeSnapshotFile,
  SNAPSHOT_BUNDLE,
  SNAPSHOT_SESSION,
} from './node-protocol.ts'
import { materializeNodeDelta, publishNodePullRequest } from './node-publish.ts'
import type { NodeAttemptHost } from './node-registry.ts'
import { type NodeLease, NodeProtocolError, type NodeRegistry } from './node-registry.ts'
import { runStateDir } from './paths.ts'
import type { QueuedPayload, Requirements } from './run-service.ts'
import type { RunOnceResult } from './runner.ts'
import { Lease } from './runner-lease.ts'
import type { Store } from './store/store.ts'
import {
  issueWorkflowSteps,
  type WorkflowAgentStep,
  type WorkflowIntervention,
} from './workflow.ts'

export type NodeRunEntry = {
  cancel(): void
  step: WorkflowAgentStep | null
  interventions: WorkflowIntervention[]
  startedAt: number
  done: Promise<unknown>
  implement: Requirements['implement']
  nodeId: string
  worker: Requirements['worker']
}

export type NodeRunHostDeps = {
  store: Store
  tracker: Tracker
  config: Config
  exec: Exec
  repoRoot: string
  forge?: PrDriver | undefined
  nodes: NodeRegistry
  runs: Map<string, NodeRunEntry>
  leaseHeartbeatMs?: number | undefined
  release: (payload: QueuedPayload) => Promise<void>
  openIssueMergeRequest: (
    task: TrackerTask,
    call: { branch: string; patch: string },
    lease: NodeLease,
    signal: AbortSignal,
  ) => Promise<PullRequest>
  onTaskFinished?: ((result: NonNullable<RunOnceResult>) => void | Promise<void>) | undefined
}

type MaterializedWorktree = Awaited<ReturnType<typeof materializeNodeDelta>>

/** Commits the materialized delta and publishes its pull request, releasing the worktree either way. */
export async function commitAndPublish(
  worktree: MaterializedWorktree,
  message: string,
  opts: CreatePrOptions,
  forge: PrDriver,
  assertLive: () => void,
): Promise<PullRequest> {
  try {
    await execOk(worktree.exec, ['git', 'commit', '--quiet', '-F', '-'], {
      cwd: worktree.path,
      stdin: message,
    })
    return await publishNodePullRequest({ forge, opts, exec: worktree.exec, assertLive })
  } finally {
    await worktree.release()
  }
}

/** Where a task's latest snapshot (incremental bundles and session files) waits on the controller. */
export const taskSnapshotDir = (taskId: string): string => join(runStateDir(taskId), 'snapshot')

function snapshotFiles(dir: string): { bundles: number; sessions: string[] } {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { bundles: 0, sessions: [] }
  }
  let bundles = 0
  for (const name of names) {
    const match = /^(\d{4})\.bundle$/.exec(name)
    if (match) bundles = Math.max(bundles, Number(match[1]))
  }
  const sessions = names
    .filter((name) => SNAPSHOT_SESSION.test(name))
    .sort((a, b) => statSync(join(dir, a)).mtimeMs - statSync(join(dir, b)).mtimeMs)
    .slice(-16)
  return { bundles, sessions }
}

/**
 * The controller side of a claimed node run: the node runs the whole workflow, and the
 * controller records its events, relays answers, keeps the tracker claim and publishes.
 */
export function createNodeAttemptHost(
  deps: NodeRunHostDeps,
  payload: QueuedPayload,
  lease: NodeLease,
): NodeAttemptHost {
  const { task, workflow, workflowName, implement, worker } = payload
  const { config, exec, repoRoot, store, tracker, forge, nodes } = deps
  const { leaseId } = lease
  const nodeSeqs = new Set<number>()
  let claimSeq: number | null = null
  let runSeq: number | null = null
  let stepSeq: number | null = null
  const done = Promise.withResolvers<void>()
  const claim = new Lease('inputs' in task ? null : tracker, store, task.id, deps.leaseHeartbeatMs)
  claim.start()
  const watch = setInterval(() => {
    if (claim.isLost || (claimSeq !== null && store.claimReplaced(task.id, claimSeq)))
      nodes.cancel(leaseId)
    // Reading the lease expires it once its node stopped renewing, which ends this run.
    else nodes.readLease(leaseId)
  }, 5_000)
  const unsubscribe = store.subscribe((event) => {
    if (event.taskId === task.id && event.type === 'question.answered') nodes.answerParked(leaseId)
  })
  const run = {
    cancel: () => void nodes.cancel(leaseId),
    step: null as WorkflowAgentStep | null,
    interventions: [] as WorkflowIntervention[],
    startedAt: Date.now(),
    done: done.promise,
    implement,
    nodeId: lease.nodeId,
    worker,
  }
  deps.runs.set(task.id, run)
  // Proposals this run filed, which it may read and edit besides its own task.
  const proposals = new Set<string>()
  const own = (id: string) => {
    if (id !== task.id && !proposals.has(id))
      throw new NodeProtocolError(403, 'the run may only touch its task and its proposals')
  }
  const issueSteps = new Set(
    [...((workflow && issueWorkflowSteps(workflow.graph)?.values()) ?? [])].map(({ kind }) => kind),
  )
  // Snapshots the node is sending, by file name, with the bytes received so far.
  const uploads = new Map<string, number>()
  const snapshotDir = taskSnapshotDir(task.id)
  /** The lost attempt's last agent results, as context for rerunning its step without its session. */
  const snapshotHandoff = (): string => {
    const summaries: string[] = []
    for (const event of store.events({ taskId: task.id, limit: 1_000_000 })) {
      if (
        event.type === 'agent.stream' &&
        event.event.kind === 'result' &&
        event.event.summary?.trim()
      )
        summaries.push(event.event.summary.trim())
      else if (event.type === 'workflow.step.finished' && event.output?.trim())
        summaries.push(event.output.trim())
    }
    return summaries.slice(-3).join('\n\n').slice(-60_000)
  }
  let mergeRequest: string | undefined
  const openedMergeRequest = () => mergeRequest ?? store.task(task.id)?.prUrl ?? undefined
  return {
    spec: () => ({
      task: { ...task },
      ...(workflow === undefined ? {} : { workflow: { ...workflow } }),
      ...(workflowName === undefined ? {} : { workflowName }),
      config: { ...config, harness: { ...config.harness, implement } },
      // shortcut: the whole log minus agent output travels on every fetch, page it if specs grow large.
      // Events recorded before demo recording was removed are dropped: the node spec schema no longer accepts them.
      events: store
        .events({ taskId: task.id, limit: 1_000_000, withoutAgentLog: true })
        .filter(({ seq }) => !nodeSeqs.has(seq))
        .filter(({ type }) => (type as string) !== 'demo.recorded')
        .map(({ seq: _, ts: __, taskId: ___, ...body }) => body as EventBody),
      tracker: { create: tracker.capabilities.create, edit: tracker.capabilities.edit },
      ...(() => {
        const { bundles, sessions } = snapshotFiles(snapshotDir)
        return bundles === 0 ? {} : { snapshot: { bundles, sessions, handoff: snapshotHandoff() } }
      })(),
    }),
    heartbeat: (step) => {
      run.step = step
      return run.interventions.splice(0)
    },
    tracker: async (call: NodeTrackerCall, signal) => {
      if ('inputs' in task) throw new NodeProtocolError(409, 'the task has no tracker issue')
      switch (call.op) {
        case 'get':
          own(call.id)
          return tracker.get(call.id)
        case 'comment':
          own(call.id)
          return tracker.comment(call.id, call.body)
        case 'updateTask':
          own(call.id)
          return tracker.updateTask(call.id, call.input)
        case 'createTask': {
          own(call.input.parent)
          const created = await tracker.createTask(call.input)
          proposals.add(created.id)
          return created
        }
        case 'openMergeRequest':
        case 'closeIssue': {
          if (call.id !== task.id || !issueSteps.has(call.op))
            throw new NodeProtocolError(403, 'the workflow has no such step for this task')
          try {
            if (call.op === 'closeIssue') {
              if (issueSteps.has('openMergeRequest') && openedMergeRequest() === undefined)
                throw new Error('Issue left unclosed because no merge request was opened')
              const url = openedMergeRequest()
              await tracker.close(task.id, url ? `Workflow opened ${url}` : 'Workflow completed')
              return null
            }
            if (openedMergeRequest() !== undefined)
              throw new Error('This run already opened a merge request')
            const pr = await deps.openIssueMergeRequest(task, call, lease, signal)
            mergeRequest = pr.url
            return { url: pr.url, number: pr.number }
          } catch (error) {
            if (error instanceof NodeProtocolError) throw error
            return { error: errMsg(error) }
          }
        }
      }
    },
    events: (bodies) => {
      for (const node of bodies) {
        // runSeq and stepSeq point at the node's private store seqs; the node runs one workflow and one step at a time, so remap to the latest relayed ones.
        const body: EventBody =
          node.type === 'workflow.step.started' || node.type === 'workflow.finished'
            ? { ...node, runSeq: runSeq ?? node.runSeq }
            : node.type === 'workflow.step.finished' || node.type === 'workflow.discussion.message'
              ? { ...node, stepSeq: stepSeq ?? node.stepSeq }
              : node
        const { seq } = store.append(task.id, body)
        if (body.type === 'workflow.started') runSeq = seq
        else if (body.type === 'workflow.step.started') stepSeq = seq
        nodeSeqs.add(seq)
        if (claimSeq === null && (body.type === 'task.claimed' || body.type === 'task.created'))
          claimSeq = seq
      }
    },
    parked: () => {
      // The answer can land between the question reaching the controller and the park.
      if (store.openQuestions(task.id).length === 0) nodes.answerParked(leaseId)
    },
    publish: async (request, signal) => {
      const { branch } = request
      const worktree = await materializeNodeDelta({
        repoRoot,
        config,
        exec,
        pin: lease,
        delta: { baseCommit: lease.base, patch: request.patch },
        taskId: task.id,
        branch,
        signal,
        assertLive: () => signal.throwIfAborted(),
      })
      return commitAndPublish(
        worktree,
        request.message,
        {
          cwd: worktree.path,
          branch,
          base: config.repo.baseBranch,
          remote: config.forge.remote,
          title: request.title,
          body: request.body,
          labels: request.labels,
        },
        forge ?? makePrDriver(config.forge.kind, config.forge.remote, worktree.exec),
        () => signal.throwIfAborted(),
      )
    },
    upload: async ({ name, offset, data, done }) => {
      const dir = snapshotDir
      const path = join(dir, name)
      const chunk = Buffer.from(data, 'base64')
      if (offset === 0) {
        mkdirSync(dir, { recursive: true })
        rmSync(path, { force: true })
        uploads.set(name, 0)
      }
      if (uploads.get(name) !== offset || offset + chunk.length > MAX_UPLOAD_BYTES)
        throw new NodeProtocolError(400, 'upload is out of order or over its size limit')
      appendFileSync(path, chunk)
      uploads.set(name, offset + chunk.length)
      if (!done) return { url: null }
      uploads.delete(name)
      if (name === SNAPSHOT_BUNDLE) {
        const next = snapshotFiles(snapshotDir).bundles + 1
        if (next > 9999) {
          rmSync(path, { force: true })
          throw new NodeProtocolError(400, 'snapshot bundle limit reached')
        }
        renameSync(path, join(snapshotDir, `${String(next).padStart(4, '0')}.bundle`))
      }
      return { url: null }
    },
    snapshot: (name) => {
      if (!nodeSnapshotFile.safeParse(name).success)
        throw new NodeProtocolError(400, 'invalid snapshot file name')
      const path = join(snapshotDir, name)
      if (!existsSync(path)) throw new NodeProtocolError(404, 'snapshot file not found')
      return readFileSync(path)
    },
    ended: (lost) => {
      clearInterval(watch)
      claim.stop()
      unsubscribe()
      const row = store.task(task.id)
      const cancelReason = nodes.readLease(leaseId)?.cancelReason ?? null
      // An expired lease with a snapshot requeues for any qualified node instead of parking
      // the task: the snapshot is only dropped when the run ends without requeueing.
      let requeued = false
      if (
        lost &&
        cancelReason === 'expired' &&
        row !== null &&
        !isTerminal(row.state) &&
        !row.state.startsWith('pr_') &&
        snapshotFiles(snapshotDir).bundles > 0
      ) {
        try {
          nodes.requeue(leaseId, payload.profiles ?? [], payload)
          requeued = true
        } catch (error) {
          console.warn(`requeue of ${task.id} after lease expiry failed: ${errMsg(error)}`)
        }
      }
      if (!requeued) rmSync(snapshotDir, { recursive: true, force: true })
      if (
        !requeued &&
        lost &&
        row !== null &&
        !isTerminal(row.state) &&
        !row.state.startsWith('pr_') &&
        canTransition(row.state, 'needs_human')
      ) {
        const reason = cancelReason ?? 'the run did not finish'
        const message = `Execution node ${lease.nodeId} lost its lease: ${reason}`
        store.append(task.id, { type: 'error', message, fatal: true })
        store.append(task.id, {
          type: 'task.state',
          from: row.state,
          to: 'needs_human',
          reason: message,
        })
      }
      const final = store.task(task.id)
      void (async () => {
        if (final?.state === 'cancelled') await deps.release(payload)
        if (final !== null) await deps.onTaskFinished?.({ task: final, state: final.state })
      })()
        .catch((error: unknown) => {
          console.warn(`completion of node run ${task.id} failed: ${errMsg(error)}`)
        })
        .finally(() => {
          deps.runs.delete(task.id)
          done.resolve()
        })
    },
  }
}
