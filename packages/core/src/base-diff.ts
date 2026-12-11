import type { Exec } from './exec.ts'

export type PrChange = {
  path: string
  /** NaN when the file is binary. */
  additions: number
  /** NaN when the file is binary. */
  deletions: number
}

/**
 * Resolves the ref the worktree branched from so the PR diff excludes base
 * changes: `<remote>/<base>` when a token fetch happened, else `<base>`.
 */
export async function diffBase(
  run: Exec,
  cwd: string,
  remote: string,
  base: string,
): Promise<string> {
  const tracking = `${remote}/${base}`
  const r = await run(['git', 'rev-parse', '--verify', '--quiet', tracking], { cwd })
  return r.exitCode === 0 ? tracking : base
}

export async function changesSinceBase(
  run: Exec,
  cwd: string,
  remote: string,
  base: string,
): Promise<PrChange[]> {
  const ref = await diffBase(run, cwd, remote, base)
  const r = await run(['git', 'diff', '--numstat', `${ref}...HEAD`], { cwd })
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [additions, deletions, ...rest] = line.split('\t')
      return {
        path: rest.join('\t'),
        additions: Number(additions),
        deletions: Number(deletions),
      }
    })
}
