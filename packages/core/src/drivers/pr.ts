import type { MergeStatus } from '../events.ts'
import { exec as defaultExec, type Exec } from '../exec.ts'
import { NotImplementedDriverError } from '../factory.ts'
import type { PrInfo } from '../pr-check.ts'
import { forgejoPr } from './pr-forgejo.ts'
import { githubPr } from './pr-github.ts'
import { gitlabPr } from './pr-gitlab.ts'
import { AMAGI_LABEL } from './pr-shared.ts'

export type PullRequest = { url: string; number: number }

/** Remote lifecycle of a pull request, for reconciling parked tasks. */
export type PrState = 'open' | 'closed' | 'merged'

/** Provenance plus an amagi/<type> intent label mirroring the source task. */
export function amagiLabels(type: string | null): string[] {
  return type === null || type === '' ? [AMAGI_LABEL] : [AMAGI_LABEL, `amagi/${type}`]
}

export type CreatePrOptions = {
  cwd: string
  branch: string
  base: string
  remote: string
  title: string
  body: string
  /** Labels applied to the PR; each is created on demand, best effort. */
  labels: readonly string[]
  /** Publish a prepared branch without rewriting remote history. */
  fastForwardOnly?: boolean | undefined
  /** Node publication fences each write and uses its hookless Git executor. */
  beforeWrite?: () => void
  gitExec?: Exec
}

export type PrDriver = {
  createPr(opts: CreatePrOptions): Promise<PullRequest>
  /** Resolve the remote state of a PR, run from `cwd` so the forge CLI finds the repo. */
  getPr(cwd: string, number: number): Promise<PrState>
  /** Names of the labels on a PR in any state. */
  getPrLabels(cwd: string, number: number): Promise<string[]>
  /** Every open PR in the repo the `cwd` belongs to. */
  listOpenPrs(cwd: string): Promise<PrInfo[]>
  findPublishedPr?(
    cwd: string,
    branch: string,
    base: string,
    head: string,
  ): Promise<PullRequest | null>
  /** Whether an open PR can merge, normalized to mergeable/conflicted/unknown. */
  getMergeStatus(cwd: string, number: number): Promise<MergeStatus>
  /** Post a comment on the PR conversation. */
  postComment(cwd: string, number: number, body: string): Promise<void>
  /** Close a pull request, recording the operator's reason on the forge. */
  closePr(cwd: string, number: number, reason: string): Promise<void>
  /** Delete a branch on the remote; a branch already gone is not an error. */
  deleteBranch(cwd: string, remote: string, branch: string): Promise<void>
}

/** A driver bound to `remote`: every forge CLI call and API URL targets that remote's repository. */
export function makePrDriver(kind: string, remote: string, exec: Exec = defaultExec): PrDriver {
  switch (kind) {
    case 'github':
      return githubPr(exec, remote)
    case 'gitlab':
      return gitlabPr(exec, remote)
    case 'forgejo':
      return forgejoPr(exec, remote)
    default:
      throw new NotImplementedDriverError('forge', kind)
  }
}
