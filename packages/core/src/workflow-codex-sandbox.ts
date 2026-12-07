import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { CodexHarness } from './drivers/harness/codex.ts'
import { type Exec, execOk } from './exec.ts'
import type { WorkflowCustomStep, WorkflowGraph } from './workflow.ts'
import {
  prepareWorktreeCommand,
  removeWorktreeCommand,
  startNetworkSandboxCommand,
  stopSandboxCommand,
} from './workflow-sandbox-atoms.ts'

export function managedCodexWorkflow(graph: WorkflowGraph, standalone: boolean, harness: string) {
  const steps = graph.steps
  if (
    !steps?.some(
      ({ kind, command }) => kind === 'terminal' && command === startNetworkSandboxCommand,
    ) ||
    !steps.some(({ kind }) => kind === 'agent')
  ) {
    return false
  }

  const terminal = (step: WorkflowCustomStep | undefined, command: string) =>
    step?.kind === 'terminal' && step.command === command && step.sandboxImage === undefined
  const find = (id: string | undefined) => steps.find((step) => step.id === id)
  const prepare = find(graph.routes.start)
  const start = find(prepare?.next)
  const agent = find(start?.next)
  const stop = find(agent?.next)
  const remove = find(stop?.next)
  if (
    !standalone ||
    !graph.customOnly ||
    graph.createWorktree ||
    harness !== 'codex' ||
    steps.length !== 5 ||
    !terminal(prepare, prepareWorktreeCommand) ||
    prepare?.failed !== undefined ||
    !terminal(start, startNetworkSandboxCommand) ||
    (start?.failed !== undefined && start.failed !== remove?.id) ||
    agent?.kind !== 'agent' ||
    agent.discussion !== undefined ||
    (agent.failed !== undefined && agent.failed !== stop?.id) ||
    !terminal(stop, stopSandboxCommand) ||
    (stop?.failed !== undefined && stop.failed !== remove?.id) ||
    !terminal(remove, removeWorktreeCommand) ||
    remove?.next !== undefined ||
    remove?.failed !== undefined
  ) {
    throw new Error(
      'Network-enabled Codex requires a standalone Prepare worktree → Start network-enabled Podman container → one-shot Codex Agent → Stop Podman container → Remove worktree workflow with no automatic worktree',
    )
  }
  return true
}

const podman = ['podman', '--remote=false']
const label = 'io.amagi.workflow.lease'
const commandTimeout = { timeoutMs: 60_000 }

export class WorkflowCodexSandbox {
  private readonly repo: string
  private readonly name: string
  private readonly nonce = crypto.randomUUID()
  private readonly image: string
  private readonly ref: string
  private readonly requestedPath: string
  private creationAttempted = false
  private containerId: string | undefined
  private worktree: { path: string; dev: number; ino: number; recorded: boolean } | undefined

  constructor(
    private readonly exec: Exec,
    repo: string,
    private readonly worktreeRoot: string,
    inputs: Record<string, string>,
    private readonly log: (text: string) => void,
    private readonly recordWorktree: (path: string, created: boolean) => void,
  ) {
    this.repo = realpathSync(repo)
    const { REPO_PATH, WORKTREE_PATH, WORKTREE_REF, SANDBOX_NAME, SANDBOX_IMAGE } = inputs
    if (!REPO_PATH || !isAbsolute(REPO_PATH) || realpathSync(REPO_PATH) !== this.repo) {
      throw new Error('REPO_PATH must be the selected repository')
    }
    if (!WORKTREE_PATH || !isAbsolute(WORKTREE_PATH)) {
      throw new Error(
        'WORKTREE_PATH must be a new absolute path under the configured worktree root',
      )
    }
    if (!WORKTREE_REF?.trim() || WORKTREE_REF.includes('\0')) {
      throw new Error('WORKTREE_REF must name a local commit')
    }
    if (!SANDBOX_NAME || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(SANDBOX_NAME)) {
      throw new Error(
        'SANDBOX_NAME must be a Podman name using at most 63 letters, digits, dots, underscores or hyphens',
      )
    }
    if (!SANDBOX_IMAGE || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(SANDBOX_IMAGE)) {
      throw new Error('SANDBOX_IMAGE must name a local Codex image')
    }
    this.name = `amagi-atom-${SANDBOX_NAME}-${this.nonce}`
    this.image = SANDBOX_IMAGE
    this.ref = WORKTREE_REF
    this.requestedPath = WORKTREE_PATH
  }

  private git(...args: string[]) {
    return execOk(
      this.exec,
      [
        'git',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-C',
        this.repo,
        ...args,
      ],
      commandTimeout,
    )
  }

  private async registeredWorktree(path: string) {
    const list = await this.git('worktree', 'list', '--porcelain', '-z')
    return list.split('\0').includes(`worktree ${path}`)
  }

  async prepare() {
    mkdirSync(this.worktreeRoot, { recursive: true })
    const root = realpathSync(this.worktreeRoot)
    const path = join(realpathSync(dirname(this.requestedPath)), basename(this.requestedPath))
    const child = relative(root, path)
    if (
      !child ||
      child === '..' ||
      child.startsWith(`..${sep}`) ||
      isAbsolute(child) ||
      path.includes('\0') ||
      path.includes('\n') ||
      path.includes(':')
    ) {
      throw new Error('WORKTREE_PATH must be a new path under the configured worktree root')
    }
    if (await this.registeredWorktree(path)) {
      throw new Error('WORKTREE_PATH already belongs to a Git worktree')
    }
    const commit = (
      await this.git('rev-parse', '--verify', '--end-of-options', `${this.ref}^{commit}`)
    ).trim()
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new Error('WORKTREE_REF must resolve to a local commit')
    }
    mkdirSync(path, { mode: 0o700 })
    const { dev, ino } = lstatSync(path)
    this.worktree = { path, dev, ino, recorded: false }
    await this.git('worktree', 'add', '--detach', '--', path, commit)
    this.worktree.recorded = true
    this.recordWorktree(path, true)
    this.log(`Prepared detached worktree ${path} at ${commit}\n`)
  }

  async start() {
    const path = this.cwd()
    const rootless = await execOk(
      this.exec,
      [...podman, 'info', '--format', '{{.Host.Security.Rootless}}'],
      commandTimeout,
    )
    if (rootless.trim() !== 'true') {
      throw new Error('Network-enabled Codex requires local rootless Podman')
    }
    this.creationAttempted = true
    const result = await this.exec(
      [
        ...podman,
        '--default-mounts-file=/dev/null',
        'run',
        '--detach',
        '--rm',
        '--network=private',
        '--pull=never',
        '--http-proxy=false',
        '--env-host=false',
        '--image-volume=ignore',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=256',
        '--user=0:0',
        '--unsetenv=CODEX_API_KEY',
        '--unsetenv=OPENAI_API_KEY',
        '--secret=amagi-codex-auth,type=mount,target=/tmp/amagi-codex/auth.json,mode=0400',
        '--name',
        this.name,
        '--label',
        `${label}=${this.nonce}`,
        '--volume',
        `${path}:/workspace:ro`,
        '--entrypoint=sleep',
        '--',
        this.image,
        'infinity',
      ],
      commandTimeout,
    )
    if (result.exitCode !== 0) {
      throw new Error(
        `Could not start Podman container (exit ${result.exitCode}); ensure SANDBOX_IMAGE is local and the amagi-codex-auth secret exists`,
      )
    }
    const id = result.stdout.trim()
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Podman did not return a container ID')
    this.containerId = id
    this.log(`Started Podman container ${this.name} (${id})\n`)
  }

  cwd() {
    if (this.worktree === undefined) throw new Error('No workflow-owned worktree')
    const { path, dev, ino } = this.worktree
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (
      !stat?.isDirectory() ||
      stat.dev !== dev ||
      stat.ino !== ino ||
      realpathSync(path) !== path
    ) {
      throw new Error(`Workflow worktree path was replaced: ${path}`)
    }
    return path
  }

  harness() {
    if (this.containerId === undefined) throw new Error('No workflow-owned Podman container')
    return new CodexHarness({ container: this.containerId })
  }

  async stop() {
    if (!this.creationAttempted) return
    await execOk(
      this.exec,
      [
        ...podman,
        'rm',
        '--force',
        '--time=0',
        '--ignore',
        ...(this.containerId === undefined
          ? [`--filter=label=${label}=${this.nonce}`]
          : ['--', this.containerId]),
      ],
      commandTimeout,
    )
    this.containerId = undefined
    this.creationAttempted = false
    this.log(`Stopped and removed Podman container ${this.name}\n`)
  }

  async remove() {
    await this.stop()
    if (this.worktree === undefined) return
    const { path, recorded } = this.worktree
    const registered = await this.registeredWorktree(path)
    const onDisk = lstatSync(path, { throwIfNoEntry: false }) !== undefined
    if (onDisk) this.cwd()
    if (registered) await this.git('worktree', 'remove', '--force', '--', path)
    else if (onDisk) rmSync(path, { recursive: true })
    this.worktree = undefined
    if (recorded) this.recordWorktree(path, false)
    this.log(`Removed workflow worktree ${path}\n`)
  }
}
