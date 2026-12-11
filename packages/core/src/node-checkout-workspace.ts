import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { ATTACHMENTS_DIR } from './attachments.ts'
import { checkWorktreeTooling } from './check-tooling.ts'
import {
  copyTree,
  fetchRef,
  type Git,
  gitAt,
  initGit,
  mirrorMetadata,
  oid,
  ok,
  readWorkspaceFile,
  reserved,
  seedFromMirror,
  splitPaths,
  WIP_REF,
} from './node-checkout.ts'
import { MAX_WORKSPACE_DELTA_BYTES, TASK_SCRATCH_DIR } from './task-workspace.ts'

export class NodeCheckout {
  readonly cwd: string
  private readonly gitDir: string
  private readonly snapshots = new Set<string>()
  /** Last `refs/amagi/wip` commit the controller holds, the next snapshot bundle's boundary. */
  private wipSent: string | null = null

  constructor(
    readonly directory: string,
    readonly base: string,
  ) {
    this.cwd = `${directory}/workspace`
    this.gitDir = `${directory}/git`
  }

  private async checkoutPinned(git: Git, ref: string): Promise<void> {
    const top = splitPaths(await ok(git, ['ls-tree', '--name-only', '-z', this.base]))
    if (top.some((name) => reserved(name, '')))
      throw new Error('pinned checkout contains a reserved workspace path')
    await ok(git, ['symbolic-ref', 'HEAD', ref])
    await ok(git, ['update-ref', 'HEAD', this.base])
    await ok(git, ['config', 'core.bare', 'false'])
    await ok(git, ['read-tree', '--reset', '-u', this.base], { cwd: this.cwd, workTree: this.cwd })
    mkdirSync(`${this.cwd}/.git`, { mode: 0o700 })
    mkdirSync(`${this.gitDir}/info`, { mode: 0o700, recursive: true })
    writeFileSync(`${this.gitDir}/info/exclude`, `/${ATTACHMENTS_DIR}\n/${TASK_SCRATCH_DIR}\n`)
  }

  private async initGitDir(
    branch: string,
    signal: AbortSignal,
  ): Promise<{ git: Git; ref: string }> {
    if (!oid.test(this.base)) throw new Error('invalid pinned Git base')
    mkdirSync(this.gitDir, { mode: 0o700 })
    mkdirSync(this.cwd, { mode: 0o700 })
    const git = gitAt(this.gitDir, signal)
    await initGit(git, this.base)
    const ref = `refs/heads/${branch}`
    await ok(git, ['check-ref-format', ref])
    return { git, ref }
  }

  private async assertBaseCommit(git: Git, message: string): Promise<void> {
    const type = await git(['cat-file', '-t', this.base])
    if (type.exitCode !== 0 || type.stdout.trim() !== 'commit') throw new Error(message)
  }

  private async fetchPinned(git: Git, source: string): Promise<void> {
    await fetchRef(git, source, 'refs/heads/pinned')
  }

  async prepare(mirror: string, branch: string, signal: AbortSignal): Promise<void> {
    const seed = `${this.directory}/source`
    mkdirSync(seed, { mode: 0o700 })
    const { git, ref } = await this.initGitDir(branch, signal)
    try {
      const source = await seedFromMirror(seed, mirrorMetadata(mirror), this.base, signal)
      await this.assertBaseCommit(
        source,
        'pinned Git base is not a commit available in the configured mirror',
      )
      await ok(source, ['update-ref', 'refs/heads/pinned', this.base])
      await this.fetchPinned(git, seed)
    } finally {
      rmSync(seed, { recursive: true, force: true })
    }
    await this.checkoutPinned(git, ref)
  }

  async prepareFromBundle(bundle: Uint8Array, branch: string, signal: AbortSignal): Promise<void> {
    const bundlePath = `${this.directory}/source.bundle`
    const { git, ref } = await this.initGitDir(branch, signal)
    writeFileSync(bundlePath, bundle, { mode: 0o600 })
    try {
      await this.fetchPinned(git, bundlePath)
      await this.assertBaseCommit(
        git,
        'pinned Git base is not a commit available in the controller bundle',
      )
    } finally {
      rmSync(bundlePath, { force: true })
    }
    await this.checkoutPinned(git, ref)
  }

  private async withSnapshot<T>(
    signal: AbortSignal,
    use: (tree: string, git: Git, staging: string) => Promise<T>,
  ): Promise<T> {
    const staging = mkdtempSync(`${this.directory}/snapshot-`)
    const index = `${staging}.index`
    const rawGit = gitAt(this.gitDir, signal)
    const git: Git = (args, opts) =>
      rawGit(args, { cwd: staging, workTree: staging, index, ...opts })
    try {
      await ok(git, ['read-tree', 'HEAD'])
      const listed = splitPaths(await ok(git, ['ls-files', '--stage', '-z']))
      const tracked = new Map(
        listed.map((entry) => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6)]),
      )
      await copyTree(this.cwd, staging, git, tracked, signal)
      await ok(git, ['add', '--all'])
      return await use((await ok(git, ['write-tree'])).trim(), git, staging)
    } finally {
      rmSync(staging, { recursive: true, force: true })
      rmSync(index, { force: true })
    }
  }

  snapshot(signal: AbortSignal): Promise<string> {
    return this.withSnapshot(signal, async (tree) => {
      this.snapshots.add(tree)
      return tree
    })
  }

  status(signal: AbortSignal): Promise<string> {
    return this.withSnapshot(signal, (tree, git) =>
      ok(git, ['diff', '--name-status', '--no-renames', 'HEAD', tree]),
    )
  }

  async mergeBase(signal: AbortSignal): Promise<string> {
    return (await ok(gitAt(this.gitDir, signal), ['merge-base', this.base, 'HEAD'])).trim()
  }

  private async patch(git: Git, from: string, tree: string, maxBytes: number): Promise<string> {
    const args = [
      'diff',
      '--binary',
      '--full-index',
      '--find-renames',
      '--no-ext-diff',
      '--no-textconv',
      from,
      tree,
    ]
    try {
      return await ok(git, args, { maxBytes })
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      // A Git patch must remain lossless when serialized as UTF-8 JSON.
      const attributes = `${this.gitDir}/info/attributes`
      writeFileSync(attributes, '* -diff\n', { flag: 'wx' })
      try {
        return await ok(git, args, { maxBytes })
      } finally {
        rmSync(attributes, { force: true })
      }
    }
  }

  review(
    previousSnapshot: string | undefined,
    signal: AbortSignal,
  ): Promise<{ diff: string; changedFiles: string[] }> {
    if (previousSnapshot !== undefined && !this.snapshots.has(previousSnapshot)) {
      throw new Error('unknown review snapshot for this workspace')
    }
    return this.withSnapshot(signal, async (tree, git) => {
      const from = previousSnapshot ?? this.base
      const diff = await this.patch(git, from, tree, MAX_WORKSPACE_DELTA_BYTES)
      const changedFiles = splitPaths(
        await ok(git, ['diff', '--name-only', '--no-renames', '-z', from, tree]),
      )
      return { diff, changedFiles }
    })
  }

  delta(maxBytes: number, signal: AbortSignal): Promise<{ baseCommit: string; patch: string }> {
    return this.withSnapshot(signal, async (tree, git) => ({
      baseCommit: this.base,
      patch: await this.patch(git, this.base, tree, Math.min(maxBytes, MAX_WORKSPACE_DELTA_BYTES)),
    }))
  }

  guard(signal: AbortSignal) {
    return this.withSnapshot(signal, (_tree, git, staging) =>
      checkWorktreeTooling(
        ([, ...args]) => git(args),
        staging,
        this.base,
        true,
        (cwd, path) => readWorkspaceFile(cwd, path, 1024 * 1024),
      ),
    )
  }

  /**
   * Commits the worktree to `refs/amagi/wip` and bundles what the controller has not acknowledged
   * yet; null when nothing changed since then. Call `sent` once the controller stored the bundle.
   */
  wip(signal: AbortSignal): Promise<{ bundle: Uint8Array; sent: () => void } | null> {
    return this.withSnapshot(signal, async (tree, git, staging) => {
      const head = (await ok(git, ['rev-parse', 'HEAD'])).trim()
      const prev = this.wipSent
      if (
        prev !== null &&
        (await ok(git, ['rev-parse', `${prev}^{tree}`, `${prev}^1`])) === `${tree}\n${head}\n`
      ) {
        return null
      }
      const commit = (
        await ok(git, [
          'commit-tree',
          tree,
          '-p',
          head,
          ...(prev === null ? [] : ['-p', prev]),
          '-m',
          'amagi wip',
        ])
      ).trim()
      await ok(git, ['update-ref', WIP_REF, commit])
      const file = `${staging}.bundle`
      try {
        await ok(git, ['bundle', 'create', '-q', file, WIP_REF, `^${prev ?? this.base}`])
        return {
          bundle: new Uint8Array(readFileSync(file)),
          sent: () => {
            this.wipSent = commit
          },
        }
      } finally {
        rmSync(file, { force: true })
      }
    })
  }

  /** Applies a prepared checkout's snapshot bundle chain: HEAD and the worktree as last snapshotted. */
  async restore(bundles: Uint8Array[], signal: AbortSignal): Promise<void> {
    const git = gitAt(this.gitDir, signal)
    const file = `${this.directory}/snapshot.bundle`
    for (const bundle of bundles) {
      writeFileSync(file, bundle, { mode: 0o600 })
      try {
        await fetchRef(git, file, `+${WIP_REF}:${WIP_REF}`)
      } finally {
        rmSync(file, { force: true })
      }
    }
    const [wip, head] = (await ok(git, ['rev-parse', WIP_REF, `${WIP_REF}^1`])).trim().split('\n')
    if (wip === undefined || head === undefined) throw new Error('invalid snapshot bundle chain')
    await ok(git, ['update-ref', 'HEAD', head])
    await ok(git, ['read-tree', '--reset', '-u', wip], { cwd: this.cwd, workTree: this.cwd })
    await ok(git, ['read-tree', head], { cwd: this.cwd, workTree: this.cwd })
    this.wipSent = wip
  }

  checkpoint(message: string, signal: AbortSignal): Promise<string> {
    return this.withSnapshot(signal, async (tree, git) => {
      const head = (await ok(git, ['rev-parse', 'HEAD'])).trim()
      if (tree === (await ok(git, ['rev-parse', 'HEAD^{tree}'])).trim()) return head
      const next = (
        await ok(git, ['commit-tree', tree, '-p', head, '-F', '-'], { input: message })
      ).trim()
      const realIndex = gitAt(this.gitDir, signal)
      await ok(realIndex, ['read-tree', next], { cwd: this.cwd, workTree: this.cwd })
      await ok(realIndex, ['update-ref', 'HEAD', next, head])
      return next
    })
  }
}
