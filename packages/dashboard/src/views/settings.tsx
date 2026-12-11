import { useNavigate, useSearch } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { settingsRoute } from '../routes.tsx'
import { useDashboard } from '../store.tsx'
import { ConfigSettings } from './config-settings.tsx'
import { AddRepository, RepositorySettingsCard } from './repository-settings.tsx'
import { ProcessCapSettings } from './seats-settings.tsx'
import { Appearance } from './settings-appearance.tsx'
import { ForgeCredentials, useForgeCredentials } from './settings-tokens.tsx'
import { ErrorText, fetchJson, SectionCard, send, sendJson } from './settings-ui.tsx'

function Panel({ id, active, children }: { id: string; active: boolean; children: ReactNode }) {
  return (
    <div
      id={`settings-panel-${id}`}
      role="tabpanel"
      aria-labelledby={`settings-tab-${id}`}
      hidden={!active}
    >
      {children}
    </div>
  )
}

export function SettingsView() {
  const { confirm } = useAlertDialog()
  const { repos, refreshRepos, selected: dashboardSelected, selectRepo } = useDashboard()
  const { repo: linkedRepo, tab, add } = useSearch({ from: settingsRoute.id })
  const navigate = useNavigate()
  const selected = linkedRepo ?? dashboardSelected
  const activeTab = tab === 'general' ? 'repositories' : (tab ?? 'repositories')
  useEffect(() => {
    if (
      dashboardSelected !== null &&
      linkedRepo !== undefined &&
      linkedRepo !== dashboardSelected &&
      repos?.some((repo) => repo.key === linkedRepo)
    )
      selectRepo(linkedRepo)
  }, [linkedRepo, dashboardSelected, repos, selectRepo])
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [settingsVersion, setSettingsVersion] = useState(0)
  const [staleMaxParallel, setStaleMaxParallel] = useState(false)
  const [ntfyTopic, setNtfyTopic] = useState('')
  const [ntfyServer, setNtfyServer] = useState('https://ntfy.sh')
  const [savedNtfyTopic, setSavedNtfyTopic] = useState('')
  const [savedNtfyServer, setSavedNtfyServer] = useState('https://ntfy.sh')
  const [ntfyBusy, setNtfyBusy] = useState(false)
  const [ntfyError, setNtfyError] = useState<string | null>(null)
  const [ntfySaved, setNtfySaved] = useState(false)
  const [desktopFailureAlerts, setDesktopFailureAlerts] = useState(false)
  const [desktopBusy, setDesktopBusy] = useState(false)
  const [desktopResult, setDesktopResult] = useState<string | null>(null)
  const [ntfyTestBusy, setNtfyTestBusy] = useState(false)
  const [ntfyTestResult, setNtfyTestResult] = useState<string | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const repo = repos?.find(({ key }) => key === selected)
  const forgeCredentials = useForgeCredentials()

  useEffect(() => {
    if (selected === null) return
    let active = true
    setLoaded(false)
    setLoadError(null)
    setNtfyError(null)
    setNtfySaved(false)
    setDesktopResult(null)
    setNtfyTestResult(null)
    fetchJson<{
      staleMaxParallel: boolean
      ntfyTopic: string | null
      ntfyServer: string
      desktopFailureAlerts: boolean
    }>(`/api/repos/${selected}/settings?version=${settingsVersion}`)
      .then((body) => {
        if (!active) return
        setLoaded(true)
        setStaleMaxParallel(body.staleMaxParallel)
        setNtfyTopic(body.ntfyTopic ?? '')
        setNtfyServer(body.ntfyServer)
        setSavedNtfyTopic(body.ntfyTopic ?? '')
        setSavedNtfyServer(body.ntfyServer)
        setDesktopFailureAlerts(body.desktopFailureAlerts)
      })
      // Defaults rendered as editable controls would read as the saved settings.
      .catch((err: unknown) => {
        if (active)
          setLoadError(err instanceof Error ? err.message : 'could not reach the amagi server')
      })
    return () => {
      active = false
    }
  }, [selected, settingsVersion])

  const saveNtfy = async () => {
    if (selected === null) return
    setNtfyBusy(true)
    setNtfyError(null)
    setNtfySaved(false)
    try {
      const body = await sendJson<{ ntfyTopic: string | null; ntfyServer: string }>(
        'PATCH',
        `/api/repos/${selected}/settings`,
        { ntfyTopic: ntfyTopic.trim(), ntfyServer: ntfyServer.trim() },
      )
      setNtfyTopic(body.ntfyTopic ?? '')
      setNtfyServer(body.ntfyServer)
      setSavedNtfyTopic(body.ntfyTopic ?? '')
      setSavedNtfyServer(body.ntfyServer)
      setNtfySaved(true)
    } catch (err) {
      setNtfyError(err instanceof Error ? err.message : String(err))
    } finally {
      setNtfyBusy(false)
    }
  }

  const saveDesktopFailureAlerts = async (enabled: boolean) => {
    if (selected === null) return
    setDesktopBusy(true)
    setDesktopResult(null)
    try {
      await sendJson('PATCH', `/api/repos/${selected}/settings`, { desktopFailureAlerts: enabled })
      setDesktopFailureAlerts(enabled)
      setDesktopResult('Saved')
    } catch (err) {
      setDesktopResult(err instanceof Error ? err.message : String(err))
    } finally {
      setDesktopBusy(false)
    }
  }

  const testNotification = async (channel: 'desktop' | 'ntfy') => {
    if (selected === null) return
    const isDesktop = channel === 'desktop'
    const setBusy = isDesktop ? setDesktopBusy : setNtfyTestBusy
    const setResult = isDesktop ? setDesktopResult : setNtfyTestResult
    setBusy(true)
    setResult(null)
    try {
      await fetchJson(`/api/repos/${selected}/settings/test-${channel}`, { method: 'POST' })
      setResult('Test notification sent')
    } catch (err) {
      setResult(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="max-w-3xl">
      <h1 className="text-xl font-semibold">Settings</h1>
      <div
        role="tablist"
        aria-label="Settings sections"
        className="mt-4 flex flex-wrap gap-1 border-b border-line"
      >
        {(
          [
            ['repositories', 'Repositories'],
            ['configuration', 'Global'],
            ['credentials', 'Credentials'],
            ['appearance', 'Appearance'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            id={`settings-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === id}
            aria-controls={`settings-panel-${id}`}
            onClick={() =>
              void navigate({ to: '/settings', search: { repo: selected ?? undefined, tab: id } })
            }
            className={`rounded-t px-3 py-2 text-sm ${
              activeTab === id
                ? 'bg-raised text-fg-strong'
                : 'text-fg-muted hover:bg-raised hover:text-fg'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <Panel id="configuration" active={activeTab === 'configuration'}>
        {activeTab === 'configuration' && (
          <>
            <ProcessCapSettings />
            <ConfigSettings scope="global" />
          </>
        )}
      </Panel>
      <Panel id="appearance" active={activeTab === 'appearance'}>
        <Appearance />
      </Panel>
      <Panel id="repositories" active={activeTab === 'repositories'}>
        <AddRepository
          open={add === true || repos?.length === 0}
          onAdded={(key) => {
            void navigate({ to: '/settings', search: { repo: key, tab: 'repositories' } })
          }}
        />
        {repos !== null && repos.length > 0 && (
          <label className="mt-6 block text-sm text-fg-muted">
            Repository
            <select
              value={selected ?? ''}
              onChange={(event) => {
                void navigate({
                  to: '/settings',
                  search: { repo: event.currentTarget.value, tab: 'repositories' },
                })
              }}
              className="ml-3 rounded border border-line-strong bg-app px-3 py-2 text-fg"
            >
              {selected === null && (
                <option value="" disabled>
                  Select a repository
                </option>
              )}
              {repos.map((entry) => (
                <option key={entry.key} value={entry.key}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {repo !== undefined && (
          <div className="mt-4">
            <button
              type="button"
              disabled={removeBusy}
              onClick={async () => {
                if (
                  !(await confirm({
                    title: `Remove ${repo.name} from Amagi?`,
                    description: 'The repository files will remain on disk.',
                    action: 'Remove repository',
                    destructive: true,
                  }))
                )
                  return
                setRemoveBusy(true)
                setRemoveError(null)
                void send('DELETE', `/api/repos/${encodeURIComponent(repo.key)}`).then((error) => {
                  setRemoveBusy(false)
                  if (error !== null) {
                    setRemoveError(error)
                    return
                  }
                  const next = repos?.find((entry) => entry.key !== repo.key)?.key
                  if (next !== undefined && dashboardSelected !== null) selectRepo(next)
                  void navigate({ to: '/settings', search: { repo: next, tab: 'repositories' } })
                  refreshRepos()
                })
              }}
              className="rounded border border-line-strong bg-surface px-3 py-2 text-sm text-red-ink hover:bg-raised disabled:opacity-50"
            >
              {removeBusy ? 'Removing…' : 'Remove repository'}
            </button>
            <ErrorText error={removeError} />
          </div>
        )}
        {repo !== undefined && (
          <div>
            <RepositorySettingsCard
              key={repo.key}
              repo={repo}
              credentials={forgeCredentials.credentials}
              onChanged={() => {
                refreshRepos()
                if (!loaded) setSettingsVersion((version) => version + 1)
              }}
              onCredentialsChanged={forgeCredentials.reload}
            >
              {loadError !== null && (
                <p role="alert" className="mt-6 text-sm text-red-ink">
                  Could not load settings for {selected}: {loadError}
                </p>
              )}
              {selected !== null && loaded && (
                <SectionCard
                  title="Desktop notifications"
                  description="Desktop delivery stays enabled. Choose whether delivery failures appear in the dashboard."
                  className="mt-6"
                >
                  <label className="flex items-center gap-2 text-sm text-fg">
                    <input
                      type="checkbox"
                      checked={desktopFailureAlerts}
                      disabled={desktopBusy}
                      onChange={(event) =>
                        void saveDesktopFailureAlerts(event.currentTarget.checked)
                      }
                    />
                    Show desktop delivery failures in the dashboard
                  </label>
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      disabled={desktopBusy}
                      onClick={() => void testNotification('desktop')}
                      className="rounded border border-line-strong bg-surface px-3 py-1 text-sm text-fg hover:bg-raised disabled:opacity-50"
                    >
                      {desktopBusy ? 'Sending…' : 'Send test desktop notification'}
                    </button>
                    {desktopResult !== null && (
                      <span role="status" className="text-sm text-fg-faint">
                        {desktopResult}
                      </span>
                    )}
                  </div>
                </SectionCard>
              )}
              {selected !== null && loaded && (
                <SectionCard
                  title="ntfy notifications"
                  description={`Configure ntfy for ${selected}. Leave the topic empty to disable ntfy notifications.`}
                  className="mt-6"
                >
                  <label htmlFor="ntfy-topic" className="mb-1 block text-sm text-fg-muted">
                    Topic
                  </label>
                  <input
                    id="ntfy-topic"
                    type="text"
                    value={ntfyTopic}
                    onChange={(event) => {
                      setNtfyTopic(event.currentTarget.value)
                      setNtfySaved(false)
                    }}
                    className="mb-3 w-full rounded border border-line-strong bg-app px-3 py-2 font-mono text-sm text-fg"
                  />
                  <label htmlFor="ntfy-server" className="mb-1 block text-sm text-fg-muted">
                    Server URL
                  </label>
                  <input
                    id="ntfy-server"
                    type="url"
                    value={ntfyServer}
                    onChange={(event) => {
                      setNtfyServer(event.currentTarget.value)
                      setNtfySaved(false)
                    }}
                    className="w-full rounded border border-line-strong bg-app px-3 py-2 font-mono text-sm text-fg"
                  />
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      disabled={ntfyBusy || ntfyServer.trim() === ''}
                      onClick={() => void saveNtfy()}
                      className="rounded border border-line-strong bg-surface px-3 py-1 text-sm text-fg hover:bg-raised disabled:opacity-50"
                    >
                      {ntfyBusy ? 'Saving…' : 'Save'}
                    </button>
                    {ntfySaved && <span className="text-sm text-fg-faint">Saved</span>}
                  </div>
                  <button
                    type="button"
                    disabled={
                      ntfyTestBusy ||
                      savedNtfyTopic === '' ||
                      ntfyTopic.trim() !== savedNtfyTopic ||
                      ntfyServer.trim() !== savedNtfyServer
                    }
                    onClick={() => void testNotification('ntfy')}
                    className="mt-3 rounded border border-line-strong bg-surface px-3 py-1 text-sm text-fg hover:bg-raised disabled:opacity-50"
                  >
                    {ntfyTestBusy ? 'Sending…' : 'Send test ntfy notification'}
                  </button>
                  {ntfyTestResult !== null && (
                    <p role="status" className="mt-2 text-sm text-fg-faint">
                      {ntfyTestResult}
                    </p>
                  )}
                  <ErrorText error={ntfyError} />
                </SectionCard>
              )}
              {selected === null ? (
                <p className="mt-6 text-fg-faint">no repository selected</p>
              ) : (
                loaded &&
                staleMaxParallel && (
                  <p className="mt-6 text-sm text-amber-ink">
                    Notice: loop.maxParallel is ignored.
                  </p>
                )
              )}
            </RepositorySettingsCard>
          </div>
        )}
      </Panel>
      <Panel id="credentials" active={activeTab === 'credentials'}>
        <ForgeCredentials
          credentials={forgeCredentials.credentials}
          onChanged={forgeCredentials.reload}
        />
      </Panel>
    </section>
  )
}
