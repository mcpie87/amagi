import { CommandError, exec as defaultExec, type Exec } from './exec.ts'

export type PrInfo = {
  number: number
  title: string
  /** Full PR description, so the task id can be read back off it. */
  body: string
  url: string
  headRefName: string
  baseRefName: string
  mergeable: string
  mergeStateStatus: string
  headRefOid: string | null
  createdAt: string
  updatedAt: string
  labels: string[]
}

export type PrMergeStatus = {
  mergeable: string
  mergeStateStatus: string
}

/** Pinned merge config so the local verdict is reproducible regardless of ambient git config. */
const MERGE_TREE_ARGS = [
  '-c',
  'merge.renames=true',
  '-c',
  'merge.conflictStyle=merge',
  '-c',
  'merge.directoryRenames=conflicts',
]

export type MergeTreeVerdict = 'clean' | 'conflict'

export type MergeTreeOptions = {
  repoRoot: string
  base: string
  head: string
  exec?: Exec
}

/**
 * Local conflict verdict for a PR via `git merge-tree --write-tree --quiet`:
 * no worktree, no index, bare-repo safe, and the same ort machinery as
 * `git merge`. Exit 0 is clean, exit 1 is conflict; any other non-zero exit
 * (a missing ref) is an error, never a verdict.
 */
export async function mergeTreeVerdict(opts: MergeTreeOptions): Promise<MergeTreeVerdict> {
  const run = opts.exec ?? defaultExec
  const cmd = [
    'git',
    ...MERGE_TREE_ARGS,
    'merge-tree',
    '--write-tree',
    '--quiet',
    opts.base,
    opts.head,
  ]
  const result = await run(cmd, { cwd: opts.repoRoot })
  if (result.exitCode === 0) return 'clean'
  if (result.exitCode === 1 && result.stderr === '') return 'conflict'
  throw new CommandError(cmd, result)
}
