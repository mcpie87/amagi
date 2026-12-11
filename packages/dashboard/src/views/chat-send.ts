import type { ChatConversation } from '@amagi/core/store/store'
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react'
import { apiBase } from '../api.ts'
import {
  type ChatMessage,
  type ChatOptions,
  type ChatThread,
  chatTitle,
  parseSseBlock,
} from './chat-model.ts'

export type SendChatContext = {
  repo: string
  options: ChatOptions | null
  sendingRef: MutableRefObject<boolean>
  abortRef: MutableRefObject<AbortController | null>
  activeIdRef: RefObject<string | null>
  sharedSnapshots: MutableRefObject<Map<string, ChatThread>>
  setThreads: Dispatch<SetStateAction<ChatThread[]>>
  setError: (message: string | null) => void
  setActivity: (activity: string | null) => void
  setSending: (sending: boolean) => void
  navigate: (options: {
    to: '/chat'
    search: { repo: string; chat: string }
    replace: boolean
  }) => void
  appendAssistantText: (threadId: string, messageId: string, chunk: string) => void
  resyncStream: (repo?: string) => void
}

export async function sendChatMessage(ctx: SendChatContext, thread: ChatThread, message: string) {
  const { repo, options, sendingRef, abortRef, activeIdRef, sharedSnapshots, setThreads } = ctx
  const { setError, setActivity, setSending, navigate, appendAssistantText } = ctx
  const { resyncStream } = ctx
  if (sendingRef.current || repo === null) return
  sendingRef.current = true
  setError(null)
  setActivity('Thinking…')
  setSending(true)
  const userMessage: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: message }
  const assistantMessage: ChatMessage = {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: '',
  }
  const history = thread.messages
    .filter((item) => item.content.trim() !== '')
    .slice(-50)
    .map(({ role, content }) => ({ role, content }))
  const modelOptions = [
    ...(options?.models[thread.harness] ?? []),
    options?.harnesses.find((item) => item.kind === thread.harness)?.model,
  ]
  const customModel =
    thread.customModel ?? (thread.model !== '' && !modelOptions.includes(thread.model))
  setThreads((current) =>
    current.map((item) =>
      item.id === thread.id
        ? {
            ...item,
            title: item.messages.length === 0 ? chatTitle(message) : item.title,
            updatedAt: Date.now(),
            ...(item.plan === undefined ? {} : { plan: { ...item.plan, draft: null } }),
            messages: [...item.messages, userMessage, assistantMessage],
          }
        : item,
    ),
  )

  const controller = new AbortController()
  abortRef.current = controller
  try {
    const response = await fetch(`${apiBase}/api/repos/${encodeURIComponent(repo)}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        conversationId: thread.id,
        harness: thread.harness,
        ...(thread.model.trim() === '' ? {} : { model: thread.model.trim() }),
        customModel,
        ...(thread.effort.trim() === '' ? {} : { effort: thread.effort.trim() }),
        ...(thread.taskId === undefined ? {} : { taskId: thread.taskId }),
        ...(thread.sessionId === undefined ? {} : { sessionId: thread.sessionId }),
        message,
        history,
      }),
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? `HTTP ${response.status}`)
    }
    setThreads((current) =>
      current.map((item) => (item.id === thread.id ? { ...item, shared: true } : item)),
    )
    sharedSnapshots.current.set(thread.id, { ...thread, shared: true })
    if (activeIdRef.current === thread.id) {
      void navigate({ to: '/chat', search: { repo, chat: thread.id }, replace: true })
    }
    if (response.body === null) throw new Error('chat response has no stream')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const handle = (block: string) => {
      const packet = parseSseBlock(block)
      if (packet === null) return
      if (packet.event === 'agent') {
        const agentEvent = JSON.parse(packet.data) as {
          kind?: string
          text?: string
          message?: string
          name?: string
        }
        if (agentEvent.kind === 'text' && typeof agentEvent.text === 'string') {
          setActivity(null)
          appendAssistantText(thread.id, assistantMessage.id, agentEvent.text)
        } else if (agentEvent.kind === 'status' && typeof agentEvent.message === 'string') {
          setActivity(agentEvent.message)
        } else if (agentEvent.kind === 'tool_use' && typeof agentEvent.name === 'string') {
          setActivity(`Using ${agentEvent.name}…`)
        }
      } else if (packet.event === 'error') {
        const detail = JSON.parse(packet.data) as { error?: string }
        setError(detail.error ?? 'chat run failed')
      } else if (packet.event === 'done') {
        const result = JSON.parse(packet.data) as {
          ok?: boolean
          error?: string
          draft?: NonNullable<ChatConversation['plan']>['draft']
          sessionId?: string | null
        }
        if (result.ok === false) setError(result.error ?? 'chat run failed')
        if (result.draft !== undefined) {
          const draft = result.draft
          setThreads((current) =>
            current.map((item) =>
              item.id === thread.id && item.plan !== undefined
                ? { ...item, plan: { ...item.plan, draft } }
                : item,
            ),
          )
        }
        const sessionId = result.sessionId
        if (thread.taskId !== undefined && typeof sessionId === 'string') {
          setThreads((current) =>
            current.map((item) => (item.id === thread.id ? { ...item, sessionId } : item)),
          )
        }
      }
    }
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        handle(buffer.slice(0, boundary).replace(/\r/g, ''))
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim() !== '') handle(buffer.replace(/\r/g, ''))
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      setThreads((current) =>
        current.map((item) =>
          item.id !== thread.id
            ? item
            : {
                ...item,
                messages: item.messages.map((reply) =>
                  reply.id === assistantMessage.id && reply.content === ''
                    ? { ...reply, content: 'Stopped.' }
                    : reply,
                ),
              },
        ),
      )
    } else {
      setError(err instanceof Error ? err.message : 'could not reach the amagi server')
    }
  } finally {
    if (abortRef.current === controller) {
      abortRef.current = null
      sendingRef.current = false
      setSending(false)
      setActivity(null)
    }
    // A task turn may have asked for git writes; a stale event stream would hide the cards.
    if (thread.taskId !== undefined) resyncStream(repo)
  }
}
