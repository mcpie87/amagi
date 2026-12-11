import { useState } from 'react'
import {
  ADD_TOKEN,
  FORGES,
  type ForgeCredential,
  type ForgeKind,
  NewTokenForm,
  TokenDialog,
} from './settings-tokens.tsx'
import { card, ErrorText, sendJson, useJson } from './settings-ui.tsx'

type ForgeTokenSource = 'picked' | 'only' | 'environment' | null
type ForgeTokenState = { credential: string | null; source: ForgeTokenSource }
type ForgeSettings = {
  forgeKind: ForgeKind
  forgeRemote: string
  /** False while the remote is matched to the forge's host instead of named in the config. */
  forgeRemotePinned: boolean
  remotes: string[]
  forgeCredentials: Record<ForgeKind, ForgeTokenState>
}
function tokenStatus(state: ForgeTokenState, credentials: ForgeCredential[], env: string): string {
  const name = credentials.find((credential) => credential.id === state.credential)?.name
  switch (state.source) {
    case 'picked':
      return `Using ${name}`
    case 'only':
      return `Using ${name} (only token)`
    case 'environment':
      return `Using ${env} from the environment`
    case null:
      return `No token (${env})`
  }
}

export function RepositoryForge({
  repo,
  credentials,
  onCredentialsChanged,
  onChanged,
}: {
  repo: { key: string }
  credentials: ForgeCredential[]
  onCredentialsChanged: () => void
  onChanged: () => void
}) {
  // Refetch when shared credentials change: it can change which token this repo resolves to.
  const {
    data: settings,
    setData: setSettings,
    error,
    setError,
  } = useJson<ForgeSettings>(`/api/repos/${repo.key}/settings`, credentials)
  const [adding, setAdding] = useState<ForgeKind | null>(null)
  const [busy, setBusy] = useState(false)

  const save = async (patch: {
    forgeKind?: ForgeKind
    forgeRemote?: string | null
    forgeCredentials?: Partial<Record<ForgeKind, string | null>>
  }) => {
    setBusy(true)
    setError(null)
    try {
      const body = await sendJson<ForgeSettings>('PATCH', `/api/repos/${repo.key}/settings`, patch)
      setSettings(body)
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={card}>
      <h2 className="mb-1 text-sm text-fg-muted">Forge for pull requests</h2>
      <p className="mb-3 text-sm text-fg-faint">
        Amagi opens pull requests on the selected forge only. Leave the remote on automatic to use
        the one pointing at that forge, and the token on automatic to use the only token for that
        forge, or the environment variable when there is none.
      </p>
      {settings === null ? (
        error === null ? (
          <p className="text-sm text-fg-faint">Loading…</p>
        ) : null
      ) : (
        <fieldset disabled={busy}>
          <legend className="sr-only">Pull request forge</legend>
          <label className="mb-2 flex flex-wrap items-center gap-3 text-sm text-fg-strong">
            <span className="w-32">Git remote</span>
            <select
              aria-label="Git remote"
              value={settings.forgeRemotePinned ? settings.forgeRemote : ''}
              onChange={(event) => {
                const value = event.currentTarget.value
                void save({ forgeRemote: value === '' ? null : value })
              }}
              className="rounded border border-line-strong bg-app px-2 py-1 text-sm text-fg"
            >
              <option value="">Automatic ({settings.forgeRemote})</option>
              {(settings.remotes.includes(settings.forgeRemote)
                ? settings.remotes
                : [settings.forgeRemote, ...settings.remotes]
              ).map((remote) => (
                <option key={remote} value={remote}>
                  {remote}
                </option>
              ))}
            </select>
            <span className="text-xs text-fg-faint">
              {settings.remotes.includes(settings.forgeRemote)
                ? 'Branches are pushed here and the forge CLI works on its repository.'
                : `No remote named ${settings.forgeRemote} in this repository.`}
            </span>
          </label>
          <ul className="divide-y divide-line">
            {FORGES.map(({ kind, label, env }) => {
              const state = settings.forgeCredentials[kind]
              const picked = state.source === 'picked' ? (state.credential ?? '') : ''
              return (
                <li key={kind} className="py-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex w-32 items-center gap-2 text-sm text-fg-strong">
                      <input
                        type="radio"
                        name={`forge-${repo.key}`}
                        value={kind}
                        checked={settings.forgeKind === kind}
                        onChange={() => void save({ forgeKind: kind })}
                      />
                      {label}
                    </label>
                    <select
                      aria-label={`${label} token`}
                      value={adding === kind ? ADD_TOKEN : picked}
                      onChange={(event) => {
                        const value = event.currentTarget.value
                        if (value === ADD_TOKEN) {
                          setAdding(kind)
                          return
                        }
                        setAdding(null)
                        void save({ forgeCredentials: { [kind]: value === '' ? null : value } })
                      }}
                      className="rounded border border-line-strong bg-app px-2 py-1 text-sm text-fg"
                    >
                      <option value="">Automatic</option>
                      {credentials
                        .filter((credential) => credential.kind === kind)
                        .map((credential) => (
                          <option key={credential.id} value={credential.id}>
                            {credential.name}
                          </option>
                        ))}
                      <option value={ADD_TOKEN}>Add token…</option>
                    </select>
                    <span className="text-xs text-fg-faint">
                      {tokenStatus(state, credentials, env)}
                    </span>
                  </div>
                  {adding === kind && (
                    <TokenDialog title={`Add ${label} token`} onClose={() => setAdding(null)}>
                      <NewTokenForm
                        kind={kind}
                        onCancel={() => setAdding(null)}
                        onCreated={(credential) => {
                          setAdding(null)
                          void save({ forgeCredentials: { [kind]: credential.id } }).then(
                            onCredentialsChanged,
                          )
                        }}
                      />
                    </TokenDialog>
                  )}
                </li>
              )
            })}
          </ul>
        </fieldset>
      )}
      <ErrorText error={error} />
    </div>
  )
}
