import { Link } from '@tanstack/react-router'
import { SquarePen } from 'lucide-react'
import type { RefObject } from 'react'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from '../components/ui/sidebar.tsx'
import { Icon } from '../ui.tsx'
import { type ChatOptions, type ChatThread, SUGGESTIONS } from './chat-model.ts'
import { ChatOptionsBar } from './chat-options.tsx'
import {
  ChatComposer,
  ChatEmpty,
  ChatTranscript,
  type GitRequest,
  GitRequestCard,
} from './chat-window.tsx'
import { secondary } from './settings-ui.tsx'

export function ChatConversation(props: {
  repo: string | null
  activeThread: ChatThread | undefined
  activeId: string | null
  loadingShared: boolean
  sending: boolean
  activity: string | null
  error: string | null
  text: string
  options: ChatOptions | null
  modelStatuses: Record<string, 'loading' | 'ready' | 'error'>
  pendingRequests: GitRequest[]
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onTextChange: (text: string) => void
  onSend: (message: string) => void
  onStop: (() => void) | undefined
  onReviewDraft: () => void
  onDecideGitRequest: (thread: ChatThread, request: GitRequest, approve: boolean) => Promise<void>
  onSuggestion: (suggestion: string) => void
  onUpdateActive: (patch: Partial<ChatThread>) => void
}) {
  const { repo, activeThread, activeId, loadingShared, sending, activity, error, text } = props
  const { options, modelStatuses, pendingRequests, textareaRef, onTextChange, onSend } = props
  const { onStop, onReviewDraft, onDecideGitRequest, onSuggestion, onUpdateActive } = props
  const plan = activeThread?.plan
  const draft = plan?.draft
  const filedIssue = plan?.issueId
  const activeTaskId = activeThread?.taskId
  const activeMessages = activeThread?.messages ?? []
  const isEmpty = activeMessages.length === 0
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-3 px-4 sm:px-6">
        <h1 className="ml-20 min-w-0 flex-1 truncate text-sm font-medium text-fg md:ml-10">
          {isEmpty && plan === undefined ? '' : activeThread?.title}
        </h1>
        {activeTaskId !== undefined && repo !== null && (
          <Link
            to="/tasks/$id"
            params={{ id: activeTaskId }}
            search={{ repo }}
            className="shrink-0 text-xs text-sky-ink hover:underline"
          >
            Open task {activeTaskId}
          </Link>
        )}
        {plan !== undefined && (
          <span className="shrink-0 text-xs text-fg-muted">
            {repo} · {plan.tracker}
          </span>
        )}
      </header>

      {isEmpty ? (
        <ChatEmpty>
          {loadingShared ? (
            <p role="status" className="text-lg font-medium text-fg-strong">
              Opening chat…
            </p>
          ) : (
            <>
              <h2 className="text-3xl font-normal tracking-tight text-fg-strong">
                {plan === undefined ? 'What can I help with?' : 'What task do you want to plan?'}
              </h2>
              <p className="mt-2 max-w-md text-sm text-fg-faint">
                {plan === undefined
                  ? `Ask anything about ${repo ?? 'this repository'}. The assistant can read it but not change it.`
                  : 'Describe the idea. Review and file the draft when it is ready. This will not start implementation.'}
              </p>
            </>
          )}
        </ChatEmpty>
      ) : (
        <ChatTranscript
          key={activeId}
          messages={activeMessages}
          streaming={sending}
          activity={activity}
        >
          {activeThread !== undefined &&
            pendingRequests.map((request) => (
              <GitRequestCard
                key={request.requestId}
                request={request}
                disabled={sending}
                onDecide={(approve) => onDecideGitRequest(activeThread, request, approve)}
              />
            ))}
        </ChatTranscript>
      )}

      <div className="shrink-0 px-4 pb-3 sm:px-6">
        <div className="mx-auto max-w-3xl">
          {error !== null && (
            <p
              role="alert"
              className="mb-2 rounded-xl border border-red-edge bg-red-soft px-3 py-2 text-xs text-red-ink"
            >
              {error}
            </p>
          )}
          {filedIssue !== undefined ? (
            <p role="status" className="mb-2 text-sm text-emerald-ink">
              Filed {filedIssue}.
            </p>
          ) : (
            !sending &&
            draft != null && (
              <button type="button" className={`${secondary} mb-2`} onClick={onReviewDraft}>
                Review issue draft
              </button>
            )
          )}
          <ChatComposer
            text={text}
            onTextChange={onTextChange}
            textareaRef={textareaRef}
            onSend={onSend}
            onStop={onStop}
            hidden={filedIssue !== undefined}
            disabled={activeThread === undefined || options === null || loadingShared}
            placeholder={
              isEmpty
                ? plan === undefined
                  ? 'How can I help you today?'
                  : 'Describe the task…'
                : 'Reply…'
            }
          >
            {activeThread !== undefined && options !== null && (
              <ChatOptionsBar
                thread={activeThread}
                options={options}
                modelsStatus={modelStatuses[activeThread.harness]}
                disabled={sending}
                harnessLocked={
                  activeThread.sessionId !== undefined || activeThread.messages.length > 0
                }
                onChange={onUpdateActive}
              />
            )}
          </ChatComposer>
          {filedIssue === undefined && (
            <p className="mt-2 text-center text-[11px] text-fg-faint">
              Enter to send, Shift+Enter for a new line. Chats are kept in this browser.
            </p>
          )}
        </div>
      </div>

      {isEmpty && plan === undefined && (
        <div className="flex flex-1 flex-wrap content-start justify-center gap-2 px-4 pt-3">
          {SUGGESTIONS.map((suggestion) => (
            <button
              type="button"
              key={suggestion}
              onClick={() => onSuggestion(suggestion)}
              disabled={activeThread === undefined}
              className="h-fit rounded-full border border-line-strong px-3.5 py-1.5 text-xs text-fg-muted hover:bg-surface hover:text-fg disabled:opacity-50"
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ChatThreadSidebar({
  groups,
  activeId,
  repo,
  newChatDisabled,
  onCreate,
  onSelect,
  onDelete,
}: {
  groups: { label: string; threads: ChatThread[] }[]
  activeId: string | null
  repo: string | null
  newChatDisabled: boolean
  onCreate: () => void
  onSelect: (thread: ChatThread) => void
  onDelete: (id: string) => void
}) {
  return (
    <Sidebar collapsible="offcanvas">
      <SidebarHeader className="pl-12">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={onCreate} disabled={newChatDisabled}>
              <span className="flex w-full items-center justify-between gap-2">
                <span className="group-data-[collapsible=icon]:hidden">New chat</span>
                <SquarePen aria-hidden="true" className="size-4 shrink-0" />
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        {groups.length === 0 && (
          <p className="px-3 text-xs leading-5 text-fg-faint">
            Your conversations will appear here.
          </p>
        )}
        {groups.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
            <SidebarMenu>
              {group.threads.map((thread) => (
                <SidebarMenuItem key={thread.id}>
                  <SidebarMenuButton
                    isActive={thread.id === activeId}
                    onClick={() => onSelect(thread)}
                    title={thread.title}
                  >
                    <span>{thread.title}</span>
                  </SidebarMenuButton>
                  <SidebarMenuAction
                    showOnHover
                    aria-label={`Delete ${thread.title}`}
                    title="Delete"
                    onClick={() => onDelete(thread.id)}
                  >
                    <Icon name="close" size={13} />
                  </SidebarMenuAction>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter>
        <p className="truncate px-2 text-[11px] text-fg-faint">
          {repo ?? 'No repository selected'}
        </p>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
