import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec, execOk } from './exec.ts'
import { saveRegistry } from './registry.ts'
import { listWorktrees, removeWorktreeGit } from './test-util.ts'
import {
  branchName,
  createWorktree,
  type SetupReport,
  slugify,
  worktreeDirName,
} from './worktree.ts'

describe('slugify', () => {
  test.each([
    ['Add an SSE endpoint to the dashboard server', 'add-an-sse-endpoint-to'],
    ['Fix: worktree/branch naming (again!)', 'fix-worktree-branch-naming-again'],
    ['Popraw obsługę błędów sieci', 'popraw-obsluge-bledow-sieci'],
    ['???', 'task'],
    ['', 'task'],
  ])('slugify %j', (title, slug) => {
    expect(slugify(title)).toBe(slug)
  })

  test('branch and directory names embed the task id', () => {
    expect(branchName('bd-a1b2', 'Add SSE endpoint')).toBe('amagi/bd-a1b2-add-sse-endpoint')
    expect(worktreeDirName('amagi', 'bd-a1b2', 'Add SSE endpoint')).toBe(
      'amagi-bd-a1b2-add-sse-endpoint',
    )
  })
})

describe('createWorktree', () => {
  let repo: string
  let wtRoot: string

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), 'amagi-repo-'))
    wtRoot = mkdtempSync(join(tmpdir(), 'amagi-wt-'))
    await execOk(exec, ['git', 'init', '-q', '-b', 'main', '.'], { cwd: repo })
    await execOk(exec, ['git', 'config', 'user.name', 'Test'], { cwd: repo })
    await execOk(exec, ['git', 'config', 'user.email', 'test@example.com'], { cwd: repo })
    writeFileSync(join(repo, 'README.md'), '# test\n')
    await execOk(exec, ['git', 'add', '.'], { cwd: repo })
    await execOk(exec, ['git', 'commit', '-q', '-m', 'init'], { cwd: repo })
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(wtRoot, { recursive: true, force: true })
  })

  const create = (extra: Partial<Parameters<typeof createWorktree>[0]> = {}) =>
    createWorktree({
      repoRoot: repo,
      repoName: 'amagi',
      taskId: 'bd-a1b2',
      title: 'Add SSE endpoint',
      baseBranch: 'main',
      worktreeRoot: wtRoot,
      ...extra,
    })

  test('creates a branch and a checked out directory', async () => {
    const wt = await create()
    expect(wt.branch).toBe('amagi/bd-a1b2-add-sse-endpoint')
    expect(existsSync(join(wt.path, 'README.md'))).toBe(true)
    expect((await listWorktrees(repo)).map((w) => w.branch)).toContain(wt.branch)
  })

  test('is idempotent so a crashed run can resume', async () => {
    const first = await create()
    writeFileSync(join(first.path, 'progress.txt'), 'half done\n')
    const second = await create()
    expect(second).toEqual(first)
    expect(existsSync(join(first.path, 'progress.txt'))).toBe(true)
  })

  test('adopts an existing branch instead of failing', async () => {
    await execOk(exec, ['git', 'branch', 'amagi/bd-a1b2-add-sse-endpoint'], { cwd: repo })
    const wt = await create()
    expect(existsSync(wt.path)).toBe(true)
  })

  test('re-adds after the worktree dir is wiped and prunes the stale registration', async () => {
    const first = await create()
    rmSync(first.path, { recursive: true, force: true })
    const second = await create()
    expect(second).toEqual(first)
    expect(existsSync(first.path)).toBe(true)
    expect((await listWorktrees(repo)).map((w) => w.path)).toContain(first.path)
  })

  test('runs the setup command inside the worktree, not the repo', async () => {
    const wt = await create({ setupCmd: 'pwd > where.txt' })
    const where = await Bun.file(join(wt.path, 'where.txt')).text()
    expect(where.trim()).toContain('bd-a1b2')
    expect(existsSync(join(repo, 'where.txt'))).toBe(false)
  })

  test('a failing setup command is reported, then thrown', async () => {
    const reports: SetupReport[] = []
    const started: string[] = []
    await expect(
      create({
        setupCmd: 'echo resolving; echo no lockfile >&2; exit 3',
        onSetupStarted: (command) => started.push(command),
        onSetupFinished: (report) => reports.push(report),
      }),
    ).rejects.toThrow()
    expect(started).toEqual(['echo resolving; echo no lockfile >&2; exit 3'])
    expect(reports).toHaveLength(1)
    expect(reports[0]?.exitCode).toBe(3)
    expect(reports[0]?.output).toContain('resolving')
    expect(reports[0]?.output).toContain('no lockfile')
    expect(reports[0]?.durationMs).toBeGreaterThanOrEqual(0)
  })

  const failingSetup = () => create({ setupCmd: 'exit 3' })

  test('a failing setup removes the worktree and branch it added', async () => {
    await expect(failingSetup()).rejects.toThrow()
    expect(existsSync(join(wtRoot, worktreeDirName('amagi', 'bd-a1b2', 'Add SSE endpoint')))).toBe(
      false,
    )
    expect(await listWorktrees(repo)).toHaveLength(1)
    const branch = await exec(
      ['git', 'rev-parse', '--verify', '--quiet', 'refs/heads/amagi/bd-a1b2-add-sse-endpoint'],
      { cwd: repo },
    )
    expect(branch.exitCode).not.toBe(0)
  })

  test('a failing setup keeps an adopted branch and worktree', async () => {
    await execOk(exec, ['git', 'branch', 'amagi/bd-a1b2-add-sse-endpoint'], { cwd: repo })
    await expect(failingSetup()).rejects.toThrow()
    await execOk(exec, ['git', 'rev-parse', '--verify', 'amagi/bd-a1b2-add-sse-endpoint'], {
      cwd: repo,
    })

    const wt = await create()
    await expect(failingSetup()).rejects.toThrow()
    expect(existsSync(wt.path)).toBe(true)
  })

  test('removal detaches the worktree', async () => {
    const wt = await create()
    await removeWorktreeGit(repo, wt.path, { force: true })
    expect(existsSync(wt.path)).toBe(false)
    expect((await listWorktrees(repo)).map((w) => w.path)).not.toContain(wt.path)
  })

  describe('persona', () => {
    let home: string
    const savedXdg = process.env.XDG_CONFIG_HOME

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'amagi-home-'))
      process.env.XDG_CONFIG_HOME = home
      const dir = join(home, 'git', 'personas')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'agent.gitconfig'),
        '[user]\n  name = Chise\n  email = chise@example.com\n',
      )
    })

    afterEach(() => {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = savedXdg
      rmSync(home, { recursive: true, force: true })
    })

    test('scopes the persona to the worktree, leaving the repo identity alone', async () => {
      const wt = await create({ persona: 'agent' })
      writeFileSync(join(wt.path, 'work.txt'), 'x\n')
      await execOk(exec, ['git', 'add', '-A'], { cwd: wt.path })
      await execOk(exec, ['git', 'commit', '-q', '-m', 'work'], { cwd: wt.path })
      expect(
        (await exec(['git', 'log', '-1', '--format=%an <%ae>'], { cwd: wt.path })).stdout.trim(),
      ).toBe('Chise <chise@example.com>')
      expect(
        (await exec(['git', 'log', '-1', '--format=%an <%ae>'], { cwd: repo })).stdout.trim(),
      ).toBe('Test <test@example.com>')
    })

    test('a missing persona fails loudly', async () => {
      expect(create({ persona: 'nobody' })).rejects.toThrow(/persona not found/)
    })

    test('registry identity overrides the repo persona and stays out of shared config', async () => {
      const state = mkdtempSync(join(tmpdir(), 'amagi-state-'))
      const previousRegistry = process.env.AMAGI_REGISTRY
      const previousStateHome = process.env.XDG_STATE_HOME
      process.env.AMAGI_REGISTRY = join(state, 'registry.json')
      process.env.XDG_STATE_HOME = state
      try {
        saveRegistry(
          [
            {
              key: 'amagi',
              name: 'amagi',
              path: repo,
              workers: true,
              watchers: true,
              gitIdentity: {
                mode: 'inline',
                value: '[user]\n\tname = Registry identity\n\temail = registry@example.com\n',
              },
            },
          ],
          process.env.AMAGI_REGISTRY,
        )
        const wt = await create({
          taskId: 'bd-registry-identity',
          title: 'Registry identity',
          persona: 'agent',
        })
        writeFileSync(join(wt.path, 'identity.txt'), 'identity\n')
        await execOk(exec, ['git', 'add', '-A'], { cwd: wt.path })
        await execOk(exec, ['git', 'commit', '-q', '-m', 'identity'], { cwd: wt.path })
        expect(
          (await exec(['git', 'log', '-1', '--format=%an <%ae>'], { cwd: wt.path })).stdout.trim(),
        ).toBe('Registry identity <registry@example.com>')
        expect(
          (
            await exec(['git', 'config', '--local', '--get', 'user.name'], { cwd: repo })
          ).stdout.trim(),
        ).toBe('Test')
      } finally {
        if (previousRegistry === undefined) delete process.env.AMAGI_REGISTRY
        else process.env.AMAGI_REGISTRY = previousRegistry
        if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
        else process.env.XDG_STATE_HOME = previousStateHome
        rmSync(state, { recursive: true, force: true })
      }
    })
  })
})
