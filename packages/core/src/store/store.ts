import type { Database } from 'bun:sqlite'
import type { EventBody, StoredEvent, TaskState } from '../events.ts'
import {
  emptyProjection,
  type ProjectedQuestion,
  type ProjectedTask,
  type Projection,
  project,
} from '../project.ts'
import {
  questionRow,
  type RawQuestion,
  type RawTask,
  taskRow,
  toQuestion,
  toTask,
  upsert,
} from './store-rows.ts'

export { InvalidTransitionError } from '../project.ts'
export type { ProjectedQuestion, ProjectedTask, Projection }

export type Listener = (event: StoredEvent) => void

export type ChatConversation = {
  id: string
  title: string
  harness: string
  model: string
  customModel?: boolean
  effort: string
  messages: { id: string; role: 'user' | 'assistant'; content: string }[]
  taskId?: string
  sessionId?: string
  plan?: {
    prompt: string
    tracker: string
    draft: { title: string; description: string } | null
    issueId?: string
  }
  updatedAt: number
}

export type NewChatConversation = Omit<ChatConversation, 'updatedAt'>

const isQuestionEvent = (
  e: StoredEvent,
): e is Extract<
  StoredEvent,
  { type: 'question.asked' | 'question.answered' | 'question.timedout' }
> => e.type === 'question.asked' || e.type === 'question.answered' || e.type === 'question.timedout'

/**
 * Event log is the source of truth; `tasks` and `questions` are projections
 * maintained in the same transaction as the append. Anything derived must go
 * through `apply` so a rebuild reproduces it exactly.
 */
export class Store {
  private readonly listeners = new Set<Listener>()

  constructor(readonly db: Database) {}

  append(taskId: string | null, body: EventBody): StoredEvent {
    let seq = 0
    const ts = Date.now()

    this.db.transaction(() => {
      const res = this.db
        .query('insert into events (ts, task_id, type, body) values (?, ?, ?, ?) returning seq')
        .get(ts, taskId, body.type, JSON.stringify(body)) as { seq: number }
      seq = res.seq
      this.apply(taskId, ts, body)
    })()

    const stored = { seq, ts, taskId, ...body } as StoredEvent
    for (const l of this.listeners) l(stored)
    return stored
  }

  claimReplaced(taskId: string, sinceSeq: number): boolean {
    return (
      this.db
        .query(
          "select 1 from events where task_id = ? and seq > ? and type = 'task.claimed' limit 1",
        )
        .get(taskId, sinceSeq) !== null
    )
  }

  private apply(taskId: string | null, ts: number, body: EventBody): void {
    if (taskId === null) return
    // The same pure reducer the clients fold events through; the server just
    // persists its output wholesale.
    const event = { seq: 0, ts, taskId, ...body } as StoredEvent
    const before = this.projectionFor(event)
    const after = project(before, event)

    if (event.taskId !== null) {
      const task = after.tasks[event.taskId]
      if (task) upsert(this.db, 'tasks', 'id', taskRow(task))
    }
    if (isQuestionEvent(event)) {
      const question = after.questions[event.questionId]
      if (question) upsert(this.db, 'questions', 'id', questionRow(question))
    }
    if (event.type === 'task.reset') {
      for (const question of Object.values(after.questions)) {
        upsert(this.db, 'questions', 'id', questionRow(question))
      }
    }
  }

  /** Loads the rows the event may touch into a projection, from SQL. */
  private projectionFor(event: StoredEvent): Projection {
    const projection = emptyProjection()
    if (event.taskId !== null) {
      const row = this.db
        .query('select * from tasks where id = ?')
        .get(event.taskId) as RawTask | null
      if (row) projection.tasks[row.id] = toTask(row)
    }
    if (isQuestionEvent(event)) {
      const row = this.db
        .query('select * from questions where id = ?')
        .get(event.questionId) as RawQuestion | null
      if (row) projection.questions[row.id] = toQuestion(row)
    }
    if (event.type === 'task.reset' && event.taskId !== null) {
      for (const question of this.openQuestions(event.taskId)) {
        projection.questions[question.id] = question
      }
    }
    return projection
  }

  task(id: string): ProjectedTask | null {
    const row = this.db.query('select * from tasks where id = ?').get(id) as RawTask | null
    return row ? toTask(row) : null
  }

  /**
   * `updated_at` is only millisecond resolution, so tasks touched in the same
   * tick need the rowid tie break or the queue view reshuffles between reads.
   */
  tasks(opts: { states?: readonly TaskState[]; limit?: number } = {}): ProjectedTask[] {
    const limit = opts.limit ?? 200
    const order = 'order by updated_at desc, rowid desc limit ?'
    if (opts.states?.length) {
      const holes = opts.states.map(() => '?').join(', ')
      const rows = this.db
        .query(`select * from tasks where state in (${holes}) ${order}`)
        .all(...opts.states, limit) as RawTask[]
      return rows.map(toTask)
    }
    const rows = this.db.query(`select * from tasks ${order}`).all(limit) as RawTask[]
    return rows.map(toTask)
  }

  /**
   * A column rather than an event: heartbeats land on every lease tick, so
   * folding them into the event log would drown the streams in noise. The
   * stall watcher reads this timestamp to tell a live worker from a dead one.
   */
  heartbeat(taskId: string): void {
    this.db.query('update tasks set last_heartbeat_at = ? where id = ?').run(Date.now(), taskId)
  }

  /**
   * Tasks in the given states whose last activity (worker heartbeat, falling
   * back to the last event) predates `beforeMs`. The stall watcher's scan set.
   */
  stalledTasks(
    states: readonly TaskState[],
    beforeMs: number,
  ): { id: string; state: TaskState; updatedAt: number; lastHeartbeatAt: number | null }[] {
    if (states.length === 0) return []
    const holes = states.map(() => '?').join(', ')
    const rows = this.db
      .query(
        `select id, state, updated_at, last_heartbeat_at from tasks
         where state in (${holes}) and max(coalesce(last_heartbeat_at, 0), updated_at) < ?`,
      )
      .all(...states, beforeMs) as {
      id: string
      state: string
      updated_at: number
      last_heartbeat_at: number | null
    }[]
    return rows.map((r) => ({
      id: r.id,
      state: r.state as TaskState,
      updatedAt: r.updated_at,
      lastHeartbeatAt: r.last_heartbeat_at,
    }))
  }

  /**
   * `withoutAgentLog` drops the agent.stream and checks.output lines a
   * dashboard keeps only in its log buffers, leaving usage and task chat,
   * which it folds into state.
   * Those lines are most of a long-lived store's bytes; `agentLog` serves them
   * per task instead.
   */
  events(
    opts: {
      taskId?: string | undefined
      sinceSeq?: number
      limit?: number
      withoutAgentLog?: boolean
    } = {},
  ): StoredEvent[] {
    const since = opts.sinceSeq ?? 0
    const limit = opts.limit ?? 500
    const logFilter = opts.withoutAgentLog
      ? ` and type != 'checks.output'
          and (type != 'agent.stream' or json_extract(body, '$.event.kind') = 'usage'
          or (task_id is not null and json_extract(body, '$.role') = 'chat'))`
      : ''
    const rows = (
      opts.taskId
        ? this.db
            .query(
              `select * from events where task_id = ? and seq > ?${logFilter} order by seq limit ?`,
            )
            .all(opts.taskId, since, limit)
        : this.db
            .query(`select * from events where seq > ?${logFilter} order by seq limit ?`)
            .all(since, limit)
    ) as { seq: number; ts: number; task_id: string | null; body: string }[]
    return this.toEvents(rows)
  }

  latestSeq(): number {
    const row = this.db.query('select coalesce(max(seq), 0) as seq from events').get() as {
      seq: number
    }
    return row.seq
  }

  /**
   * The latest `limit` agent.stream and checks.output events of one attempt
   * of a task (attempts count up from 1 at each task.reset), in seq order,
   * after `sinceSeq` and up to `untilSeq`.
   */
  agentLog(
    taskId: string,
    attempt: number,
    untilSeq: number,
    limit: number,
    sinceSeq = 0,
  ): StoredEvent[] {
    const resetsBefore = this.db
      .query(
        "select count(*) as n from events where task_id = ? and seq <= ? and type = 'task.reset'",
      )
      .get(taskId, sinceSeq) as { n: number }
    const rows = this.db
      .query(
        `select * from events where task_id = ? and seq > ? and seq <= ?
           and type in ('agent.stream', 'checks.output', 'task.reset') order by seq`,
      )
      .all(taskId, sinceSeq, untilSeq) as {
      seq: number
      ts: number
      task_id: string | null
      type: string
      body: string
    }[]
    let seen = 1 + resetsBefore.n
    const picked: typeof rows = []
    for (const row of rows) {
      if (row.type === 'task.reset') seen++
      else if (seen === attempt) picked.push(row)
    }
    return this.toEvents(picked.slice(-limit))
  }

  eventsSince(ts: number): StoredEvent[] {
    const rows = this.db.query('select * from events where ts >= ? order by ts, seq').all(ts) as {
      seq: number
      ts: number
      task_id: string | null
      body: string
    }[]
    return this.toEvents(rows)
  }

  /**
   * The most recent events for one task, oldest first, for windowed analysis
   * (e.g. the doom-loop guard). Reads from the tail so a long-lived task's
   * early history is never re-read.
   */
  recentEvents(taskId: string, limit: number): StoredEvent[] {
    const rows = this.db
      .query('select * from events where task_id = ? order by seq desc limit ?')
      .all(taskId, limit) as { seq: number; ts: number; task_id: string | null; body: string }[]
    return this.toEvents(rows.reverse())
  }

  private toEvents(
    rows: { seq: number; ts: number; task_id: string | null; body: string }[],
  ): StoredEvent[] {
    return rows.map((r) => ({
      seq: r.seq,
      ts: r.ts,
      taskId: r.task_id,
      ...(JSON.parse(r.body) as EventBody),
    }))
  }

  question(id: string): ProjectedQuestion | null {
    const row = this.db.query('select * from questions where id = ?').get(id) as RawQuestion | null
    return row ? toQuestion(row) : null
  }

  chatConversation(id: string): ChatConversation | null {
    const row = this.db
      .query('select body, updated_at from chat_conversations where id = ?')
      .get(id) as { body: string; updated_at: number } | null
    return row === null
      ? null
      : { ...(JSON.parse(row.body) as NewChatConversation), updatedAt: row.updated_at }
  }

  saveChatConversation(conversation: NewChatConversation): ChatConversation {
    const updatedAt = Date.now()
    this.db
      .query(
        `insert into chat_conversations (id, body, updated_at) values (?, ?, ?)
         on conflict(id) do update set body = excluded.body, updated_at = excluded.updated_at`,
      )
      .run(conversation.id, JSON.stringify(conversation), updatedAt)
    return { ...conversation, updatedAt }
  }

  createChatConversation(conversation: NewChatConversation): ChatConversation {
    const updatedAt = Date.now()
    this.db
      .query('insert or ignore into chat_conversations (id, body, updated_at) values (?, ?, ?)')
      .run(conversation.id, JSON.stringify(conversation), updatedAt)
    const created = this.chatConversation(conversation.id)
    if (created === null) throw new Error(`could not create chat session ${conversation.id}`)
    return created
  }

  /**
   * The most recent implement-run start for a task: the model/effort an
   * operator-facing surface can show without folding the whole event log.
   * Chat runs are skipped so chatting with a finished worker does not
   * overwrite the agent that did the work.
   */
  currentAgent(taskId: string): { model: string | null; effort: string | null } | null {
    const rows = this.db
      .query(
        `select body from events where task_id = ? and type = 'agent.started'
         order by seq desc limit 20`,
      )
      .all(taskId) as { body: string }[]
    for (const row of rows) {
      const body = JSON.parse(row.body) as {
        role: string
        model: string | null
        effort: string | null
      }
      if (body.role !== 'chat') {
        return { model: body.model ?? null, effort: body.effort ?? null }
      }
    }
    return null
  }

  /** Chat agents whose latest start has not been closed by an exit event. */
  activeChatAgents(): { taskId: string; seat: string }[] {
    return this.db
      .query(
        `select started.task_id as taskId, json_extract(started.body, '$.seat') as seat
         from events started
         where started.type = 'agent.started'
           and json_extract(started.body, '$.role') = 'chat'
           and json_extract(started.body, '$.seat') is not null
           and not exists (
             select 1 from events exited
             where exited.task_id = started.task_id
               and exited.type = 'agent.exited'
               and json_extract(exited.body, '$.role') = 'chat'
               and exited.seq > started.seq
           )`,
      )
      .all() as { taskId: string; seat: string }[]
  }

  /**
   * Lazily minted credential that binds an ask/answer to its task. A column
   * rather than an event so the secret never reaches the SSE stream; the cost
   * is that a manual rebuild mints a fresh one.
   */
  token(id: string): string {
    const row = this.db.query('select task_token from tasks where id = ?').get(id) as {
      task_token: string | null
    } | null
    if (row?.task_token) return row.task_token
    const token = crypto.randomUUID()
    this.db.query('update tasks set task_token = ? where id = ?').run(token, id)
    return token
  }

  openQuestions(taskId?: string): ProjectedQuestion[] {
    const rows = (
      taskId
        ? this.db
            .query(
              'select * from questions where resolved_at is null and task_id = ? order by asked_at',
            )
            .all(taskId)
        : this.db.query('select * from questions where resolved_at is null order by asked_at').all()
    ) as RawQuestion[]
    return rows.map(toQuestion)
  }

  /**
   * Questions still expecting an answer, including ones whose await poll timed
   * out, asked since their task's last reset (a reset starts a new attempt and
   * leaves the earlier ones unanswered for good). Oldest first.
   */
  unansweredQuestions(taskId?: string): ProjectedQuestion[] {
    const sql = `select q.* from questions q join tasks t on t.id = q.task_id
      where q.answer is null and q.asked_at >= t.created_at${taskId ? ' and q.task_id = ?' : ''}
      order by q.asked_at, q.rowid`
    const rows = (
      taskId ? this.db.query(sql).all(taskId) : this.db.query(sql).all()
    ) as RawQuestion[]
    return rows.map(toQuestion)
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close(): void {
    this.db.close()
  }
}
