import { taskEvents } from '@amagi/core/view'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { SidebarProvider, SidebarTrigger } from '../components/ui/sidebar.tsx'
import { chatRoute } from '../routes.tsx'
import { useDashboard, useRepoState } from '../store.tsx'
import {
  type ChatThread,
  conversationBody,
  groupLabel,
  newThread,
  readThreads,
  sameChatSettings,
  sameChatThread,
  storageKey,
} from './chat-model.ts'
import { useChatOptions } from './chat-options.tsx'
import { ChatConversation, ChatThreadSidebar } from './chat-panes.tsx'
import { sendChatMessage } from './chat-send.ts'
import { type GitRequest, pendingGitRequests } from './chat-window.tsx'
import { IssueFormModal } from './issue-form.tsx'

async function getThread(repo: string, id: string): Promise<ChatThread> {
  const res = await fetch(
    `${apiBase}/api/repos/${encodeURIComponent(repo)}/chat/${encodeURIComponent(id)}`,
  )
  const body = (await res.json().catch(() => null)) as { error?: string } | null
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
  return body as unknown as ChatThread
}

export function ChatView() {
  const { selected, repos, selectRepo } = useDashboard()
  const { repo: linkedRepo, chat, thread: legacyThread, triage } = useSearch({ from: chatRoute.id })
  const thread = chat ?? legacyThread
  useEffect(() => {
    if (
      selected !== null &&
      linkedRepo !== undefined &&
      selected !== linkedRepo &&
      repos?.some((repo) => repo.key === linkedRepo)
    ) {
      selectRepo(linkedRepo)
    }
  }, [selected, linkedRepo, repos, selectRepo])

  if (
    linkedRepo !== undefined &&
    repos !== null &&
    !repos.some((repo) => repo.key === linkedRepo)
  ) {
    return <p className="p-6 text-sm text-fg-muted">Repository “{linkedRepo}” is unavailable.</p>
  }
  const repo = linkedRepo ?? selected
  if (repo === null)
    return <p className="p-6 text-sm text-fg-muted">Select a repository to start a chat.</p>
  return <ChatWorkspace key={repo} repo={repo} threadTarget={thread} triageTarget={triage} />
}

// Keyed by repo: threads load from that repo's storage on mount, so a stale write can't cross repos.
function ChatWorkspace({
  repo,
  threadTarget,
  triageTarget,
}: {
  repo: string | null
  threadTarget: string | undefined
  triageTarget?: string | undefined
}) {
  const { resyncStream } = useDashboard()
  const state = useRepoState(repo)
  const navigate = useNavigate()
  // StrictMode replays effects; one click must open exactly one triage thread.
  const startedTriage = useRef<string | null>(null)
  const [threads, setThreads] = useState<ChatThread[]>(() =>
    repo === null ? [] : readThreads(repo),
  )
  const [activeId, setActiveId] = useState<string | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  // State lags a render: an approve and a send in the same tick would both see `sending` false.
  const sendingRef = useRef(false)
  const [activity, setActivity] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [sharedLoaded, setSharedLoaded] = useState<string | null>(null)
  const sharedSnapshots = useRef(new Map<string, ChatThread>())
  const abortRef = useRef<AbortController | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const activeThread = threads.find((thread) => thread.id === activeId)
  const plan = activeThread?.plan
  const draft = plan?.draft
  const activeHarness = activeThread?.harness
  const { options, modelStatuses } = useChatOptions(repo, activeHarness, setError)
  const activeTaskId = activeThread?.taskId
  const pendingRequests =
    activeTaskId === undefined ? [] : pendingGitRequests(taskEvents(state, activeTaskId))
  const needsThread = options !== null && activeThread === undefined && threadTarget === undefined
  const loadingShared = threadTarget !== undefined && sharedLoaded !== threadTarget
  const history = threads
    .filter((thread) => thread.messages.length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const groups: { label: string; threads: ChatThread[] }[] = []
  for (const thread of history) {
    const label = groupLabel(thread.updatedAt)
    const group = groups.at(-1)
    if (group?.label === label) group.threads.push(thread)
    else groups.push({ label, threads: [thread] })
  }

  useEffect(() => () => abortRef.current?.abort(), [])

  // Written once a turn ends, not on every streamed chunk.
  useEffect(() => {
    if (repo === null || sending) return
    try {
      localStorage.setItem(
        storageKey(repo),
        JSON.stringify(threads.filter((thread) => thread.messages.length > 0)),
      )
    } catch {
      // The conversation remains available for this page visit if storage is full.
    }
  }, [repo, threads, sending])

  useEffect(() => {
    if (repo === null || threadTarget === undefined) return
    let active = true
    let timer: number | undefined
    const poll = () => {
      if (sendingRef.current || activeIdRef.current !== threadTarget) return
      getThread(repo, threadTarget)
        .then((thread) => {
          // A poll answered after a send started would replace the streaming reply with the old snapshot.
          if (!active) return
          const sharedThread = { ...thread, shared: true }
          const previousSnapshot = sharedSnapshots.current.get(sharedThread.id)
          setThreads((current) =>
            current.map((item) => {
              if (item.id !== sharedThread.id) return item
              const preserveLocalSettings =
                previousSnapshot !== undefined && !sameChatSettings(item, previousSnapshot)
              const merged: ChatThread = preserveLocalSettings
                ? {
                    ...sharedThread,
                    harness: item.harness,
                    model: item.model,
                    effort: item.effort,
                  }
                : sharedThread
              if (preserveLocalSettings) {
                if (item.customModel === undefined) delete merged.customModel
                else merged.customModel = item.customModel
              }
              return sameChatThread(item, merged) ? item : merged
            }),
          )
          sharedSnapshots.current.set(sharedThread.id, sharedThread)
        })
        .catch(() => {})
    }
    setSharedLoaded(null)
    getThread(repo, threadTarget)
      .then((thread) => {
        if (!active) return
        const sharedThread = { ...thread, shared: true }
        sharedSnapshots.current.set(thread.id, sharedThread)
        setThreads((current) => [
          sharedThread,
          ...current.filter((item) => item.id !== sharedThread.id),
        ])
        activeIdRef.current = thread.id
        setActiveId(thread.id)
        setError(null)
        void navigate({ to: '/chat', search: { repo, chat: thread.id }, replace: true })
        timer = window.setInterval(poll, 3000)
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'could not load chat session')
      })
      .finally(() => {
        if (active) setSharedLoaded(threadTarget)
      })
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [repo, threadTarget, navigate])

  // The task page's full triage button lands here with ?triage=<id>: open a
  // thread bound to the task with the opening request in the composer. The
  // operator sends it: any link, an agent-written one included, can carry the
  // param. It is dropped so a reload does not open a second thread.
  useEffect(() => {
    if (triageTarget === undefined || repo === null || options === null) return
    if (startedTriage.current === triageTarget) return
    startedTriage.current = triageTarget
    void navigate({ to: '/chat', search: {}, replace: true })
    const draft = newThread(options)
    if (draft === null) return
    const thread: ChatThread = {
      ...draft,
      title: `Full triage: ${triageTarget}`,
      taskId: triageTarget,
    }
    setThreads((current) => [thread, ...current])
    activeIdRef.current = thread.id
    setActiveId(thread.id)
    setError(null)
    setText(
      `Perform a full triage of ${triageTarget}: triage it, implement it, check and review your work, then land it through amagi git requests.`,
    )
  }, [triageTarget, repo, options, navigate])

  // Like claude.ai, the page opens on a fresh draft; it only enters history once sent.
  // A pending ?triage= opens its own thread in the same commit; a draft would steal focus.
  useEffect(() => {
    if (!needsThread || options === null || triageTarget !== undefined) return
    const thread = newThread(options)
    if (thread === null) return
    setThreads((current) => [thread, ...current])
    activeIdRef.current = thread.id
    setActiveId(thread.id)
  }, [needsThread, options, triageTarget])

  useEffect(() => {
    if (activeId !== null && !reviewing) textareaRef.current?.focus()
  }, [activeId, reviewing])

  const selectThread = (thread: ChatThread) => {
    const id = thread.id
    activeIdRef.current = id
    setReviewing(false)
    setActiveId(id)
    setError(null)
    if (repo === null) {
      void navigate({ to: '/chat', search: {}, replace: true })
      return
    }
    if (thread.shared) {
      void navigate({ to: '/chat', search: { repo, chat: id }, replace: true })
      return
    }
    void fetch(`${apiBase}/api/repos/${encodeURIComponent(repo)}/chat/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(conversationBody(thread)),
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null
          throw new Error(body?.error ?? `HTTP ${response.status}`)
        }
        const stored = { ...((await response.json()) as ChatThread), shared: true }
        sharedSnapshots.current.set(id, stored)
        setThreads((current) =>
          current.map((item) => (item.id === id ? { ...stored, shared: true } : item)),
        )
        if (activeIdRef.current === id) {
          void navigate({ to: '/chat', search: { repo, chat: id }, replace: true })
        }
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : 'could not store chat session')
      })
  }

  const updateActive = (patch: Partial<ChatThread>) => {
    if (activeId === null) return
    setThreads((current) =>
      current.map((thread) =>
        thread.id === activeId ? { ...thread, ...patch, updatedAt: Date.now() } : thread,
      ),
    )
  }

  const createThread = () => {
    if (activeThread !== undefined && activeThread.messages.length === 0) {
      textareaRef.current?.focus()
      return
    }
    if (options === null) return
    const thread = newThread(options)
    if (thread === null) return
    setThreads((current) => [thread, ...current])
    selectThread(thread)
  }

  const deleteThread = (id: string) => {
    setThreads((current) => current.filter((thread) => thread.id !== id))
    if (activeId === id) {
      activeIdRef.current = null
      setActiveId(null)
      void navigate({ to: '/chat', search: repo === null ? {} : { repo }, replace: true })
    }
  }

  const appendAssistantText = (threadId: string, messageId: string, chunk: string) => {
    setThreads((current) =>
      current.map((thread) =>
        thread.id !== threadId
          ? thread
          : {
              ...thread,
              updatedAt: Date.now(),
              messages: thread.messages.map((message) =>
                message.id === messageId
                  ? { ...message, content: message.content + chunk }
                  : message,
              ),
            },
      ),
    )
  }

  const send = (message: string) => {
    if (activeThread === undefined) return
    setText('')
    void sendMessage(activeThread, message)
  }

  const sendMessage = (thread: ChatThread, message: string) =>
    sendChatMessage(
      {
        repo: repo as string,
        options,
        sendingRef,
        abortRef,
        activeIdRef,
        sharedSnapshots,
        setThreads,
        setError,
        setActivity,
        setSending,
        navigate: (opts) => void navigate(opts),
        appendAssistantText,
        resyncStream,
      },
      thread,
      message,
    )

  const decideGitRequest = async (thread: ChatThread, request: GitRequest, approve: boolean) => {
    if (repo === null || thread.taskId === undefined) return
    setError(null)
    try {
      const res = await fetch(
        `${apiBase}/api/repos/${encodeURIComponent(repo)}/tasks/${encodeURIComponent(thread.taskId)}/git-requests/${encodeURIComponent(request.requestId)}/decision`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approve }),
        },
      )
      const body = (await res.json().catch(() => null)) as {
        result?: string
        error?: string
      } | null
      resyncStream(repo)
      if (!res.ok || body?.result === undefined) {
        setError(body?.error ?? `HTTP ${res.status}`)
        return
      }
      await sendMessage(
        thread,
        `amagi: the operator ${approve ? 'approved' : 'declined'} \`${request.verb}\`. Result: ${body.result}`,
      )
    } catch {
      setError('could not reach the amagi server')
    }
  }

  const issueForm =
    reviewing && activeThread !== undefined && repo !== null && plan !== undefined && draft != null
      ? {
          repo,
          mode: 'create' as const,
          initial: draft,
          planSessionId: activeThread.id,
          onClose: () => setReviewing(false),
          onSaved: (id: string) => {
            setReviewing(false)
            updateActive({ plan: { ...plan, draft: null, issueId: id } })
          },
        }
      : null

  return (
    <SidebarProvider
      shortcut={false}
      className="relative -mx-4 -my-6 h-[100dvh] min-h-0 overflow-hidden bg-app sm:-mx-6"
    >
      <ChatThreadSidebar
        groups={groups}
        activeId={activeId}
        repo={repo}
        newChatDisabled={options === null || options.harnesses.length === 0}
        onCreate={createThread}
        onSelect={selectThread}
        onDelete={deleteThread}
      />

      <SidebarTrigger
        aria-label="Toggle chat sidebar"
        title="Toggle chat sidebar"
        className="absolute left-2 top-2.5 z-30"
      />

      <ChatConversation
        repo={repo}
        activeThread={activeThread}
        activeId={activeId}
        loadingShared={loadingShared}
        sending={sending}
        activity={activity}
        error={error}
        text={text}
        options={options}
        modelStatuses={modelStatuses}
        pendingRequests={pendingRequests}
        textareaRef={textareaRef}
        onTextChange={setText}
        onSend={send}
        onStop={sending ? () => abortRef.current?.abort() : undefined}
        onReviewDraft={() => setReviewing(true)}
        onDecideGitRequest={(thread, request, approve) =>
          decideGitRequest(thread, request, approve)
        }
        onSuggestion={(suggestion) => {
          setText(suggestion)
          textareaRef.current?.focus()
        }}
        onUpdateActive={updateActive}
      />
      {issueForm !== null && <IssueFormModal {...issueForm} />}
    </SidebarProvider>
  )
}
