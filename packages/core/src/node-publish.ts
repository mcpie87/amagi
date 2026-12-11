import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { ATTACHMENTS_DIR } from './attachments.ts'
import { checkWorktreeTooling } from './check-tooling.ts'
import type { Config } from './config.ts'
import type { CreatePrOptions, PrDriver, PullRequest } from './drivers/pr.ts'
import { exec as defaultExec, type Exec, execOk } from './exec.ts'
import type { NodeLease } from './node-registry.ts'
import {
  MAX_WORKSPACE_DELTA_BYTES,
  TASK_SCRATCH_DIR,
  type WorkspaceDelta,
} from './task-workspace.ts'
import { applyRepoIdentity, type WorktreeSpec } from './worktree.ts'

const protectedNames = [
  '.git',
  '.gitattributes',
  '.gitmodules',
  '.amagi',
  ATTACHMENTS_DIR,
  TASK_SCRATCH_DIR,
]
const fileModes = ['000000', '100644', '100755']
const maxExpandedBytes = 512 * 1024 * 1024

function assertPatchPath(path: string): void {
  if (
    /[\\:\p{Cc}\uFFFD]/u.test(path) ||
    path.split('/').some((name) => {
      const folded = name.toLowerCase().replace(/[. ]+$/, '')
      return folded === '' || protectedNames.includes(folded) || /^git~[0-9]+$/i.test(folded)
    })
  )
    throw new Error('Node delta touches an unsafe or protected path')
}

type ImportOptions = {
  repoRoot: string
  config: Config
  exec?: Exec | undefined
  pin: NodeLease
  delta: WorkspaceDelta
  taskId: string
  branch: string
  /** The caller validated `branch` outside the task's `amagi/<id>-` namespace. */
  anyBranch?: boolean
  signal: AbortSignal
  assertLive: () => void
}

export async function materializeNodeDelta({
  repoRoot,
  config,
  exec = defaultExec,
  pin,
  delta,
  taskId,
  branch,
  anyBranch = false,
  signal,
  assertLive,
}: ImportOptions): Promise<WorktreeSpec & { release(): Promise<void>; exec: Exec }> {
  const { base } = pin
  if (
    taskId !== pin.taskId ||
    delta.baseCommit !== base ||
    (!anyBranch && !branch.startsWith(`amagi/${taskId}-`))
  ) {
    throw new Error('Node delta does not match the pinned publication attempt')
  }
  if (
    delta.patch.length === 0 ||
    Buffer.byteLength(delta.patch) > MAX_WORKSPACE_DELTA_BYTES ||
    delta.patch.includes('\0')
  ) {
    throw new Error('Node delta is empty or outside the publication size limit')
  }
  let expanded = 0
  for (const match of delta.patch.matchAll(/^(?:literal|delta) (\d+)$/gm)) {
    expanded += Number(match[1])
    if (expanded > maxExpandedBytes)
      throw new Error('Node binary patch expands beyond the publication limit')
  }
  signal.throwIfAborted()
  assertLive()
  const settings = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.attributesFile=/dev/null',
  ]
  const safe: Exec = (argv, options) => {
    if (argv[0] !== 'git') throw new Error('Publication can only run Git on the controller')
    return exec(['git', ...settings, ...argv.slice(1)], options)
  }
  const checked = async (args: string[], cwd = repoRoot, stdin?: string) => {
    signal.throwIfAborted()
    assertLive()
    return execOk(safe, ['git', ...args], {
      cwd,
      signal,
      ...(stdin === undefined ? {} : { stdin }),
    })
  }
  const baseCommit = (await checked(['rev-parse', '--verify', `${base}^{commit}`])).trim()
  if (baseCommit !== base) throw new Error('The controller no longer has the pinned base')
  await checked(['check-ref-format', `refs/heads/${branch}`])
  const paths = await checked(['apply', '--numstat', '-z', '-'], repoRoot, delta.patch)
  if (paths === '') throw new Error('Node delta does not change any paths')
  for (const entry of paths.slice(0, -1).split('\0')) {
    const match = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/.exec(entry)
    if (match?.[1] === undefined) throw new Error('Invalid paths in node delta')
    assertPatchPath(match[1])
  }
  mkdirSync(config.repo.worktreeRoot, { recursive: true })
  const path = mkdtempSync(join(config.repo.worktreeRoot, 'node-publish-'))
  let added = false
  let ownsBranch = false
  async function release(): Promise<void> {
    const removed = await safe(['git', 'worktree', 'remove', '--force', path], { cwd: repoRoot })
    if (removed.exitCode !== 0) {
      if (added) throw new Error('Cannot remove the controller publication worktree')
      rmdirSync(path)
    }
    // Keep an authored branch: an ambiguous forge response can be reconciled after cleanup.
    if (ownsBranch) {
      await safe(['git', 'update-ref', '-d', `refs/heads/${branch}`, base], { cwd: repoRoot })
    }
  }
  try {
    await checked(['worktree', 'add', '--detach', '--no-checkout', path, base])
    added = true
    assertLive()
    await applyRepoIdentity(safe, path, repoRoot, config.repo.persona)
    const filters = await safe(
      [
        'git',
        'config',
        '--name-only',
        '--get-regexp',
        '^filter\\..*\\.(clean|smudge|process|required)$',
      ],
      { cwd: path, signal },
    )
    if (filters.exitCode !== 0 && filters.exitCode !== 1)
      throw new Error('Cannot inspect publication Git filters')
    const names = new Set(
      filters.stdout
        .split('\n')
        .filter(Boolean)
        .map((key) => key.slice(0, key.lastIndexOf('.'))),
    )
    for (const name of names) {
      settings.push(
        '-c',
        `${name}.clean=`,
        '-c',
        `${name}.smudge=`,
        '-c',
        `${name}.process=`,
        '-c',
        `${name}.required=false`,
      )
    }
    await checked(['read-tree', base], path)
    await checked(['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], path, delta.patch)
    const raw = await checked(
      ['diff', '--cached', '--raw', '--no-ext-diff', '--no-renames', '-z', base],
      path,
    )
    if (!raw) throw new Error('Node delta produces an empty tree change')
    const entries = raw.slice(0, -1).split('\0')
    for (let i = 0; i < entries.length; i += 2) {
      const modes = /^:(\d{6}) (\d{6}) /.exec(entries[i] ?? '')
      const file = entries[i + 1]
      if (
        !modes ||
        !file ||
        !fileModes.includes(modes[1] ?? '') ||
        !fileModes.includes(modes[2] ?? '')
      ) {
        throw new Error('Node delta changes a symlink or an unsupported file mode')
      }
      assertPatchPath(file)
    }
    await checked(['checkout-index', '--all'], path)
    const tooling = await checkWorktreeTooling(safe, path, base, true, (cwd, file) => {
      const source = join(cwd, file)
      const stat = lstatSync(source, { throwIfNoEntry: false })
      if (stat === undefined) return undefined
      if (!stat.isFile() || stat.size > 1024 * 1024)
        throw new Error('Invalid check tooling manifest')
      return readFileSync(source, 'utf8')
    })
    if (tooling.length > 0) throw new Error('Node delta changes protected check tooling')
    const existing = await safe(
      ['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
      { cwd: repoRoot, signal },
    )
    let create = '-c'
    if (anyBranch && existing.exitCode === 0) {
      // Resetting the caller's branch loses nothing only when its tip is already on a remote.
      const pushed = await checked([
        'for-each-ref',
        '--count=1',
        `--contains=${existing.stdout.trim()}`,
        'refs/remotes',
      ])
      if (pushed === '') throw new Error(`${branch} exists on the controller with unpushed commits`)
      create = '-C'
    }
    await checked(['switch', create, branch], path)
    ownsBranch = true
    signal.throwIfAborted()
    assertLive()
    const publishExec: Exec = (args, opts) => {
      signal.throwIfAborted()
      assertLive()
      return safe(args, { ...opts, signal })
    }
    return { path, branch, exec: publishExec, release }
  } catch (error) {
    try {
      await release()
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Node publication failed and its worktree could not be removed',
      )
    }
    throw error
  }
}

export async function publishNodePullRequest({
  forge,
  opts,
  exec,
  assertLive,
}: {
  forge: PrDriver
  opts: CreatePrOptions
  exec: Exec
  assertLive: () => void
}): Promise<PullRequest> {
  assertLive()
  const head = (
    await execOk(exec, ['git', 'rev-parse', '--verify', `refs/heads/${opts.branch}^{commit}`], {
      cwd: opts.cwd,
    })
  ).trim()
  async function lookup(): Promise<PullRequest | null> {
    if (forge.findPublishedPr) return forge.findPublishedPr(opts.cwd, opts.branch, opts.base, head)
    const existing = (await forge.listOpenPrs(opts.cwd)).find(
      (pr) =>
        pr.headRefName === opts.branch &&
        pr.baseRefName === opts.base &&
        pr.headRefOid === head &&
        pr.labels.includes('amagi'),
    )
    return existing ? { number: existing.number, url: existing.url } : null
  }
  const existing = await lookup()
  assertLive()
  if (existing) return existing
  try {
    const created = await forge.createPr({
      ...opts,
      fastForwardOnly: true,
      beforeWrite: assertLive,
      gitExec: exec,
    })
    assertLive()
    if (created.number > 0 && created.url !== '') return created
    throw new Error('Forge did not confirm the pull request')
  } catch (error) {
    assertLive()
    const reconciled = await lookup().catch(() => null)
    assertLive()
    if (reconciled) return reconciled
    throw error
  }
}
