import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lintCommitMessage } from './commit-lint.ts'
import { Config } from './config.ts'
import type { CreatePrOptions, PrComment, PrDriver, PrState, PullRequest } from './drivers/pr.ts'
import type {
  AgentOutcome,
  AgentStartOptions,
  CreateTrackerTask,
  GateRef,
  Harness,
  Question,
  Tracker,
  TrackerCapabilities,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from './drivers/types.ts'
import type { Exec, ExecResult } from './exec.ts'
import {
  isAgentMention,
  listPrMentions,
  type MentionClassified,
  type MentionProgress,
  mentionsPath,
  parseMentionKinds,
  readHandledMentions,
  resolveTaskId,
  respondToMention,
  saveHandledMentions,
  taskIdFromPrTitle,
} from './mentions.ts'
import type { PrInfo } from './pr-check.ts'
import { MAX_EXPLAIN_ANSWER_CHARS } from './prompt.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'

type Call = readonly string[]

function fake(routes: (cmd: Call) => ExecResult | undefined): {
  exec: Exec
  calls: Call[]
  inputs: string[]
} {
  const calls: Call[] = []
  const inputs: string[] = []
  const exec: Exec = async (cmd, opts) => {
    calls.push(cmd)
    if (cmd[1] === 'commit' && opts?.stdin !== undefined) inputs.push(opts.stdin)
    if (cmd.includes('origin/main^{commit}'))
      return { exitCode: 0, stdout: 'base-oid\n', stderr: '' }
    const hit = routes(cmd)
    if (hit) return hit
    if (cmd.includes('get-url') && cmd.includes('--push')) {
      return { exitCode: 0, stdout: 'git@github.com:owner/repo.git\n', stderr: '' }
    }
    if (cmd.includes('--symref'))
      return { exitCode: 0, stdout: 'ref: refs/heads/main\tHEAD\n', stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { exec, calls, inputs }
}

const fail = (stderr: string): ExecResult => ({ exitCode: 1, stdout: '', stderr })

const pr = (over: Partial<PrInfo> = {}): PrInfo => ({
  number: 7,
  title: 'Do the thing',
  body: '',
  url: 'https://github.com/owner/repo/pull/7',
  headRefName: 'amagi/am-1-do-the-thing',
  baseRefName: 'main',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  headRefOid: 'deadbeef',
  createdAt: '2026-09-20T10:00:00Z',
  updatedAt: '2026-09-21T10:00:00Z',
  labels: [],
  ...over,
})

class FakeDriver implements PrDriver {
  comments: PrComment[] = []
  readonly posted: string[] = []

  async createPr(_opts: CreatePrOptions): Promise<PullRequest> {
    throw new Error('unused')
  }
  async getPr(_cwd: string, _number: number): Promise<PrState> {
    return 'open'
  }
  async getPrLabels(_cwd: string, _number: number): Promise<string[]> {
    return []
  }
  async listOpenPrs(_cwd: string): Promise<PrInfo[]> {
    throw new Error('unused')
  }
  async getMergeStatus(_cwd: string, _number: number) {
    return 'mergeable' as const
  }
  async getPrDiff(_cwd: string, _number: number): Promise<string> {
    return ''
  }
  async getPrChanges() {
    return {
      baseSha: 'base-sha',
      headSha: 'head-sha',
      changedFiles: ['src/feature.ts'],
      fileCount: 1,
    }
  }
  async listComments(_cwd: string, _number: number): Promise<PrComment[]> {
    return this.comments
  }
  async postComment(_cwd: string, _number: number, body: string): Promise<void> {
    this.posted.push(body)
  }
  async getPrBody(): Promise<string> {
    return ''
  }
  async updatePr(): Promise<void> {}
  async closePr(): Promise<void> {}
  async addLabel(): Promise<void> {}
  async removeLabel(): Promise<void> {}
  async deleteBranch(): Promise<void> {}
}

class FakeTracker implements Tracker {
  readonly kind = 'fake'
  readonly capabilities: TrackerCapabilities = { create: true, edit: false, dependencies: false }
  readonly leaseTtlMs = 60_000
  readonly comments: Array<[string, string]> = []

  async ready(_limit?: number): Promise<never[]> {
    return []
  }
  async claim(_id?: string): Promise<null> {
    return null
  }
  async get(id: string) {
    return {
      id,
      title: id,
      description: '',
      status: 'open' as TrackerStatus,
      priority: null,
      type: null,
      url: null,
    }
  }
  async createTask(input: CreateTrackerTask): Promise<TrackerTask> {
    return {
      id: 'bd-new',
      title: input.title,
      description: input.description,
      status: 'open',
      priority: null,
      type: null,
      url: null,
    }
  }
  async updateTask(_id: string, _input: UpdateTrackerTask): Promise<TrackerTask> {
    throw new Error('unused')
  }
  async heartbeat(_id: string): Promise<boolean> {
    return true
  }
  async comment(id: string, body: string): Promise<void> {
    this.comments.push([id, body])
  }
  async setStatus(_id: string, _status: TrackerStatus): Promise<void> {}
  async release(_id: string): Promise<void> {}
  async close(_id: string, _reason?: string): Promise<void> {}
  async openGate(_taskId: string, _question: Question): Promise<GateRef> {
    return { id: 'gate', advisory: false }
  }
  async gateResolved(_ref: GateRef): Promise<boolean> {
    return true
  }
  async resolveGate(_ref: GateRef): Promise<void> {}
}

/** Tracker stub recording createTask calls, for the add-a-task response. */
function fakeTracker(create: boolean): Tracker & { created: CreateTrackerTask[] } {
  const capabilities: TrackerCapabilities = { create, edit: false, dependencies: false }
  const tracker = {
    kind: 'fake',
    capabilities,
    created: [] as CreateTrackerTask[],
    async openIds(): Promise<string[]> {
      return []
    },
    async get(): Promise<TrackerTask | null> {
      return null
    },
    async createTask(input: CreateTrackerTask): Promise<TrackerTask> {
      tracker.created.push(input)
      return {
        id: 'bd-new',
        title: input.title,
        description: input.description,
        status: 'open',
        priority: null,
        type: null,
        url: null,
      }
    },
  } as unknown as Tracker & { created: CreateTrackerTask[] }
  return tracker
}

beforeEach(() => {
  delete process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
})

afterEach(() => {
  delete process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
})

const emptyEvents = async function* (): AsyncGenerator<never> {}

function fakeHarness(
  over: Partial<AgentOutcome> = {},
  procOver: { model?: string | null; effort?: string | null } = {},
): Harness {
  const outcome: AgentOutcome = {
    exitCode: 0,
    ok: true,
    sessionId: null,
    summary: 'done',
    usage: null,
    stderr: '',
    ...over,
  }
  const process = {
    pid: -1,
    events: () => emptyEvents(),
    done: Promise.resolve(outcome),
    kill: async () => {},
    model: procOver.model ?? null,
    effort: procOver.effort ?? null,
  }
  return {
    kind: 'fake',
    start: () => process,
    resume: () => process,
    listModels: async () => [],
    listEfforts: async () => [],
  }
}

function summaryHarness(
  summary: string,
  outPath: string,
  over: Partial<AgentOutcome> = {},
): Harness {
  const base = fakeHarness({ summary: 'fix-pr', ...over })
  return {
    ...base,
    start: (opts: AgentStartOptions) => {
      if (opts.cwd !== tmpdir()) writeFileSync(outPath, summary)
      return base.start(opts)
    },
  }
}

function quickTaskHarness(
  result: unknown,
  prompts: string[] = [],
  options: AgentStartOptions[] = [],
): Harness {
  const base = fakeHarness({ summary: 'add-a-task' })
  const draft = fakeHarness({ summary: JSON.stringify(result) })
  return {
    ...base,
    start: (opts: AgentStartOptions) => {
      if (!opts.prompt.startsWith('Draft one issue')) return base.start(opts)
      prompts.push(opts.prompt)
      options.push(opts)
      return draft.start(opts)
    },
  }
}

const config = () =>
  Config.parse({
    repo: { baseBranch: 'main', worktreeRoot: '/wt' },
  })

describe('parseMentionKinds', () => {
  test('recognises each kind, case-insensitively', () => {
    expect(parseMentionKinds('fix-pr')).toEqual(['fix-pr'])
    expect(parseMentionKinds('FIX-PR')).toEqual(['fix-pr'])
    expect(parseMentionKinds('explain')).toEqual(['explain'])
    expect(parseMentionKinds('add-a-task')).toEqual(['add-a-task'])
    expect(parseMentionKinds('flag')).toEqual(['flag'])
    expect(parseMentionKinds('ambiguous')).toEqual(['ambiguous'])
  })

  test('returns every listed kind once, in handler order', () => {
    expect(parseMentionKinds('fix-pr, explain')).toEqual(['explain', 'fix-pr'])
    expect(parseMentionKinds('add-a-task,fix-pr,fix-pr, explain')).toEqual([
      'explain',
      'fix-pr',
      'add-a-task',
    ])
  })

  test('drops unknown items and ambiguous next to a known kind', () => {
    expect(parseMentionKinds('explain, rewrite')).toEqual(['explain'])
    expect(parseMentionKinds('ambiguous, fix-pr')).toEqual(['fix-pr'])
  })

  test('flag runs alone', () => {
    expect(parseMentionKinds('explain, flag, fix-pr')).toEqual(['flag'])
  })

  test('falls back to ambiguous when no item is a known kind', () => {
    expect(parseMentionKinds('')).toEqual(['ambiguous'])
    expect(parseMentionKinds('sure, go ahead')).toEqual(['ambiguous'])
    expect(parseMentionKinds('I would classify this as: fix-pr')).toEqual(['ambiguous'])
    expect(parseMentionKinds('not fix-pr, this is explain')).toEqual(['ambiguous'])
  })
})

describe('handled mentions', () => {
  test('roundtrips through a json file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'amagi-mentions-'))
    try {
      const path = join(dir, 'mentions.json')
      expect(readHandledMentions(path).size).toBe(0)
      saveHandledMentions(path, new Set(['1', '2']))
      expect(readHandledMentions(path)).toEqual(new Set(['1', '2']))
      expect(existsSync(mentionsPath('demo'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('mentionsPath lives under the amagi cache', () => {
    expect(mentionsPath('amagi')).toContain('amagi/mentions/amagi.json')
  })
})

describe('isAgentMention', () => {
  test('matches the handle case-insensitively, ignores the agent itself and non-mentions', () => {
    expect(
      isAgentMention({ id: '1', user: 'bob', body: '@chise-maru fix it' }, 'chise-maru', ['bob']),
    ).toBe(true)
    expect(
      isAgentMention({ id: '2', user: 'alice', body: 'why, @Chise-Maru?' }, 'chise-maru', [
        'alice',
      ]),
    ).toBe(true)
    expect(
      isAgentMention({ id: '3', user: 'chise-maru', body: '@chise-maru self' }, 'chise-maru', [
        'chise-maru',
      ]),
    ).toBe(false)
    expect(
      isAgentMention({ id: '4', user: 'bob', body: 'no mention' }, 'chise-maru', ['bob']),
    ).toBe(false)
    expect(
      isAgentMention({ id: '5', user: 'bob', body: '@chise-maru fix it' }, 'chise-maru', ['Bob']),
    ).toBe(false)
    expect(isAgentMention({ id: '6', user: 'bob', body: '@chise-maru fix it' }, 'chise-maru')).toBe(
      false,
    )
  })

  test('matches the PR #102 relevance question, which is a mention but not a fix request', () => {
    expect(
      isAgentMention(
        {
          id: '5768283300',
          user: 'mcpie87',
          body: '@chise-maru is still change still relevant compared to current repo state?',
        },
        'chise-maru',
        ['mcpie87'],
      ),
    ).toBe(true)
  })
})

describe('listPrMentions', () => {
  test('keeps allowlisted mentions and drops disallowed authors, the agent, and non-mentions', async () => {
    const driver = new FakeDriver()
    driver.comments = [
      { id: '1', user: 'bob', body: '@chise-maru remove this file' },
      { id: '2', user: 'chise-maru', body: '@chise-maru self mention' },
      { id: '3', user: 'bob', body: 'no handle here' },
      { id: '4', user: 'alice', body: 'Why did you add this, @Chise-Maru?' },
      { id: '5', user: 'mallory', body: '@chise-maru please change this' },
    ]
    const mentions = await listPrMentions({
      driver,
      cwd: '/repo',
      pr: pr(),
      handle: 'chise-maru',
      allowedAuthors: ['bob', 'alice'],
    })

    expect(mentions.map((m) => m.id)).toEqual(['1', '4'])
  })

  test('returns no mentions when the allowlist is empty', async () => {
    const driver = new FakeDriver()
    driver.comments = [{ id: '1', user: 'bob', body: '@chise-maru remove this file' }]

    const mentions = await listPrMentions({
      driver,
      cwd: '/repo',
      pr: pr(),
      handle: 'chise-maru',
      allowedAuthors: [],
    })

    expect(mentions).toEqual([])
  })

  test('the omitted configuration defaults the author allowlist to empty', () => {
    expect(config().watchers.mention.allowedAuthors).toEqual([])
  })
})

describe('respondToMention', () => {
  test('a fix-pr mention posts its summary after pushing to the PR head', async () => {
    const order: string[] = []
    const cfg = config()
    cfg.watchers.mention.model = 'gpt-5'
    cfg.watchers.mention.effort = 'high'
    const { exec, calls, inputs } = fake((c) => {
      if (c.includes('reflog')) {
        return { exitCode: 0, stdout: 'aaa checkout: initial\n', stderr: '' }
      }
      if (c[1] === 'status') return { exitCode: 0, stdout: ' M src/fix.ts\n', stderr: '' }
      if (c[1] === 'push') order.push('push')
      return c.includes('rev-parse') ? fail('') : undefined
    })
    const driver = new FakeDriver()
    driver.postComment = async (_cwd, _number, body) => {
      order.push('comment')
      driver.posted.push(body)
    }
    const bypassed: string[][] = []
    let started: AgentStartOptions | undefined
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      mention: { id: '1', user: 'bob', body: 'this logic is wrong' },
      config: cfg,
      driver,
      tracker: new FakeTracker(),
      pr: pr({ body: '**Task:** `am-1`' }),
      exec,
      makeHarnessFn: () => {
        const base = summaryHarness(
          'Fixed the parser edge case.',
          join(tmpdir(), 'amagi-fix-pr-7-1.md'),
        )
        return {
          ...base,
          start: (opts: AgentStartOptions) => {
            started = opts
            return base.start(opts)
          },
        }
      },
      onGitBypassed: (entries) => bypassed.push(entries),
    })

    expect(kinds).toEqual(['fix-pr'])
    const merge = calls.find((call) => call[1] === 'merge' && call.includes('base-oid'))
    expect(merge?.[(merge?.indexOf('-m') ?? -1) + 1]).toContain('[am-1] am-1')
    expect(lintCommitMessage(merge?.[(merge?.indexOf('-m') ?? -1) + 1] ?? '')).toEqual([])
    expect(calls).toContainEqual([
      'git',
      'push',
      'origin',
      'amagi/origin-pr-7-conflict:refs/heads/amagi/am-1-do-the-thing',
    ])
    expect(driver.posted).toEqual([
      '@bob Fixed the parser edge case.\n\n---\n\n<sub>Generated by amagi · claude · gpt-5 · effort high</sub>',
    ])
    expect(order).toEqual(['push', 'comment'])
    expect(calls).toContainEqual(['git', 'commit', '-q', '-F', '-'])
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain('[am-1] am-1')
    expect(inputs[0]).toContain('Fixed the parser edge case.')
    expect(inputs[0]?.trim().split('\n').at(-1)).toMatch(/^Generated by amagi/)
    expect(lintCommitMessage(inputs[0] ?? '')).toEqual([])
    expect(started?.env).toEqual({
      AMAGI_WORKTREE: '/wt/amagi-origin-pr-7',
      AMAGI_REPO_ROOT: '/repo',
    })
    expect(started?.prompt).toContain(
      'then stop. The dispatcher will commit and push your changes.',
    )
    expect(started?.prompt).not.toContain('commit, and stop')
    expect(started?.systemPrompt).toContain(
      'Do not commit or push. The dispatcher commits your changes and pushes them.',
    )
    expect(bypassed).toEqual([])
  })

  test('a fix-pr mention blocked by the tooling guard parks without committing or pushing', async () => {
    const { exec, calls } = fake((command) => {
      if (command[1] === 'diff' && command[2] === '--name-only') {
        return { exitCode: 0, stdout: 'justfile\n', stderr: '' }
      }
      if (command[1] === 'status') return { exitCode: 0, stdout: ' M src/fix.ts\n', stderr: '' }
      return command.includes('rev-parse') ? fail('') : undefined
    })
    const store = new Store(openDatabase(':memory:'))
    store.append('am-1', { type: 'task.claimed', title: 'Do the thing', tracker: 'fake' })
    for (const to of [
      'worktree_ready',
      'implementing',
      'checks',
      'committed',
      'pr_open',
    ] as const) {
      store.append('am-1', { type: 'task.state', from: null, to })
    }
    const driver = new FakeDriver()

    await expect(
      respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr({ body: '**Task:** `am-1`' }),
        mention: { id: 'failed-checks', user: 'bob', body: 'please fix this' },
        config: config(),
        driver,
        tracker: new FakeTracker(),
        store,
        exec,
        makeHarnessFn: () =>
          summaryHarness(
            'Fixed the parser edge case.',
            join(tmpdir(), 'amagi-fix-pr-7-failed-checks.md'),
          ),
      }),
    ).rejects.toThrow(
      'check tooling guard still fails after the repair attempt:\n$ amagi check-tooling guard\nexit 1\ncheck tooling files changed:\njustfile',
    )

    expect(store.task('am-1')?.state).toBe('needs_human')
    expect(
      store
        .events({ taskId: 'am-1' })
        .some((event) => event.type === 'task.state' && event.reason?.includes('justfile')),
    ).toBe(true)
    const checks = store
      .events({ taskId: 'am-1' })
      .filter((event) => event.type === 'checks.finished')
    expect(checks).toHaveLength(2)
    for (const event of checks) {
      expect(event.ok).toBe(false)
      expect(event.results[0]?.command).toBe('amagi check-tooling guard')
    }
    expect(calls).toContainEqual(['git', 'diff', '--name-only', 'base-oid'])
    expect(calls.some((command) => command[1] === 'commit')).toBe(false)
    expect(calls.some((command) => command[1] === 'push')).toBe(false)
    expect(driver.posted).toHaveLength(0)
  })

  test('a fix-pr mention with no tracker uses a lint-clean PR commit message', async () => {
    const { exec, calls, inputs } = fake((c) =>
      c[1] === 'status' ? { exitCode: 0, stdout: ' M src/fix.ts\n', stderr: '' } : undefined,
    )
    await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: 'legacy', user: 'bob', body: 'please fix this' },
      config: config(),
      driver: new FakeDriver(),
      exec,
      makeHarnessFn: () =>
        summaryHarness('Fixed the parser edge case.', join(tmpdir(), 'amagi-fix-pr-7-legacy.md')),
    })

    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain('[pr-7] Respond to review feedback')
    expect(inputs[0]).toContain('Fixed the parser edge case.')
    expect(lintCommitMessage(inputs[0] ?? '')).toEqual([])
    expect(inputs[0]?.trim().split('\n').at(-1)).toBe('Generated by amagi · claude')
    const merge = calls.find((call) => call[1] === 'merge')
    expect(lintCommitMessage(merge?.[(merge?.indexOf('-m') ?? -1) + 1] ?? '')).toEqual([])
  })

  test('does not push a fix-pr run after the agent commits inside the protected worktree', async () => {
    let reflogCalls = 0
    const { exec, calls } = fake((c) => {
      if (c.includes('reflog')) {
        reflogCalls++
        return {
          exitCode: 0,
          stdout:
            reflogCalls === 1
              ? 'aaa checkout: initial\n'
              : 'bbb commit: agent commit\naaa checkout: initial\n',
          stderr: '',
        }
      }
      if (c[1] === 'status') return { exitCode: 0, stdout: '', stderr: '' }
      return undefined
    })
    await expect(
      respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr(),
        mention: { id: 'bypass', user: 'bob', body: 'please fix this' },
        config: config(),
        driver: new FakeDriver(),
        exec,
        makeHarnessFn: () =>
          summaryHarness('Fixed the parser edge case.', join(tmpdir(), 'amagi-fix-pr-7-bypass.md')),
      }),
    ).rejects.toThrow('agent changed HEAD outside the amagi commit path')
    expect(calls.some((call) => call[1] === 'push')).toBe(false)
  })

  test('a clean fix-pr mention posts the reason without committing', async () => {
    const { exec, calls } = fake((c) => (c.includes('rev-parse') ? fail('') : undefined))
    const driver = new FakeDriver()
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: 'clean', user: 'alice', body: 'is this necessary?' },
      config: config(),
      driver,
      exec,
      makeHarnessFn: () =>
        summaryHarness(
          'The existing parser already handles this case.',
          join(tmpdir(), 'amagi-fix-pr-7-clean.md'),
        ),
    })

    expect(kinds).toEqual(['fix-pr'])
    expect(calls.some((c) => c[1] === 'commit')).toBe(false)
    expect(driver.posted).toEqual([
      '@alice No change was made: The existing parser already handles this case.',
    ])
  })

  test('a failed fix push posts no comment', async () => {
    const { exec } = fake((c) => {
      if (c.includes('rev-parse')) return fail('')
      if (c[1] === 'status') return { exitCode: 0, stdout: ' M src/fix.ts\n', stderr: '' }
      if (c[1] === 'push') return fail('push rejected')
      return undefined
    })
    const driver = new FakeDriver()
    await expect(
      respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr(),
        mention: { id: 'push-failed', user: 'bob', body: 'fix this' },
        config: config(),
        driver,
        exec,
        makeHarnessFn: () =>
          summaryHarness(
            'Fixed the parser edge case.',
            join(tmpdir(), 'amagi-fix-pr-7-push-failed.md'),
          ),
      }),
    ).rejects.toThrow()

    expect(driver.posted).toHaveLength(0)
  })

  test('an explain mention posts the agent explanation as a comment', async () => {
    const outPath = join(tmpdir(), `amagi-explain-7-9.md`)
    writeFileSync(outPath, 'Because the old parser dropped unicode.\n')
    const { exec } = fake((c) => (c.includes('rev-parse') ? fail('') : undefined))
    const driver = new FakeDriver()
    const base = fakeHarness({ summary: 'explain' }, { model: 'gpt-5', effort: 'high' })
    const started: AgentStartOptions[] = []
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '9', user: 'bob', body: 'why did you make these changes' },
      config: config(),
      driver,
      exec,
      makeHarnessFn: () => ({
        ...base,
        start: (opts: AgentStartOptions) => {
          started.push(opts)
          return base.start(opts)
        },
      }),
    })

    expect(kinds).toEqual(['explain'])
    expect(started.at(-1)?.env).toEqual({
      AMAGI_WORKTREE: '/wt/amagi-origin-pr-7',
      AMAGI_REPO_ROOT: '/repo',
    })
    expect(driver.posted).toEqual([
      'Because the old parser dropped unicode.\n\n---\n\n<sub>Generated by amagi · claude · gpt-5 · effort high</sub>',
    ])
    expect(existsSync(outPath)).toBe(false)
  })

  test('a verbose answer to an already-resolved question is capped before posting', async () => {
    const outPath = join(tmpdir(), 'amagi-explain-7-resolved.md')
    const driver = new FakeDriver()
    const answer = `Yes, this was already resolved on main in PR #210. ${'Extra implementation details. '.repeat(30)}`
    const base = fakeHarness({ summary: 'explain' })
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: 'resolved', user: 'bob', body: "@chise-maru isn't this already resolved?" },
      config: config(),
      driver,
      exec: fake((cmd) => (cmd.includes('rev-parse') ? fail('') : undefined)).exec,
      makeHarnessFn: () => ({
        ...base,
        start: (opts: AgentStartOptions) => {
          if (opts.cwd !== tmpdir()) writeFileSync(outPath, answer)
          return base.start(opts)
        },
      }),
    })

    const postedAnswer = driver.posted[0]?.split('\n\n---')[0] ?? ''
    expect(kinds).toEqual(['explain'])
    expect(postedAnswer.startsWith('Yes, this was already resolved on main in PR #210.')).toBe(true)
    expect(Array.from(postedAnswer).length).toBeLessThanOrEqual(MAX_EXPLAIN_ANSWER_CHARS)
    expect(postedAnswer.endsWith('…')).toBe(true)
    expect(existsSync(outPath)).toBe(false)
  })

  test('an explain mention reports a conflicted base merge as evidence in the prompt', async () => {
    const outPath = join(tmpdir(), `amagi-explain-7-10.md`)
    writeFileSync(outPath, 'It drifts from base.\n')
    const { exec } = fake((c) => {
      if (c[1] === 'merge-base') return { exitCode: 0, stdout: 'branch-point\n', stderr: '' }
      if (c[1] === 'log') {
        return { exitCode: 0, stdout: 'abc123 Relevant fix landed\n', stderr: '' }
      }
      if (c.includes('rev-parse')) return fail('')
      if (c.includes('merge')) return fail('conflict')
      return undefined
    })
    const driver = new FakeDriver()
    const prompts: string[] = []
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '10', user: 'bob', body: 'is this still relevant?' },
      config: config(),
      driver,
      exec,
      makeHarnessFn: (_cfg) => {
        const base = fakeHarness({ summary: 'explain' })
        return {
          ...base,
          start: (opts: AgentStartOptions) => {
            prompts.push(opts.prompt)
            return base.start(opts)
          },
        }
      },
    })

    expect(kinds).toEqual(['explain'])
    expect(prompts.join('\n')).toContain('does not merge cleanly into this PR')
    expect(prompts.join('\n')).toContain('drift')
    expect(prompts.join('\n')).toContain('abc123 Relevant fix landed')
  })

  test('classification uses the mention watcher harness overrides', async () => {
    const cfg = config()
    cfg.harness.implement.model = 'base-model'
    cfg.watchers.mention.kind = 'codex'
    cfg.watchers.mention.model = 'mention-model'
    cfg.watchers.mention.effort = 'high'
    cfg.watchers.mention.seat = 'mention-seat'
    let startedWith: ReturnType<typeof config>['harness']['implement'] | undefined
    await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: 'watcher-config', user: 'bob', body: 'what should happen?' },
      config: cfg,
      driver: new FakeDriver(),
      makeHarnessFn: (harnessConfig) => {
        startedWith = harnessConfig
        return fakeHarness({ summary: 'ambiguous' })
      },
    })
    expect(startedWith).toMatchObject({
      kind: 'codex',
      model: 'mention-model',
      effort: 'high',
      seat: 'mention-seat',
    })
  })

  test('classification sees the PR body and changes, toolless and outside any checkout', async () => {
    const started: AgentStartOptions[] = []
    const base = fakeHarness({ summary: 'ambiguous' })
    await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr({ body: 'Reverts the earlier parser change.' }),
      mention: { id: 'context', user: 'bob', body: 'is this still relevant?' },
      config: config(),
      driver: new FakeDriver(),
      makeHarnessFn: () => ({
        ...base,
        start: (opts: AgentStartOptions) => {
          started.push(opts)
          return base.start(opts)
        },
      }),
    })

    const classify = started[0]
    expect(classify?.cwd).toBe(tmpdir())
    expect(classify?.permissions).toBe('read-only')
    expect(classify?.allowedTools).toEqual([])
    expect(classify?.prompt).toContain('Reverts the earlier parser change.')
    expect(classify?.prompt).toContain('Base: base-sha')
    expect(classify?.prompt).toContain('Head: head-sha')
    expect(classify?.prompt).toContain('- src/feature.ts')
  })

  test('classification still runs when the forge cannot list the PR changes', async () => {
    const driver = new FakeDriver()
    driver.getPrChanges = async () => {
      throw new Error('forge down')
    }
    const prompts: string[] = []
    const base = fakeHarness({ summary: 'ambiguous' })
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: 'no-changes', user: 'bob', body: 'hm' },
      config: config(),
      driver,
      makeHarnessFn: () => ({
        ...base,
        start: (opts: AgentStartOptions) => {
          prompts.push(opts.prompt)
          return base.start(opts)
        },
      }),
    })

    expect(kinds).toEqual(['ambiguous'])
    expect(prompts[0]).toContain('Base: (unknown)\nHead: deadbeef\nChanged files:\n(none)')
  })

  describe('a mention asking a question and for a change', () => {
    const mention = { id: '11', user: 'bob', body: 'why is this here? also rename it' }
    const harness = (fixOk: boolean, reply = 'fix-pr, explain'): Harness => {
      const classifier = fakeHarness({ summary: reply })
      const explainer = fakeHarness({ summary: 'done' })
      const fixer = fakeHarness(fixOk ? {} : { ok: false, exitCode: 1, stderr: 'boom' })
      return {
        ...classifier,
        start: (opts: AgentStartOptions) => {
          if (opts.cwd === tmpdir()) return classifier.start(opts)
          if (opts.prompt.includes('asked about PR')) {
            writeFileSync(join(tmpdir(), 'amagi-explain-7-11.md'), 'It guards the edge case.')
            return explainer.start(opts)
          }
          writeFileSync(join(tmpdir(), 'amagi-fix-pr-7-11.md'), 'Renamed it.')
          return fixer.start(opts)
        },
      }
    }
    const setup = () => {
      const order: string[] = []
      const { exec } = fake((c) => {
        if (c.includes('reflog'))
          return { exitCode: 0, stdout: 'aaa checkout: initial\n', stderr: '' }
        if (c[1] === 'status') return { exitCode: 0, stdout: ' M src/fix.ts\n', stderr: '' }
        if (c[1] === 'push') order.push('push')
        return c.includes('rev-parse') ? fail('') : undefined
      })
      const driver = new FakeDriver()
      driver.postComment = async (_cwd, _number, body) => {
        order.push(`comment: ${body.split('\n')[0]}`)
      }
      return { order, exec, driver }
    }

    test('explains first, then pushes the fix', async () => {
      const { order, exec, driver } = setup()
      const kinds = await respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr(),
        mention,
        config: config(),
        driver,
        exec,
        makeHarnessFn: () => harness(true),
      })

      expect(kinds).toEqual(['explain', 'fix-pr'])
      expect(order).toEqual([
        'comment: It guards the edge case.',
        'push',
        'comment: @bob Renamed it.',
      ])
    })

    test('a retry after the fix failed keeps the first kinds and skips the explanation', async () => {
      const { order, exec, driver } = setup()
      const handled = new Set<string>()
      let saves = 0
      const respond = (fixOk: boolean, reply?: string) =>
        respondToMention({
          root: '/repo',
          repoName: 'amagi',
          pr: pr(),
          mention,
          config: config(),
          driver,
          exec,
          makeHarnessFn: () => harness(fixOk, reply),
          handled,
          saveHandled: () => saves++,
        })

      await expect(respond(false)).rejects.toThrow('boom')
      expect(handled).toEqual(new Set(['11#kinds=explain,fix-pr', '11#explain']))
      expect(saves).toBe(2)
      // A reclassification would answer only explain and drop the fix.
      expect(await respond(true, 'explain')).toEqual(['explain', 'fix-pr'])

      expect(order.filter((entry) => entry.includes('It guards'))).toHaveLength(1)
      expect(order.at(-1)).toBe('comment: @bob Renamed it.')
    })
  })

  test('an add-a-task mention creates an issue through the tracker and posts its URL', async () => {
    const tracker = fakeTracker(true)
    const driver = new FakeDriver()
    const prompts: string[] = []
    const options: AgentStartOptions[] = []
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '4', user: 'bob', body: 'please track adding tests for this' },
      config: config(),
      driver,
      tracker,
      makeHarnessFn: () =>
        quickTaskHarness(
          {
            status: 'create',
            title: 'Add tests',
            context: 'Requested on PR #7',
            goal: 'Cover the feature',
            scope: 'Add tests',
            assumptions: 'Use Bun',
            acceptance: 'Tests pass',
          },
          prompts,
          options,
        ),
    })

    expect(kinds).toEqual(['add-a-task'])
    expect(tracker.created).toHaveLength(1)
    expect(tracker.created[0]?.description).toContain('## Acceptance\nTests pass')
    expect(prompts[0]).toContain('The service will create it through the configured tracker')
    expect(prompts[0]).toContain('please track adding tests for this')
    expect(options[0]?.permissions).toBe('read-only')
    expect(options[0]?.cwd).toBe(tmpdir())
    expect(driver.posted).toEqual(['@bob Logged this as task bd-new.'])
  })

  test('a materially ambiguous task request asks one focused question without creating an issue', async () => {
    const tracker = fakeTracker(true)
    const driver = new FakeDriver()
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '4', user: 'bob', body: 'please track the migration' },
      config: config(),
      driver,
      tracker,
      makeHarnessFn: () =>
        quickTaskHarness({
          status: 'clarification',
          question: 'Should this migrate the public API or the persisted data format?',
        }),
    })

    expect(kinds).toEqual(['add-a-task'])
    expect(tracker.created).toHaveLength(0)
    expect(driver.posted).toEqual([
      '@bob Should this migrate the public API or the persisted data format?',
    ])
  })

  test('an add-a-task mention without a task-capable tracker explains it cannot', async () => {
    const driver = new FakeDriver()
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '4', user: 'bob', body: 'please track this' },
      config: config(),
      driver,
      tracker: fakeTracker(false),
      makeHarnessFn: () => quickTaskHarness({ status: 'create', title: 'Something' }),
    })

    expect(kinds).toEqual(['add-a-task'])
    expect(driver.posted[0]).toContain("can't create issues")
  })

  test('an ambiguous mention asks for clarification and does not dispatch', async () => {
    const driver = new FakeDriver()
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '3', user: 'bob', body: 'hmm, not sure about this' },
      config: config(),
      driver,
      makeHarnessFn: () => fakeHarness({ summary: 'ambiguous' }),
    })

    expect(kinds).toEqual(['ambiguous'])
    expect(driver.posted).toHaveLength(1)
    expect(driver.posted[0]).toContain('@bob')
    expect(driver.posted[0]).toContain('clarify')
  })

  test('a failed classifier throws so the mention is not marked handled', async () => {
    const driver = new FakeDriver()
    await expect(
      respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr(),
        mention: { id: '1', user: 'bob', body: 'this logic is wrong' },
        config: config(),
        driver,
        makeHarnessFn: () =>
          fakeHarness({
            exitCode: 1,
            ok: false,
            sessionId: null,
            summary: null,
            usage: null,
            stderr: 'boom',
          }),
      }),
    ).rejects.toThrow('boom')
  })

  test('a TAKE DOWN verdict posts the reason on the tracker issue and replies on the PR', async () => {
    const outPath = join(tmpdir(), 'amagi-flag-7-1.md')
    writeFileSync(
      outPath,
      'TAKE DOWN\nThis PR reverses the base behavior and breaks existing callers.\n',
    )
    const { exec } = fake((c) => (c.includes('rev-parse') ? fail('') : undefined))
    const driver = new FakeDriver()
    const tracker = new FakeTracker()
    try {
      const kinds = await respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr({ title: 'am-123: Do the thing' }),
        mention: { id: '1', user: 'bob', body: 'take this PR down' },
        config: config(),
        driver,
        tracker,
        exec,
        makeHarnessFn: () => fakeHarness({ summary: 'flag' }),
      })

      expect(kinds).toEqual(['flag'])
      expect(driver.posted).toEqual([
        'This PR reverses the base behavior and breaks existing callers.',
      ])
      expect(tracker.comments).toEqual([
        ['am-123', 'This PR reverses the base behavior and breaks existing callers.'],
      ])
    } finally {
      rmSync(outPath, { force: true })
    }
    expect(existsSync(outPath)).toBe(false)
  })

  test('a KEEP verdict replies on the PR but does not comment on the tracker', async () => {
    const outPath = join(tmpdir(), 'amagi-flag-7-2.md')
    writeFileSync(outPath, 'KEEP\nThe conflicts are trivial and the PR is fine.\n')
    const { exec } = fake((c) => (c.includes('rev-parse') ? fail('') : undefined))
    const driver = new FakeDriver()
    const tracker = new FakeTracker()
    try {
      const kinds = await respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr({ title: 'am-123: Do the thing' }),
        mention: { id: '2', user: 'bob', body: 'take this PR down' },
        config: config(),
        driver,
        tracker,
        exec,
        makeHarnessFn: () => fakeHarness({ summary: 'flag' }),
      })

      expect(kinds).toEqual(['flag'])
      expect(driver.posted).toEqual(['The conflicts are trivial and the PR is fine.'])
      expect(tracker.comments).toEqual([])
    } finally {
      rmSync(outPath, { force: true })
    }
  })

  test('flag without a tracker or task id still replies on the PR', async () => {
    const outPath = join(tmpdir(), 'amagi-flag-7-3.md')
    writeFileSync(outPath, 'TAKE DOWN\nThe PR duplicates existing functionality.\n')
    const { exec } = fake((c) => (c.includes('rev-parse') ? fail('') : undefined))
    const driver = new FakeDriver()
    try {
      const kinds = await respondToMention({
        root: '/repo',
        repoName: 'amagi',
        pr: pr({ title: 'Not an amagi PR' }),
        mention: { id: '3', user: 'bob', body: 'take this PR down' },
        config: config(),
        driver,
        exec,
        makeHarnessFn: () => fakeHarness({ summary: 'flag' }),
      })

      expect(kinds).toEqual(['flag'])
      expect(driver.posted).toEqual(['The PR duplicates existing functionality.'])
    } finally {
      rmSync(outPath, { force: true })
    }
  })
})

describe('taskIdFromPrTitle', () => {
  test('extracts the amagi task id from a PR title', () => {
    expect(taskIdFromPrTitle('[am-544] PR titles should use task code')).toBe('am-544')
    expect(taskIdFromPrTitle('[am-3b8.2] Schema-constrained review')).toBe('am-3b8.2')
    expect(taskIdFromPrTitle('am-544: PR titles should use task code')).toBe('am-544')
    expect(taskIdFromPrTitle('am-3b8.2: Schema-constrained review')).toBe('am-3b8.2')
    expect(taskIdFromPrTitle('Do the thing')).toBeNull()
  })
})

describe('resolveTaskId', () => {
  test('prefers the amagi-task body trailer over everything else', async () => {
    const tracker = new FakeTracker()
    const taskId = await resolveTaskId(
      pr({ title: 'Not an amagi PR', headRefName: 'feature/manual', body: 'amagi-task: am-9ml' }),
      tracker,
    )
    expect(taskId).toBe('am-9ml')
  })

  test('falls back to the branch name matched against the tracker open ids', async () => {
    const tracker = Object.assign(new FakeTracker(), {
      async openIds() {
        return ['am-3b8', 'am-9ml']
      },
    })
    const taskId = await resolveTaskId(
      pr({
        title: 'Not an amagi PR',
        body: '',
        headRefName: 'amagi/am-3b8-schema-constrained-review',
      }),
      tracker,
    )
    expect(taskId).toBe('am-3b8')
  })

  test('falls back to the PR title when the body and branch name give nothing', async () => {
    const tracker = new FakeTracker()
    const taskId = await resolveTaskId(
      pr({ title: '[am-123] Do the thing', body: '', headRefName: 'amagi/am-1-do-the-thing' }),
      tracker,
    )
    expect(taskId).toBe('am-123')
  })

  test('is null when no source names a task', async () => {
    const tracker = new FakeTracker()
    const taskId = await resolveTaskId(
      pr({ title: 'Not an amagi PR', body: '', headRefName: 'feature/manual' }),
      tracker,
    )
    expect(taskId).toBeNull()
  })
})

describe('respondToMention progress', () => {
  test('reports live progress with phases, tool use, and usage', async () => {
    async function* events() {
      yield { kind: 'tool_use' as const, name: 'bun test', input: {} }
      yield {
        kind: 'usage' as const,
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 20,
        costUsd: 0.01,
      }
    }
    const proc = {
      pid: -1,
      events: () => events(),
      done: Promise.resolve({
        exitCode: 0,
        ok: true,
        sessionId: null,
        summary: 'explain',
        usage: null,
        stderr: '',
      } satisfies AgentOutcome),
      kill: async () => {},
      model: null,
      effort: null,
    }
    const outPath = join(tmpdir(), `amagi-explain-7-9.md`)
    writeFileSync(outPath, 'Because the old parser dropped unicode.\n')
    const driver = new FakeDriver()
    const progress: MentionProgress[] = []
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '9', user: 'bob', body: 'why did you make these changes' },
      config: config(),
      driver,
      exec: fake((c) => (c.includes('rev-parse') ? fail('') : undefined)).exec,
      makeHarnessFn: () => ({
        kind: 'fake',
        start: () => proc,
        resume: () => proc,
        listModels: async () => [],
        listEfforts: async () => [],
      }),
      onProgress: (p) => progress.push(p),
    })

    expect(kinds).toEqual(['explain'])
    const phases = progress.map((p) => p.phase)
    expect(phases).toContain('classifying')
    expect(phases).toContain('explaining')
    expect(progress.some((p) => p.tool === 'bun test')).toBe(true)
    expect(progress.some((p) => p.usage?.inputTokens === 100)).toBe(true)
    for (const p of progress) {
      expect(p.phaseMs).toBeGreaterThanOrEqual(0)
      expect(p.totalMs).toBeGreaterThanOrEqual(p.phaseMs)
    }
  })

  test('reports the chosen kind and the raw classifier reply', async () => {
    const reply = "Hmm, I'd say this is ambiguous, please clarify"
    const proc = {
      pid: -1,
      events: async function* () {},
      done: Promise.resolve({
        exitCode: 0,
        ok: true,
        sessionId: null,
        summary: reply,
        usage: null,
        stderr: '',
      } satisfies AgentOutcome),
      kill: async () => {},
      model: null,
      effort: null,
    }
    const driver = new FakeDriver()
    const classified: MentionClassified[] = []
    const kinds = await respondToMention({
      root: '/repo',
      repoName: 'amagi',
      pr: pr(),
      mention: { id: '9', user: 'bob', body: 'what should I do with this?' },
      config: config(),
      driver,
      exec: fake((c) => (c.includes('rev-parse') ? fail('') : undefined)).exec,
      makeHarnessFn: () => ({
        kind: 'fake',
        start: () => proc,
        resume: () => proc,
        listModels: async () => [],
        listEfforts: async () => [],
      }),
      onClassified: (c) => classified.push(c),
    })

    expect(kinds).toEqual(['ambiguous'])
    expect(classified).toEqual([{ kinds: ['ambiguous'], reply }])
  })
})
