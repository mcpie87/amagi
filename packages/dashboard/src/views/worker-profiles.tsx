import type { ProfileConfig } from '@amagi/core/config'
import { Plus, RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { EmptyState } from '../ui.tsx'
import { ProfileGroupsSection } from './profile-groups.tsx'
import { groupBySorted } from './worker-node-setup.ts'
import {
  formatSourceLabel,
  HARNESS_LABELS,
  ProfileForm,
  useWorkerProfiles,
} from './worker-profile-form.tsx'
import './worker-nodes.css'

export function WorkerProfilesView() {
  const { confirm } = useAlertDialog()
  const { profiles, options, busy, refreshing, error, setError, refreshModels, persist } =
    useWorkerProfiles()
  const [editing, setEditing] = useState<ProfileConfig | 'new' | null>(null)
  const [filter, setFilter] = useState<'all' | ProfileConfig['harness']>('all')

  const grouped = useMemo(
    () => (profiles === null ? [] : groupBySorted(profiles, (profile) => profile.harness)),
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
