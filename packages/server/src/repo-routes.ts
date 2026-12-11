import {
  errMsg,
  PR_TASK_STATES,
  type PrForge,
  type PrInfo,
  type ReadyTask,
  type RegistryEntry,
  type Workspaces,
} from '@amagi/core'
import { Hono } from 'hono'
import { resolveWorkspace, valid } from './route-utils.ts'
import { RepoCommitParam, RepoParam, RepoRegisterBody } from './schemas.ts'

function gitOutput(root: string, args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString().trim() || 'git command failed')
  }
  return result.stdout.toString()
}

export function createRepoRoutes({
  workspaces,
  syncRunners,
  runnerFor,
}: {
  workspaces: Workspaces
  syncRunners?: (() => void) | undefined
  runnerFor: (repo: string) => import('@amagi/core').RunServiceApi | undefined
}) {
  return new Hono()
    .get('/api/repos', (c) =>
      c.json(
        workspaces.list().map(({ key, name, path, workers, watchers }) => ({
          key,
          name,
          path,
          workers,
          watchers,
        })),
      ),
    )

    .get('/api/repos/readiness', async (c) => {
      const out = []
      for (const entry of workspaces.list()) {
        const { key, path } = entry
        try {
          out.push([key, { path, ready: await workspaces.diagnose(entry) }] as const)
        } catch (err) {
          out.push([
            key,
            { path, ready: [{ name: 'workspace', ok: false, detail: errMsg(err) }] },
          ] as const)
        }
      }
      return c.json(Object.fromEntries(out))
    })

    .get('/api/repos/:repo/git/log', valid('param', RepoParam), (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      try {
        const output = gitOutput(ws.root, ['log', '-100', '--format=%H%x00%s%x00%ct%x1e'])
        const commits = output
          .split('\x1e')
          .map((record) => record.trim())
          .filter(Boolean)
          .map((record) => {
            const [hash, title, timestamp] = record.split('\x00')
            return { hash, title, timestamp: Number(timestamp) }
          })
        return c.json({ commits })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 500)
      }
    })

    .get('/api/repos/:repo/git/commits/:hash', valid('param', RepoCommitParam), (c) => {
      const { repo, hash } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      try {
        const resolved = gitOutput(ws.root, ['rev-parse', '--verify', `${hash}^{commit}`]).trim()
        const [title, timestamp, authorName, authorEmail, ...bodyParts] = gitOutput(ws.root, [
          'show',
          '-s',
          '--format=%s%x00%ct%x00%an%x00%ae%x00%b',
          resolved,
        ]).split('\x00')
        const parents = gitOutput(ws.root, ['show', '-s', '--format=%P', resolved]).trim()
        const patch =
          parents === ''
            ? gitOutput(ws.root, [
                'diff-tree',
                '--root',
                '--no-commit-id',
                '-p',
                '--no-renames',
                '-r',
                resolved,
              ])
            : gitOutput(ws.root, [
                'diff',
                '--no-ext-diff',
                '--no-renames',
                `${resolved}^`,
                resolved,
                '--',
              ])
        return c.json({
          hash: resolved,
          title,
          timestamp: Number(timestamp),
          author: authorEmail === '' ? authorName : `${authorName} <${authorEmail}>`,
          message: bodyParts.join('\x00').trim(),
          patch,
        })
      } catch (err) {
        return c.json({ error: errMsg(err) }, 404)
      }
    })

    .post('/api/repos', valid('json', RepoRegisterBody), async (c) => {
      const { path, key } = c.req.valid('json')
      let entry: RegistryEntry
      try {
        entry = workspaces.add(path, key)
      } catch (err) {
        return c.json({ error: errMsg(err) }, 400)
      }
      syncRunners?.()
      const ready = await workspaces.diagnose(entry)
      return c.json({ ...entry, ready }, 201)
    })

    .delete('/api/repos/:repo', valid('param', RepoParam), (c) => {
      const repo = c.req.valid('param').repo
      if (!workspaces.remove(repo)) {
        return c.json({ error: `unknown repository ${repo}` }, 404)
      }
      syncRunners?.()
      return c.json({ ok: true })
    })

    .get('/api/repos/:repo/ready', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const entry = workspaces.list().find((e) => e.key === repo)
      if (!entry) return c.json({ error: `unknown repository ${repo}` }, 404)
      return c.json(await workspaces.diagnose(entry))
    })

    .get('/api/repos/:repo/ready-queue', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const service = runnerFor(repo)
      // The tracker orders the queue FCFS (bd ready --sort oldest).
      const ready: ReadyTask[] = (await ws.tracker.ready(0)).map((task) => {
        const claimSkip = service?.claimSkip?.(task.id) ?? null
        return claimSkip === null ? task : { ...task, claimSkip }
      })
      return c.json(ready)
    })

    .get('/api/repos/:repo/mergeable-prs', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      if (ws.forge === null) {
        return c.json({ error: `forge driver unavailable for ${repo}` }, 501)
      }
      const forges = new Map<string, PrForge>()
      if (ws.prForge !== null) {
        const selected = ws.prForge(null)
        forges.set(selected.key, selected)
        for (const task of ws.store.tasks({ states: PR_TASK_STATES })) {
          const attached = ws.prForge(task.prUrl)
          forges.set(attached.key, attached)
        }
      }
      const drivers = forges.size === 0 ? [ws.forge] : [...forges.values()].map((f) => f.driver)
      const results = await Promise.allSettled(drivers.map((driver) => driver.listOpenPrs(ws.root)))
      const open: PrInfo[] = []
      for (const result of results) {
        if (result.status === 'fulfilled') open.push(...result.value)
        else console.warn(`mergeable PR refresh: ${errMsg(result.reason)}`)
      }
      if (results.every((result) => result.status === 'rejected')) {
        throw new Error('mergeable PR refresh failed on every forge')
      }
      return c.json({
        prs: open.filter((p) => p.mergeable === 'MERGEABLE' || p.mergeStateStatus === 'CLEAN'),
      })
    })

    .get('/api/repos/:repo/open-prs', valid('param', RepoParam), async (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      if (ws.forge === null) {
        return c.json({ error: `forge driver unavailable for ${repo}` }, 501)
      }
      return c.json({ prs: await ws.forge.listOpenPrs(ws.root) })
    })
}
