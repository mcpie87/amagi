import type { Exec } from '../exec.ts'
import type { PrInfo, PrMergeStatus } from '../pr-check.ts'
import type { PrDriver } from './pr.ts'
import {
  cachedPrEndpoint,
  deleteRemoteBranch,
  ensurePrLabel,
  exactPublication,
  forgeClient,
  labelNames,
  publicationBody,
  pushTaskBranch,
  REWORK_LABEL,
  text,
} from './pr-shared.ts'

/**
 * GitHub PRs over the REST API. The repository is the owner/repo path of the
 * forge remote; a missing token fails the first call, naming GH_TOKEN.
 */
export function githubPr(exec: Exec, forgeRemote: string): PrDriver {
  const forge = cachedPrEndpoint('github', forgeRemote, exec)

  const { path: repoPath, api, pages, one: pull } = forgeClient(forge, (r) => `repos/${r}`)

  const comment = async (cwd: string, number: number, body: string): Promise<void> => {
    await api(cwd, 'POST', await repoPath(cwd, `issues/${number}/comments`), { body })
  }

  /** A `ref` or `sha` of the `head` or `base` branch of a pull request, null when absent. */
  function refField(
    item: Record<string, unknown>,
    side: 'head' | 'base',
    field: 'ref' | 'sha',
  ): string | null {
    const value = (item[side] as Record<string, unknown> | null | undefined)?.[field]
    return typeof value === 'string' ? value : null
  }

  /**
   * Maps GitHub's `mergeable` and `mergeable_state` onto the shared shape. Both
   * stay null or unknown while GitHub is still computing them.
   */
  function mergeFields(item: Record<string, unknown>): PrMergeStatus {
    const mergeable =
      item.mergeable === true ? 'MERGEABLE' : item.mergeable === false ? 'CONFLICTING' : 'UNKNOWN'
    const state =
      typeof item.mergeable_state === 'string' ? item.mergeable_state.toUpperCase() : 'UNKNOWN'
    return { mergeable, mergeStateStatus: state }
  }

  function toPrInfo(item: Record<string, unknown>): PrInfo {
    return {
      number: Number(item.number ?? 0),
      title: text(item.title),
      body: text(item.body),
      url: text(item.html_url),
      headRefName: refField(item, 'head', 'ref') ?? '',
      baseRefName: refField(item, 'base', 'ref') ?? '',
      headRefOid: refField(item, 'head', 'sha'),
      ...mergeFields(item),
      createdAt: text(item.created_at),
      updatedAt: text(item.updated_at),
      labels: labelNames(item),
    }
  }

  return {
    async createPr(opts) {
      const { cwd, branch, base, title, labels, beforeWrite, gitExec } = opts
      const { ownerRepo } = await forge(cwd)
      const [owner] = ownerRepo.split('/')
      const body = await publicationBody(ownerRepo, opts)
      await pushTaskBranch(gitExec ?? exec, opts, 'github', async (head) => {
        const open = (
          await pages(
            cwd,
            `repos/${ownerRepo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}`,
          )
        )[0]
        return open === undefined ? null : { number: Number(open.number), url: text(open.html_url) }
      })
      for (const label of [...labels, REWORK_LABEL]) {
        await ensurePrLabel(await forge(cwd), label, beforeWrite)
      }
      const endpoint = await forge(cwd)
      beforeWrite?.()
      const created = (await endpoint.json('POST', `repos/${endpoint.ownerRepo}/pulls`, {
        title,
        body,
        head: branch,
        base,
      })) as Record<string, unknown>
      const number = Number(created.number ?? 0)
      // The pulls create endpoint takes no labels; the issue labels endpoint attaches them.
      const attach = await forge(cwd)
      beforeWrite?.()
      await attach.json('POST', `repos/${attach.ownerRepo}/issues/${number}/labels`, { labels })
      return { url: text(created.html_url), number }
    },
    async getPr(cwd, number) {
      const pr = await pull(cwd, `pulls/${number}`)
      if (pr.merged === true) return 'merged'
      return pr.state === 'closed' ? 'closed' : 'open'
    },
    async getPrLabels(cwd, number) {
      return labelNames(await pull(cwd, `pulls/${number}`))
    },
    async listOpenPrs(cwd) {
      const listed = await pages(cwd, await repoPath(cwd, 'pulls?state=open'))
      // The list omits mergeability, which only the single-PR answer carries. Read one
      // at a time: bursts of concurrent requests trip GitHub's secondary rate limit.
      const prs: PrInfo[] = []
      for (const pr of listed) prs.push(toPrInfo(await pull(cwd, `pulls/${Number(pr.number)}`)))
      return prs
    },
    async findPublishedPr(cwd, branch, base, head) {
      const { ownerRepo, pages } = await forge(cwd)
      const [owner] = ownerRepo.split('/')
      const filters = new URLSearchParams({ state: 'all', head: `${owner}:${branch}`, base })
      const prs = await pages(`repos/${ownerRepo}/pulls?${filters}`)
      return exactPublication(prs, 'github', ownerRepo, branch, base, head)
    },
    // GitHub computes mergeability on first read: the answer stays unknown for a
    // moment, so retry briefly until it resolves.
    async getMergeStatus(cwd, number) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const { mergeable, mergeStateStatus } = mergeFields(await pull(cwd, `pulls/${number}`))
        if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') return 'conflicted'
        if (mergeable === 'MERGEABLE' || mergeStateStatus === 'CLEAN') return 'mergeable'
        if (attempt < 4) await Bun.sleep(1000)
      }
      return 'unknown'
    },
    postComment: comment,
    async closePr(cwd, number, reason) {
      await comment(cwd, number, reason)
      await api(cwd, 'PATCH', await repoPath(cwd, `pulls/${number}`), { state: 'closed' })
    },
    async deleteBranch(cwd, remote, branch) {
      await deleteRemoteBranch(exec, cwd, remote, branch, 'github')
    },
  }
}
