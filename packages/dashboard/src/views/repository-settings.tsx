import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { type RepoInfo, useDashboard } from '../store.tsx'
import { ConfigSettings } from './config-settings.tsx'
import { RepositoryForge } from './settings-forge.tsx'
import {
  RepositoryEpicClose,
  RepositoryGitIdentity,
  RepositoryParticipation,
  RepositoryReview,
} from './settings-repository-cards.tsx'
import type { ForgeCredential } from './settings-tokens.tsx'
import { card, ErrorText, fetchJson, secondary, send } from './settings-ui.tsx'

export type { ForgeCredential } from './settings-tokens.tsx'

const SETUP_SECTIONS = [
  ['connection', '1. Connection'],
  ['tracker', '2. Tracker'],
  ['activation', '3. Activation'],
  ['automation', 'Automation'],
  ['advanced', 'Advanced'],
] as const

function readinessSection(name: string): string {
  if (name.startsWith('tracker')) return 'tracker'
  if (name.startsWith('harness') || name.startsWith('worker') || name.startsWith('watcher'))
    return 'automation'
  return 'connection'
}

export function RepositorySettingsCard({
  repo,
  credentials,
  onChanged,
  onCredentialsChanged,
  children,
}: {
  repo: RepoInfo
  credentials: ForgeCredential[]
  onChanged: () => void
  onCredentialsChanged: () => void
  children?: ReactNode
}) {
  const { readinessFailed } = useDashboard()
  const [ready, setReady] = useState(repo.ready)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setReady(repo.ready), [repo.ready])
  const refresh = async () => {
    setBusy(true)
    setError(null)
    try {
      setReady(await fetchJson<RepoInfo['ready']>(`/api/repos/${repo.key}/ready`))
      onChanged()
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }
  const changed = () => {
    void refresh()
  }
  const blockers = ready?.filter((check) => !check.ok && !check.advisory) ?? []
  const sectionProblems = (section: string) =>
    ready?.filter((check) => !check.ok && readinessSection(check.name) === section) ?? []
  const activate = async () => {
    setBusy(true)
    setError(null)
    const error = await send('PATCH', `/api/repos/${repo.key}/participation`, {
      watchers: true,
    })
    setBusy(false)
    await refresh()
    if (error !== null) setError(error)
  }
  const Section = ({ id, title, children }: { id: string; title: string; children: ReactNode }) => (
    <section id={`repository-${id}`} className="scroll-mt-4 space-y-4">
      <h2 className="text-lg font-semibold text-fg-strong">{title}</h2>
      {sectionProblems(id).map((check) => (
        <p
          key={check.name}
          role="status"
          className="rounded border border-amber-ink/30 bg-surface p-3 text-sm text-amber-ink"
        >
          {check.name}: {check.detail ?? 'Needs attention'}
        </p>
      ))}
      {children}
    </section>
  )
  return (
    <div className="mt-6 space-y-8">
      <div className={card}>
        <h2 className="text-lg font-semibold">{repo.name}</h2>
        <p className="mt-1 break-all font-mono text-sm text-fg-muted">{repo.path}</p>
        <p className="mt-3 text-sm">
          {ready === null
            ? readinessFailed
              ? 'Could not check readiness. Retrying…'
              : 'Checking readiness…'
            : blockers.length > 0
              ? `${blockers.length} setup problem(s)`
              : 'Configuration ready'}
          {' · '}
          {repo.watchers ? 'Sweeps on' : 'Sweeps off'}
        </p>
        <p className="mt-1 text-xs text-fg-faint">Verifies configuration and available tools.</p>
        <nav aria-label="Repository setup" className="mt-4 flex flex-wrap gap-3 text-sm">
          {SETUP_SECTIONS.map(([id, label]) => (
            <a key={id} href={`#repository-${id}`} className="underline">
              {label}
            </a>
          ))}
        </nav>
        <button
          type="button"
          disabled={busy}
          onClick={() => void refresh()}
          className={`${secondary} mt-4`}
        >
          {busy ? 'Checking…' : 'Recheck readiness'}
        </button>
        <ErrorText error={error} />
      </div>
      <Section id="connection" title="1. Connect the repository">
        <RepositoryForge
          key={`forge:${repo.key}`}
          repo={repo}
          credentials={credentials}
          onChanged={changed}
          onCredentialsChanged={() => {
            onCredentialsChanged()
            changed()
          }}
        />
        <ConfigSettings repo={repo.key} groups={['Repository']} onChanged={changed} />
        <RepositoryGitIdentity repo={repo} />
      </Section>
      <Section id="tracker" title="2. Choose the issue tracker">
        <ConfigSettings repo={repo.key} groups={['Tracker']} onChanged={changed} />
      </Section>
      <Section id="activation" title="3. Activate when ready">
        <div className={card}>
          <p className="mb-3 text-sm text-fg-muted">
            New repositories stay paused while you configure them. Activation allows workers to
            claim tasks and the background sweeps (epic close, beads GC) to run.
          </p>
          {blockers.length > 0 && (
            <ul className="mb-3 space-y-2 text-sm text-amber-ink">
              {blockers.map((check) => (
                <li key={check.name}>
                  <a className="underline" href={`#repository-${readinessSection(check.name)}`}>
                    {check.name}: {check.detail ?? 'Needs attention'}
                  </a>
                </li>
              ))}
            </ul>
          )}
          {!repo.watchers && (
            <button
              type="button"
              className={secondary}
              disabled={busy || ready === null || blockers.length > 0}
              onClick={() => void activate()}
            >
              Enable background sweeps
            </button>
          )}
          <RepositoryParticipation repo={repo} onChanged={changed} />
        </div>
      </Section>
      <Section id="automation" title="Automation">
        <p className="text-sm text-fg-muted">
          Manage shared presets in{' '}
          <Link to="/worker-profiles" className="underline">
            Worker profiles
          </Link>
          .
        </p>
        <RepositoryEpicClose key={`epic-close:${repo.key}`} repo={repo} />
        <RepositoryReview key={`review:${repo.key}`} repo={repo} />
        {children}
        <ConfigSettings repo={repo.key} groups={['Review', 'Notifications']} onChanged={changed} />
      </Section>
      <Section id="advanced" title="Advanced settings">
        <details>
          <summary className="cursor-pointer text-sm text-fg-muted">
            Run limits, watcher intervals, recovery, and context budgets
          </summary>
          <ConfigSettings
            repo={repo.key}
            groups={['Run limits', 'Sweep intervals', 'Questions and retries', 'Context budget']}
            onChanged={changed}
          />
        </details>
      </Section>
    </div>
  )
}

export function AddRepository({
  open = false,
  onAdded,
}: {
  open?: boolean
  onAdded: (repo: string) => void
}) {
  const { addRepo } = useDashboard()
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <details open={open} className={`${card} mt-6`}>
      <summary className="cursor-pointer font-medium text-fg-strong">Add repository</summary>
      <p className="my-3 text-sm text-fg-muted">
        Choose an existing checkout on the Amagi server. Configure its connection and tracker before
        activation.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (busy || path.trim() === '') return
          setBusy(true)
          setError(null)
          void addRepo(path.trim())
            .then((result) => {
              if ('error' in result) setError(result.error)
              else {
                setPath('')
                onAdded(result.key)
              }
            })
            .catch(() => setError('Could not reach the Amagi server'))
            .finally(() => setBusy(false))
        }}
        className="flex flex-wrap items-end gap-3"
      >
        <label className="min-w-48 flex-1 text-sm">
          Checkout path
          <input
            required
            value={path}
            onChange={(event) => setPath(event.currentTarget.value)}
            placeholder="/path/to/repository"
            className="mt-1 w-full rounded border border-line-strong bg-app px-3 py-2 font-mono"
          />
        </label>
        <button type="submit" className={secondary} disabled={busy || path.trim() === ''}>
          {busy ? 'Opening…' : 'Continue setup'}
        </button>
      </form>
      <ErrorText error={error} />
    </details>
  )
}
