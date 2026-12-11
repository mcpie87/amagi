import { diffBase } from './base-diff.ts'
import { lintCommitMessage } from './commit-lint.ts'
import type { Config } from './config.ts'
import { forgeToken, gitTokenConfig } from './drivers/forge-cred.ts'
import { assertSafePushDestination } from './drivers/push-safety.ts'
import type { Harness, Tracker } from './drivers/types.ts'
import { agentFailure } from './errors.ts'
import { exec as defaultExec, type Exec, execOk } from './exec.ts'
import { harnessStartOpts } from './factory.ts'
import { withPrWriteLock } from './pr-write-lock.ts'
import {
  agentCommitMessage,
  implementSystemPrompt,
  rewriteFinalMessagePrompt,
  withCommitFooter,
} from './prompt.ts'
import type { Store } from './store/store.ts'

export type RedoPrDeps = {
  store: Store
  tracker: Tracker
  harness: Harness
  config: Config
  repoRoot: string
  exec?: Exec
}

/** Task ids with a redo in flight, per repository store. */
const redoing = new WeakMap<Store, Set<string>>()

/** Whether a PR redo is rewriting this task's branch right now. */
export function prRedoInFlight(store: Store, taskId: string): boolean {
  return redoing.get(store)?.has(taskId) ?? false
}

/**
 * Rewrites an open PR's commit message over its unchanged code: a fresh agent
 * writes the final message again for the whole diff, the branch is squashed
 * into one commit with that message and force-pushed. Throws when the agent
 * writes no commit message or touches the worktree; the branch is left as it
 * was in both cases.
 */
export async function redoPr(deps: RedoPrDeps, taskId: string): Promise<void> {
  const busy = redoing.get(deps.store) ?? new Set<string>()
  redoing.set(deps.store, busy)
  if (busy.has(taskId)) throw new Error(`a redo of ${taskId} is already running`)
  busy.add(taskId)
  try {
    const task = deps.store.task(taskId)
    if (task === null) throw new Error(`unknown task ${taskId}`)
    const { worktree: cwd, branch, prNumber } = task
    if (cwd === null || branch === null || prNumber === null) {
      throw new Error(`task ${taskId} has no worktree, branch or pull request to redo`)
    }
    const { remote } = deps.config.forge
    await withPrWriteLock(deps.repoRoot, remote, branch, () => rewrite(deps, taskId, cwd, branch))
  } finally {
    busy.delete(taskId)
  }
}

async function rewrite(
  deps: RedoPrDeps,
  taskId: string,
  cwd: string,
  branch: string,
): Promise<void> {
  const { store, tracker, harness, config } = deps
  const run = deps.exec ?? defaultExec
  const { remote, kind } = config.forge
  const base = config.repo.baseBranch

  // Anything uncommitted would be swept into the squashed commit.
  if ((await execOk(run, ['git', 'status', '--porcelain'], { cwd })).trim() !== '') {
    throw new Error(`worktree ${cwd} has uncommitted changes`)
  }
  const issue = await tracker.get(taskId)
  if (issue === null) throw new Error(`unknown task ${taskId}`)
  const auth = await gitTokenConfig(run, cwd, remote, forgeToken(kind, deps.repoRoot), kind)
  // A stale base ref would put base commits the branch merged into the squash.
  await execOk(run, ['git', 'fetch', remote, base], { cwd, env: auth })
  const head = (await execOk(run, ['git', 'rev-parse', 'HEAD'], { cwd })).trim()

  const ctx = {
    task: issue,
    worktree: cwd,
    branch,
    baseBranch: base,
  }
  const implement = config.harness.implement
  const proc = harness.start({
    cwd,
    prompt: rewriteFinalMessagePrompt(
      ctx,
      "The pull request for this task is open, but its commit message does not follow this repository's conventions.",
    ),
    systemPrompt: implementSystemPrompt(ctx),
    ...harnessStartOpts(implement),
    env: { AMAGI_WORKTREE: cwd, AMAGI_REPO_ROOT: deps.repoRoot },
  })
  const seat = implement.seat ?? harness.kind
  store.append(taskId, {
    type: 'agent.started',
    role: 'implement',
    harness: harness.kind,
    seat,
    model: proc.model ?? null,
    effort: proc.effort ?? null,
    cwd,
    resumed: false,
  })
  for await (const event of proc.events()) {
    if (event.kind === 'context') continue
    store.append(taskId, {
      type: 'agent.stream',
      role: 'implement',
      event: event.kind === 'usage' ? { ...event, seat } : event,
    })
  }
  const outcome = await proc.done
  store.append(taskId, {
    type: 'agent.exited',
    role: 'implement',
    exitCode: outcome.exitCode,
    sessionId: outcome.sessionId,
  })
  if (!outcome.ok) throw new Error(`agent failed: ${agentFailure(outcome)}`)
  const summary = outcome.summary

  const after = (await execOk(run, ['git', 'rev-parse', 'HEAD'], { cwd })).trim()
  const dirty = (await execOk(run, ['git', 'status', '--porcelain'], { cwd })).trim()
  if (after !== head || dirty !== '') {
    throw new Error('the agent changed the worktree; the branch was not rewritten')
  }
  const authored = agentCommitMessage(summary)
  if (authored === null) throw new Error('the agent wrote no `### Commit message` section')
  const meta = {
    harness: harness.kind,
    model: proc.model ?? implement.model ?? null,
    effort: proc.effort ?? implement.effort ?? null,
  }
  const message = withCommitFooter(authored, meta)
  const lint = lintCommitMessage(message)
  if (lint.length > 0) throw new Error(`malformed commit message: ${lint.join('; ')}`)

  const ref = await diffBase(run, cwd, remote, base)
  const mergeBase = (await execOk(run, ['git', 'merge-base', 'HEAD', ref], { cwd })).trim()
  await execOk(run, ['git', 'reset', '-q', '--soft', mergeBase], { cwd })
  const commit = await run(['git', 'commit', '-q', '-F', '-'], { cwd, stdin: message })
  if (commit.exitCode !== 0) {
    await run(['git', 'reset', '-q', '--soft', head], { cwd })
    throw new Error(`git commit failed: ${(commit.stderr || commit.stdout).trim()}`)
  }
  const sha = (await execOk(run, ['git', 'rev-parse', 'HEAD'], { cwd })).trim()
  await assertSafePushDestination(run, cwd, remote, branch, auth)
  // Pinned to the head this redo started from, so a push that landed meanwhile is not lost.
  await execOk(
    run,
    [
      'git',
      'push',
      `--force-with-lease=refs/heads/${branch}:${head}`,
      remote,
      `HEAD:refs/heads/${branch}`,
    ],
    { cwd, env: auth },
  )
  store.append(taskId, { type: 'commit.created', sha, subject: authored.split('\n')[0] ?? '' })
}
