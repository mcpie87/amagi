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
import { attachmentStoreDir, worktreeAttachments } from './attachments.ts'
import { diffBase } from './base-diff.ts'
import { checkWorktreeTooling } from './check-tooling.ts'
import type { Config } from './config.ts'
import type { AgentProcess, AgentStartOptions } from './drivers/types.ts'
import { errMsg } from './errors.ts'
import type { AgentRole, CheckResult } from './events.ts'
import { type Exec, execOk } from './exec.ts'
import { expandWorkflowGraph, type TaskWorkflow } from './workflow.ts'
import { excludeFromGit, type SetupReport } from './worktree.ts'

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
  /** Worker the agent runs on; a node falls back to its lease's Worker. */
  profile?: string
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
    image?: string,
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
      return (
        (step.next === undefined ? null : visit(step.next)) ??
        (step.failed === undefined ? null : visit(step.failed))
      )
    }
    return visit(start)
  }
  if (workflow === undefined || workflow.graph.customOnly)
    return 'Node execution requires a tracker-backed coding workflow'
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

export class LocalTaskWorkspace implements WorkspaceInspection {
  readonly kind = 'local'

  constructor(
    readonly cwd: string,
    private readonly opts: LocalWorkspaceOptions,
  ) {}

  attachments(): string[] {
    return worktreeAttachments(this.cwd)
  }

  status(strict = true): Promise<string> {
    const cmd = ['git', 'status', '--porcelain']
    return strict
      ? execOk(this.opts.exec, cmd, { cwd: this.cwd })
      : this.opts.exec(cmd, { cwd: this.cwd }).then(({ stdout }) => stdout)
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
