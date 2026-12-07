import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { errMsg } from './errors.ts'
import type { CheckResult } from './events.ts'
import type { Exec } from './exec.ts'

const CHECK_TOOLING = /(?:^|\/)(?:justfile|bunfig\.toml|biome[^/]*\.jsonc?|tsconfig[^/]*\.json)$/i
const CHECK_SCRIPT = /^scripts\/lint-commits\.ts$/i
const PACKAGE_JSON = /(?:^|\/)package\.json$/i

function scripts(content: string | undefined): unknown {
  return content === undefined ? undefined : (JSON.parse(content) as { scripts?: unknown }).scripts
}

function readPackage(cwd: string, path: string): string | undefined {
  const file = join(cwd, path)
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}

/** Check tooling changed since the task branched, including checkpoint commits. */
export async function changedCheckTooling(
  cwd: string,
  run: Exec,
  baseRef: string,
  preparedMerge = false,
  readCurrent?: typeof readPackage,
): Promise<string[]> {
  const common = preparedMerge
    ? { exitCode: 0, stdout: baseRef }
    : await run(['git', 'merge-base', baseRef, 'HEAD'], { cwd })
  const base = common.stdout.trim()
  if (common.exitCode !== 0 || base === '') {
    throw new Error('could not resolve the task base for check tooling')
  }
  const paths = readCurrent === undefined ? [] : ['-z']
  const separator = readCurrent === undefined ? '\n' : '\0'
  const [tracked, untracked, baseFiles] = await Promise.all([
    run(
      [
        'git',
        'diff',
        '--name-only',
        ...(readCurrent === undefined ? [] : ['--no-renames']),
        ...paths,
        base,
      ],
      { cwd },
    ),
    run(['git', 'ls-files', '--others', '--exclude-standard', ...paths], { cwd }),
    run(['git', 'ls-tree', '-r', '--name-only', ...paths, base], { cwd }),
  ])
  if (tracked.exitCode !== 0 || untracked.exitCode !== 0 || baseFiles.exitCode !== 0) {
    throw new Error('could not inspect worktree changes for check tooling')
  }
  const existing = new Set(baseFiles.stdout.split(separator))
  const changed = new Set<string>()
  for (const path of new Set(`${tracked.stdout}${separator}${untracked.stdout}`.split(separator))) {
    if (path === '') continue
    if (CHECK_TOOLING.test(path) || CHECK_SCRIPT.test(path)) {
      changed.add(path)
      continue
    }
    if (!PACKAGE_JSON.test(path)) continue
    let before: string | undefined
    if (existing.has(path)) {
      const original = await run(['git', 'show', `${base}:${path}`], { cwd })
      if (original.exitCode !== 0)
        throw new Error(`could not inspect base check scripts in ${path}`)
      before = original.stdout
    }
    if (!isDeepStrictEqual(scripts(before), scripts((readCurrent ?? readPackage)(cwd, path)))) {
      changed.add(path)
    }
  }
  return [...changed].sort()
}

export async function checkWorktreeTooling(
  exec: Exec,
  cwd: string,
  baseRef: string,
  preparedMerge = false,
  readCurrent?: typeof readPackage,
): Promise<CheckResult[]> {
  try {
    const changed = await changedCheckTooling(cwd, exec, baseRef, preparedMerge, readCurrent)
    if (changed.length === 0) return []
    return [
      {
        command: 'amagi check-tooling guard',
        exitCode: 1,
        output: `check tooling files changed:\n${changed.join('\n')}`,
      },
    ]
  } catch (error) {
    return [{ command: 'amagi check-tooling guard', exitCode: 1, output: errMsg(error) }]
  }
}
