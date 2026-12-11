import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from './config.ts'
import { type CreatePrOptions, makePrDriver, type PullRequest } from './drivers/pr.ts'
import { exec, execOk } from './exec.ts'
import { materializeNodeDelta, publishNodePullRequest } from './node-publish.ts'
import type { NodeLease } from './node-registry.ts'

let root: string
let base: string
let cwd: string
let config: Config
const branch = 'amagi/bd-1-fixture'
const git = (...args: string[]) =>
  execOk(exec, ['git', '-c', 'commit.gpgSign=false', ...args], { cwd })

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'amagi-node-publish-'))
  cwd = join(root, 'repo')
  mkdirSync(cwd)
  config = Config.parse({ repo: { baseBranch: 'main', worktreeRoot: join(root, 'worktrees') } })
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.name', 'Fixture')
  await git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(cwd, 'story.txt'), 'before\n')
  writeFileSync(join(cwd, 'remove.txt'), 'delete this\n')
  writeFileSync(join(cwd, '.gitattributes'), '*.txt filter=fixture\n')
  await git('add', '--all')
  await git('commit', '-qm', 'Fixture base')
  base = (await git('rev-parse', 'HEAD')).trim()
})

afterEach(() => rmSync(root, { force: true, recursive: true }))

async function materialize(patch: string, target = branch) {
  const pin: NodeLease = {
    nodeId: 'node-test',
    repo: 'repo-one',
    taskId: 'bd-1',
    attempt: 1,
    workerId: 'coding',
    seat: 'test-seat',
    seatKey: 'test-seat',
    workspaceId: 'workspace-1',
    leaseId: 'x'.repeat(43),
    base,
    expiresAt: Date.now() + 60_000,
    epoch: 1,
  }
  return materializeNodeDelta({
    repoRoot: cwd,
    config,
    pin,
    delta: { baseCommit: base, patch },
    taskId: pin.taskId,
    branch: target,
    anyBranch: target !== branch,
    signal: new AbortController().signal,
    assertLive() {},
  })
}

test('imports binary additions and deletions at the pinned base without running Git filters', async () => {
  const bytes = Buffer.from([0, 0xff, 1, 0, 2])
  writeFileSync(join(cwd, 'binary.data'), bytes)
  writeFileSync(join(cwd, 'story.txt'), 'after\n')
  rmSync(join(cwd, 'remove.txt'))
  await git('add', '--all')
  const patch = await git('diff', '--cached', '--binary', '--no-renames')
  const canary = join(root, 'smudge-ran')
  await git('config', 'filter.fixture.smudge', `touch '${canary}'; cat`)
  const published = await materialize(patch)
  try {
    expect(readFileSync(join(published.path, 'binary.data'))).toEqual(bytes)
    expect(readFileSync(join(published.path, 'story.txt'), 'utf8')).toBe('after\n')
    expect(existsSync(join(published.path, 'remove.txt'))).toBe(false)
    expect(existsSync(canary)).toBe(false)
    const commit = await execOk(published.exec, ['git', 'rev-parse', 'HEAD'], {
      cwd: published.path,
    })
    expect(commit.trim()).toBe(base)
  } finally {
    await published.release()
  }
  expect(existsSync(published.path)).toBe(false)
})

test('reuses an existing BRANCH only when its tip is already on a remote', async () => {
  writeFileSync(join(cwd, 'story.txt'), 'after\n')
  await git('add', '--all')
  const patch = await git('diff', '--cached', '--binary', '--no-renames')
  await git('reset', '-q', '--hard')
  await git('commit', '-q', '--allow-empty', '-m', 'Local only')
  await git('branch', 'feature', 'HEAD')
  await git('reset', '-q', '--hard', base)
  await expect(materialize(patch, 'feature')).rejects.toThrow('unpushed commits')
  await git('update-ref', 'refs/remotes/origin/feature', 'feature')
  const published = await materialize(patch, 'feature')
  try {
    expect(readFileSync(join(published.path, 'story.txt'), 'utf8')).toBe('after\n')
  } finally {
    await published.release()
  }
})

test.each(['attributes', 'symlink'] as const)(
  'rejects a node delta with unsafe %s before publication',
  async (kind) => {
    if (kind === 'attributes') writeFileSync(join(cwd, '.gitattributes'), '*.txt -text\n')
    else symlinkSync('../outside', join(cwd, 'link'))
    await git('add', '--all')
    const patch = await git('diff', '--cached', '--binary', '--no-renames')
    await expect(materialize(patch)).rejects.toThrow(
      kind === 'attributes' ? 'protected path' : 'unsupported file mode',
    )
    expect(await git('branch', '--list', branch)).toBe('')
  },
)

test.each([
  'uncertain response',
  'lease revoked after create',
  'lease revoked during lookup',
] as const)('handles %s without writing a second time for the same head', async (scenario) => {
  await git('branch', branch)
  const opts: CreatePrOptions = {
    cwd,
    branch,
    base: 'main',
    remote: 'origin',
    title: 'Fixture',
    body: 'Fixture MR',
    labels: ['amagi'],
  }
  let creates = 0
  let opened: PullRequest | null = null
  let live = true
  const expected = { number: 7, url: 'https://example.invalid/fixture/-/merge_requests/7' }
  const forge = {
    ...makePrDriver('gitlab', 'origin', exec),
    async findPublishedPr(_path: string, branchName: string, baseName: string, head: string) {
      expect([branchName, baseName, head]).toEqual([branch, 'main', base])
      if (opened && scenario === 'lease revoked during lookup') live = false
      return opened
    },
    async createPr(options: CreatePrOptions) {
      options.beforeWrite?.()
      creates++
      opened = expected
      if (scenario === 'lease revoked after create') {
        live = false
        return expected
      }
      throw new Error('Response lost after creation')
    },
  }
  const publish = () =>
    publishNodePullRequest({
      forge,
      opts,
      exec,
      assertLive() {
        if (!live) throw new Error('Lease revoked')
      },
    })
  if (scenario === 'uncertain response') {
    expect(await publish()).toEqual(expected)
    expect(await publish()).toEqual(expected)
  } else {
    await expect(publish()).rejects.toThrow('Lease revoked')
  }
  expect(creates).toBe(1)
})
