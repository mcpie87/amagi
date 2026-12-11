import { parseDeclaredAttachments } from '../../attachments.ts'
import type { TrackerStatus, TrackerTask } from '../types.ts'
import type { BeadsBlocker, BeadsIssue } from './beads.ts'

export type BdIssue = {
  id: string
  title: string
  description?: string
  acceptance_criteria?: string
  status?: string
  priority?: number
  issue_type?: string
  external_ref?: string
  assignee?: string
  labels?: string[]
  parent?: string
  dependencies?: BdIssue[]
  /** Edge kind on a dependency record from `bd show` / `bd dep list`. */
  dependency_type?: string
  notes?: string
  comments?: Array<{ text: string }>
  dependent_count?: number
  created_at?: string
  /** Mostly strings; `attachments` may be a JSON array when set with `--metadata`. */
  metadata?: Record<string, unknown>
}

const STATUS_MAP: Record<string, TrackerStatus> = {
  open: 'open',
  in_progress: 'in_progress',
  blocked: 'blocked',
  closed: 'closed',
}

export function toTask(issue: BdIssue): TrackerTask {
  const difficulty = issue.metadata?.difficulty
  const attachments = parseDeclaredAttachments(issue.metadata?.attachments)
  const rawInputs = issue.metadata?.workflowInputs
  const workflowInputs =
    rawInputs !== null && typeof rawInputs === 'object' && !Array.isArray(rawInputs)
      ? Object.fromEntries(
          Object.entries(rawInputs).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      : undefined
  const created = issue.created_at === undefined ? null : Date.parse(issue.created_at)
  const task: TrackerTask = {
    id: issue.id,
    title: issue.title,
    description: issue.description ?? '',
    acceptanceCriteria: issue.acceptance_criteria ?? null,
    status: STATUS_MAP[issue.status ?? 'open'] ?? 'open',
    priority: issue.priority ?? null,
    type: issue.issue_type ?? null,
    url: null,
    ...(issue.external_ref ? { externalRef: issue.external_ref } : {}),
    ...(typeof difficulty === 'string' && difficulty !== '' ? { difficulty } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(workflowInputs === undefined ? {} : { workflowInputs }),
    ...(created !== null && !Number.isNaN(created) ? { createdAt: created } : {}),
  }
  const notes = issue.notes?.trim()
  if (notes) task.notes = notes
  const comments = (issue.comments ?? []).map((c) => c.text).filter((c) => c.trim() !== '')
  if (comments.length > 0) task.comments = comments
  if (issue.labels !== undefined && issue.labels.length > 0) task.labels = issue.labels
  return task
}

/**
 * bd show lists the parent epic among the dependencies as a `parent-child`
 * edge; only `blocks` edges gate the issue. bd list reports bare edges without
 * a dependency_type, which carry no title or status to show.
 */
function isBlockingEdge(d: BdIssue): boolean {
  return d.dependency_type === 'blocks'
}

export function toBlocker(d: BdIssue): BeadsBlocker {
  return { ...toTask(d), labels: d.labels ?? [] }
}

export function toIssue(issue: BdIssue): BeadsIssue {
  return {
    ...toTask(issue),
    acceptanceCriteria: issue.acceptance_criteria ?? null,
    assignee: issue.assignee ?? null,
    labels: issue.labels ?? [],
    parent: issue.parent ?? null,
    dependencies: (issue.dependencies ?? []).filter(isBlockingEdge).map(toBlocker),
    childCount: issue.dependent_count ?? 0,
  }
}

/** bd prints `[]` rather than nothing when a query matches no issues. */
export function parseIssues(stdout: string): BdIssue[] {
  const trimmed = stdout.trim()
  if (trimmed === '') return []
  const parsed: unknown = JSON.parse(trimmed)
  return Array.isArray(parsed) ? (parsed as BdIssue[]) : [parsed as BdIssue]
}
