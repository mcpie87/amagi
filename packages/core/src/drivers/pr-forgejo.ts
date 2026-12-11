import type { Exec } from '../exec.ts'
import { mergeTreeVerdict, type PrInfo, type PrMergeStatus } from '../pr-check.ts'
import { forgeToken, gitTokenConfig } from './forge-cred.ts'
import type { PrDriver } from './pr.ts'
import {
  cachedPrEndpoint,
  deleteRemoteBranch,
  ensurePrLabel,
  exactPublication,
  forgeClient,
  labelNames,
  mergeVerdict,
  publicationBody,
  pushTaskBranch,
  REWORK_LABEL,
  text,
} from './pr-shared.ts'

/** Forgejo PRs over the REST API. The repository is the owner/repo path of the forge remote. */
export function forgejoPr(exec: Exec, forgeRemote: string): PrDriver {
  const forge = cachedPrEndpoint('forgejo', forgeRemote, exec)

  const client = forgeClient(forge, (r) => `repos/${r}`)
  const pages = client.pages
  const api = async (
    cwd: string,
    method: string,
    rest: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> =>
    ((await client.api(cwd, method, await client.path(cwd, rest), body)) ?? {}) as Record<
      string,
      unknown
    >

  const refName = (branch: unknown): string => {
    if (typeof branch !== 'object' || branch === null) return ''
    const ref = (branch as { ref?: unknown }).ref
    return typeof ref === 'string' ? ref : ''
  }

  const headOid = (branch: unknown): string | null => {
    if (typeof branch !== 'object' || branch === null) return null
    const sha = (branch as { sha?: unknown }).sha
    return typeof sha === 'string' ? sha : null
  }

  /**
   * Maps Forgejo's bool `mergeable` onto the shared shape. Forgejo also answers
   * false while it is still checking, after a failed check and for every draft,
   * so false counts as a conflict only on a non-draft PR whose head and base a
   * local merge-tree finds conflicting; otherwise it is unknown.
   */
  async function mergeFields(cwd: string, item: Record<string, unknown>): Promise<PrMergeStatus> {
    if (item.mergeable === true) return { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }
    const unknown = { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }
    const head = headOid(item.head)
    const base = headOid(item.base)
    if (item.mergeable !== false || item.draft === true || head === null || base === null) {
      return unknown
    }
    // A sha not fetched locally makes merge-tree fail: no verdict, not a conflict.
    const verdict = await mergeTreeVerdict({ repoRoot: cwd, base, head, exec }).catch(() => null)
    return verdict === 'conflict'
      ? { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }
      : unknown
  }

  /**
   * Fetches the base branch of every PR mergeFields will run merge-tree on
   * whose base commit is not local yet, so a base moved on the forge still
   * gets a verdict. Best effort: a failed fetch leaves the PR unknown.
   */
  async function fetchBases(cwd: string, prs: Array<Record<string, unknown>>): Promise<void> {
    const missing = new Set<string>()
    for (const pr of prs) {
      const sha = headOid(pr.base)
      const ref = refName(pr.base)
      if (pr.mergeable !== false || pr.draft === true || sha === null || ref === '') continue
      const has = await exec(['git', 'cat-file', '-e', `${sha}^{commit}`], { cwd })
      if (has.exitCode !== 0) missing.add(ref)
    }
    if (missing.size === 0) return
    const auth = await gitTokenConfig(exec, cwd, forgeRemote, forgeToken('forgejo', cwd), 'forgejo')
    await exec(
      ['git', 'fetch', '--no-tags', forgeRemote, ...[...missing].map((ref) => `refs/heads/${ref}`)],
      { cwd, env: auth },
    )
  }

  async function listOpenPrs(cwd: string): Promise<PrInfo[]> {
    const raw = await pages(cwd, await client.path(cwd, 'pulls?state=open'))
    await fetchBases(cwd, raw)
    return Promise.all(
      raw.map(async (item) => ({
        number: Number(item.number ?? 0),
        title: text(item.title),
        body: text(item.body),
        url: text(item.html_url),
        headRefName: refName(item.head),
        baseRefName: refName(item.base),
        headRefOid: headOid(item.head),
        ...(await mergeFields(cwd, item)),
        createdAt: text(item.created_at),
        updatedAt: text(item.updated_at),
        labels: labelNames(item),
      })),
    )
  }

  // The Forgejo issue-labels API keys on numeric label ids, so a name must be
  // resolved before a label can be added or removed.
  async function labelId(cwd: string, name: string): Promise<number | null> {
    for (const item of await pages(cwd, await client.path(cwd, 'labels'))) {
      if (item.name === name && typeof item.id === 'number') return item.id
    }
    return null
  }

  return {
    async createPr(opts) {
      const { cwd, branch, base, title, labels, beforeWrite, gitExec } = opts
      const r = await forge(cwd)
      const body = await publicationBody(r.ownerRepo, opts)
      await pushTaskBranch(gitExec ?? exec, opts, 'forgejo', async (head) => {
        const prs = await pages(cwd, await client.path(cwd, 'pulls?state=open'))
        const open = prs.find((pr) => refName(pr?.head) === head)
        return open === undefined
          ? null
          : { number: Number(open.number ?? 0), url: String(open.html_url ?? '') }
      })
      for (const label of [...labels, REWORK_LABEL]) {
        await ensurePrLabel(await forge(cwd), label, beforeWrite)
      }
      // The create endpoint takes label ids, not names. A label still missing after its
      // best-effort create is skipped.
      const labelIds: number[] = []
      for (const label of labels) {
        const id = await labelId(cwd, label)
        if (id !== null) labelIds.push(id)
      }
      const endpoint = await forge(cwd)
      beforeWrite?.()
      const created = (await endpoint.json('POST', `repos/${endpoint.ownerRepo}/pulls`, {
        head: branch,
        base,
        title,
        body,
        labels: labelIds,
      })) as Record<string, unknown>
      return { url: String(created.html_url ?? ''), number: Number(created.number ?? 0) }
    },
    async getPr(cwd, number) {
      const pr = await api(cwd, 'GET', `pulls/${number}`)
      if (pr.merged === true || pr.state === 'merged') return 'merged'
      if (pr.state === 'closed') return 'closed'
      return 'open'
    },
    async getPrLabels(cwd, number) {
      return labelNames(await api(cwd, 'GET', `pulls/${number}`))
    },
    listOpenPrs,
    async findPublishedPr(cwd, branch, base, head) {
      const { ownerRepo, pages } = await forge(cwd)
      const prs = await pages(`repos/${ownerRepo}/pulls?state=all`)
      return exactPublication(prs, 'forgejo', ownerRepo, branch, base, head)
    },
    async getMergeStatus(cwd, number) {
      const pr = await api(cwd, 'GET', `pulls/${number}`)
      await fetchBases(cwd, [pr])
      return mergeVerdict(await mergeFields(cwd, pr))
    },
    async postComment(cwd, number, body) {
      await api(cwd, 'POST', `issues/${number}/comments`, { body })
    },
    async closePr(cwd, number, reason) {
      await api(cwd, 'POST', `issues/${number}/comments`, { body: reason })
      await api(cwd, 'PATCH', `pulls/${number}`, { state: 'closed' })
    },
    async deleteBranch(cwd, remote, branch) {
      await deleteRemoteBranch(exec, cwd, remote, branch, 'forgejo')
    },
  }
}
