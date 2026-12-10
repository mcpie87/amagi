import type { ProfileConfig } from '@amagi/core/config'
import type { ModelSourceInfo } from '@amagi/core/models'
import { Plus, RefreshCw } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { fmtLastRun } from '../format.ts'
import { EmptyState } from '../ui.tsx'
import { ProfileGroupsSection } from './profile-groups.tsx'
import { secondary, send } from './settings-ui.tsx'
import './worker-nodes.css'

type ProfileOptions = {
  models: Record<string, string[]>
  efforts: Record<string, string[]>
  modelSources?: Record<string, ModelSourceInfo>
}

const HARNESS_OPTIONS: readonly { value: ProfileConfig['harness']; label: string }[] = [
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'omp', label: 'Oh My Pi' },
  { value: 'agy', label: 'Antigravity CLI' },
]

export const HARNESS_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  omp: 'Oh My Pi',
  agy: 'Antigravity CLI',
}

function groupProfilesByHarness(profiles: readonly ProfileConfig[]) {
  const groups = new Map<ProfileConfig['harness'], ProfileConfig[]>()
  for (const profile of profiles) {
    const list = groups.get(profile.harness)
    if (list !== undefined) list.push(profile)
    else groups.set(profile.harness, [profile])
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
}

const MAX_VISIBLE_MODELS = 100

const input = 'w-full rounded border border-line-strong bg-sunken px-3 py-2 text-sm text-fg-strong'
const primary =
  'rounded bg-accent px-3 py-1.5 text-sm font-medium text-on-solid hover:bg-accent/90 disabled:opacity-50'

function formatSourceLabel(info: ModelSourceInfo | undefined): string | null {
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
  const savedSet = useMemo(() => new Set(savedModels), [savedModels])

  const allOptions = useMemo(() => {
    const seen = new Set<string>()
    const merged: string[] = []
    for (const model of [...savedModels, ...catalogModels]) {
      if (model === '' || seen.has(model)) continue
      seen.add(model)
      merged.push(model)
    }
    return merged
  }, [savedModels, catalogModels])

  const filtered = useMemo(() => {
    const query = value.trim().toLowerCase()
    if (query === '') return allOptions
    return allOptions.filter((model) => model.toLowerCase().includes(query))
  }, [allOptions, value])

  // Private providers are absent from every catalog amagi can reach, so a typed
  // ID has to be selectable rather than only shown as a hint.
  const customModel = useMemo(() => {
    const typed = value.trim()
    if (typed === '' || allOptions.some((model) => model.toLowerCase() === typed.toLowerCase()))
      return null
    return typed
  }, [allOptions, value])

  const visible = useMemo(() => {
    const matches = filtered.slice(0, MAX_VISIBLE_MODELS)
    return customModel === null ? matches : [customModel, ...matches]
  }, [filtered, customModel])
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

function ProfileForm({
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

  const savedHarnessModels = useMemo(
    () =>
      profiles
        .filter((profile) => profile.harness === draft.harness)
        .map((profile) => profile.model),
    [profiles, draft.harness],
  )

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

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
              {HARNESS_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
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
                {customEffort && (
                  <input
                    aria-label="Custom effort"
                    value={draft.effort}
                    onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
                    placeholder="Reasoning effort (optional, default if blank)"
                    className={`${input} mt-2`}
                  />
                )}
              </>
            ) : (
              <input
                id={`${id}-effort`}
                value={draft.effort}
                onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
                placeholder="Reasoning effort (optional, default if blank)"
                className={`${input} mt-1`}
              />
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

function useWorkerProfiles() {
  const [profiles, setProfiles] = useState<ProfileConfig[] | null>(null)
  const [options, setOptions] = useState<ProfileOptions | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    fetch(`${apiBase}/api/profiles`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return (await res.json()) as { profiles: ProfileConfig[] } & ProfileOptions
      })
      .then((body) => {
        if (!active) return
        setProfiles(body.profiles)
        setOptions({
          models: body.models,
          efforts: body.efforts,
          ...(body.modelSources === undefined ? {} : { modelSources: body.modelSources }),
        })
        if (
          body.modelSources !== undefined &&
          (body.modelSources.codex?.source === 'builtin' ||
            body.modelSources.claude?.source === 'builtin')
        ) {
          setRefreshing(true)
          void fetch(`${apiBase}/api/profiles/models/refresh`, { method: 'POST' })
            .then(async (res) => (res.ok ? ((await res.json()) as ProfileOptions) : null))
            .then((refreshed) => {
              if (!active || refreshed === null) return
              setOptions({
                models: refreshed.models,
                efforts: refreshed.efforts,
                ...(refreshed.modelSources === undefined
                  ? {}
                  : { modelSources: refreshed.modelSources }),
              })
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
      const res = await fetch(`${apiBase}/api/profiles/models/refresh`, { method: 'POST' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as ProfileOptions
      setOptions({
        models: body.models,
        efforts: body.efforts,
        ...(body.modelSources === undefined ? {} : { modelSources: body.modelSources }),
      })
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

export function WorkerProfilesView() {
  const { confirm } = useAlertDialog()
  const { profiles, options, busy, refreshing, error, setError, refreshModels, persist } =
    useWorkerProfiles()
  const [editing, setEditing] = useState<ProfileConfig | 'new' | null>(null)
  const [filter, setFilter] = useState<'all' | ProfileConfig['harness']>('all')

  const grouped = useMemo(
    () => (profiles === null ? [] : groupProfilesByHarness(profiles)),
    [profiles],
  )
  const activeFilter =
    filter !== 'all' && grouped.some(([harness]) => harness === filter) ? filter : 'all'
  const visibleGroups =
    activeFilter === 'all' ? grouped : grouped.filter(([harness]) => harness === activeFilter)

  const summaryParts: string[] = []
  if (profiles !== null && profiles.length > 0) {
    summaryParts.push(`${profiles.length} ${profiles.length === 1 ? 'profile' : 'profiles'}`)
    summaryParts.push(`${grouped.length} ${grouped.length === 1 ? 'harness' : 'harnesses'}`)
  }

  return (
    <div className="wn-shell">
      <header className="wn-topbar">
        <div className="wn-topbar-left">
          <h1 className="wn-topbar-title">Worker profiles</h1>
          {summaryParts.length > 0 && (
            <span className="wn-topbar-summary">{summaryParts.join(' · ')}</span>
          )}
        </div>
        <div className="wn-actions">
          <button
            type="button"
            className="wn-btn"
            disabled={refreshing || busy}
            onClick={() => void refreshModels()}
          >
            <RefreshCw className={`size-3.5${refreshing ? ' animate-spin' : ''}`} />
            {refreshing ? 'Refreshing...' : 'Refresh models'}
          </button>
          <button
            type="button"
            className="wn-btn wn-btn-primary"
            disabled={busy}
            onClick={() => setEditing('new')}
          >
            <Plus className="size-4" />
            Add profile
          </button>
        </div>
      </header>

      {error !== null && (
        <p
          role="alert"
          className="border-b border-red-edge bg-red-soft px-5 py-2.5 text-sm text-red-ink"
        >
          {error}
        </p>
      )}

      {profiles === null ? (
        <p role="status" className="p-5 text-sm text-fg-muted">
          {error === null ? 'Loading worker profiles...' : 'Profiles could not be loaded.'}
        </p>
      ) : profiles.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState icon="agent" title="No worker profiles">
            Add a profile to save a harness, model and effort combination.
          </EmptyState>
        </div>
      ) : (
        <div className="wn-inspector">
          <div className="wn-inspector-inner max-w-4xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-fg-muted">
                Harness, model and effort presets shared across all repositories.
              </p>
              {grouped.length > 1 && (
                <fieldset className="wn-filters" aria-label="Filter profiles by harness">
                  <button
                    type="button"
                    aria-pressed={activeFilter === 'all'}
                    onClick={() => setFilter('all')}
                  >
                    <span>All</span>
                    <span className="wn-filter-count">{profiles.length}</span>
                  </button>
                  {grouped.map(([harness, items]) => (
                    <button
                      key={harness}
                      type="button"
                      aria-pressed={activeFilter === harness}
                      onClick={() => setFilter(harness)}
                    >
                      <span>{HARNESS_LABELS[harness] ?? harness}</span>
                      <span className="wn-filter-count">{items.length}</span>
                    </button>
                  ))}
                </fieldset>
              )}
            </div>

            {visibleGroups.map(([harness, items]) => {
              const harnessLabel = HARNESS_LABELS[harness] ?? harness
              const sourceLabel = formatSourceLabel(options?.modelSources?.[harness])
              return (
                <section key={harness} className="wn-section" aria-label={harnessLabel}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="wn-section-label">{harnessLabel}</h2>
                    <span className="text-xs text-fg-dim tabular-nums">
                      {items.length} {items.length === 1 ? 'profile' : 'profiles'}
                      {sourceLabel !== null ? ` · ${sourceLabel}` : ''}
                    </span>
                  </div>
                  <div className="wn-list">
                    {items.map((profile) => (
                      <div key={profile.profile_name} className="wn-item-row">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-medium text-fg-strong">
                              {profile.profile_name}
                            </span>
                            <span className="wn-tag py-0.5 text-xs">{profile.effort}</span>
                          </div>
                          <p className="mt-0.5 truncate font-mono text-xs text-fg-dim">
                            {profile.model}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Edit ${profile.profile_name}`}
                            onClick={() => setEditing(profile)}
                            className="wn-btn h-7 px-2.5 text-xs"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Delete ${profile.profile_name}`}
                            onClick={async () => {
                              if (
                                !(await confirm({
                                  title: `Delete profile ${profile.profile_name}?`,
                                  description:
                                    'This removes the saved harness, model and effort preset.',
                                  action: 'Delete profile',
                                  destructive: true,
                                }))
                              )
                                return
                              const result = await persist(
                                profiles.filter((entry) => entry !== profile),
                              )
                              if (result !== null) setError(result)
                            }}
                            className="wn-btn wn-btn-danger h-7 px-2.5 text-xs"
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )
            })}
            <ProfileGroupsSection profiles={profiles} />
          </div>
        </div>
      )}

      {editing !== null && (editing === 'new' || profiles !== null) && (
        <ProfileForm
          initial={editing === 'new' ? null : editing}
          profiles={profiles ?? []}
          options={options}
          busy={busy}
          loading={editing === 'new' && profiles === null && error === null}
          loadError={editing === 'new' && profiles === null ? error : null}
          refreshing={refreshing}
          onRefreshModels={() => void refreshModels()}
          onSave={(profile) => {
            if (profiles === null) return Promise.resolve(error ?? 'Profiles could not be loaded.')
            return persist(
              editing === 'new'
                ? [...profiles, profile]
                : profiles.map((entry) => (entry === editing ? profile : entry)),
            )
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  )
}
