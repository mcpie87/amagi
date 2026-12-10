import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  attachmentStoreDir,
  materializeAttachments,
  snapshotDeclaredAttachments,
  worktreeAttachments,
} from './attachments.ts'
import { checkWorktreeTooling } from './check-tooling.ts'
import type { Config } from './config.ts'
import { forgeToken, gitTokenConfig } from './drivers/forge-cred.ts'
import type { AgentProcess, AgentStartOptions, Harness } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import type { AgentRole, CheckResult } from './events.ts'
import { type Exec, execOk } from './exec.ts'
import { headReflog } from './git-bypass.ts'
import { runStateDir } from './paths.ts'
import { diffBase } from './pr-body.ts'
import {
  expandWorkflowGraph,
  type TaskWorkflow,
  type WorkflowRoute,
  workflowRouteChoices,
  workflowRouteTarget,
} from './workflow.ts'
import {
  applyRepoIdentity,
  createWorktree,
  excludeFromGit,
  type SetupReport,
  type WorktreeSpec,
  worktreeDirName,
} from './worktree.ts'
import type { WorktreePool } from './worktree-pool.ts'

export const TASK_SCRATCH_DIR = '.amagi-tmp'
export const MAX_WORKSPACE_DELTA_BYTES = 16 * 1024 * 1024

export type WorkspaceAgentRequest = Pick<
  AgentStartOptions,
  'prompt' | 'systemPrompt' | 'model' | 'effort'
> & {
  role: AgentRole
  phase: string
  permissions: 'read-only' | 'workspace-write'
  outputSchema?: object
}

export type WorkspaceAttachment = {
  /** Relative to the attachment directory; null content denotes a directory. */
  path: string
  content: Uint8Array | null
}

export type WorkspaceDelta = {
  baseCommit: string
  /** A Git binary patch against baseCommit, including untracked files and deletions. */
  patch: string
}

export type WorkspaceReviewReplies = {
  /** A path as seen by the agent, never interpreted by the controller. */
  agentPath: string
  read(): Promise<string>
  remove(): Promise<void>
}

type WorkspaceInspection = {
  status(): Promise<string>
  snapshot(): Promise<string>
  reviewChanges(previousSnapshot?: string): Promise<{ diff: string; changedFiles: string[] }>
  reviewReplies(round: number, schema: object): Promise<WorkspaceReviewReplies>
  attachments(): string[] | Promise<string[]>
  check(signal: AbortSignal): Promise<CheckResult[]>
}

/** An attempt-scoped handle. Agent sessions are usable only on this handle and in their original role. */
export interface NodeTaskWorkspace extends WorkspaceInspection {
  readonly kind: 'node'
  readonly id: string
  attach(entries: AsyncIterable<WorkspaceAttachment>): Promise<void>
  terminal?(
    command: string,
    env: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<{ exitCode: number; output: string }>
  /** The returned process carries normalized events, completion and step cancellation. */
  run(request: WorkspaceAgentRequest, signal: AbortSignal): Promise<Omit<AgentProcess, 'pid'>>
  resume(
    sessionId: string,
    request: WorkspaceAgentRequest,
    signal: AbortSignal,
  ): Promise<Omit<AgentProcess, 'pid'>>
  exportDelta(maxBytes: number, signal: AbortSignal): Promise<WorkspaceDelta>
  /** Resolves after the executor acknowledges cleanup, not merely after a request to stop. */
  release(): Promise<void>
}

export interface TaskWorkspaceBackend {
  /** The backend must clean up any workspace it allocates before a failed prepare. */
  prepare(input: {
    repo: string
    taskId: string
    branch: string
    baseCommit: string
    /** The executor must match this command to its approved repo configuration. */
    setupCommand: string | null
    signal: AbortSignal
    onSetupStarted(command: string): void
    onSetupFinished(report: SetupReport): void
  }): Promise<NodeTaskWorkspace>
}

export type TaskWorkspace = LocalTaskWorkspace | NodeTaskWorkspace
export type PreparedLocalTaskWorkspace = {
  workspace: LocalTaskWorkspace
  branch: string
  resumed: boolean
}

export function nodeWorkflowRejection(
  workflow: TaskWorkflow | undefined,
  implement: Config['harness']['implement'],
  standalone = false,
): string | null {
  if (implement.permissions === 'bypass' || implement.extraArgs.length > 0)
    return 'Node execution does not support bypass permissions or extra harness arguments'
  if (standalone) {
    if (workflow === undefined || !workflow.graph.customOnly)
      return 'Connect Start to a standalone workflow step'
    const graph = expandWorkflowGraph(workflow.graph)
    const start = graph.routes.start
    if (!graph.customOnly || start === undefined)
      return 'Connect Start to a standalone workflow step'
    const visited = new Set<string>()
    const visit = (id: string): string | null => {
      if (visited.has(id)) return null
      visited.add(id)
      const step = graph.steps?.find((item) => item.id === id)
      if (step === undefined) return `Unknown workflow step ${id}`
      if (step.kind !== 'agent' && step.kind !== 'human' && step.kind !== 'terminal') {
        return `${step.title} needs an existing task or tracker issue`
      }
      if (step.sandboxImage !== undefined) {
        return `Workflow step ${step.title} requires a custom sandbox image, which is not supported on nodes`
      }
      if (step.profile !== undefined) {
        return `Workflow step ${step.title} selects a step profile, which is not supported on nodes`
      }
      return (
        (step.next === undefined ? null : visit(step.next)) ??
        (step.failed === undefined ? null : visit(step.failed))
      )
    }
    return visit(start)
  }
  if (workflow === undefined || workflow.graph.customOnly)
    return 'Node execution requires a tracker-backed coding workflow'
  if (workflow.inputs?.length) return 'Workflow inputs are not supported on nodes'
  const { graph } = workflow
  const firstStep = graph.steps?.[0]
  if (firstStep !== undefined)
    return `Workflow step ${firstStep.title} (${firstStep.kind}${firstStep.discussion ? ' discussion' : ''}) is not supported on nodes`
  if (workflowRouteTarget(graph, 'clean') === 'demo')
    return 'Demo recording is not supported on nodes; connect clean review directly to Pull request or a park step'
  for (const route of Object.keys(graph.routes) as WorkflowRoute[]) {
    const target = workflowRouteTarget(graph, route)
    if (!workflowRouteChoices(graph, route).includes(target))
      return `Workflow route ${route} to ${target} is not supported on nodes`
  }
  return null
}

/** Only send copies from Amagi's attachment store, never a controller path or a symlink target. */
export async function* nodeWorkspaceAttachments(
  repoRoot: string,
  taskId: string,
): AsyncIterable<WorkspaceAttachment> {
  const root = attachmentStoreDir(repoRoot, taskId)
  if (!existsSync(root)) return
  let bytes = 0
  let entries = 0
  function* walk(directory: string, parent: string): Generator<WorkspaceAttachment> {
    for (const name of readdirSync(directory)) {
      if (++entries > 1024) throw new Error('Node attachments exceed 1024 entries')
      const source = join(directory, name)
      const path = parent === '' ? name : `${parent}/${name}`
      const stat = lstatSync(source)
      if (stat.isDirectory()) {
        yield { path, content: null }
        yield* walk(source, path)
      } else if (stat.isFile()) {
        if (bytes + stat.size > MAX_WORKSPACE_DELTA_BYTES)
          throw new Error('Node attachments exceed 16 MiB')
        const content = readFileSync(source)
        bytes += content.byteLength
        if (bytes > MAX_WORKSPACE_DELTA_BYTES) throw new Error('Node attachments exceed 16 MiB')
        yield { path, content }
      } else {
        throw new Error(`Node attachment ${path} is not a regular file or directory`)
      }
    }
  }
  yield* walk(root, '')
}

type LocalWorkspaceOptions = { exec: Exec; repoRoot: string; config: Config }
type LocalAgentOptions = Omit<AgentStartOptions, 'cwd' | 'env' | 'outputSchema'> & {
  outputSchema?: object
}

export class LocalTaskWorkspace implements WorkspaceInspection {
  readonly kind = 'local'

  constructor(
    readonly cwd: string,
    private readonly opts: LocalWorkspaceOptions,
  ) {}

  attach(taskId: string, declared: readonly string[]): Promise<string[]> {
    const { exec, repoRoot } = this.opts
    snapshotDeclaredAttachments(repoRoot, taskId, declared)
    return materializeAttachments(exec, this.cwd, repoRoot, taskId)
  }

  attachments(): string[] {
    return worktreeAttachments(this.cwd)
  }

  startAgent(
    harness: Harness,
    sessionId: string | null,
    options: LocalAgentOptions,
    taskId: string,
    token: string,
  ): AgentProcess {
    const state = runStateDir(taskId)
    mkdirSync(state, { recursive: true })
    const { outputSchema, ...request } = options
    const schema =
      outputSchema === undefined
        ? undefined
        : join(state, `review-${crypto.randomUUID()}.schema.json`)
    if (schema !== undefined) writeFileSync(schema, JSON.stringify(outputSchema, null, 2))
    const cleanup = () => {
      if (schema !== undefined) rmSync(schema, { force: true })
    }
    const spawn: AgentStartOptions = {
      ...request,
      cwd: this.cwd,
      env: {
        AMAGI_TASK_TOKEN: token,
        AMAGI_WORKTREE: this.cwd,
        AMAGI_REPO_ROOT: this.opts.repoRoot,
        AMAGI_RUN_STATE: state,
      },
      ...(schema === undefined ? {} : { outputSchema: schema }),
    }
    try {
      const process = sessionId === null ? harness.start(spawn) : harness.resume(sessionId, spawn)
      if (schema !== undefined) void process.done.then(cleanup, cleanup).catch(() => undefined)
      return process
    } catch (error) {
      cleanup()
      throw error
    }
  }

  status(strict = true): Promise<string> {
    const cmd = ['git', 'status', '--porcelain']
    return strict
      ? execOk(this.opts.exec, cmd, { cwd: this.cwd })
      : this.opts.exec(cmd, { cwd: this.cwd }).then(({ stdout }) => stdout)
  }

  async ahead(): Promise<number> {
    const base = await this.baseRef()
    return Number(
      (
        await execOk(this.opts.exec, ['git', 'rev-list', '--count', `${base}..HEAD`], {
          cwd: this.cwd,
        })
      ).trim(),
    )
  }

  async check(_signal?: AbortSignal): Promise<CheckResult[]> {
    try {
      return await checkWorktreeTooling(this.opts.exec, this.cwd, await this.baseRef())
    } catch (error) {
      return [{ command: 'amagi check-tooling guard', exitCode: 1, output: errMsg(error) }]
    }
  }

  async snapshot(): Promise<string> {
    const index = join(tmpdir(), `amagi-review-index-${crypto.randomUUID()}`)
    const options = { cwd: this.cwd, env: { GIT_INDEX_FILE: index } }
    const { exec } = this.opts
    try {
      await execOk(exec, ['git', 'read-tree', 'HEAD'], options)
      await execOk(exec, ['git', 'add', '--all'], options)
      return (await execOk(exec, ['git', 'write-tree'], options)).trim()
    } finally {
      rmSync(index, { force: true })
    }
  }

  async fingerprint(): Promise<string[]> {
    return [
      await execOk(this.opts.exec, ['git', 'status', '--porcelain=v2', '--branch', '-z'], {
        cwd: this.cwd,
      }),
      await this.snapshot(),
    ]
  }

  reflog(): Promise<string[] | null> {
    return headReflog(this.cwd, this.opts.exec)
  }

  async reviewChanges(
    previousSnapshot?: string,
  ): Promise<{ diff: string; changedFiles: string[] }> {
    const { exec } = this.opts
    const options = { cwd: this.cwd }
    const tree = await this.snapshot()
    const from =
      previousSnapshot ??
      (await execOk(exec, ['git', 'merge-base', await this.baseRef(), 'HEAD'], options)).trim()
    const diff = await execOk(exec, ['git', 'diff', '--binary', from, tree], options)
    const changedFiles = (await execOk(exec, ['git', 'diff', '--name-only', from, tree], options))
      .split('\n')
      .filter(Boolean)
    return { diff, changedFiles }
  }

  async reviewReplies(round: number, schema: object): Promise<WorkspaceReviewReplies> {
    const scratch = join(this.cwd, TASK_SCRATCH_DIR)
    await excludeFromGit(this.opts.exec, this.cwd, TASK_SCRATCH_DIR)
    mkdirSync(scratch, { recursive: true })
    const agentPath = join(scratch, `review-replies-${round}-${Date.now()}.json`)
    writeFileSync(`${agentPath}.schema.json`, JSON.stringify(schema, null, 2))
    return {
      agentPath,
      read: async () => readFileSync(agentPath, 'utf8'),
      remove: async () => rmSync(scratch, { recursive: true, force: true }),
    }
  }

  removeScratch(): void {
    rmSync(join(this.cwd, TASK_SCRATCH_DIR), { recursive: true, force: true })
  }

  private baseRef(): Promise<string> {
    const { exec, config } = this.opts
    return diffBase(exec, this.cwd, config.forge.remote, config.repo.baseBranch)
  }
}

export async function prepareLocalTaskWorkspace(
  opts: LocalWorkspaceOptions & {
    repoName: string
    taskId: string
    title: string
    standalone: boolean
    recorded: WorktreeSpec | null
    pool?: WorktreePool | undefined
    onSetupStarted(command: string): void
    onSetupFinished(report: SetupReport): void
    record(worktree: WorktreeSpec): void
  },
): Promise<PreparedLocalTaskWorkspace> {
  const { exec, repoRoot, config, pool, taskId, title, recorded } = opts
  const resumed = recorded !== null && existsSync(recorded.path)
  let worktree: WorktreeSpec
  let pooled = false
  if (resumed) {
    worktree = recorded
    const reservation = pool?.reservation(taskId, title)
    if (reservation?.path === recorded.path && reservation.branch === recorded.branch)
      pool?.recorded(recorded.branch)
  } else {
    // Fetch only with a token so Git never prompts during an unattended run.
    const token = opts.standalone
      ? {}
      : await gitTokenConfig(
          exec,
          repoRoot,
          config.forge.remote,
          forgeToken(config.forge.kind, repoRoot),
          config.forge.kind,
        )
    const authenticated = Object.keys(token).length > 0
    if (authenticated) {
      await execOk(exec, ['git', 'fetch', config.forge.remote, config.repo.baseBranch], {
        cwd: repoRoot,
        env: token,
      })
    }
    const base = authenticated
      ? `${config.forge.remote}/${config.repo.baseBranch}`
      : config.repo.baseBranch
    const existing = join(config.repo.worktreeRoot, worktreeDirName(opts.repoName, taskId, title))
    const prepared =
      recorded !== null || existsSync(existing)
        ? null
        : await pool?.take(
            taskId,
            title,
            base,
            config.repo.setupCmd,
            opts.onSetupStarted,
            opts.onSetupFinished,
          )
    pooled = prepared != null
    worktree =
      prepared ??
      (await createWorktree({
        repoRoot,
        repoName: opts.repoName,
        taskId,
        title,
        baseBranch: base,
        worktreeRoot: config.repo.worktreeRoot,
        setupCmd: config.repo.setupCmd,
        persona: config.repo.persona,
        exec,
        onSetupStarted: opts.onSetupStarted,
        onSetupFinished: opts.onSetupFinished,
      }))
  }
  await applyRepoIdentity(exec, worktree.path, repoRoot, config.repo.persona)
  opts.record(worktree)
  if (pooled) pool?.recorded(worktree.branch)
  return {
    workspace: new LocalTaskWorkspace(worktree.path, opts),
    branch: worktree.branch,
    resumed,
  }
}
