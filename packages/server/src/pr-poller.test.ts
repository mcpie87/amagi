import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Config,
  type CreatePrOptions,
  exec,
  execOk,
  type MergeStatus,
  openDatabase,
  PRIMARY_FORGE,
  type PrDriver,
  type PrForge,
  type PrState,
  type PullRequest,
  REWORK_LABEL,
  Store,
} from '@amagi/core'

import { startPrPoller } from './poller.ts'
import { FakeTracker } from './test-util.ts'

class FakePr implements PrDriver {
  state: PrState = 'open'
  labels: string[] = []
  mergeStatus: MergeStatus = 'conflicted'
  readonly calls: number[] = []
  readonly deleted: { remote: string; branch: string }[] = []

  async createPr(_opts: CreatePrOptions): Promise<PullRequest> {
    return { url: 'https://example.com/demo/pull/7', number: 7 }
  }
  async getPr(_cwd: string, number: number): Promise<PrState> {
    this.calls.push(number)
    return this.state
  }
  async getPrLabels(_cwd: string, _number: number): Promise<string[]> {
    return this.labels
  }
  async listOpenPrs(_cwd: string): Promise<never[]> {
    return []
  }
  async getMergeStatus(_cwd: string, _number: number) {
    return this.mergeStatus
  }
  async postComment(_cwd: string, _number: number, _body: string): Promise<void> {}
  async closePr(): Promise<void> {}
  async deleteBranch(_cwd: string, remote: string, branch: string): Promise<void> {
    this.deleted.push({ remote, branch })
  }
}

/** Claims a task and drives it to pr_open with a recorded pr number. */
const openPr = (store: Store, prNumber = 7, worktree = '/wt/bd-1'): void => {
  store.append('bd-1', { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
  store.append('bd-1', { type: 'worktree.created', path: worktree, branch: 'amagi/bd-1-pr-work' })
  store.append('bd-1', {
    type: 'pr.created',
    url: 'https://example.com/demo/pull/7',
    number: prNumber,
  })
  for (const to of ['worktree_ready', 'implementing', 'checks', 'committed', 'pr_open'] as const) {
    store.append('bd-1', { type: 'task.state', from: null, to })
  }
}

/** Routes every PR to `driver` on the origin remote. */
const on =
  (driver: PrDriver): ((prUrl: string | null) => PrForge) =>
  () => ({
    key: PRIMARY_FORGE,
    config: Config.parse({ repo: { baseBranch: 'main', worktreeRoot: '/wt' } }),
    driver,
  })

const pollers: ReturnType<typeof startPrPoller>[] = []

const rig = (state?: PrState) => {
  const store = new Store(openDatabase(':memory:'))
  openPr(store)
  const forge = new FakePr()
  if (state !== undefined) forge.state = state
  return { store, forge, tracker: new FakeTracker() }
}
const start = (store: Store, forge: PrDriver, tracker: FakeTracker, cwd = '/repo') =>
  pollers.push(startPrPoller({ store, forgeFor: on(forge), tracker, cwd, intervalMs: 10 }))
const tmpDirs: string[] = []

afterEach(() => {
  for (const poller of pollers.splice(0)) poller.stop()
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A repo with the task's branch checked out in a worktree, as a runner leaves it. */
async function repoWithWorktree(): Promise<{ repo: string; worktree: string }> {
  const repo = mkdtempSync(join(tmpdir(), 'amagi-repo-'))
  const wtRoot = mkdtempSync(join(tmpdir(), 'amagi-wt-'))
  tmpDirs.push(repo, wtRoot)
  const git = (args: string[], cwd = repo) => execOk(exec, ['git', ...args], { cwd })
  await git(['init', '-q', '-b', 'main', '.'])
  await git(['config', 'user.name', 'Test'])
  await git(['config', 'user.email', 'test@example.com'])
  writeFileSync(join(repo, 'README.md'), '# test\n')
  await git(['add', '.'])
  await git(['commit', '-q', '-m', 'init'])
  const worktree = join(wtRoot, 'bd-1')
  await git(['worktree', 'add', '-q', '-b', 'amagi/bd-1-pr-work', worktree])
  return { repo, worktree }
}

test('a merged pr settles the task as done and closes the tracker issue', async () => {
  const { store, forge, tracker } = rig('merged')

  start(store, forge, tracker, '/repo')
  await Bun.sleep(40)

  expect(forge.calls).toContain(7)
  expect(store.task('bd-1')?.state).toBe('done')
  expect(store.tasks({ states: ['pr_open'] })).toHaveLength(0)
  expect(tracker.closed.map((c) => c.id)).toEqual(['bd-1'])
  expect(tracker.closed[0]?.reason).toBe('PR merged')
  expect(forge.deleted).toEqual([{ remote: 'origin', branch: 'amagi/bd-1-pr-work' }])
})

test('a merged pr stays open locally until the poller can close the tracker issue', async () => {
  const { store, forge, tracker } = rig('merged')
  const close = tracker.close.bind(tracker)
  const firstFailure = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const unsubscribe = store.subscribe((event) => {
    if (event.type === 'task.state' && event.to === 'done') done.resolve()
  })
  let canClose = false
  tracker.close = async (id, reason) => {
    if (!canClose) {
      firstFailure.resolve()
      throw new Error('tracker down')
    }
    await close(id, reason)
  }

  start(store, forge, tracker, '/repo')
  await firstFailure.promise

  expect(store.task('bd-1')?.state).toBe('pr_open')
  expect(tracker.closed).toEqual([])
  expect(forge.deleted).toEqual([])

  canClose = true
  await done.promise
  unsubscribe()

  expect(store.task('bd-1')?.state).toBe('done')
  expect(tracker.closed).toEqual([{ id: 'bd-1', reason: 'PR merged' }])
})

test('a merged pr closes the error tasks filed against it', async () => {
  const { store, forge, tracker } = rig('merged')
  store.append('bd-1', { type: 'retry.filed_as_error', errorTaskId: 'bd-err', reason: 'boom' })
  store.append('bd-1', { type: 'retry.filed_as_error', errorTaskId: 'bd-gone', reason: 'old' })
  tracker.open.add('bd-err')

  start(store, forge, tracker, '/repo')
  await Bun.sleep(40)

  expect(tracker.closed).toEqual([
    { id: 'bd-1', reason: 'PR merged' },
    { id: 'bd-err', reason: 'bd-1 done' },
  ])
})

test('a closed unmerged pr releases the issue and preserves the work for a manual run', async () => {
  const { repo, worktree } = await repoWithWorktree()
  const store = new Store(openDatabase(':memory:'))
  openPr(store, 7, worktree)
  store.append('bd-1', { type: 'pr.status', mergeStatus: 'conflicted' })
  const forge = new FakePr()
  forge.state = 'closed'
  const tracker = new FakeTracker()

  start(store, forge, tracker, repo)
  await Bun.sleep(40)

  expect(store.task('bd-1')).toMatchObject({
    state: 'needs_human',
    statusReason:
      'PR https://example.com/demo/pull/7 closed without merge. Start a new run manually when ready.',
    worktree,
    branch: 'amagi/bd-1-pr-work',
    prNumber: null,
    prUrl: null,
    prMergeStatus: null,
  })
  expect(existsSync(worktree)).toBe(true)
  expect(forge.deleted).toEqual([])
  expect(tracker.released).toEqual(['bd-1'])
  expect(tracker.closed).toEqual([])
  expect(tracker.statuses).toEqual([])
})

test('a pr closed with the legacy done label does not close the issue or its error tasks', async () => {
  const { store, forge, tracker } = rig('closed')
  forge.labels = ['amagi', 'amagi/done']
  store.append('bd-1', { type: 'retry.filed_as_error', errorTaskId: 'bd-err', reason: 'boom' })
  tracker.open.add('bd-err')

  start(store, forge, tracker, '/repo')
  await Bun.sleep(40)

  expect(store.task('bd-1')?.state).toBe('needs_human')
  expect(tracker.released).toEqual(['bd-1'])
  expect(tracker.closed).toEqual([])
  expect(tracker.statuses).toEqual([])
  expect(forge.deleted).toEqual([])
})

test('a pr closed for rework drops the worktree and branch before the next manual run', async () => {
  const { repo, worktree } = await repoWithWorktree()
  const store = new Store(openDatabase(':memory:'))
  openPr(store, 7, worktree)
  const forge = new FakePr()
  forge.state = 'closed'
  forge.labels = [REWORK_LABEL]
  const tracker = new FakeTracker()

  start(store, forge, tracker, repo)
  await Bun.sleep(200)

  const task = store.task('bd-1')
  expect(task?.state).toBe('claimed')
  expect(task?.attempt).toBe(2)
  expect(task?.prNumber).toBeNull()
  expect(existsSync(worktree)).toBe(false)
  expect(forge.deleted).toEqual([{ remote: 'origin', branch: 'amagi/bd-1-pr-work' }])
  expect(tracker.comments.map((c) => c.id)).toEqual(['bd-1'])
  expect(tracker.comments[0]?.body).toContain('https://example.com/demo/pull/7')
  expect(tracker.comments[0]?.body).toContain('Start a new run manually')
  expect(tracker.released).toEqual(['bd-1'])
  expect(tracker.closed).toEqual([])
  expect(tracker.statuses).toEqual([])
})

test('a closed pr whose labels cannot be read stays unsettled', async () => {
  const { store, forge, tracker } = rig('closed')
  forge.getPrLabels = async () => {
    throw new Error('forge down')
  }

  start(store, forge, tracker, '/repo')
  await Bun.sleep(40)

  expect(store.task('bd-1')?.state).toBe('pr_open')
  expect(tracker.statuses).toEqual([])
  expect(tracker.closed).toEqual([])
  expect(tracker.released).toEqual([])
})

test('an open pr keeps the task in pr_open', async () => {
  const { store, tracker } = rig()
  const forge = new FakePr()

  start(store, forge, tracker)
  await Bun.sleep(40)

  expect(store.task('bd-1')?.state).toBe('pr_open')
  expect(store.task('bd-1')?.prMergeStatus).toBe('conflicted')
  expect(forge.deleted).toEqual([])
  expect(tracker.closed).toEqual([])
  expect(tracker.statuses).toEqual([])
})

test('a resolved conflict returns the task to pr_open', async () => {
  for (const from of ['pr_merge_conflict', 'pr_conflict_fixing'] as const) {
    const store = new Store(openDatabase(':memory:'))
    openPr(store)
    store.append('bd-1', { type: 'task.state', from: 'pr_open', to: 'pr_merge_conflict' })
    if (from === 'pr_conflict_fixing') {
      store.append('bd-1', { type: 'task.state', from: 'pr_merge_conflict', to: from })
    }
    const forge = new FakePr()
    forge.mergeStatus = 'mergeable'
    pollers.push(
      startPrPoller({
        store,
        forgeFor: on(forge),
        tracker: new FakeTracker(),
        cwd: '/repo',
        intervalMs: 10,
      }),
    )
    await Bun.sleep(40)

    expect(store.task('bd-1')?.state).toBe('pr_open')
    expect(store.task('bd-1')?.prMergeStatus).toBe('mergeable')
  }
})

test('a merged pr settles a flagged task as done', async () => {
  const { store, forge, tracker } = rig('merged')
  store.append('bd-1', { type: 'task.state', from: 'pr_open', to: 'pr_flagged' })

  start(store, forge, tracker, '/repo')
  await Bun.sleep(40)

  expect(store.task('bd-1')?.state).toBe('done')
  expect(tracker.closed.map((c) => c.id)).toEqual(['bd-1'])
})

test('an unresolvable merge status keeps the task in pr_open without settling it', async () => {
  const { store, tracker } = rig()
  const forge = new FakePr()
  forge.getMergeStatus = async () => {
    throw new Error('forge down')
  }

  start(store, forge, tracker, '/repo')
  await Bun.sleep(40)

  expect(store.task('bd-1')?.state).toBe('pr_open')
  expect(store.task('bd-1')?.prMergeStatus).toBeNull()
})
