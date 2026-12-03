import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDeclaredAttachments } from '../../attachments.ts'
import { HUMAN_ONLY_LABEL, PROPOSED_LABEL } from '../../beads-labels.ts'
import { CommandError, exec as defaultExec, type Exec, execOk } from '../../exec.ts'
import type {
  CreateTrackerTask,
  GateRef,
  Question,
  Tracker,
  TrackerCapabilities,
  TrackerStatus,
  TrackerTask,
  UpdateTrackerTask,
} from '../types.ts'

export { HUMAN_ONLY_LABEL, PROPOSED_LABEL } from '../../beads-labels.ts'

export function isMissingBeadsDatabase(err: unknown): boolean {
  return (
    err instanceof CommandError &&
    err.cmd[0] === 'bd' &&
    /^(?:Error: )?no beads database found\s*$/m.test(err.result.stderr || err.result.stdout)
  )
}

type BdIssue = {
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

/** A blocker behind a BeadsIssue, with the labels the dashboard needs to tell
 * dependency blockers from human-only ones (`human` label). */
export type BeadsBlocker = TrackerTask & {
  labels: string[]
}

export type BeadsIssue = TrackerTask & {
  acceptanceCriteria: string | null
  assignee: string | null
  labels: string[]
  parent: string | null
  /** Issues this one is blocked by, when the tracker reports them (bd show does). */
  dependencies: BeadsBlocker[]
  /** Number of issues with this one as their parent. */
  childCount: number
}

export type BeadsOptions = {
  cwd: string
  exec?: Exec
  /** Recorded in bd's provenance log so agent activity is distinguishable. */
  actor?: string
}

/** One epic from `bd epic close-eligible --dry-run`, the preview surface. */
export type EpicCloseEligible = {
  id: string
  title: string
  status: string
  totalChildren: number
  closedChildren: number
}

/** What `bd epic close-eligible` actually closed. */
export type EpicCloseResult = {
  closed: string[]
  reason: string
}

/** What a Dolt garbage collection reclaimed from the store, in bytes. */
export type BeadsGcResult = {
  sizeBeforeBytes: number
  sizeAfterBytes: number
}

/** bd grants a five minute lease on claim and expects heartbeats under that. */
const LEASE_TTL_MS = 5 * 60_000

/**
 * Containers and coordination primitives, not work. bd reports them as ready,
 * so without this an agent is handed an epic title and told to implement it.
 */
const NOT_WORK_TYPES = ['epic', 'milestone', 'gate'] as const

const STATUS_MAP: Record<string, TrackerStatus> = {
  open: 'open',
  in_progress: 'in_progress',
  blocked: 'blocked',
  closed: 'closed',
}

function toTask(issue: BdIssue): TrackerTask {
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

function toBlocker(d: BdIssue): BeadsBlocker {
  return { ...toTask(d), labels: d.labels ?? [] }
}

function toIssue(issue: BdIssue): BeadsIssue {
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
function parseIssues(stdout: string): BdIssue[] {
  const trimmed = stdout.trim()
  if (trimmed === '') return []
  const parsed: unknown = JSON.parse(trimmed)
  return Array.isArray(parsed) ? (parsed as BdIssue[]) : [parsed as BdIssue]
}

export class BeadsTracker implements Tracker {
  readonly kind = 'beads'
  readonly leaseTtlMs = LEASE_TTL_MS
  readonly capabilities: TrackerCapabilities = { create: true, edit: true, dependencies: true }

  private readonly cwd: string
  private readonly exec: Exec
  private readonly actor: string | undefined

  constructor(opts: BeadsOptions) {
    this.cwd = opts.cwd
    this.exec = opts.exec ?? defaultExec
    this.actor = opts.actor
  }

  private args(rest: string[]): string[] {
    return this.actor ? ['bd', '--actor', this.actor, ...rest] : ['bd', ...rest]
  }

  private async bd(rest: string[], stdin?: string): Promise<string> {
    return execOk(this.exec, this.args(rest), {
      cwd: this.cwd,
      ...(stdin === undefined ? {} : { stdin }),
    })
  }

  async ready(limit = 20): Promise<TrackerTask[]> {
    return (await this.readyRows(limit)).map(toTask)
  }

  private async readyRows(limit: number): Promise<BdIssue[]> {
    const out = await this.bd([
      'ready',
      '--json',
      '--limit',
      String(limit),
      // FCFS: bd defaults to priority ordering; oldest is first-created first.
      '--sort',
      'oldest',
      '--exclude-type',
      NOT_WORK_TYPES.join(','),
      '--exclude-label',
      HUMAN_ONLY_LABEL,
      '--exclude-label',
      PROPOSED_LABEL,
    ])
    return parseIssues(out)
  }

  async list(limit = 200): Promise<BeadsIssue[]> {
    return parseIssues(await this.bd(['list', '--all', '--json', '--limit', String(limit)])).map(
      toIssue,
    )
  }

  /** Every open issue carrying `label`, uncapped so none fall outside a window. */
  async openWithLabel(label: string): Promise<BeadsIssue[]> {
    return parseIssues(await this.bd(['list', '--label', label, '--json', '--limit', '0'])).map(
      toIssue,
    )
  }

  /** `bd list` without `--all` excludes closed issues, which is exactly "open" here. */
  async openIds(limit = 500): Promise<string[]> {
    const issues = parseIssues(
      await this.bd(['list', '--brief', '--json', '--limit', String(limit)]),
    )
    return issues.map((i) => i.id)
  }

  /** Full detail view: notes are always present, comments need the flag. */
  private async show(id: string): Promise<string> {
    return this.bd(['show', id, '--json', '--include-comments'])
  }

  async children(id: string): Promise<BeadsIssue[]> {
    return parseIssues(await this.bd(['children', id, '--json'])).map(toIssue)
  }

  async getIssue(id: string): Promise<BeadsIssue | null> {
    const issues = parseIssues(await this.show(id))
    return issues.length > 0 && issues[0] ? toIssue(issues[0]) : null
  }

  /** Issues blocked by this one, the ones it unblocks once closed. */
  async dependents(id: string): Promise<BeadsBlocker[]> {
    const out = await this.bd([
      'dep',
      'list',
      id,
      '--direction',
      'up',
      '--type',
      'blocks',
      '--json',
    ])
    return parseIssues(out).map(toBlocker)
  }

  async claim(id?: string): Promise<TrackerTask | null> {
    if (id !== undefined) {
      const issue = await this.getIssue(id)
      if (issue === null || issue.labels.includes(PROPOSED_LABEL)) return null
      // bd --claim refuses an in_progress issue with no assignee (a claim made
      // by status alone, or a crashed one), so take it by compare-and-set on
      // the empty assignee; exit 13 means another actor got there first.
      const orphanedBy =
        issue.status === 'in_progress' && issue.assignee === null ? this.actor : undefined
      const cmd = this.args(
        orphanedBy !== undefined
          ? ['update', id, '--assignee', orphanedBy, '--if-assignee', '']
          : ['update', id, '--claim'],
      )
      const result = await this.exec(cmd, { cwd: this.cwd })
      if (result.exitCode !== 0) {
        const contested =
          orphanedBy !== undefined
            ? result.exitCode === 13
            : result.stderr.includes('already claimed')
        if (contested) return null
        throw new CommandError(cmd, result)
      }
      return this.get(id)
    }
    const out = await this.bd([
      'ready',
      '--claim',
      '--json',
      // FCFS: claim the oldest ready task, same ordering as ready().
      '--sort',
      'oldest',
      '--exclude-type',
      NOT_WORK_TYPES.join(','),
      '--exclude-label',
      HUMAN_ONLY_LABEL,
      '--exclude-label',
      PROPOSED_LABEL,
    ])
    const issues = parseIssues(out)
    const claimed = issues[0]
    if (claimed !== undefined) return toTask(claimed)
    // bd 1.3.0's ready --claim skips open issues already assigned to the
    // claiming actor, even though `bd ready` lists them, so a queue of such
    // issues would report nothing ready forever. Claim the first claimable by id.
    for (const row of await this.readyRows(20)) {
      if (row.assignee && row.assignee !== this.actor) continue
      const claimedById = await this.claim(row.id)
      if (claimedById !== null) return claimedById
    }
    return null
  }

  async get(id: string): Promise<TrackerTask | null> {
    const issues = parseIssues(await this.show(id))
    return issues.length > 0 && issues[0] ? toTask(issues[0]) : null
  }

  async createTask(input: CreateTrackerTask): Promise<TrackerTask> {
    const args = [
      'create',
      '--title',
      input.title,
      '--json',
      ...(input.description === '' ? [] : ['--stdin', '--allow-empty-description']),
      ...(input.acceptanceCriteria === null ? [] : ['--acceptance', input.acceptanceCriteria]),
      ...(input.priority === null ? [] : ['--priority', `P${input.priority}`]),
      ...(input.labels.length === 0 ? [] : ['--labels', input.labels.join(',')]),
      ...(input.dependencies.length === 0 ? [] : ['--deps', input.dependencies.join(',')]),
      ...(input.parent === null ? [] : ['--parent', input.parent]),
      ...(input.workflowInputs === undefined && input.difficulty != null
        ? ['--metadata', JSON.stringify({ difficulty: input.difficulty })]
        : []),
    ]
    let stdout: string
    if (input.workflowInputs === undefined) {
      stdout = await this.bd(args, input.description || undefined)
    } else {
      // The serialized input values can exceed the OS limit for a single argv entry.
      const dir = await mkdtemp(join(tmpdir(), 'amagi-beads-metadata-'))
      try {
        const file = join(dir, 'metadata.json')
        await writeFile(
          file,
          JSON.stringify({
            ...(input.difficulty == null ? {} : { difficulty: input.difficulty }),
            workflowInputs: input.workflowInputs,
          }),
          { mode: 0o600 },
        )
        stdout = await this.bd([...args, '--metadata', `@${file}`], input.description || undefined)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const issues = parseIssues(stdout)
    const created = issues[0]
    if (created === undefined) throw new Error('bd create returned no issue')
    return toTask(created)
  }

  /** Set or replace metadata keys (e.g. difficulty, iterations), keeping the rest. */
  async setMetadata(id: string, metadata: Record<string, string>): Promise<void> {
    const pairs = Object.entries(metadata).flatMap(([key, value]) => [
      '--set-metadata',
      `${key}=${value}`,
    ])
    await this.bd(['update', id, ...pairs])
  }

  async updateTask(id: string, input: UpdateTrackerTask): Promise<TrackerTask> {
    const update: string[] = []
    if (input.title !== undefined) update.push('--title', input.title)
    if (input.description !== undefined) update.push('--description', input.description)
    if (input.acceptanceCriteria !== undefined) {
      update.push('--acceptance', input.acceptanceCriteria ?? '')
    }
    if (input.priority !== undefined && input.priority !== null) {
      update.push('--priority', `P${input.priority}`)
    }
    if (input.labels !== undefined) update.push('--set-labels', input.labels.join(','))
    if (update.length > 0) await this.bd(['update', id, ...update])
    if (input.dependencies !== undefined) {
      for (const dep of input.dependencies.add) await this.bd(['dep', 'add', id, dep])
      for (const dep of input.dependencies.remove) await this.bd(['dep', 'remove', id, dep])
    }
    const updated = await this.get(id)
    if (updated === null) throw new Error(`bd: issue ${id} disappeared after update`)
    return updated
  }

  async heartbeat(id: string): Promise<boolean> {
    const result = await this.exec(this.args(['heartbeat', id]), { cwd: this.cwd })
    return result.exitCode === 0
  }

  async comment(id: string, body: string): Promise<void> {
    await execOk(this.exec, this.args(['comment', id, '--stdin']), { cwd: this.cwd, stdin: body })
  }

  async setStatus(id: string, status: TrackerStatus): Promise<void> {
    if (status === 'closed') return this.close(id)
    await this.bd(['update', id, '--status', status])
  }

  async release(id: string): Promise<void> {
    // bd unclaim exits 1 both on a closed issue and on one with no assignee.
    // Either way there is no claim to release, which is the state release() is
    // asking for, so report success instead of letting callers trip on it: the
    // stall watcher parks a task in needs_human on a release failure.
    // An in_progress issue with no assignee (a crashed claim, a hand edit) is
    // never listed by bd ready, so it must still go back to open.
    const issue = await this.getIssue(id)
    if (issue === null || issue.status === 'closed') return
    if (issue.assignee === null) {
      if (issue.status === 'in_progress') await this.bd(['update', id, '--status', 'open'])
      return
    }
    await this.bd(['unclaim', id])
  }

  async reclaimExpiredClaims(tracked: (id: string) => boolean): Promise<void> {
    // bd's native lease reaper finds claims made outside amagi or lost before
    // the runner recorded its first event. Unscoped it also reaps the parked
    // tasks' lapsed leases, which reopens them and reruns work already in a PR.
    const claimed = parseIssues(
      await this.bd(['list', '--status', 'in_progress', '--brief', '--json', '--limit', '0']),
    )
    const ids = claimed.map((i) => i.id).filter((id) => !tracked(id))
    // A bare `bd reclaim` reaps everything, so no candidates must mean no call.
    if (ids.length === 0) return
    await this.bd(['reclaim', ...ids.flatMap((id) => ['--id', id])])
  }

  async close(id: string, reason?: string): Promise<void> {
    await this.bd(reason === undefined ? ['close', id] : ['close', id, '--reason', reason])
  }

  /**
   * `bd gate create` has no --json and only prints the new id in prose, so the
   * gate is tagged with the question id in its title and looked up afterwards.
   * That survives a change to the success message.
   */
  async openGate(taskId: string, question: Question): Promise<GateRef> {
    const title = gateTitle(question.id)
    const reason =
      question.options.length > 0
        ? `${question.text}\n\nOptions: ${question.options.join(' | ')}`
        : question.text

    await this.bd([
      'gate',
      'create',
      '--blocks',
      taskId,
      '--type',
      'human',
      '--title',
      title,
      '--reason',
      reason,
    ])

    const gates = parseIssues(await this.bd(['gate', 'list', taskId, '--json']))
    const match = gates.find((g) => g.title === title)
    if (!match) throw new Error(`bd: gate for question ${question.id} was not found after creation`)
    return { id: match.id, advisory: false }
  }

  async gateResolved(ref: GateRef): Promise<boolean> {
    const issue = await this.get(ref.id)
    return issue === null || issue.status === 'closed'
  }

  async resolveGate(ref: GateRef): Promise<void> {
    await this.bd(['gate', 'resolve', ref.id])
  }

  /** Preview: epics whose children are all complete (bd epic close-eligible --dry-run). */
  async eligibleEpics(): Promise<EpicCloseEligible[]> {
    const out = await this.bd(['epic', 'close-eligible', '--dry-run', '--json'])
    const parsed: unknown = JSON.parse(out)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object')
      .filter((e) => e.eligible_for_close === true)
      .map((e) => {
        const epic = (e.epic ?? {}) as Record<string, unknown>
        return {
          id: String(epic.id ?? ''),
          title: String(epic.title ?? ''),
          status: String(epic.status ?? ''),
          totalChildren: Number(e.total_children ?? 0),
          closedChildren: Number(e.closed_children ?? 0),
        }
      })
  }

  /** Close the eligible epics, recording the operator's reason (bd epic close-eligible --reason). */
  async closeEligibleEpics(reason: string): Promise<EpicCloseResult> {
    const out = await this.bd(['epic', 'close-eligible', '--reason', reason, '--json'])
    const parsed = (JSON.parse(out) ?? {}) as { closed?: unknown; reason?: unknown }
    return {
      closed: Array.isArray(parsed.closed) ? parsed.closed.map(String) : [],
      reason: String(parsed.reason ?? ''),
    }
  }

  /**
   * Dolt GC only. Decay would delete closed issues, and compaction rewrites
   * history that other clones sync against, so both stay operator decisions.
   * Concurrent bd calls wait on the store lock for the ~1s it takes.
   */
  async gc(): Promise<BeadsGcResult> {
    const out = await this.bd(['gc', '--skip-decay', '--force', '--json'])
    const parsed = (JSON.parse(out) ?? {}) as {
      dolt_gc?: { size_before_bytes?: unknown; size_after_bytes?: unknown }
    }
    return {
      sizeBeforeBytes: Number(parsed.dolt_gc?.size_before_bytes ?? 0),
      sizeAfterBytes: Number(parsed.dolt_gc?.size_after_bytes ?? 0),
    }
  }
}

export function gateTitle(questionId: string): string {
  return `amagi question ${questionId}`
}
