import { useEffect, useState } from 'react'
import { card, ErrorText, secondary, send, sendJson, Toggle, useJson } from './settings-ui.tsx'

type Repo = { key: string; name: string; workers: boolean; watchers: boolean }
type GitIdentity = { mode: 'path' | 'inline'; value: string }
const GIT_IDENTITY_TEMPLATE = '[user]\n\tname = Your Name\n\temail = you@example.com\n'

export function RepositoryParticipation({
  repo,
  onChanged,
}: {
  repo: Repo
  onChanged: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const set = async (patch: { watchers: boolean }) => {
    setBusy(true)
    setError(null)
    const err = await send('PATCH', `/api/repos/${repo.key}/participation`, patch)
    setBusy(false)
    if (err !== null) setError(err)
    onChanged()
  }

  return (
    <div className={card}>
      <h2 className="mb-1 text-sm text-fg-muted">Repository participation</h2>
      <ul className="divide-y divide-line">
        <li className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span className="text-sm text-fg-strong">{repo.name}</span>
          <div className="flex flex-wrap items-center gap-2">
            {error !== null && <span className="text-sm text-red-ink">{error}</span>}
            <Toggle
              on={repo.watchers}
              label="Background sweeps"
              title="Run optional background sweeps. Merge tracking is always on."
              disabled={busy}
              onClick={() => void set({ watchers: !repo.watchers })}
            />
          </div>
        </li>
      </ul>
    </div>
  )
}

export function RepositoryEpicClose({ repo }: { repo: Pick<Repo, 'key'> }) {
  const {
    data: settings,
    setData: setSettings,
    error,
    setError,
  } = useJson<{ epicCloseEnabled: boolean; epicCloseAvailable: boolean }>(
    `/api/repos/${repo.key}/settings`,
  )
  const [busy, setBusy] = useState(false)
  const loaded = settings !== null || error !== null

  const setEpicClose = async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const body = await sendJson<{ epicCloseEnabled: boolean }>(
        'PATCH',
        `/api/repos/${repo.key}/settings`,
        { epicCloseEnabled: enabled },
      )
      setSettings((current) =>
        current === null ? current : { ...current, epicCloseEnabled: body.epicCloseEnabled },
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={card}>
      <h2 className="mb-1 text-sm text-fg-muted">Automatic epic closure</h2>
      <p className="mb-3 text-sm text-fg-faint">
        Automatically close eligible Beads epics when all their child tasks are complete.
      </p>
      {!loaded ? (
        <p className="text-sm text-fg-faint">Loading…</p>
      ) : (
        <label className="flex items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            checked={settings?.epicCloseEnabled ?? false}
            disabled={busy || !(settings?.epicCloseAvailable ?? false)}
            onChange={(event) => void setEpicClose(event.currentTarget.checked)}
          />
          Enable automatic epic closure
          {!(settings?.epicCloseAvailable ?? false) && ' (available for Beads repositories)'}
        </label>
      )}
      <ErrorText error={error} />
    </div>
  )
}

export function RepositoryReview({ repo }: { repo: Pick<Repo, 'key'> }) {
  const {
    data,
    setData,
    error: loadError,
    setError,
  } = useJson<{ reviewMaxRounds: number }>(`/api/repos/${repo.key}/settings`)
  const [reviewMaxRounds, setReviewMaxRounds] = useState(3)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const loaded = data !== null

  useEffect(() => {
    if (data !== null) setReviewMaxRounds(data.reviewMaxRounds)
  }, [data])

  const save = async (patch: { reviewMaxRounds: number }) => {
    setBusy(true)
    setResult(null)
    setError(null)
    try {
      const body = await sendJson<{ reviewMaxRounds: number }>(
        'PATCH',
        `/api/repos/${repo.key}/settings`,
        patch,
      )
      setData(body)
      setResult('Saved')
    } catch (err) {
      setResult(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={card}>
      <h2 className="mb-1 text-sm text-fg-muted">Review</h2>
      <p className="mb-3 text-sm text-fg-faint">
        Maximum automated review rounds for this repository. Changes apply to new tasks.
      </p>
      {!loaded && result === null && loadError === null && (
        <p className="text-sm text-fg-faint">Loading…</p>
      )}
      {loaded && (
        <>
          <label htmlFor="review-max-rounds" className="mb-1 block text-sm text-fg-muted">
            Maximum review rounds
          </label>
          <input
            id="review-max-rounds"
            type="number"
            min={1}
            step={1}
            value={reviewMaxRounds}
            disabled={busy}
            onChange={(event) => setReviewMaxRounds(Number(event.currentTarget.value))}
            className="w-full rounded border border-line-strong bg-app px-3 py-2 font-mono text-sm text-fg"
          />
          <button
            type="button"
            disabled={busy || !Number.isInteger(reviewMaxRounds) || reviewMaxRounds < 1}
            onClick={() => void save({ reviewMaxRounds })}
            className={`${secondary} mt-3`}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      )}
      {(result ?? loadError) !== null && (
        <p role="status" className="mt-2 text-sm text-fg-faint">
          {result ?? loadError}
        </p>
      )}
    </div>
  )
}

export function RepositoryGitIdentity({ repo }: { repo: Pick<Repo, 'key'> }) {
  const { data, setData, error, setError } = useJson<{ gitIdentity: GitIdentity | null }>(
    `/api/repos/${repo.key}/git-identity`,
  )
  const [mode, setMode] = useState<GitIdentity['mode']>('path')
  const [path, setPath] = useState('')
  const [inline, setInline] = useState(GIT_IDENTITY_TEMPLATE)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const loaded = data !== null || error !== null

  useEffect(() => {
    if (data === null) {
      setMode('path')
      setPath('')
      setInline(GIT_IDENTITY_TEMPLATE)
      setSaved(false)
      return
    }
    setMode(data.gitIdentity?.mode ?? 'path')
    setPath(data.gitIdentity?.mode === 'path' ? data.gitIdentity.value : '')
    setInline(data.gitIdentity?.mode === 'inline' ? data.gitIdentity.value : GIT_IDENTITY_TEMPLATE)
  }, [data])

  const saveIdentity = async (identity: GitIdentity | null) => {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const body = await sendJson<{ gitIdentity: GitIdentity | null }>(
        'PATCH',
        `/api/repos/${repo.key}/git-identity`,
        identity,
      )
      setData(body)
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={card}>
      <h2 className="mb-1 text-sm text-fg-muted">Git identity for amagi commits</h2>
      <p className="mb-3 text-sm text-fg-faint">
        Applies only to amagi-created worktrees. Leave unset to use the repository persona or
        ambient Git identity.
      </p>
      {!loaded ? (
        <p className="text-sm text-fg-faint">Loading…</p>
      ) : (
        <>
          <fieldset disabled={busy}>
            <legend className="sr-only">Git identity source</legend>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`git-identity-${repo.key}`}
                  value="path"
                  checked={mode === 'path'}
                  onChange={() => setMode('path')}
                />
                Gitconfig file
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`git-identity-${repo.key}`}
                  value="inline"
                  checked={mode === 'inline'}
                  onChange={() => setMode('inline')}
                />
                Inline text
              </label>
            </div>
          </fieldset>
          {mode === 'path' ? (
            <label className="mt-3 block text-sm text-fg-muted">
              Path to gitconfig
              <input
                type="text"
                value={path}
                onChange={(event) => setPath(event.currentTarget.value)}
                placeholder="~/.config/git/personas/work.gitconfig"
                className="mt-1 w-full rounded border border-line-strong bg-app px-3 py-2 font-mono text-sm text-fg"
              />
            </label>
          ) : (
            <label className="mt-3 block text-sm text-fg-muted">
              Gitconfig text
              <textarea
                value={inline}
                onChange={(event) => setInline(event.currentTarget.value)}
                placeholder={GIT_IDENTITY_TEMPLATE}
                rows={7}
                className="mt-1 w-full rounded border border-line-strong bg-app px-3 py-2 font-mono text-sm text-fg"
              />
            </label>
          )}
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              disabled={busy || (mode === 'path' && path.trim() === '')}
              onClick={() => void saveIdentity({ mode, value: mode === 'path' ? path : inline })}
              className={secondary}
            >
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void saveIdentity(null)}
              className={secondary}
            >
              Clear identity
            </button>
            {saved && <span className="text-sm text-fg-faint">Saved</span>}
          </div>
          <ErrorText error={error} />
        </>
      )}
    </div>
  )
}
