import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Exec } from './exec.ts'
import { stateHome } from './paths.ts'
import { excludeFromGit } from './worktree.ts'

/**
 * Worktree dir a task's attachments are copied into before an agent runs. The
 * harness sandbox sees only the worktree, so reference files the operator keeps
 * outside git have to be placed here; the repo-local exclude keeps them out of
 * every commit.
 */
export const ATTACHMENTS_DIR = '.amagi-attachments'

export type Attachment = {
  name: string
  /** Total size, summed over the files of a directory attachment. */
  bytes: number
  directory: boolean
}

function assertSegment(kind: string, value: string): void {
  if (value === '' || value === '.' || value === '..' || /[/\\\0]/.test(value)) {
    throw new Error(`invalid ${kind} ${JSON.stringify(value)}`)
  }
}

/**
 * Amagi's own copy of a task's attachments, keyed by the main checkout so the
 * CLI, the server and the runner agree without sharing a registry key.
 */
export function attachmentStoreDir(repoRoot: string, taskId: string): string {
  assertSegment('task id', taskId)
  const root = existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot)
  const repo = createHash('sha256').update(root).digest('hex').slice(0, 16)
  return join(stateHome(), 'amagi', 'attachments', repo, taskId)
}

function treeBytes(path: string): number {
  const stat = statSync(path)
  if (!stat.isDirectory()) return stat.size
  return readdirSync(path).reduce((sum, name) => sum + treeBytes(join(path, name)), 0)
}

export function listAttachments(repoRoot: string, taskId: string): Attachment[] {
  const dir = attachmentStoreDir(repoRoot, taskId)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => ({
      name: entry.name,
      bytes: treeBytes(join(dir, entry.name)),
      directory: entry.isDirectory(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Stages outside the task dir and renames in, so a listing never sees half a copy. */
function replaceAttachment(
  repoRoot: string,
  taskId: string,
  name: string,
  write: (staged: string) => void,
): void {
  assertSegment('attachment name', name)
  const dir = attachmentStoreDir(repoRoot, taskId)
  const staging = join(stateHome(), 'amagi', 'attachments', '.staging', randomUUID())
  mkdirSync(staging, { recursive: true })
  try {
    const staged = join(staging, name)
    write(staged)
    mkdirSync(dir, { recursive: true })
    rmSync(join(dir, name), { recursive: true, force: true })
    renameSync(staged, join(dir, name))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export function addAttachment(
  repoRoot: string,
  taskId: string,
  name: string,
  content: Uint8Array,
): void {
  replaceAttachment(repoRoot, taskId, name, (staged) => writeFileSync(staged, content))
}

/** Copies a file or directory in under `name`, replacing an attachment of the same name. */
export function copyAttachment(
  repoRoot: string,
  taskId: string,
  source: string,
  name = basename(resolve(source)),
): void {
  if (!existsSync(source)) throw new Error(`attachment source ${source} does not exist`)
  replaceAttachment(repoRoot, taskId, name, (staged) =>
    cpSync(source, staged, { recursive: true, dereference: true }),
  )
}

export function removeAttachment(repoRoot: string, taskId: string, name: string): boolean {
  assertSegment('attachment name', name)
  const path = join(attachmentStoreDir(repoRoot, taskId), name)
  if (!existsSync(path)) return false
  rmSync(path, { recursive: true, force: true })
  return true
}

/** The stored file behind a single-file attachment, or null when absent or a directory. */
export function attachmentFile(repoRoot: string, taskId: string, name: string): string | null {
  assertSegment('attachment name', name)
  const path = join(attachmentStoreDir(repoRoot, taskId), name)
  return existsSync(path) && statSync(path).isFile() ? path : null
}

/**
 * Paths a tracker issue declares under its `attachments` metadata: a JSON
 * array, or a string of comma- or newline-separated paths (`bd update
 * --set-metadata` can only store strings).
 */
export function parseDeclaredAttachments(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (typeof value !== 'string') return []
  const text = value.trim()
  if (text.startsWith('[')) {
    try {
      return parseDeclaredAttachments(JSON.parse(text))
    } catch {}
  }
  return text
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * Copies the paths an issue declares, relative to the main checkout, into the
 * task's attachments, fresh on every claim. Every path is checked before any is
 * copied: a missing one fails the run instead of leaving the agent to guess.
 */
export function snapshotDeclaredAttachments(
  repoRoot: string,
  taskId: string,
  declared: readonly string[],
): void {
  if (declared.length === 0) return
  const root = realpathSync(repoRoot)
  const sources = new Map<string, { declared: string; source: string }>()
  for (const path of declared) {
    const source = resolve(root, path)
    if (!existsSync(source)) {
      throw new Error(`attachment ${path} declared on ${taskId} does not exist in ${root}`)
    }
    const inside = relative(root, realpathSync(source))
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error(`attachment ${path} declared on ${taskId} is outside ${root}`)
    }
    if (inside === '.git' || inside.startsWith(`.git${sep}`)) {
      throw new Error(`attachment ${path} declared on ${taskId} is inside .git`)
    }
    const name = basename(source)
    const clash = sources.get(name)
    if (clash !== undefined) {
      throw new Error(
        `attachments ${clash.declared} and ${path} declared on ${taskId} share the name ${name}`,
      )
    }
    sources.set(name, { declared: path, source })
  }
  for (const [name, { source }] of sources) copyAttachment(repoRoot, taskId, source, name)
}

function makeReadOnly(path: string): void {
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) makeReadOnly(join(path, name))
  } else {
    chmodSync(path, 0o444)
  }
}

/** Worktree-relative paths of the copied attachments, a trailing slash marking a directory. */
export function worktreeAttachments(worktree: string): string[] {
  const dir = join(worktree, ATTACHMENTS_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => `${ATTACHMENTS_DIR}/${entry.name}${entry.isDirectory() ? '/' : ''}`)
    .sort()
}

export function removeWorktreeAttachments(worktree: string): void {
  rmSync(join(worktree, ATTACHMENTS_DIR), { recursive: true, force: true })
}

/**
 * Replaces the worktree's copy with the task's current attachments, read-only
 * files under an excluded dir. Directories stay writable so the copy can be
 * removed again. Returns what `worktreeAttachments` lists.
 */
export async function materializeAttachments(
  run: Exec,
  worktree: string,
  repoRoot: string,
  taskId: string,
): Promise<string[]> {
  removeWorktreeAttachments(worktree)
  const source = attachmentStoreDir(repoRoot, taskId)
  if (!existsSync(source) || readdirSync(source).length === 0) return []
  await excludeFromGit(run, worktree, ATTACHMENTS_DIR)
  const target = join(worktree, ATTACHMENTS_DIR)
  cpSync(source, target, { recursive: true })
  makeReadOnly(target)
  return worktreeAttachments(worktree)
}
