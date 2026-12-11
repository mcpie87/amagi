import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import agyHarnessIcon from '../assets/harness-icons/agy.svg'
import claudeHarnessIcon from '../assets/harness-icons/claude.svg'
import codexHarnessIcon from '../assets/harness-icons/codex.svg'
import ompHarnessIcon from '../assets/harness-icons/omp.svg'
import opencodeHarnessIcon from '../assets/harness-icons/opencode.svg'
import { type ChatOptions, type ChatThread, fuzzyScore, harnessLabel } from './chat-model.ts'
import { fetchJson } from './settings-ui.tsx'

export function useChatOptions(
  repo: string | null,
  activeHarness: string | undefined,
  onError: (message: string) => void,
) {
  const [options, setOptions] = useState<ChatOptions | null>(null)
  const modelRequests = useRef(new Map<string, Promise<string[]>>())
  const [modelStatuses, setModelStatuses] = useState<Record<string, 'loading' | 'ready' | 'error'>>(
    {},
  )

  useEffect(() => {
    if (repo === null) return
    let active = true
    fetchJson<ChatOptions>(`/api/repos/${encodeURIComponent(repo)}/chat/options`)
      .then((value) => {
        if (active) setOptions(value)
      })
      .catch(() => {
        if (active) onError('could not load chat harness options')
      })
    return () => {
      active = false
    }
  }, [repo, onError])

  useEffect(() => {
    if (repo === null || activeHarness === undefined) return
    let active = true
    let request = modelRequests.current.get(activeHarness)
    if (request === undefined) {
      request = fetchJson<unknown>(
        `/api/repos/${encodeURIComponent(repo)}/chat/models/${encodeURIComponent(activeHarness)}`,
      ).then(async (body) => {
        if (
          body === null ||
          typeof body !== 'object' ||
          !('models' in body) ||
          !Array.isArray(body.models) ||
          !body.models.every((model): model is string => typeof model === 'string')
        ) {
          throw new Error('invalid model catalog')
        }
        return body.models
      })
      modelRequests.current.set(activeHarness, request)
    }
    setModelStatuses((current) => ({ ...current, [activeHarness]: 'loading' }))
    request
      .then((models) => {
        if (!active) return
        setOptions((current) =>
          current === null
            ? current
            : { ...current, models: { ...current.models, [activeHarness]: models } },
        )
        setModelStatuses((current) => ({ ...current, [activeHarness]: 'ready' }))
      })
      .catch(() => {
        modelRequests.current.delete(activeHarness)
        if (active) setModelStatuses((current) => ({ ...current, [activeHarness]: 'error' }))
      })
    return () => {
      active = false
    }
  }, [repo, activeHarness])

  return { options, modelStatuses }
}

const HARNESS_ICONS: Record<string, string> = {
  claude: claudeHarnessIcon,
  codex: codexHarnessIcon,
  opencode: opencodeHarnessIcon,
  omp: ompHarnessIcon,
  agy: agyHarnessIcon,
}

function HarnessMark({ kind }: { kind: string }) {
  const icon = HARNESS_ICONS[kind]
  if (icon === null) return null
  if (kind === 'claude' || kind === 'omp') {
    return <img src={icon} alt="" aria-hidden="true" className="size-4 shrink-0" />
  }
  return (
    <span
      aria-hidden="true"
      className="size-4 shrink-0 bg-current"
      style={{
        maskImage: `url("${icon}")`,
        maskRepeat: 'no-repeat',
        maskPosition: 'center',
        maskSize: 'contain',
        WebkitMaskImage: `url("${icon}")`,
        WebkitMaskRepeat: 'no-repeat',
        WebkitMaskPosition: 'center',
        WebkitMaskSize: 'contain',
      }}
    />
  )
}

const pickerItemClass =
  'flex min-h-9 w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-sm text-fg hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-ink'

export function ChatOptionsBar({
  thread,
  options,
  modelsStatus,
  disabled,
  harnessLocked,
  onChange,
}: {
  thread: ChatThread
  options: ChatOptions
  modelsStatus: 'loading' | 'ready' | 'error' | undefined
  disabled: boolean
  harnessLocked: boolean
  onChange: (patch: Partial<ChatThread>) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  const [harnessOpen, setHarnessOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const pickerRef = useRef<HTMLDivElement>(null)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const modelSearchRef = useRef<HTMLInputElement>(null)
  const customModelInputRef = useRef<HTMLInputElement>(null)
  const harnessPickerRef = useRef<HTMLDivElement>(null)
  const harnessButtonRef = useRef<HTMLButtonElement>(null)
  const harness = options.harnesses.find((item) => item.kind === thread.harness)
  const models = [...new Set([...(options.models[thread.harness] ?? []), harness?.model])].filter(
    (model): model is string => model !== undefined,
  )
  const customModel = thread.customModel ?? (thread.model !== '' && !models.includes(thread.model))
  const filteredModels = models
    .map((model) => ({ model, score: fuzzyScore(model, modelQuery) }))
    .filter((item): item is { model: string; score: number } => item.score !== null)
    .sort((a, b) => a.score - b.score)
  useLayoutEffect(() => {
    if (!open) return
    if (customModel) customModelInputRef.current?.focus()
    else modelSearchRef.current?.focus()
  }, [open, customModel])
  const modelLabel = customModel
    ? thread.model || 'Custom model'
    : thread.model || harness?.model || 'Default model'
  const efforts = [
    ...new Set([...(options.efforts[thread.harness] ?? []), harness?.effort]),
  ].filter((effort): effort is string => effort !== undefined && effort !== '')
  const effortLabel = thread.effort || 'Default effort'

  useEffect(() => {
    if (!open && !harnessOpen) return
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node) {
        if (!pickerRef.current?.contains(event.target)) {
          setOpen(false)
          setEffortOpen(false)
        }
        if (!harnessPickerRef.current?.contains(event.target)) setHarnessOpen(false)
      }
    }
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (harnessOpen) harnessButtonRef.current?.focus()
        else modelButtonRef.current?.focus()
        setOpen(false)
        setEffortOpen(false)
        setHarnessOpen(false)
      }
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open, harnessOpen])

  useEffect(() => {
    if (disabled) {
      setOpen(false)
      setEffortOpen(false)
      setHarnessOpen(false)
    } else if (harnessLocked) {
      setHarnessOpen(false)
    }
  }, [disabled, harnessLocked])

  const selectHarness = (kind: string) => {
    const next = options.harnesses.find((item) => item.kind === kind)
    onChange({
      harness: kind,
      model: next?.model ?? '',
      customModel: false,
      effort: next?.effort ?? '',
    })
    setHarnessOpen(false)
    harnessButtonRef.current?.focus()
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-0.5">
      <div ref={harnessPickerRef} className="relative">
        <button
          type="button"
          ref={harnessButtonRef}
          aria-label="Harness"
          aria-expanded={harnessOpen}
          aria-controls={`${id}-harnesses`}
          title="Harness"
          disabled={disabled || harnessLocked}
          onClick={() => {
            setOpen(false)
            setEffortOpen(false)
            setHarnessOpen(!harnessOpen)
          }}
          className="flex h-8 items-center gap-2 rounded-lg px-2 text-xs font-medium text-fg-muted hover:bg-raised hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-ink disabled:opacity-50"
        >
          <HarnessMark kind={thread.harness} />
          {harnessLabel(thread.harness)}
          <span aria-hidden="true" className="text-fg-faint">
            ⌄
          </span>
        </button>
        {harnessOpen && (
          <div
            id={`${id}-harnesses`}
            className="absolute bottom-full left-0 z-50 mb-2 w-44 rounded-xl border border-line bg-surface p-2 shadow-xl"
          >
            {options.harnesses.map((item) => (
              <button
                key={item.kind}
                type="button"
                aria-pressed={thread.harness === item.kind}
                onClick={() => selectHarness(item.kind)}
                className={pickerItemClass}
              >
                <span className="flex items-center gap-2">
                  <HarnessMark kind={item.kind} />
                  {harnessLabel(item.kind)}
                </span>
                {thread.harness === item.kind && <span aria-hidden="true">✓</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      <div ref={pickerRef} className="relative">
        <button
          type="button"
          ref={modelButtonRef}
          aria-label={`Model ${modelLabel}, effort ${effortLabel}`}
          aria-expanded={open}
          aria-controls={`${id}-picker`}
          disabled={disabled}
          onClick={() => {
            const nextOpen = !open
            setOpen(nextOpen)
            if (nextOpen) setModelQuery('')
            setEffortOpen(false)
          }}
          className="flex h-8 min-w-0 max-w-64 items-center gap-2 rounded-lg px-2 text-xs text-fg-muted hover:bg-raised hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-ink disabled:opacity-50"
        >
          <span className="max-w-40 truncate font-medium text-fg">{modelLabel}</span>
          <span className="shrink-0 text-fg-faint">{effortLabel}</span>
          <span aria-hidden="true" className="text-fg-faint">
            ⌄
          </span>
        </button>
        {open && (
          <div
            id={`${id}-picker`}
            className="absolute bottom-full left-0 z-50 mb-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-2 shadow-xl"
          >
            <input
              ref={modelSearchRef}
              aria-label="Search models"
              type="search"
              value={modelQuery}
              onChange={(event) => setModelQuery(event.target.value)}
              placeholder="Search models…"
              className="mb-1.5 h-9 w-full rounded-lg border border-line-strong bg-sunken px-2.5 text-sm text-fg outline-none placeholder:text-fg-faint focus-visible:border-fg-dim focus-visible:outline-none!"
            />
            {modelsStatus === 'loading' && (
              <p role="status" className="px-2.5 py-2 text-xs text-fg-muted">
                Refreshing models…
              </p>
            )}
            {modelsStatus === 'error' && (
              <p role="status" className="px-2.5 py-2 text-xs text-fg-muted">
                Could not refresh models. Use a cached model or enter a custom model ID.
              </p>
            )}
            <div className="max-h-56 overflow-y-auto">
              {fuzzyScore('Default model', modelQuery) !== null && (
                <button
                  type="button"
                  aria-pressed={thread.model === ''}
                  onClick={() => {
                    onChange({ model: '', customModel: false })
                    setOpen(false)
                  }}
                  className={pickerItemClass}
                >
                  <span>Default model</span>
                  {thread.model === '' && <span aria-hidden="true">✓</span>}
                </button>
              )}
              {filteredModels.map(({ model }) => (
                <button
                  key={model}
                  type="button"
                  aria-pressed={thread.model === model}
                  onClick={() => {
                    onChange({ model, customModel: false })
                    setOpen(false)
                  }}
                  className={pickerItemClass}
                >
                  <span className="truncate">{model}</span>
                  {thread.model === model && <span aria-hidden="true">✓</span>}
                </button>
              ))}
              {fuzzyScore('Default model', modelQuery) === null && filteredModels.length === 0 && (
                <p className="px-2.5 py-2 text-sm text-fg-muted">No matching models</p>
              )}
            </div>
            <div className="my-1.5 border-t border-line" />
            <button
              type="button"
              aria-pressed={customModel}
              onClick={() => {
                setEffortOpen(false)
                onChange({ model: customModel ? thread.model : '', customModel: true })
              }}
              className={pickerItemClass}
            >
              <span>{customModel ? 'Custom model' : 'Custom model…'}</span>
              {customModel && <span aria-hidden="true">✓</span>}
            </button>
            {customModel && (
              <input
                ref={customModelInputRef}
                aria-label="Custom model"
                title="Custom model"
                value={thread.model}
                disabled={disabled}
                placeholder="Enter model ID"
                onChange={(event) => onChange({ model: event.target.value, customModel: true })}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  setEffortOpen(false)
                  setOpen(false)
                  modelButtonRef.current?.focus()
                }}
                className="mt-1 h-9 w-full rounded-lg border border-line-strong bg-sunken px-2.5 text-sm font-mono text-fg outline-none placeholder:text-fg-faint focus-visible:border-fg-dim focus-visible:outline-none!"
              />
            )}
            <div className="my-1.5 border-t border-line" />
            <div className="relative">
              <button
                type="button"
                aria-expanded={effortOpen}
                aria-controls={`${id}-efforts`}
                onClick={() => setEffortOpen(!effortOpen)}
                className={`${pickerItemClass} ${effortOpen ? 'bg-raised' : ''}`}
              >
                <span>Effort</span>
                <span className="flex items-center gap-2 text-fg-muted">
                  {effortLabel}
                  <span aria-hidden="true">›</span>
                </span>
              </button>
              {effortOpen && (
                <div
                  id={`${id}-efforts`}
                  className="absolute right-0 bottom-full z-[60] mb-1 w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-2 shadow-xl sm:bottom-0 sm:left-full sm:right-auto sm:mb-0 sm:ml-1"
                >
                  <button
                    type="button"
                    aria-pressed={thread.effort === ''}
                    onClick={() => {
                      onChange({ effort: '' })
                      setEffortOpen(false)
                      setOpen(false)
                    }}
                    className={pickerItemClass}
                  >
                    <span>Default effort</span>
                    {thread.effort === '' && <span aria-hidden="true">✓</span>}
                  </button>
                  {efforts.map((effort) => (
                    <button
                      key={effort}
                      type="button"
                      aria-pressed={thread.effort === effort}
                      onClick={() => {
                        onChange({ effort })
                        setEffortOpen(false)
                        setOpen(false)
                      }}
                      className={pickerItemClass}
                    >
                      <span className="capitalize">{effort}</span>
                      {thread.effort === effort && <span aria-hidden="true">✓</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
