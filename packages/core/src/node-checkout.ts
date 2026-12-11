import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ATTACHMENTS_DIR } from './attachments.ts'
import { checkWorktreeTooling } from './check-tooling.ts'
import { type ExecResult, exec } from './exec.ts'
import { killTree } from './process.ts'
import { MAX_WORKSPACE_DELTA_BYTES, TASK_SCRATCH_DIR } from './task-workspace.ts'

const GIT_TIMEOUT_MS = 60_000
const MAX_TREE_BYTES = 512 * 1024 * 1024
const MAX_TREE_ENTRIES = 100_000
const MAX_DEPTH = 64
const MAX_REPO_BASES = 16
const WIP_REF = 'refs/amagi/wip'
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const O_PATH = 0x200000
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const fdPath = (fd: number): string => `/proc/self/fd/${fd}`
const splitPaths = (value: string): string[] => value.split('\0').filter(Boolean)

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function withDirectory<T>(path: string, use: (directory: string) => T): T {
  const fd = openSync(path, directoryFlags)
  try {
    return use(fdPath(fd))
  } finally {
    closeSync(fd)
  }
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

// Keep every intermediate directory pinned while operating on the final name.
function withPath<T>(root: string, path: string, create: boolean, use: (file: string) => T): T {
  const parts = path.split('/')
  if (
    parts.length > MAX_DEPTH ||
    parts.some((name) => !name || name === '.' || name === '..' || name.includes('\0'))
  )
    throw new Error('invalid workspace path')
  function descend(directory: string, depth: number): T {
    const file = `${directory}/${parts[depth]}`
    if (depth === parts.length - 1) return use(file)
    if (create) ensureDirectory(file)
    return withDirectory(file, (child) => descend(child, depth + 1))
  }
  return withDirectory(root, (directory) => descend(directory, 0))
}

function withRegular<T>(path: string, use: (fd: number, info: Stats) => T): T {
  const inode = openSync(path, O_PATH | constants.O_NOFOLLOW)
  try {
    const info = fstatSync(inode)
    if (!info.isFile()) throw new Error('workspace path is not a regular file')
    const fd = openSync(fdPath(inode), constants.O_RDONLY)
    try {
      return use(fd, info)
    } finally {
      closeSync(fd)
    }
  } finally {
    closeSync(inode)
  }
}

export function readWorkspaceFile(
  root: string,
  path: string,
  maxBytes: number,
): string | undefined {
  const data = readWorkspaceBytes(root, path, maxBytes)
  return data === undefined ? undefined : utf8.decode(data)
}

/** Reads a regular file without following links out of the workspace. */
export function readWorkspaceBytes(
  root: string,
  path: string,
  maxBytes: number,
): Buffer | undefined {
  try {
    return withPath(root, path, false, (file) =>
      withRegular(file, (fd, info) => {
        if (info.size > maxBytes) throw new Error('workspace file is too large')
        const data = Buffer.allocUnsafe(info.size + 1)
        let offset = 0
        while (offset < data.length) {
          const bytes = readSync(fd, data, offset, data.length - offset, null)
          if (bytes === 0) return data.subarray(0, offset)
          offset += bytes
        }
        throw new Error('workspace file changed while reading')
      }),
    )
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

export function writeWorkspaceEntry(root: string, path: string, content: Uint8Array | null): void {
  withPath(root, path, true, (file) => {
    if (content === null) {
      ensureDirectory(file)
      withDirectory(file, () => undefined)
      return
    }
    const temp = `${file.slice(0, file.lastIndexOf('/'))}/.amagi-${crypto.randomUUID()}`
    try {
      writeFileSync(temp, content, { flag: 'wx', mode: 0o400 })
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
  })
}

export function removeWorkspaceFile(root: string, path: string): void {
  try {
    withPath(root, path, false, (file) => rmSync(file, { force: true }))
  } catch (error) {
    if (!missing(error)) throw error
  }
}

export function workspaceAttachments(root: string): string[] {
  try {
    return withPath(root, ATTACHMENTS_DIR, false, (path) =>
      withDirectory(path, (directory) =>
        readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile() || entry.isDirectory())
          .map((entry) => `${ATTACHMENTS_DIR}/${entry.name}${entry.isDirectory() ? '/' : ''}`)
          .sort(),
      ),
    )
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

async function collect(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  const reader = stream.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('Git output exceeds the workspace limit')
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, bytes)
}

type GitOptions = {
  cwd?: string
  workTree?: string
  index?: string
  input?: string
  maxBytes?: number
  local?: boolean
}

type Git = (args: string[], options?: GitOptions) => Promise<ExecResult>

function gitAt(gitDir: string, signal: AbortSignal): Git {
  const git = Bun.which('git')
  if (git === null) throw new Error('Git is not installed on this node')
  return async (args: string[], options: GitOptions = {}): Promise<ExecResult> => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(GIT_TIMEOUT_MS)])
    bounded.throwIfAborted()
    const proc = Bun.spawn(
      [
        git,
        `--git-dir=${gitDir}`,
        ...(options.workTree === undefined ? [] : [`--work-tree=${options.workTree}`]),
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=true',
        '-c',
        'core.excludesFile=/dev/null',
        '-c',
        'submodule.recurse=false',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        ...args,
      ],
      {
        cwd: options.cwd ?? gitDir,
        env: {
          PATH: `${git.slice(0, git.lastIndexOf('/'))}:/usr/bin:/bin`,
          HOME: '/dev/null',
          LANG: 'C',
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_ALLOW_PROTOCOL: options.local ? 'file' : '',
          GIT_AUTHOR_NAME: 'Amagi Node',
          GIT_AUTHOR_EMAIL: 'node@amagi.invalid',
          GIT_COMMITTER_NAME: 'Amagi Node',
          GIT_COMMITTER_EMAIL: 'node@amagi.invalid',
          ...(options.index === undefined ? {} : { GIT_INDEX_FILE: options.index }),
        },
        stdin: options.input === undefined ? 'ignore' : Buffer.from(options.input),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    let killing: Promise<unknown> | undefined
    const kill = () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return
      killing ??= killTree(proc.pid, { graceMs: 0 }).catch(() => proc.kill('SIGKILL'))
    }
    bounded.addEventListener('abort', kill, { once: true })
    try {
      const [out, err, exitCode] = await Promise.all([
        collect(proc.stdout, options.maxBytes ?? MAX_WORKSPACE_DELTA_BYTES),
        collect(proc.stderr, 64 * 1024),
        proc.exited,
      ])
      bounded.throwIfAborted()
      return { exitCode, stdout: utf8.decode(out), stderr: err.toString('utf8') }
    } catch (error) {
      kill()
      await killing
      await proc.exited
      throw error
    } finally {
      bounded.removeEventListener('abort', kill)
    }
  }
}

async function ok(git: Git, args: string[], options?: GitOptions): Promise<string> {
  const result = await git(args, options)
  if (result.exitCode !== 0)
    throw new Error(`checkout Git ${args[0]} failed: ${result.stderr.trim().slice(0, 300)}`)
  return result.stdout
}

async function initGit(git: Git, hash: string): Promise<void> {
  await ok(git, [
    'init',
    '--bare',
    '--template=',
    `--object-format=${hash.length === 64 ? 'sha256' : 'sha1'}`,
  ])
}

function realDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

function mirrorMetadata(mirror: string): string {
  const root = realpathSync(mirror)
  const metadata = realDirectory(`${root}/objects`) ? root : `${root}/.git`
  if (
    !realDirectory(metadata) ||
    !realDirectory(`${metadata}/objects`) ||
    /[\n\r]/.test(metadata)
  ) {
    throw new Error('configured Git mirror has no supported object store')
  }
  try {
    lstatSync(`${metadata}/objects/info/alternates`)
  } catch (error) {
    if (missing(error)) return metadata
    throw error
  }
  throw new Error('configured Git mirror uses alternates')
}

async function seedFromMirror(
  seed: string,
  metadata: string,
  base: string,
  signal: AbortSignal,
): Promise<Git> {
  const git = gitAt(seed, signal)
  await initGit(git, base)
  writeFileSync(`${seed}/objects/info/alternates`, `${metadata}/objects\n`, { flag: 'wx' })
  return git
}

export async function nodeMirrorBases(
  mirror: string,
  parent: string,
  signal: AbortSignal,
): Promise<string[]> {
  const metadata = mirrorMetadata(mirror)
  const tips = new Set<string>()
  const add = (value: string | undefined) => {
    if (value !== undefined && oid.test(value)) tips.add(value)
  }
  function listRefs(directory: string, depth: number): void {
    if (depth > 16 || tips.size >= 256 || !realDirectory(`${metadata}/${directory}`)) return
    for (const entry of readdirSync(`${metadata}/${directory}`, { withFileTypes: true })) {
      if (tips.size >= 256) break
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) listRefs(path, depth + 1)
      else if (entry.isFile()) add(readWorkspaceFile(metadata, path, 1024)?.trim())
    }
  }
  const head = readWorkspaceFile(metadata, 'HEAD', 1024)?.trim()
  if (head?.startsWith('ref: ') && /^refs\/[A-Za-z0-9_./-]+$/.test(head.slice(5))) {
    add(readWorkspaceFile(metadata, head.slice(5), 1024)?.trim())
  } else add(head)
  listRefs('refs/heads', 0)
  listRefs('refs/remotes', 0)
  for (const line of (readWorkspaceFile(metadata, 'packed-refs', 4 * 1024 * 1024) ?? '').split(
    '\n',
  )) {
    if (tips.size >= 256) break
    const [sha, ref] = line.split(' ', 2)
    if (
      ref?.startsWith('refs/heads/') ||
      ref?.startsWith('refs/remotes/') ||
      ref === head?.slice(5)
    )
      add(sha)
  }
  const first = tips.values().next().value
  if (first === undefined) return []
  const seed = mkdtempSync(`${parent}/seed-`)
  try {
    const git = await seedFromMirror(seed, metadata, first, signal)
    const roots = [...tips].filter((tip) => tip.length === first.length)
    const listed = await ok(git, ['rev-list', `--max-count=${MAX_REPO_BASES}`, '--stdin'], {
      input: `${roots.join('\n')}\n`,
    })
    return listed
      .trim()
      .split('\n')
      .filter((hash) => oid.test(hash))
  } finally {
    rmSync(seed, { recursive: true, force: true })
  }
}

function reserved(name: string, path: string): boolean {
  return (
    name.toLowerCase() === '.git' ||
    (path === '' && (name === ATTACHMENTS_DIR || name === TASK_SCRATCH_DIR))
  )
}

async function copyTree(
  root: string,
  staging: string,
  git: Git,
  tracked: Map<string, string>,
  signal: AbortSignal,
): Promise<void> {
  const ancestors = new Set<string>()
  for (const path of tracked.keys()) {
    for (
      let slash = path.lastIndexOf('/');
      slash !== -1;
      slash = path.lastIndexOf('/', slash - 1)
    ) {
      ancestors.add(path.slice(0, slash))
    }
  }
  let bytes = 0
  let entries = 0
  function copyFile(source: string, target: string): void {
    withRegular(source, (fd, info) => {
      bytes += info.size
      if (bytes > MAX_TREE_BYTES) throw new Error('workspace snapshot exceeds the input size limit')
      copyFileSync(fdPath(fd), target, constants.COPYFILE_FICLONE)
      const copied = lstatSync(target)
      if (copied.size !== info.size) throw new Error('workspace file changed while copying')
    })
  }
  async function visit(
    fd: number,
    path: string,
    inheritedIgnore: boolean,
    depth: number,
  ): Promise<void> {
    signal.throwIfAborted()
    if (depth > MAX_DEPTH) throw new Error('workspace snapshot exceeds the depth limit')
    const source = fdPath(fd)
    const destination = path === '' ? staging : `${staging}/${path}`
    const children = readdirSync(source, { encoding: 'buffer' })
    entries += children.length
    if (entries > MAX_TREE_ENTRIES) throw new Error('workspace snapshot exceeds the entry limit')
    // Bun returns names, not Dirents, for buffer encoding even with withFileTypes.
    const candidates: { name: string; item: Stats }[] = []
    for (const rawName of children) {
      const name = utf8.decode(rawName)
      if (!reserved(name, path)) candidates.push({ name, item: lstatSync(`${source}/${name}`) })
    }
    const localIgnore = candidates.some(({ name, item }) => name === '.gitignore' && item.isFile())
    if (localIgnore) copyFile(`${source}/.gitignore`, `${destination}/.gitignore`)
    const hasIgnore = inheritedIgnore || localIgnore
    const fullPath = (name: string) => (path === '' ? name : `${path}/${name}`)
    let ignored = new Set<string>()
    if (hasIgnore) {
      const paths = candidates
        .filter(({ name }) => !tracked.has(fullPath(name)) && !ancestors.has(fullPath(name)))
        .map(({ name, item }) => `${fullPath(name)}${item.isDirectory() ? '/' : ''}`)
      if (paths.length > 0) {
        const result = await git(['check-ignore', '--no-index', '-z', '--stdin'], {
          cwd: staging,
          workTree: staging,
          input: `${paths.join('\0')}\0`,
        })
        if (result.exitCode > 1) throw new Error('could not inspect Git ignore rules')
        ignored = new Set(splitPaths(result.stdout))
      }
    }
    for (const { name, item } of candidates) {
      signal.throwIfAborted()
      if (name === '.gitignore' && localIgnore) continue
      const childPath = fullPath(name)
      if (ignored.has(item.isDirectory() ? `${childPath}/` : childPath)) continue
      const childSource = `${source}/${name}`
      const childDestination = `${destination}/${name}`
      if (item.isDirectory()) {
        mkdirSync(childDestination)
        if (tracked.get(childPath) === '160000') continue
        const child = openSync(childSource, directoryFlags)
        try {
          await visit(child, childPath, hasIgnore, depth + 1)
        } finally {
          closeSync(child)
        }
      } else if (item.isFile()) copyFile(childSource, childDestination)
      else if (item.isSymbolicLink())
        symlinkSync(readlinkSync(childSource, { encoding: 'buffer' }), childDestination)
      else throw new Error('unsupported file type in workspace snapshot')
    }
  }
  const fd = openSync(root, directoryFlags)
  try {
    await visit(fd, '', false, 0)
  } finally {
    closeSync(fd)
  }
}

export async function createCommitBundle(
  repoPath: string,
  base: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!oid.test(base)) throw new Error('invalid pinned Git base')
  const execOpts = { timeoutMs: GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }
  const commonDir = await exec(
    ['git', '-C', repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    execOpts,
  )
  if (commonDir.exitCode !== 0) {
    throw new Error(`could not resolve Git directory for ${repoPath}`)
  }
  const verify = await exec(['git', '-C', repoPath, 'cat-file', '-t', base], execOpts)
  if (verify.exitCode !== 0 || verify.stdout.trim() !== 'commit') {
    throw new Error('pinned Git base is not a commit in the controller repository')
  }
  const staging = mkdtempSync(join(tmpdir(), 'amagi-bundle-'))
  try {
    mkdirSync(join(staging, 'objects', 'info'), { recursive: true, mode: 0o700 })
    mkdirSync(join(staging, 'refs', 'heads'), { recursive: true, mode: 0o700 })
    writeFileSync(join(staging, 'HEAD'), 'ref: refs/heads/pinned\n')
    writeFileSync(
      join(staging, 'objects', 'info', 'alternates'),
      `${resolve(commonDir.stdout.trim(), 'objects')}\n`,
    )
    writeFileSync(join(staging, 'refs', 'heads', 'pinned'), `${base}\n`)
    const out = join(staging, 'repo.bundle')
    const bundled = await exec(
      ['git', `--git-dir=${staging}`, 'bundle', 'create', out, 'refs/heads/pinned'],
      execOpts,
    )
    if (bundled.exitCode !== 0) {
      throw new Error(`could not create Git bundle: ${bundled.stderr.trim()}`)
    }
    return new Uint8Array(readFileSync(out))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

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

  async prepare(mirror: string, branch: string, signal: AbortSignal): Promise<void> {
    if (!oid.test(this.base)) throw new Error('invalid pinned Git base')
    const seed = `${this.directory}/source`
    mkdirSync(seed, { mode: 0o700 })
    mkdirSync(this.gitDir, { mode: 0o700 })
    mkdirSync(this.cwd, { mode: 0o700 })
    const git = gitAt(this.gitDir, signal)
    await initGit(git, this.base)
    const ref = `refs/heads/${branch}`
    await ok(git, ['check-ref-format', ref])
    try {
      const source = await seedFromMirror(seed, mirrorMetadata(mirror), this.base, signal)
      const type = await source(['cat-file', '-t', this.base])
      if (type.exitCode !== 0 || type.stdout.trim() !== 'commit') {
        throw new Error('pinned Git base is not a commit available in the configured mirror')
      }
      await ok(source, ['update-ref', 'refs/heads/pinned', this.base])
      await ok(
        git,
        [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-recurse-submodules',
          seed,
          'refs/heads/pinned',
        ],
        { local: true },
      )
    } finally {
      rmSync(seed, { recursive: true, force: true })
    }
    await this.checkoutPinned(git, ref)
  }

  async prepareFromBundle(bundle: Uint8Array, branch: string, signal: AbortSignal): Promise<void> {
    if (!oid.test(this.base)) throw new Error('invalid pinned Git base')
    const bundlePath = `${this.directory}/source.bundle`
    mkdirSync(this.gitDir, { mode: 0o700 })
    mkdirSync(this.cwd, { mode: 0o700 })
    const git = gitAt(this.gitDir, signal)
    await initGit(git, this.base)
    const ref = `refs/heads/${branch}`
    await ok(git, ['check-ref-format', ref])
    writeFileSync(bundlePath, bundle, { mode: 0o600 })
    try {
      await ok(
        git,
        [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-recurse-submodules',
          bundlePath,
          'refs/heads/pinned',
        ],
        { local: true },
      )
      const type = await git(['cat-file', '-t', this.base])
      if (type.exitCode !== 0 || type.stdout.trim() !== 'commit') {
        throw new Error('pinned Git base is not a commit available in the controller bundle')
      }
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
        await ok(
          git,
          [
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            '--no-recurse-submodules',
            file,
            `+${WIP_REF}:${WIP_REF}`,
          ],
          { local: true },
        )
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

export function nodeAttemptRoot(stateDir: string, id: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('invalid node id')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const state = realpathSync(stateDir)
  const root = resolve(state, 'node-attempts', id)
  for (const directory of [resolve(state, 'node-attempts'), root]) {
    ensureDirectory(directory)
    withDirectory(directory, () => {
      const info = lstatSync(directory)
      if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
        throw new Error('node attempt directory is not private and owned by this user')
      }
    })
  }
  return root
}

export function removeNodeAttempt(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true })
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENAMETOOLONG') throw error
  }
  // Workspace owners may remove directory permissions, so repair only pinned, owned directories.
  function remove(path: string): void {
    const fd = openSync(path, O_PATH | constants.O_NOFOLLOW)
    try {
      const info = fstatSync(fd)
      if (!info.isDirectory()) {
        rmSync(path, { force: true })
        return
      }
      if (info.uid !== process.getuid?.())
        throw new Error('workspace directory has an unexpected owner')
      const pinned = fdPath(fd)
      chmodSync(pinned, info.mode | 0o700)
      for (const name of readdirSync(pinned)) remove(`${pinned}/${name}`)
    } finally {
      closeSync(fd)
    }
    rmdirSync(path)
  }
  remove(directory)
}
