import { expect, mock, spyOn, test } from 'bun:test'
import { Config } from './config.ts'
import { ForgeApiError } from './drivers/forge-api.ts'
import { makePrDriver, type PrDriver } from './drivers/pr.ts'
import { prForgeRouter } from './drivers/pr-route.ts'
import { BeadsTracker } from './drivers/tracker/beads.ts'
import { createPrReconciler, reconcilePr } from './reconcile.ts'
import { openDatabase } from './store/db.ts'
import { Store } from './store/store.ts'

test('closed unmerged settlement retries tracker release before detaching the PR', async () => {
  const store = new Store(openDatabase(':memory:'))
  const id = 'bd-1'
  store.append(id, { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
  store.append(id, { type: 'pr.created', url: 'https://example.com/demo/pull/7', number: 7 })
  for (const to of ['worktree_ready', 'implementing', 'checks', 'committed', 'pr_open'] as const) {
    store.append(id, { type: 'task.state', from: null, to })
  }
  const task = store.task(id)
  if (task === null) throw new Error('test task missing')
  const exec = async () => {
    throw new Error('unexpected command during reconciliation')
  }
  const forge = makePrDriver('github', 'origin', exec)
  forge.getPr = async () => 'closed'
  forge.getPrLabels = async () => []
  const close = mock(async () => {})
  const release = mock(async (_id: string): Promise<void> => {
    throw new Error('tracker down')
  })
  const tracker = new BeadsTracker({ cwd: '/repo', exec })
  tracker.close = close
  tracker.release = release

  expect(await reconcilePr(store, forge, tracker, '/repo', 'origin', task)).toBeNull()
  expect(store.task(id)).toMatchObject({ state: 'pr_open', prNumber: 7 })

  release.mockResolvedValue(undefined)
  expect(await reconcilePr(store, forge, tracker, '/repo', 'origin', task)).toEqual({
    taskId: id,
    to: 'needs_human',
  })
  expect(store.task(id)).toMatchObject({ state: 'needs_human', prNumber: null })
  expect(release.mock.calls).toEqual([[id], [id]])
  expect(close).not.toHaveBeenCalled()
})

const githubConfig = Config.parse({
  repo: { baseBranch: 'main', worktreeRoot: '/wt' },
  forge: { kind: 'github', remote: 'origin' },
})

const unexpectedExec = async () => {
  throw new Error('unexpected command during reconciliation')
}

function addOpenPr(store: Store, number: number, repo = 'repo'): string {
  const id = `bd-${number}`
  store.append(id, { type: 'task.claimed', title: 'pr work', tracker: 'beads' })
  store.append(id, {
    type: 'pr.created',
    url: `https://github.com/owner/${repo}/pull/${number}`,
    number,
  })
  for (const to of ['worktree_ready', 'implementing', 'checks', 'committed', 'pr_open'] as const) {
    store.append(id, { type: 'task.state', from: null, to })
  }
  return id
}

test('backs off per forge remote, caps retries, and resets after recovery', async () => {
  const store = new Store(openDatabase(':memory:'))
  const affected = [1, 2, 3].map((number) => addOpenPr(store, number))
  const healthyTask = addOpenPr(store, 4, 'mirror')
  const authError = new ForgeApiError('private response body\nprivate response detail', 401)
  const getPr = mock<PrDriver['getPr']>(async () => {
    throw authError
  })
  const getHealthyPr = mock<PrDriver['getPr']>(async () => 'open')
  const origin = makePrDriver('github', 'origin', unexpectedExec)
  origin.getPr = getPr
  origin.getMergeStatus = async () => 'mergeable'
  const mirror = makePrDriver('github', 'mirror', unexpectedExec)
  mirror.getPr = getHealthyPr
  mirror.getMergeStatus = async () => 'mergeable'
  const cwd = '/repo'
  const remotes = [{ name: 'mirror', url: 'https://github.com/owner/mirror.git' }]
  const forgeFor = prForgeRouter(
    cwd,
    githubConfig,
    origin,
    () => mirror,
    () => remotes,
  )
  const tracker = new BeadsTracker({ cwd, exec: unexpectedExec })
  const intervalMs = 60_000
  let now = 0
  const reconcile = createPrReconciler(store, forgeFor, tracker, cwd, intervalMs, () => now)
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  let sweeps = 0
  async function sweep(minute: number, originCalls: number, warnings: number): Promise<void> {
    now = minute * intervalMs
    await reconcile()
    sweeps += 1
    expect(getPr).toHaveBeenCalledTimes(originCalls)
    expect(getHealthyPr).toHaveBeenCalledTimes(sweeps)
    expect(warn).toHaveBeenCalledTimes(warnings)
  }

  try {
    await sweep(0, 1, 1)
    expect(store.task(healthyTask)?.prMergeStatus).toBe('mergeable')
    await sweep(1, 1, 1)
    await sweep(2, 2, 2)
    await sweep(5, 2, 2)
    await sweep(6, 3, 3)
    await sweep(13, 3, 3)
    await sweep(14, 4, 4)
    await sweep(28, 4, 4)

    getPr.mockResolvedValue('open')
    await sweep(29, 7, 4)
    for (const id of affected) expect(store.task(id)?.prMergeStatus).toBe('mergeable')

    getPr.mockRejectedValue(authError)
    await sweep(30, 8, 5)
    getPr.mockResolvedValue('open')
    await sweep(31, 8, 5)
    await sweep(32, 11, 5)

    for (const args of warn.mock.calls) {
      expect(args.join(' ')).not.toMatch(/[\r\n]|private response/)
    }
  } finally {
    warn.mockRestore()
  }
})

test.each(['getMergeStatus', 'getPrLabels'] as const)(
  'backs off auth failure from %s but continues past a non-auth failure',
  async (read) => {
    const store = new Store(openDatabase(':memory:'))
    for (const number of [1, 2, 3]) addOpenPr(store, number)
    const driver = makePrDriver('github', 'origin', unexpectedExec)
    const state = read === 'getMergeStatus' ? 'open' : 'closed'
    const getPr = mock<PrDriver['getPr']>(async () => state)
    getPr.mockRejectedValueOnce(new ForgeApiError('server error', 500))
    const forbidden = mock(async () => {
      throw new ForgeApiError('forbidden', 403)
    })
    driver.getPr = getPr
    driver[read] = forbidden
    const cwd = '/repo'
    const tracker = new BeadsTracker({ cwd, exec: unexpectedExec })
    const intervalMs = 1_000
    let now = 0
    const reconcile = createPrReconciler(
      store,
      () => ({ key: '', driver, config: githubConfig }),
      tracker,
      cwd,
      intervalMs,
      () => now,
    )
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await reconcile()
      expect(getPr).toHaveBeenCalledTimes(2)
      expect(forbidden).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledTimes(2)

      now += intervalMs
      await reconcile()
      expect(getPr).toHaveBeenCalledTimes(2)
      expect(forbidden).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  },
)
