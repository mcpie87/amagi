import type { Exec } from '../exec.ts'
import type { PrInfo, PrMergeStatus } from '../pr-check.ts'
import type { PrDriver } from './pr.ts'
import {
  AMAGI_LABEL,
  cachedPrEndpoint,
  deleteRemoteBranch,
  forgeClient,
  mergeVerdict,
  pushTaskBranch,
  REWORK_LABEL,
  text,
} from './pr-shared.ts'

/**
 * GitLab merge requests over the REST API. The project is the URL-encoded
 * owner/repo path of the forge remote, standing in for a numeric id.
 */
export function gitlabPr(exec: Exec, forgeRemote: string): PrDriver {
  const forge = cachedPrEndpoint('gitlab', forgeRemote, exec)

  const {
    path: projectPath,
    api,
    pages,
    one: mr,
  } = forgeClient(forge, (r) => `projects/${encodeURIComponent(r)}`)

  /** Maps GitLab's conflict and mergeability fields onto the shared shape. */
  function mergeFields(item: Record<string, unknown>): PrMergeStatus {
    if (item.has_conflicts === true || item.detailed_merge_status === 'conflict') {
      return { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }
    }
    if (item.detailed_merge_status === 'mergeable' || item.merge_status === 'can_be_merged') {
      return { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }
    }
    return { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }
  }

  function toPrInfo(item: Record<string, unknown>): PrInfo {
    return {
      number: Number(item.iid ?? 0),
      title: text(item.title),
      body: text(item.description),
      url: text(item.web_url),
      headRefName: text(item.source_branch),
      baseRefName: text(item.target_branch),
      headRefOid: typeof item.sha === 'string' ? item.sha : null,
      ...mergeFields(item),
      createdAt: text(item.created_at),
      updatedAt: text(item.updated_at),
      labels: Array.isArray(item.labels) ? item.labels.map(text) : [],
    }
  }

  async function openMrs(cwd: string, sourceBranch?: string): Promise<PrInfo[]> {
    const filter =
      sourceBranch === undefined ? '' : `&source_branch=${encodeURIComponent(sourceBranch)}`
    const path = `merge_requests?state=opened&with_merge_status_recheck=true${filter}`
    return (await pages(cwd, await projectPath(cwd, path))).map(toPrInfo)
  }

  async function postComment(cwd: string, number: number, body: string): Promise<void> {
    await api(cwd, 'POST', await projectPath(cwd, `merge_requests/${number}/notes`), { body })
  }

  async function update(
    cwd: string,
    number: number,
    fields: Record<string, string>,
  ): Promise<void> {
    await api(cwd, 'PUT', await projectPath(cwd, `merge_requests/${number}`), fields)
  }

  return {
    async createPr({
      cwd,
      branch,
      base,
      remote,
      title,
      body,
      labels,
      fastForwardOnly,
      beforeWrite,
      gitExec,
    }) {
      await pushTaskBranch(
        gitExec ?? exec,
        {
          cwd,
          remote,
          branch,
          fastForwardOnly,
          ...(beforeWrite === undefined ? {} : { beforeWrite }),
        },
        'gitlab',
        async (head) => (await openMrs(cwd, head))[0] ?? null,
      )
      const endpoint = await forge(cwd)
      const project = `projects/${encodeURIComponent(endpoint.ownerRepo)}`
      beforeWrite?.()
      // best effort: an existing label answers 409, and a token without label rights is not fatal
      await endpoint
        .json('POST', `${project}/labels`, {
          name: REWORK_LABEL,
          color: '#A0A0A0',
        })
        .catch(() => {})
      // GitLab attaches the labels on create; the answer carries the new MR's iid and web_url.
      beforeWrite?.()
      const created = (await endpoint.json('POST', `${project}/merge_requests`, {
        source_branch: branch,
        target_branch: base,
        title,
        description: body,
        labels: labels.join(','),
      })) as Record<string, unknown>
      return { url: text(created.web_url), number: Number(created.iid ?? 0) }
    },
    async getPr(cwd, number) {
      const state = (await mr(cwd, `merge_requests/${number}`)).state
      if (state === 'merged') return 'merged'
      if (state === 'closed' || state === 'locked') return 'closed'
      return 'open'
    },
    async getPrLabels(cwd, number) {
      const labels = (await mr(cwd, `merge_requests/${number}`)).labels
      return Array.isArray(labels) ? labels.map(text) : []
    },
    listOpenPrs: (cwd) => openMrs(cwd),
    async findPublishedPr(cwd, branch, base, head) {
      const filters = new URLSearchParams({
        scope: 'all',
        source_branch: branch,
        target_branch: base,
      })
      const matches = await pages(cwd, await projectPath(cwd, `merge_requests?${filters}`))
      const exact = matches.find(
        (item) =>
          typeof item.source_project_id === 'number' &&
          item.source_project_id === item.target_project_id &&
          item.source_branch === branch &&
          item.target_branch === base &&
          item.sha === head &&
          Array.isArray(item.labels) &&
          item.labels.includes(AMAGI_LABEL),
      )
      if (exact === undefined) return null
      const { number, url } = toPrInfo(exact)
      return number > 0 && url !== '' ? { number, url } : null
    },
    async getMergeStatus(cwd, number) {
      return mergeVerdict(mergeFields(await mr(cwd, `merge_requests/${number}`)))
    },
    postComment,
    async closePr(cwd, number, reason) {
      await postComment(cwd, number, reason)
      await update(cwd, number, { state_event: 'close' })
    },
    async deleteBranch(cwd, remote, branch) {
      await deleteRemoteBranch(exec, cwd, remote, branch, 'gitlab')
    },
  }
}
