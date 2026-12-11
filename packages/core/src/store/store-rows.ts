import type { Database, SQLQueryBindings } from 'bun:sqlite'
import type { CheckResult, Finding, MergeStatus, ReviewStopReason, TaskState } from '../events.ts'
import type { ProjectedQuestion, ProjectedTask } from '../project.ts'

export type RawTask = {
  id: string
  title: string
  tracker: string
  state: string
  branch: string | null
  worktree: string | null
  session_id: string | null
  execution_node: string | null
  pr_url: string | null
  pr_number: number | null
  pr_merge_status: string | null
  status_reason: string | null
  last_error: string | null
  retry_count: number
  retry_at: number | null
  last_commit_sha: string | null
  last_commit_subject: string | null
  checks: string | null
  checks_ok: number | null
  attempt: number
  review_round: number
  review_findings: string | null
  review_stop_reason: string | null
  review_unresolved: number
  review_skipped: string | null
  created_at: number
  updated_at: number
  last_heartbeat_at: number | null
}

export type RawQuestion = {
  id: string
  task_id: string
  question: string
  options: string
  gate_ref: string | null
  answer: string | null
  answered_via: string | null
  asked_at: number
  resolved_at: number | null
}

export const toTask = (r: RawTask): ProjectedTask => ({
  id: r.id,
  title: r.title,
  tracker: r.tracker,
  state: r.state as TaskState,
  branch: r.branch,
  worktree: r.worktree,
  sessionId: r.session_id,
  ...(r.execution_node === null
    ? {}
    : {
        executionNode: JSON.parse(r.execution_node) as NonNullable<ProjectedTask['executionNode']>,
      }),
  prUrl: r.pr_url,
  prNumber: r.pr_number,
  prMergeStatus: r.pr_merge_status as MergeStatus | null,
  statusReason: r.status_reason,
  lastError: r.last_error,
  retryCount: r.retry_count,
  retryAt: r.retry_at,
  lastCommit:
    r.last_commit_sha === null
      ? null
      : { sha: r.last_commit_sha, subject: r.last_commit_subject ?? '' },
  checks: r.checks === null ? null : (JSON.parse(r.checks) as CheckResult[]),
  checksOk: r.checks_ok === null ? null : r.checks_ok === 1,
  reviewRound: r.review_round,
  reviewFindings: r.review_findings === null ? null : (JSON.parse(r.review_findings) as Finding[]),
  reviewStopReason: r.review_stop_reason as ReviewStopReason | null,
  reviewUnresolved: r.review_unresolved,
  reviewSkipped: r.review_skipped,
  attempt: r.attempt,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export const toQuestion = (r: RawQuestion): ProjectedQuestion => ({
  id: r.id,
  taskId: r.task_id,
  question: r.question,
  options: JSON.parse(r.options) as string[],
  gateRef: r.gate_ref,
  answer: r.answer,
  answeredVia: r.answered_via,
  askedAt: r.asked_at,
  resolvedAt: r.resolved_at,
})

type Row = Record<string, SQLQueryBindings>

/** The projected row as SQL values keyed by column name: one map between the
 *  reducer shape and the schema, in place of a hand-kept column diff. Columns
 *  the projection doesn't carry (task_token, last_heartbeat_at) are omitted so
 *  an upsert leaves them untouched. */
export const taskRow = (t: ProjectedTask): Row => ({
  id: t.id,
  title: t.title,
  tracker: t.tracker,
  state: t.state,
  branch: t.branch,
  worktree: t.worktree,
  session_id: t.sessionId,
  execution_node: t.executionNode === undefined ? null : JSON.stringify(t.executionNode),
  pr_url: t.prUrl,
  pr_number: t.prNumber,
  pr_merge_status: t.prMergeStatus,
  status_reason: t.statusReason,
  last_error: t.lastError,
  retry_count: t.retryCount,
  retry_at: t.retryAt,
  created_at: t.createdAt,
  updated_at: t.updatedAt,
  last_commit_sha: t.lastCommit?.sha ?? null,
  last_commit_subject: t.lastCommit?.subject ?? null,
  checks: t.checks === null ? null : JSON.stringify(t.checks),
  checks_ok: t.checksOk === null ? null : t.checksOk ? 1 : 0,
  attempt: t.attempt,
  review_round: t.reviewRound,
  review_findings: t.reviewFindings === null ? null : JSON.stringify(t.reviewFindings),
  review_stop_reason: t.reviewStopReason,
  review_unresolved: t.reviewUnresolved,
  review_skipped: t.reviewSkipped,
})

export const questionRow = (q: ProjectedQuestion): Row => ({
  id: q.id,
  task_id: q.taskId,
  question: q.question,
  options: JSON.stringify(q.options),
  gate_ref: q.gateRef,
  answer: q.answer,
  answered_via: q.answeredVia,
  asked_at: q.askedAt,
  resolved_at: q.resolvedAt,
})

/** Inserts on first sight, else rewrites the projected columns. The store is a
 *  local single-writer SQLite file, so an upsert beats a column diff. */
export function upsert(db: Database, table: string, key: string, row: Row): void {
  const cols = Object.keys(row)
  const set = cols
    .filter((c) => c !== key)
    .map((c) => `${c} = excluded.${c}`)
    .join(', ')
  db.query(
    `insert into ${table} (${cols.join(', ')}) values (${cols.map(() => '?').join(', ')})
     on conflict(${key}) do update set ${set}`,
  ).run(...Object.values(row))
}
