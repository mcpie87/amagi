import type { StoredEvent } from '@amagi/core/events'
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import logoGlyph from '../assets/logo-glyph.png'
import { Markdown } from '../markdown.tsx'
import { Icon } from '../ui.tsx'

export type ChatMessage = {
  id: string | number
  role: 'user' | 'assistant'
  content: string
  label?: string
}

export function ChatEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-end px-4 pb-8 text-center">
      <img src={logoGlyph} alt="Amagi" className="mb-5 h-12 w-auto" />
      {children}
    </div>
  )
}

function ThinkingIndicator({ label }: { label: string }) {
  return (
    <div role="status" className="flex items-center gap-2.5 text-sm text-fg-faint">
      <span className="flex gap-1" aria-hidden="true">
        {[0, 150, 300].map((delay) => (
          <span
            key={delay}
            className="h-1.5 w-1.5 animate-bounce rounded-full bg-fg-faint"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  )
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    return () => clearTimeout(timer.current)
  }, [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      // clipboard unavailable (non-secure context); leave the button quiet
    }
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label="Copy reply"
      title="Copy"
      className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-fg-faint hover:bg-raised hover:text-fg"
    >
      <Icon name={copied ? 'check' : 'copy'} size={14} />
      {copied && 'Copied'}
    </button>
  )
}

export function ChatTranscript({
  messages,
  streaming = false,
  activity,
  children,
}: {
  messages: readonly ChatMessage[]
  streaming?: boolean
  activity?: string | null
  children?: ReactNode
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const lastMessage = messages.at(-1)
  const lastUserId = messages.findLast(({ role }) => role === 'user')?.id

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new outgoing message resumes following the conversation.
  useLayoutEffect(() => {
    stickToBottom.current = true
    setShowJump(false)
  }, [lastUserId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure after the visible conversation changes.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el !== null && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [lastMessage, activity, streaming])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          stickToBottom.current = atBottom
          setShowJump(!atBottom)
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto max-w-3xl space-y-6 px-4 pt-4 pb-10 sm:px-6">
          {messages.map((message) => {
            if (message.role === 'user') {
              return (
                <div key={message.id} className="flex justify-end">
                  <div className="chat-reply max-w-[85%] rounded-2xl rounded-br-md bg-raised px-4 py-2.5 text-[15px] leading-6 text-fg-strong">
                    {message.label !== undefined && (
                      <div className="mb-1 text-xs font-medium text-fg-muted">{message.label}</div>
                    )}
                    <Markdown text={message.content} />
                  </div>
                </div>
              )
            }
            const pending = streaming && message.id === lastMessage?.id
            return (
              <article key={message.id} className="group">
                {message.content !== '' && (
                  <div className="chat-reply">
                    <Markdown text={message.content} />
                  </div>
                )}
                {pending && (message.content === '' || activity != null) && (
                  <div className={message.content === '' ? '' : 'mt-3'}>
                    <ThinkingIndicator label={activity ?? 'Thinking…'} />
                  </div>
                )}
                {!pending && message.content === '' && (
                  <p className="text-sm italic text-fg-faint">No response.</p>
                )}
                {!pending && message.content !== '' && (
                  <div
                    className={`-ml-2 mt-2 flex ${message.id === lastMessage?.id ? '' : 'opacity-0 focus-within:opacity-100 group-hover:opacity-100'}`}
                  >
                    <CopyButton text={message.content} />
                  </div>
                )}
              </article>
            )
          })}
          {!streaming && activity != null && <ThinkingIndicator label={activity} />}
          {children}
        </div>
      </div>
      {showJump && (
        <button
          type="button"
          onClick={() => {
            const el = scrollRef.current
            if (el === null) return
            stickToBottom.current = true
            el.scrollTop = el.scrollHeight
            setShowJump(false)
          }}
          aria-label="Scroll to bottom"
          className="absolute bottom-3 left-1/2 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-line-strong bg-surface text-fg-muted shadow-lg hover:text-fg"
        >
          <Icon name="arrowDown" size={16} />
        </button>
      )}
    </div>
  )
}

export function ChatComposer({
  text,
  onTextChange,
  onSend,
  onStop,
  textareaRef,
  label = 'Message',
  sendLabel = 'Send',
  placeholder,
  maxLength = 4000,
  disabled = false,
  hidden = false,
  children,
}: {
  text: string
  onTextChange: (text: string) => void
  onSend: (message: string) => void
  onStop?: (() => void) | undefined
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  label?: string
  sendLabel?: string
  placeholder: string
  maxLength?: number
  disabled?: boolean
  hidden?: boolean
  children?: ReactNode
}) {
  const localRef = useRef<HTMLTextAreaElement>(null)
  const ref = textareaRef ?? localRef

  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure after edits and when the composer becomes visible again.
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null || hidden) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [ref, text, hidden])

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        const message = text.trim()
        if (!disabled && onStop === undefined && message !== '') onSend(message)
      }}
      hidden={hidden}
      className="rounded-3xl border border-line-strong bg-surface shadow-[0_6px_24px_-12px_var(--shadow-color)] transition-colors focus-within:border-fg-dim"
    >
      <textarea
        ref={ref}
        value={text}
        onChange={(event) => onTextChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }
        }}
        disabled={disabled}
        rows={1}
        maxLength={maxLength}
        aria-label={label}
        placeholder={placeholder}
        className="block max-h-60 w-full resize-none border-0 bg-transparent px-4 pt-3.5 pb-1 text-[15px] leading-6 text-fg-strong outline-none placeholder:text-fg-faint focus-visible:outline-none!"
      />
      <div className="flex items-center gap-2 px-2.5 pt-1 pb-2.5">
        {children}
        {onStop !== undefined ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop"
            title="Stop"
            className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fg-strong text-app hover:opacity-85"
          >
            <span className="h-2.5 w-2.5 rounded-[2px] bg-current" />
          </button>
        ) : (
          <button
            type="submit"
            aria-label={sendLabel}
            title={sendLabel}
            disabled={disabled || text.trim() === ''}
            className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-on-solid hover:opacity-90 disabled:bg-raised disabled:text-fg-faint"
          >
            <Icon name="arrowUp" size={16} />
          </button>
        )}
      </div>
    </form>
  )
}

export type GitRequest = Extract<StoredEvent, { type: 'git.request' }>

const GIT_REQUEST_LABELS: Record<GitRequest['verb'], string> = {
  pr: 'push the branch and open a pull request',
  push: 'push to the pull request',
  comment: 'post a comment',
  close: 'close the task',
}

/** Git requests the task's agent made that the operator has not decided yet. */
export function pendingGitRequests(events: readonly StoredEvent[]): GitRequest[] {
  const decided = new Set(
    events.flatMap((event) => (event.type === 'git.request.decided' ? [event.requestId] : [])),
  )
  return events.filter(
    (event): event is GitRequest => event.type === 'git.request' && !decided.has(event.requestId),
  )
}

export function GitRequestCard({
  request,
  disabled,
  onDecide,
}: {
  request: GitRequest
  disabled: boolean
  onDecide: (approve: boolean) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const decide = async (approve: boolean) => {
    setBusy(true)
    try {
      await onDecide(approve)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="rounded-xl border border-amber-edge bg-amber-soft px-4 py-3">
      <p className="text-sm text-fg-strong">
        The agent asks amagi to <strong>{GIT_REQUEST_LABELS[request.verb]}</strong>.
      </p>
      {request.message !== undefined && (
        <div className="chat-reply mt-2 rounded-lg bg-surface px-3 py-2 text-sm">
          <Markdown text={request.message} />
        </div>
      )}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => void decide(true)}
          className="rounded-lg bg-accent px-3 py-1.5 text-sm text-on-solid hover:opacity-90 disabled:opacity-50"
        >
          {busy ? 'Working…' : 'Approve'}
        </button>
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => void decide(false)}
          className="rounded-lg border border-line-strong px-3 py-1.5 text-sm text-fg-muted hover:bg-surface hover:text-fg disabled:opacity-50"
        >
          Decline
        </button>
      </div>
    </div>
  )
}
