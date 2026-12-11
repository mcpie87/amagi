import { agentLogKey, agentLogStore } from '@amagi/core/agent-log'
import type { StoredEvent } from '@amagi/core/events'
import type { ReadyTask } from '@amagi/core/run-service'
import { type DashboardState, initialDashboardState, reduceBatch } from '@amagi/core/view'
import { useEffect, useReducer, useRef, useState } from 'react'
import { apiBase } from './api.ts'
import { followRepo, pollOk, type StreamStatus, usePoll } from './hub-client.ts'

const REPO_POLL_MS = 4000
const EVENT_PAGE = 500
export const noTasks: ReadyTask[] = []

/** The replayed seq each agent log buffer was backfilled up to. */
export const backfills = new Map<string, number>()

export type RepoSnapshot = {
  state: DashboardState
  readyQueue: ReadyTask[]
  connection: StreamStatus
  /** null until replay finishes, undefined when polling instead of streaming */
  replayed?: number | null
}

export function RepoFeed({
  repo,
  polling,
  publish,
}: {
  repo: string
  polling: boolean
  publish: (repo: string, snapshot: RepoSnapshot | null) => void
}) {
  const [state, dispatch] = useReducer(reduceBatch, undefined, initialDashboardState)
  const queuePoll = usePoll(`${apiBase}/api/repos/${repo}/ready-queue`, REPO_POLL_MS)
  const readyQueue = pollOk(queuePoll) ? (queuePoll.body as ReadyTask[]) : noTasks
  const [connection, setConnection] = useState<StreamStatus>('connecting')
  const latestSeqRef = useRef(0)
  const attemptsRef = useRef(new Map<string, number>())
  const replayedRef = useRef<number | null>(null)
  const [replayed, setReplayed] = useState<number | null>(null)

  useEffect(() => {
    publish(repo, { state, readyQueue, connection, ...(polling ? {} : { replayed }) })
  }, [publish, repo, state, readyQueue, connection, polling, replayed])

  useEffect(() => () => publish(repo, null), [publish, repo])

  useEffect(() => {
    // HTTP/1 limits concurrent SSE connections per origin. All mode polls
    // compact event pages so feeds can't starve the dashboard's other requests.
    if (polling) {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let cursor = 0
      let caughtUp = false
      const poll = async () => {
        const batch: StoredEvent[] = []
        try {
          let page: StoredEvent[]
          do {
            const response = await fetch(
              `${apiBase}/api/repos/${repo}/events?compact=1&sinceSeq=${cursor}&limit=${EVENT_PAGE}`,
              { signal: controller.signal },
            )
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            page = (await response.json()) as StoredEvent[]
            if (controller.signal.aborted) return
            cursor = Number(response.headers.get('x-amagi-next-seq') ?? page.at(-1)?.seq ?? cursor)
            for (const event of page) {
              if (!notifyEvent(event, caughtUp)) batch.push(event)
            }
          } while (page.length === EVENT_PAGE)
          caughtUp = true
          setConnection('connected')
        } catch {
          if (!controller.signal.aborted) setConnection('reconnecting')
        } finally {
          if (!controller.signal.aborted && batch.length > 0) dispatch(batch)
          if (!controller.signal.aborted) timer = setTimeout(poll, REPO_POLL_MS)
        }
      }
      void poll()
      return () => {
        controller.abort()
        clearTimeout(timer)
      }
    }

    agentLogStore.clear(`${repo}/`)
    forgetBackfills(repo)
    // A replay delivers tens of thousands of events back to back; one dispatch
    // each meant one full render each. Queue them and fold once per frame.
    let pending: StoredEvent[] = []
    let frame: number | null = null
    const flush = () => {
      frame = null
      if (pending.length === 0) return
      const batch = pending
      pending = []
      dispatch(batch)
    }
    const enqueue = (event: StoredEvent) => {
      pending.push(event)
      frame ??= requestAnimationFrame(flush)
    }
    const receive = (data: string) => {
      try {
        const parsed = JSON.parse(data) as StoredEvent
        notifyEvent(parsed, true)
        if (parsed.seq <= latestSeqRef.current) return
        latestSeqRef.current = parsed.seq
        // agent.stream is the hot path: hundreds of lines/sec of assistant
        // text and tool output. It bypasses the reducer entirely so it never
        // costs a setState per line; the ring buffer in agentLog.ts owns it
        // and batches renders on requestAnimationFrame instead.
        if (parsed.type === 'task.reset' && parsed.taskId !== null) {
          const attempts = attemptsRef.current
          attempts.set(parsed.taskId, (attempts.get(parsed.taskId) ?? 1) + 1)
        }
        if (parsed.type === 'agent.stream') {
          // Lines up to the replayed seq come from the per-task backfill.
          const live = replayedRef.current !== null && parsed.seq > replayedRef.current
          if (parsed.taskId !== null && live) {
            const attempt = attemptsRef.current.get(parsed.taskId) ?? 1
            agentLogStore.append(
              agentLogKey(repo, parsed.taskId, attempt),
              parsed.role,
              parsed.ts,
              parsed.event,
            )
          }
          // Keep sparse usage for sessions, and task chat output for the chat
          // panel. Null-task text and tool events stay out of state.
          if (parsed.event.kind === 'usage' || (parsed.taskId !== null && parsed.role === 'chat'))
            enqueue(parsed)
        } else if (parsed.type === 'checks.output') {
          const live = replayedRef.current !== null && parsed.seq > replayedRef.current
          if (parsed.taskId !== null && live) {
            const attempt = attemptsRef.current.get(parsed.taskId) ?? 1
            agentLogStore.appendCheckOutput(
              agentLogKey(repo, parsed.taskId, attempt),
              parsed.ts,
              parsed.text,
            )
          }
        } else {
          enqueue(parsed)
        }
      } catch {
        // a malformed event must not drop the stream
      }
    }
    const unfollow = followRepo(repo, {
      status: (status) => {
        setConnection(status)
      },
      events: (data) => {
        for (const item of data) receive(item)
      },
      replayed: (seq) => {
        replayedRef.current = seq
        setReplayed(seq)
      },
    })
    return () => {
      unfollow()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [repo, polling])
  return null
}

function notifyEvent(event: StoredEvent, live: boolean): boolean {
  if (event.type === 'notify.idle') {
    if (live) {
      window.dispatchEvent(
        new CustomEvent('amagi:idle-notification', {
          detail: { title: event.title, body: event.body },
        }),
      )
    }
    return true
  }
  if (event.type === 'notify.failed' && event.channel === 'libnotify') {
    if (live) {
      window.dispatchEvent(
        new CustomEvent('amagi:desktop-notification-failure', {
          detail: { title: event.title, body: event.detail },
        }),
      )
    }
    return true
  }
  return false
}

export function isLogEvent(
  event: StoredEvent,
): event is Extract<StoredEvent, { type: 'agent.stream' | 'checks.output' }> {
  return event.type === 'agent.stream' || event.type === 'checks.output'
}

function forgetBackfills(repo: string): void {
  for (const key of backfills.keys()) if (key.startsWith(`${repo}/`)) backfills.delete(key)
}
