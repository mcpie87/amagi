import type { ProfileConfig } from '@amagi/core/config'
import type { ModelSourceInfo } from '@amagi/core/models'
import { useEffect, useId, useRef, useState } from 'react'
import { fmtLastRun } from '../format.ts'
import { fetchJson, secondary, send, sendJson } from './settings-ui.tsx'

export const HARNESS_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  omp: 'Oh My Pi',
  agy: 'Antigravity CLI',
}

const toOptions = (body: {
  models: Record<string, string[]>
  efforts: Record<string, string[]>
  modelSources?: Record<string, ModelSourceInfo>
}): ProfileOptions => ({
  models: body.models,
  efforts: body.efforts,
  ...(body.modelSources === undefined ? {} : { modelSources: body.modelSources }),
})

type ProfileOptions = {
  models: Record<string, string[]>
  efforts: Record<string, string[]>
  modelSources?: Record<string, ModelSourceInfo>
}

const MAX_VISIBLE_MODELS = 100

const input = 'w-full rounded border border-line-strong bg-sunken px-3 py-2 text-sm text-fg-strong'
const primary =
  'rounded bg-accent px-3 py-1.5 text-sm font-medium text-on-solid hover:bg-accent/90 disabled:opacity-50'

export function formatSourceLabel(info: ModelSourceInfo | undefined): string | null {
  if (info === undefined) return null
  switch (info.source) {
    case 'node':
      return info.nodeIds && info.nodeIds.length > 0
        ? `from node: ${info.nodeIds.join(', ')}`
        : 'from node'
    case 'cli':
      return info.cachedAt === undefined ? 'local CLI' : `local CLI · ${fmtLastRun(info.cachedAt)}`
    case 'models.dev':
      return 'models.dev'
    case 'builtin':
      return 'built-in'
  }
}

function ModelCombobox({
  id,
  value,
  catalogModels,
  savedModels,
  sourceInfo,
  refreshing,
  onRefresh,
  onChange,
}: {
  id: string
  value: string
  catalogModels: readonly string[]
  savedModels: readonly string[]
  sourceInfo: ModelSourceInfo | undefined
  refreshing: boolean
  onRefresh: () => void
  onChange: (next: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const listboxId = `${id}-listbox`
  const savedSet = new Set(savedModels)

  const allOptions = [...new Set([...savedModels, ...catalogModels].filter((m) => m !== ''))]
  const query = value.trim().toLowerCase()
  const filtered =
    query === '' ? allOptions : allOptions.filter((model) => model.toLowerCase().includes(query))

  // Private providers are absent from every catalog amagi can reach, so a typed
  // ID has to be selectable rather than only shown as a hint.
  const typed = value.trim()
  const customModel =
    typed === '' || allOptions.some((model) => model.toLowerCase() === typed.toLowerCase())
      ? null
      : typed
  const matches = filtered.slice(0, MAX_VISIBLE_MODELS)
  const visible = customModel === null ? matches : [customModel, ...matches]
  const activeIndex = visible.length === 0 ? 0 : Math.min(highlight, visible.length - 1)
  const sourceLabel = formatSourceLabel(sourceInfo)

  const select = (model: string) => {
    onChange(model)
    setOpen(false)
  }

  return (
    <div className="relative">
      <div className="flex items-center justify-between gap-2">
        <label className="block text-sm text-fg-muted" htmlFor={id}>
          Model
        </label>
        <div className="flex items-center gap-2 text-xs text-fg-faint">
          {sourceLabel !== null && <span>{sourceLabel}</span>}
          <button
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            className="text-fg-muted underline hover:text-fg-strong disabled:opacity-50"
          >
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>
      <input
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-autocomplete="list"
        autoComplete="off"
        value={value}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(event) => {
          onChange(event.target.value)
          setHighlight(0)
          setOpen(true)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setOpen(true)
            setHighlight((index) => (visible.length === 0 ? 0 : (index + 1) % visible.length))
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            setOpen(true)
            setHighlight((index) =>
              visible.length === 0 ? 0 : (index - 1 + visible.length) % visible.length,
            )
          } else if (event.key === 'Enter' && open && visible[activeIndex] !== undefined) {
            event.preventDefault()
            select(visible[activeIndex])
          } else if (event.key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
          }
        }}
        placeholder="Search or enter model ID"
        required
        className={`${input} mt-1 font-mono`}
      />
      {sourceInfo?.error !== undefined && (
        <p role="alert" className="mt-1 truncate text-xs text-red-ink" title={sourceInfo.error}>
          Model listing failed: {sourceInfo.error}
        </p>
      )}
      {open && (
        <div
          id={listboxId}
          role="listbox"
          className="absolute z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-line-strong bg-surface py-1 text-sm shadow-lg"
        >
          {visible.length === 0 ? (
            <div className="px-3 py-2 text-xs text-fg-faint">
              No catalog models yet. Type any model ID or click Refresh.
            </div>
          ) : (
            <>
              {visible.map((model, index) => (
                <div
                  key={model}
                  role="option"
                  tabIndex={-1}
                  aria-selected={model === value}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    select(model)
                  }}
                  onMouseEnter={() => setHighlight(index)}
                  className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 font-mono text-xs ${
                    index === activeIndex ? 'bg-raised text-fg-strong' : 'text-fg'
                  }`}
                >
                  <span className="truncate">{model}</span>
                  {customModel !== null && index === 0 ? (
                    <span className="shrink-0 rounded border border-line px-1.5 py-0.5 font-sans text-[10px] text-fg-faint">
                      custom
                    </span>
                  ) : (
                    savedSet.has(model) && (
                      <span className="shrink-0 rounded border border-line px-1.5 py-0.5 font-sans text-[10px] text-fg-faint">
                        used
                      </span>
                    )
                  )}
                </div>
              ))}
              {filtered.length > MAX_VISIBLE_MODELS && (
                <div className="border-t border-line px-3 py-1.5 text-xs text-fg-faint">
                  Showing {MAX_VISIBLE_MODELS} of {filtered.length} matches. Keep typing to filter.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

export function ProfileForm({
  initial,
  profiles,
  options,
  busy,
  loading = false,
  loadError = null,
  refreshing,
  onRefreshModels,
  onSave,
  onClose,
}: {
  initial: ProfileConfig | null
  profiles: ProfileConfig[]
  options: ProfileOptions | null
  busy: boolean
  loading?: boolean
  loadError?: string | null
  refreshing: boolean
  onRefreshModels: () => void
  onSave: (profile: ProfileConfig) => Promise<string | null>
  onClose: () => void
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState<ProfileConfig>(
    initial ?? { profile_name: '', harness: 'claude', model: '', effort: '' },
  )
  const effortPresets = options?.efforts[draft.harness] ?? []
  const [customEffort, setCustomEffort] = useState(
    effortPresets.length === 0 ||
      (initial !== null && initial.effort !== 'default' && !effortPresets.includes(initial.effort)),
  )
  const [error, setError] = useState<string | null>(null)
  const effort = draft.effort.trim() || 'default'
  const generatedName = `${draft.harness} · ${draft.model.trim() || 'model'} · ${effort}`
  const profileName = draft.profile_name.trim() || (draft.model.trim() !== '' ? generatedName : '')
  const duplicate = profiles.some(
    (profile) => profile !== initial && profile.profile_name === profileName,
  )
  const valid = !duplicate && profileName !== '' && draft.model.trim() !== ''
  const shownError = error ?? loadError

  const savedHarnessModels = profiles
    .filter((profile) => profile.harness === draft.harness)
    .map((profile) => profile.model)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const effortInput = (className: string, inputId?: string) => (
    <input
      id={inputId}
      aria-label="Custom effort"
      value={draft.effort}
      onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
      placeholder="Reasoning effort (optional, default if blank)"
      className={className}
    />
  )

  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md overflow-visible rounded-xl border border-line-strong bg-surface p-0 text-fg shadow-xl backdrop:bg-black/60"
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault()
          if (!valid || busy || loading) return
          setError(null)
          const result = await onSave({
            ...draft,
            profile_name: profileName,
            model: draft.model.trim(),
            effort,
          })
          if (result === null) onClose()
          else setError(result)
        }}
      >
        <div className="border-b border-line px-5 py-4">
          <h2 id={`${id}-title`} className="text-base font-semibold text-fg-strong">
            {initial === null ? 'New profile' : 'Edit profile'}
          </h2>
        </div>
        <fieldset disabled={busy || loading} className="min-w-0 space-y-4 p-5">
          <label className="block text-sm text-fg-muted">
            Profile name
            <input
              value={draft.profile_name}
              onChange={(event) => setDraft({ ...draft, profile_name: event.target.value })}
              placeholder={generatedName}
              className={`${input} mt-1`}
            />
          </label>
          {duplicate && (
            <p className="text-xs text-red-ink">A profile with this name already exists.</p>
          )}
          <label className="block text-sm text-fg-muted">
            Harness
            <select
              value={draft.harness}
              onChange={(event) => {
                const nextHarness = event.target.value as ProfileConfig['harness']
                const nextEfforts = options?.efforts[nextHarness] ?? []
                setCustomEffort(nextEfforts.length === 0)
                setDraft({
                  ...draft,
                  harness: nextHarness,
                  model: '',
                  effort: '',
                })
              }}
              className={`${input} mt-1`}
            >
              {Object.entries(HARNESS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <ModelCombobox
            id={`${id}-model`}
            value={draft.model}
            catalogModels={options?.models[draft.harness] ?? []}
            savedModels={savedHarnessModels}
            sourceInfo={options?.modelSources?.[draft.harness]}
            refreshing={refreshing}
            onRefresh={onRefreshModels}
            onChange={(model) => setDraft({ ...draft, model })}
          />
          <div>
            <label className="block text-sm text-fg-muted" htmlFor={`${id}-effort`}>
              Effort
            </label>
            {effortPresets.length > 0 ? (
              <>
                <select
                  id={`${id}-effort`}
                  value={customEffort ? '__custom' : draft.effort}
                  onChange={(event) => {
                    const custom = event.target.value === '__custom'
                    setCustomEffort(custom)
                    setDraft({ ...draft, effort: custom ? '' : event.target.value })
                  }}
                  className={`${input} mt-1`}
                >
                  <option value="" disabled>
                    Default if blank
                  </option>
                  {!effortPresets.includes('default') && <option value="default">default</option>}
                  {effortPresets.map((effort) => (
                    <option key={effort} value={effort}>
                      {effort}
                    </option>
                  ))}
                  <option value="__custom">Custom effort...</option>
                </select>
                {customEffort && effortInput(`${input} mt-2`)}
              </>
            ) : (
              effortInput(`${input} mt-1`, `${id}-effort`)
            )}
          </div>
          {shownError !== null && (
            <p role="alert" className="text-sm text-red-ink">
              {shownError}
            </p>
          )}
        </fieldset>
        <div className="flex justify-end gap-2 border-t border-line bg-sunken/40 px-5 py-3">
          <button type="button" disabled={busy} onClick={onClose} className={secondary}>
            Cancel
          </button>
          <button type="submit" disabled={!valid || busy || loading} className={primary}>
            {busy ? 'Saving...' : initial === null ? 'Create profile' : 'Save changes'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

export function useWorkerProfiles() {
  const [profiles, setProfiles] = useState<ProfileConfig[] | null>(null)
  const [options, setOptions] = useState<ProfileOptions | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    fetchJson<{ profiles: ProfileConfig[] } & ProfileOptions>('/api/profiles')
      .then((body) => {
        if (!active) return
        setProfiles(body.profiles)
        setOptions(toOptions(body))
        if (
          body.modelSources !== undefined &&
          (body.modelSources.codex?.source === 'builtin' ||
            body.modelSources.claude?.source === 'builtin')
        ) {
          setRefreshing(true)
          void sendJson<ProfileOptions>('POST', '/api/profiles/models/refresh')
            .then((refreshed) => {
              if (active) setOptions(toOptions(refreshed))
            })
            .catch(() => {})
            .finally(() => {
              if (active) setRefreshing(false)
            })
        }
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Could not load profiles')
      })
    return () => {
      active = false
    }
  }, [])

  const refreshModels = async () => {
    setRefreshing(true)
    setError(null)
    try {
      setOptions(toOptions(await sendJson<ProfileOptions>('POST', '/api/profiles/models/refresh')))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refresh model catalog')
    } finally {
      setRefreshing(false)
    }
  }

  const persist = async (next: ProfileConfig[]) => {
    setBusy(true)
    setError(null)
    const result = await send('PUT', '/api/profiles', { profiles: next })
    if (result === null) setProfiles(next)
    setBusy(false)
    return result
  }

  return { profiles, options, busy, refreshing, error, setError, refreshModels, persist }
}

export function AddProfileDialog({
  onCreated,
  onClose,
}: {
  onCreated: (profile: ProfileConfig) => void
  onClose: () => void
}) {
  const { profiles, options, busy, refreshing, error, refreshModels, persist } = useWorkerProfiles()

  return (
    <ProfileForm
      initial={null}
      profiles={profiles ?? []}
      options={options}
      busy={busy}
      loading={profiles === null && error === null}
      loadError={profiles === null ? error : null}
      refreshing={refreshing}
      onRefreshModels={() => void refreshModels()}
      onSave={async (profile) => {
        if (profiles === null) return error ?? 'Profiles could not be loaded.'
        const result = await persist([...profiles, profile])
        if (result === null) onCreated(profile)
        return result
      }}
      onClose={onClose}
    />
  )
}
