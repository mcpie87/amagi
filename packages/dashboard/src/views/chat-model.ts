import type { ChatConversation } from '@amagi/core/store/store'

export type ChatMessage = { id: string; role: 'user' | 'assistant'; content: string }
export type ChatThread = ChatConversation & {
  /** This thread is stored on the server and kept in the page URL. */
  shared?: boolean
}
export type ChatOptions = {
  harnesses: { kind: string; model?: string; effort?: string }[]
  models: Record<string, string[]>
  efforts: Record<string, string[]>
  defaultHarness: { kind: string; model?: string; effort?: string }
}

export function storageKey(repo: string): string {
  return `amagi:chat:${repo}`
}

export function readThreads(repo: string): ChatThread[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(repo)) ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter(
      (thread): thread is ChatThread =>
        typeof thread === 'object' &&
        thread !== null &&
        'id' in thread &&
        typeof thread.id === 'string' &&
        'messages' in thread &&
        Array.isArray(thread.messages),
    )
  } catch {
    return []
  }
}

export function chatTitle(message: string): string {
  const title = message.replace(/\s+/g, ' ').trim()
  return title.length > 48 ? `${title.slice(0, 48)}…` : title || 'New chat'
}

export function conversationBody(thread: ChatThread) {
  return {
    title: thread.title,
    harness: thread.harness,
    model: thread.model,
    ...(thread.customModel === undefined ? {} : { customModel: thread.customModel }),
    effort: thread.effort,
    ...(thread.taskId === undefined ? {} : { taskId: thread.taskId }),
    ...(thread.sessionId === undefined ? {} : { sessionId: thread.sessionId }),
    messages: thread.messages,
  }
}

export function sameChatThread(a: ChatThread, b: ChatThread): boolean {
  return (
    a.title === b.title &&
    a.harness === b.harness &&
    a.model === b.model &&
    a.customModel === b.customModel &&
    a.effort === b.effort &&
    a.taskId === b.taskId &&
    a.sessionId === b.sessionId &&
    a.plan?.issueId === b.plan?.issueId &&
    a.plan?.draft?.title === b.plan?.draft?.title &&
    a.plan?.draft?.description === b.plan?.draft?.description &&
    a.messages.length === b.messages.length &&
    a.messages.every((message, index) => {
      const other = b.messages[index]
      return other !== undefined && message.role === other.role && message.content === other.content
    })
  )
}

export function sameChatSettings(a: ChatThread, b: ChatThread): boolean {
  return (
    a.harness === b.harness &&
    a.model === b.model &&
    a.customModel === b.customModel &&
    a.effort === b.effort
  )
}

export function harnessLabel(kind: string): string {
  if (kind === 'claude') return 'Claude'
  if (kind === 'codex') return 'Codex'
  if (kind === 'opencode') return 'OpenCode'
  if (kind === 'omp') return 'Oh My Pi'
  if (kind === 'agy') return 'Antigravity'
  return kind
}

export function parseSseBlock(block: string): { event: string; data: string } | null {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  return data.length > 0 ? { event, data: data.join('\n') } : null
}

const DAY_MS = 86_400_000

export function groupLabel(updatedAt: number): string {
  const startOfToday = new Date().setHours(0, 0, 0, 0)
  if (updatedAt >= startOfToday) return 'Today'
  if (updatedAt >= startOfToday - DAY_MS) return 'Yesterday'
  if (updatedAt >= startOfToday - 7 * DAY_MS) return 'Previous 7 days'
  return 'Older'
}

export function newThread(options: ChatOptions): ChatThread | null {
  const harness =
    options.harnesses.find((item) => item.kind === options.defaultHarness.kind) ??
    options.harnesses[0]
  if (harness === undefined) return null
  return {
    id: crypto.randomUUID(),
    title: 'New chat',
    updatedAt: Date.now(),
    harness: harness.kind,
    model: harness.model ?? '',
    customModel: false,
    effort: harness.effort ?? '',
    messages: [],
  }
}

export function fuzzyScore(candidate: string, query: string): number | null {
  const text = candidate.toLowerCase()
  const needle = query.toLowerCase().trim()
  if (needle === '') return 0
  const substring = text.indexOf(needle)
  if (substring !== -1) return substring

  let position = -1
  let gaps = 0
  for (const character of needle) {
    const next = text.indexOf(character, position + 1)
    if (next === -1) return null
    if (position !== -1) gaps += next - position - 1
    position = next
  }
  return 100 + gaps
}

export const SUGGESTIONS = ['Summarize this repository', 'Explain a file', 'Help me debug an issue']
