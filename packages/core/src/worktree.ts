import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { sandboxProjectCommand } from './drivers/harness/sandbox.ts'
import { CommandError, exec as defaultExec, type Exec, execOk } from './exec.ts'
import { configHome, expandTilde, stateHome } from './paths.ts'
import { findRegistryEntryByPath } from './registry.ts'
import { stopServices } from './services.ts'

const MAX_SLUG_WORDS = 5

/**
 * Polish titles are common here and NFKD leaves stroked letters alone, so the
 * few that have no combining form are mapped before the generic pass.
 */
const TRANSLITERATE: Record<string, string> = {
  ł: 'l',
  Ł: 'l',
  đ: 'd',
  Đ: 'd',
  ø: 'o',
  Ø: 'o',
  ß: 'ss',
}

export function slugify(title: string, maxWords = MAX_SLUG_WORDS): string {
  const folded = [...title].map((c) => TRANSLITERATE[c] ?? c).join('')
  const ascii = folded.normalize('NFKD').replace(/[̀-ͯ]/g, '')
  const words = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, maxWords)
  return words.length > 0 ? words.join('-') : 'task'
}

export function branchName(taskId: string, title: string): string {
  return `amagi/${taskId}-${slugify(title)}`
}

/**
 * Recovers a task id from a branch built by `branchName`. The id/slug split
 * is ambiguous from the string alone (task ids can contain hyphens), so this
 * matches `branch` against `knownIds` instead of guessing at the first
 * hyphen, preferring the longest id when more than one is a valid prefix.
 */
export function taskIdFromBranch(branch: string, knownIds: readonly string[]): string | null {
  const prefix = 'amagi/'
  if (!branch.startsWith(prefix)) return null
  const rest = branch.slice(prefix.length)
  let best: string | null = null
  for (const id of knownIds) {
    if (id === '') continue
    if (rest !== id && !rest.startsWith(`${id}-`)) continue
    if (best === null || id.length > best.length) best = id
  }
  return best
}

/** The task id in an amagi-authored branch `amagi/<id>-<slug>`, or null when the branch is not amagi's. */
export function taskIdFromAmagiBranch(branch: string): string | null {
  return branch.match(/^amagi\/([a-z]+-[a-z0-9.]+)(?:-|$)/)?.[1] ?? null
}

export function worktreeDirName(repoName: string, taskId: string, title: string): string {
  return `${repoName}-${taskId}-${slugify(title)}`
}

export type WorktreeSpec = {
  path: string
  branch: string
}

export type CreateWorktreeOptions = {
  repoRoot: string
  repoName: string
  taskId: string
  title: string
  baseBranch: string
  worktreeRoot: string
  setupCmd?: string | null
  /** Git persona name; the matching ~/.config/git/personas/<name>.gitconfig is included. */
  persona?: string | null
  exec?: Exec
  onSetupStarted?: (command: string) => void
  /** Called before a failed setup throws, so the failure is reported either way. */
  onSetupFinished?: (report: SetupReport) => void
}

export type SetupReport = {
  command: string
  exitCode: number
  durationMs: number
  output: string
}

const SETUP_OUTPUT_TAIL = 4000

/** Names of the git personas the operator keeps under ~/.config/git/personas; never their contents. */
export function gitPersonas(): string[] {
  const dir = join(configHome(), 'git', 'personas')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((file) => file.endsWith('.gitconfig'))
    .map((file) => file.slice(0, -'.gitconfig'.length))
    .sort()
}

/** Absolute path of the persona gitconfig, or null when it does not exist. */
export function personaGitconfig(name: string): string | null {
  const file = join(configHome(), 'git', 'personas', `${name}.gitconfig`)
  return existsSync(file) ? file : null
}

/**
 * Applies a persona to a worktree via include.path in the worktree-scoped
 * config, so commits in this worktree (and any PR opened from it) carry the
 * persona's user identity without touching the shared repo config.
 */
export async function applyPersona(run: Exec, cwd: string, persona: string): Promise<void> {
  const file = personaGitconfig(persona)
  if (file === null) throw new Error(`persona not found: ${persona}`)
  await execOk(run, ['git', 'config', 'extensions.worktreeConfig', 'true'], { cwd })
  await execOk(run, ['git', 'config', '--worktree', '--replace-all', 'include.path', file], { cwd })
}

/** Applies the registry identity when set, otherwise the repo's persona fallback. */
export async function applyRepoIdentity(
  run: Exec,
  cwd: string,
  repoRoot: string,
  persona?: string | null,
): Promise<void> {
  const identity = findRegistryEntryByPath(repoRoot)?.gitIdentity ?? null
  if (identity === null) {
    if (persona) await applyPersona(run, cwd, persona)
    return
  }

  let file: string
  if (identity.mode === 'path') {
    file = resolve(expandTilde(identity.value))
    if (!existsSync(file)) throw new Error(`git identity file not found: ${file}`)
  } else {
    const dir = join(stateHome(), 'amagi', 'gitconfigs')
    mkdirSync(dir, { recursive: true })
    file = join(dir, `${findRegistryEntryByPath(repoRoot)?.key ?? 'repo'}.gitconfig`)
    writeFileSync(file, identity.value, { mode: 0o600 })
  }
  await execOk(run, ['git', 'config', 'extensions.worktreeConfig', 'true'], { cwd })
  await execOk(run, ['git', 'config', '--worktree', '--replace-all', 'include.path', file], { cwd })
}

/**
 * Hides a worktree-root dir from git through the repo-local exclude, never the
 * tracked .gitignore, so `git add -A` skips it. Idempotent.
 */
export async function excludeFromGit(run: Exec, cwd: string, dir: string): Promise<void> {
  const path = resolve(
    cwd,
    (await execOk(run, ['git', 'rev-parse', '--git-path', 'info/exclude'], { cwd })).trim(),
  )
  const excludes = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const entry = `/${dir}/`
  if (excludes.split('\n').includes(entry)) return
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${excludes === '' || excludes.endsWith('\n') ? '' : '\n'}${entry}\n`)
}

export async function branchExists(run: Exec, repoRoot: string, branch: string): Promise<boolean> {
  const r = await run(['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: repoRoot,
  })
  return r.exitCode === 0
}

/**
 * Idempotent: re-running for a task that already has a worktree adopts it
 * rather than failing, so a crashed run can be resumed.
 */
export async function createWorktree(opts: CreateWorktreeOptions): Promise<WorktreeSpec> {
  const run = opts.exec ?? defaultExec
  const branch = branchName(opts.taskId, opts.title)
  const path = join(opts.worktreeRoot, worktreeDirName(opts.repoName, opts.taskId, opts.title))

  let added = false
  let branchAdded = false
  if (!existsSync(path)) {
    // A wiped worktree dir (temp cleanup, reboot) leaves a stale registration
    // that `git worktree add` rejects; prune it first so the re-add succeeds.
    await run(['git', 'worktree', 'prune'], { cwd: opts.repoRoot })
    const exists = await branchExists(run, opts.repoRoot, branch)
    const args = exists
      ? ['git', 'worktree', 'add', path, branch]
      : ['git', 'worktree', 'add', '-b', branch, path, opts.baseBranch]
    await execOk(run, args, { cwd: opts.repoRoot })
    added = true
    branchAdded = !exists
  }

  try {
    await applyRepoIdentity(run, path, opts.repoRoot, opts.persona)

    if (opts.setupCmd) {
      const isolated = await sandboxProjectCommand(opts.setupCmd, path)
      const cmd = isolated.command
      opts.onSetupStarted?.(opts.setupCmd)
      const started = Date.now()
      const result = await run(cmd, { cwd: path, env: isolated.env })
      opts.onSetupFinished?.({
        command: opts.setupCmd,
        exitCode: result.exitCode,
        durationMs: Date.now() - started,
        output: `${isolated.servicesLog}${result.stdout}${result.stderr}`.slice(-SETUP_OUTPUT_TAIL),
      })
      if (result.exitCode !== 0) throw new CommandError(cmd, result)
    }
  } catch (err) {
    // The caller records the worktree only after this returns, so a worktree
    // this call added would otherwise leak; an adopted one may hold work.
    if (added) {
      await stopServices(opts.repoRoot, path, run).catch(() => undefined)
      await run(['git', 'worktree', 'remove', '--force', path], { cwd: opts.repoRoot }).catch(
        () => undefined,
      )
      if (branchAdded) {
        await run(['git', 'branch', '-D', branch], { cwd: opts.repoRoot }).catch(() => undefined)
      }
    }
    throw err
  }

  return { path, branch }
}
