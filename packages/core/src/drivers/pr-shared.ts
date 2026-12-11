import { createHash } from 'node:crypto'
import type { Config } from '../config.ts'
import type { MergeStatus } from '../events.ts'
import { type Exec, execOk } from '../exec.ts'
import type { PrMergeStatus } from '../pr-check.ts'
import {
  type ForgeEndpoint,
  forgeFetch,
  forgeJson,
  forgePages,
  isForgeAuthError,
  resolveForge,
} from './forge-api.ts'
import { forgeToken, gitTokenConfig } from './forge-cred.ts'
import type { CreatePrOptions, PullRequest } from './pr.ts'

export const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export const labelNames = (item: Record<string, unknown>): string[] =>
  ((item.labels as Array<{ name?: string }> | undefined) ?? []).map((l) => l.name ?? '')

export const mergeVerdict = (fields: PrMergeStatus): MergeStatus =>
  fields.mergeable === 'CONFLICTING'
    ? 'conflicted'
    : fields.mergeable === 'MERGEABLE'
      ? 'mergeable'
      : 'unknown'

/** Repo-scoped path/api/pages/one helpers bound to a cached forge endpoint. */
export function forgeClient(
  forge: (cwd: string) => Promise<PrEndpoint>,
  prefix: (ownerRepo: string) => string,
) {
  const path = async (cwd: string, rest: string): Promise<string> =>
    `${prefix((await forge(cwd)).ownerRepo)}/${rest}`
  const api = async (cwd: string, method: string, p: string, body?: unknown): Promise<unknown> =>
    (await forge(cwd)).json(method, p, body)
  const pages = async (cwd: string, p: string): Promise<Array<Record<string, unknown>>> =>
    (await forge(cwd)).pages(p)
  const one = async (cwd: string, rest: string): Promise<Record<string, unknown>> => {
    const raw = await api(cwd, 'GET', await path(cwd, rest))
    return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  }
  return { path, api, pages, one }
}

import { assertSafePushDestination } from './push-safety.ts'

/** Marks a PR as agent-generated, so humans can tell it from their own. */
export const AMAGI_LABEL = 'amagi'

/** On a PR closed unmerged: the work was wrong, so the task starts a fresh attempt. */
export const REWORK_LABEL = 'amagi/rework'

export async function pushTaskBranch(
  exec: Exec,
  opts: Pick<CreatePrOptions, 'cwd' | 'remote' | 'branch' | 'fastForwardOnly' | 'beforeWrite'>,
  kind: Config['forge']['kind'],
  openPrOn: (branch: string) => Promise<{ number: number; url: string } | null>,
): Promise<void> {
  const { cwd, remote, branch } = opts
  const auth = await gitTokenConfig(exec, cwd, remote, forgeToken(kind, cwd), kind)
  const ref = `refs/heads/${branch}`
  const heads = await execOk(exec, ['git', 'ls-remote', '--heads', remote, ref], {
    cwd,
    env: auth,
  })
  const remoteSha =
    heads
      .split('\n')
      .map((line) => line.split('\t'))
      .find(([, name]) => name === ref)?.[0] ?? ''
  if (remoteSha !== '') {
    const open = await openPrOn(branch)
    if (open !== null) {
      throw new Error(
        `${branch} already backs open pull request #${open.number} (${open.url}); refusing to overwrite it`,
      )
    }
  }
  await assertSafePushDestination(exec, cwd, remote, branch, auth)
  opts.beforeWrite?.()
  if (opts.fastForwardOnly) {
    await execOk(exec, ['git', 'push', remote, `${ref}:${ref}`], { cwd, env: auth })
    return
  }
  // An empty expected sha makes the lease demand that the branch is still absent.
  await execOk(
    exec,
    ['git', 'push', '-u', `--force-with-lease=${ref}:${remoteSha}`, remote, branch],
    { cwd, env: auth },
  )
}

export async function deleteRemoteBranch(
  exec: Exec,
  cwd: string,
  remote: string,
  branch: string,
  kind: Config['forge']['kind'],
): Promise<void> {
  const auth = await gitTokenConfig(exec, cwd, remote, forgeToken(kind, cwd), kind)
  await assertSafePushDestination(exec, cwd, remote, branch, auth)
  const r = await exec(['git', 'push', remote, '--delete', branch], {
    cwd,
    env: auth,
  })
  if (r.exitCode !== 0 && !/remote ref does not exist/i.test(r.stderr)) {
    throw new Error(`deleting remote branch ${branch}: ${r.stderr.trim()}`)
  }
}

export type PrEndpoint = {
  base: string
  ownerRepo: string
  json(method: string, path: string, body?: unknown): Promise<unknown>
  pages(path: string): Promise<Array<Record<string, unknown>>>
  fetch(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Response>
}

export function cachedPrEndpoint(kind: ForgeEndpoint['kind'], remote: string, exec: Exec) {
  let cached: Promise<PrEndpoint> | undefined

  async function load(cwd: string): Promise<PrEndpoint> {
    const endpoint = await resolveForge(kind, cwd, remote, exec)
    const resolution = cached
    const invalidate = (err: unknown): never => {
      // An old request can fail after another request has refreshed the token.
      if (cached === resolution && isForgeAuthError(err)) cached = undefined
      throw err
    }
    return {
      base: endpoint.base,
      ownerRepo: endpoint.ownerRepo,
      json: (method: string, path: string, body?: unknown) =>
        forgeJson(endpoint, method, path, body).catch(invalidate),
      pages: (path: string) => forgePages(endpoint, path).catch(invalidate),
      fetch: (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
        forgeFetch(endpoint, method, path, body, headers).catch(invalidate),
    }
  }

  return (cwd: string) =>
    (cached ??= load(cwd).catch((err) => {
      cached = undefined
      throw err
    }))
}

const PUBLICATION_MARKER = '<!-- amagi-node-publication:'

function publicationMarker(ownerRepo: string, branch: string, base: string, head: string): string {
  const key = JSON.stringify([ownerRepo.toLowerCase(), branch, base, head])
  return `${PUBLICATION_MARKER}${createHash('sha256').update(key).digest('hex')} -->`
}

export async function publicationBody(ownerRepo: string, opts: CreatePrOptions): Promise<string> {
  const { cwd, branch, base, body, gitExec } = opts
  if (gitExec === undefined) return body
  const head = (
    await execOk(gitExec, ['git', 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`], {
      cwd,
    })
  ).trim()
  // The PR must carry provenance even if label setup or attachment didn't complete.
  return `${publicationMarker(ownerRepo, branch, base, head)}\n\n${body}`
}

type PublicationRef = {
  ref?: string
  label?: string
  sha?: string
  repo?: { id?: number } | null
  repo_id?: number
}

export function exactPublication(
  prs: Array<Record<string, unknown>>,
  kind: 'github' | 'forgejo',
  ownerRepo: string,
  branch: string,
  base: string,
  head: string,
): PullRequest | null {
  const marker = publicationMarker(ownerRepo, branch, base, head)
  for (const pr of prs) {
    const source = pr?.head as PublicationRef | null | undefined
    const target = pr?.base as PublicationRef | null | undefined
    if (source?.sha !== head || target?.ref !== base) continue
    // Forgejo's head ref can be refs/pull/<number>/head after source branch deletion.
    const sourceBranch = kind === 'forgejo' ? source.label : source.ref
    const sourceRepo = kind === 'forgejo' ? source.repo_id : source.repo?.id
    const targetRepo = kind === 'forgejo' ? target.repo_id : target.repo?.id
    if (
      sourceBranch !== branch ||
      typeof sourceRepo !== 'number' ||
      sourceRepo <= 0 ||
      sourceRepo !== targetRepo
    ) {
      continue
    }
    const body = typeof pr.body === 'string' ? pr.body : ''
    // A marked older PR can report a newer SHA if the source branch has been reused.
    const owned = body.startsWith(PUBLICATION_MARKER)
      ? body.startsWith(marker)
      : Array.isArray(pr.labels) && pr.labels.some((label) => label?.name === AMAGI_LABEL)
    if (!owned) continue
    const { number, html_url: url } = pr
    if (typeof number === 'number' && number > 0 && typeof url === 'string' && url !== '') {
      return { number, url }
    }
  }
  return null
}

export async function ensurePrLabel(
  endpoint: PrEndpoint,
  label: string,
  beforeWrite?: () => void,
): Promise<void> {
  beforeWrite?.()
  // Best effort: the label may already exist or the token may lack label permissions.
  await endpoint
    .json('POST', `repos/${endpoint.ownerRepo}/labels`, { name: label, color: 'A0A0A0' })
    .catch(() => {})
}
