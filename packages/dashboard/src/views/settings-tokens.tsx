import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { card, fetchJson, secondary, send, sendJson } from './settings-ui.tsx'

export type ForgeKind = 'github' | 'gitlab' | 'forgejo'
export type ForgeCredential = { id: string; kind: ForgeKind; name: string; url: string | null }

/** `urlPlaceholder` is null for forges amagi only knows at their public address. */
export const FORGES: {
  kind: ForgeKind
  label: string
  env: string
  urlPlaceholder: string | null
}[] = [
  { kind: 'github', label: 'GitHub', env: 'GH_TOKEN', urlPlaceholder: null },
  {
    kind: 'gitlab',
    label: 'GitLab',
    env: 'GITLAB_TOKEN',
    urlPlaceholder: 'https://gitlab.example.com',
  },
  {
    kind: 'forgejo',
    label: 'Forgejo',
    env: 'FORGEJO_TOKEN',
    urlPlaceholder: 'https://git.example.com',
  },
]

export const urlInput =
  'min-w-48 flex-1 rounded border border-line-strong bg-app px-3 py-1 font-mono text-sm text-fg'

export const ADD_TOKEN = '+add'

export function TokenDialog({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-line-strong bg-surface p-0 text-fg shadow-xl backdrop:bg-black/60"
    >
      <div className="border-b border-line px-5 py-4">
        <h2 id={titleId} className="text-base font-semibold text-fg-strong">
          {title}
        </h2>
      </div>
      <div className="p-5">{children}</div>
    </dialog>
  )
}

export function useForgeCredentials(): { credentials: ForgeCredential[]; reload: () => void } {
  const [credentials, setCredentials] = useState<ForgeCredential[]>([])
  const reload = useCallback(() => {
    fetchJson<{ credentials: ForgeCredential[] }>('/api/forge-credentials')
      .then((body) => setCredentials(body.credentials))
      .catch(() => {})
  }, [])
  useEffect(reload, [reload])
  return { credentials, reload }
}

function PasswordInput({
  label,
  value,
  onChange,
  disabled,
  placeholder,
  className,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  placeholder: string
  className: string
}) {
  const [show, setShow] = useState(false)
  return (
    <>
      <input
        type={show ? 'text' : 'password'}
        autoComplete="new-password"
        aria-label={label}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className={className}
      />
      <button
        type="button"
        disabled={disabled}
        aria-pressed={show}
        onClick={() => setShow((visible) => !visible)}
        className={secondary}
      >
        {show ? 'Hide token' : 'Show token'}
      </button>
    </>
  )
}

export function NewTokenForm({
  kind,
  allowForgeSelection = false,
  onCreated,
  onCancel,
}: {
  kind: ForgeKind
  allowForgeSelection?: boolean
  onCreated: (credential: ForgeCredential) => void
  onCancel?: () => void
}) {
  const [selectedKind, setSelectedKind] = useState(kind)
  const activeKind = allowForgeSelection ? selectedKind : kind
  const forge = FORGES.find((f) => f.kind === activeKind)
  const label = forge?.label ?? kind
  const urlPlaceholder = forge?.urlPlaceholder ?? null
  const [name, setName] = useState('')
  const [token, setToken] = useState('')
  const [url, setUrl] = useState('')
  const [projectPath, setProjectPath] = useState('')
  const [gitlabSetup, setGitlabSetup] = useState<{
    personal: string
    project: string | null
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      onCreated(
        await sendJson<ForgeCredential>('POST', '/api/forge-credentials', {
          kind: activeKind,
          name: name.trim(),
          token: token.trim(),
          url: url.trim() || null,
        }),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      aria-label={`New ${label} token`}
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && name.trim() !== '' && token.trim() !== '') void submit()
      }}
      className="space-y-3"
    >
      {allowForgeSelection && (
        <select
          aria-label="Forge"
          disabled={busy}
          value={selectedKind}
          onChange={(event) => {
            setSelectedKind(event.currentTarget.value as ForgeKind)
            setUrl('')
            setGitlabSetup(null)
          }}
          className="w-full rounded border border-line-strong bg-app px-3 py-2 text-sm text-fg"
        >
          {FORGES.map(({ kind: forgeKind, label: forgeLabel }) => (
            <option key={forgeKind} value={forgeKind}>
              {forgeLabel}
            </option>
          ))}
        </select>
      )}
      {urlPlaceholder !== null && (
        <input
          type="url"
          aria-label={`${label} server URL`}
          disabled={busy}
          value={url}
          onChange={(event) => {
            setUrl(event.currentTarget.value)
            setGitlabSetup(null)
          }}
          placeholder={`${urlPlaceholder} (empty: from origin)`}
          className={urlInput}
        />
      )}
      {activeKind === 'gitlab' && (
        <div className="space-y-2 text-sm text-fg-muted">
          <p>
            Enter the GitLab server URL above and, for a project token, its group and project path.
          </p>
          <input
            type="text"
            aria-label="GitLab project path"
            value={projectPath}
            onChange={(event) => {
              setProjectPath(event.currentTarget.value)
              setGitlabSetup(null)
            }}
            placeholder="group/project (optional)"
            className="w-full rounded border border-line-strong bg-app px-3 py-2 text-sm text-fg"
          />
          <button
            type="button"
            className={secondary}
            onClick={() => {
              try {
                const server = new URL(url.trim())
                if (!['http:', 'https:'].includes(server.protocol) || server.search || server.hash)
                  throw new Error()
                const base = server.href.replace(/\/+$/, '')
                const path = projectPath.trim().replace(/^\/+|\/+$/g, '')
                if (
                  path &&
                  (path.split('/').length < 2 ||
                    path.split('/').some((part) => !part || part === '.' || part === '..'))
                )
                  throw new Error()
                setGitlabSetup({
                  personal: `${base}/-/user_settings/personal_access_tokens`,
                  project: path
                    ? `${base}/${path.split('/').map(encodeURIComponent).join('/')}/-/settings/access_tokens`
                    : null,
                })
                setError(null)
              } catch {
                setError('Enter a valid GitLab server URL and project path (group/project).')
              }
            }}
          >
            Set setup URL
          </button>
          {gitlabSetup !== null && (
            <p>
              <a
                href={gitlabSetup.personal}
                target="_blank"
                rel="noreferrer"
                className="text-sky-ink hover:underline"
              >
                Create a personal token
              </a>
              {gitlabSetup.project !== null && (
                <>
                  {' '}
                  {' · '}
                  <a
                    href={gitlabSetup.project}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-ink hover:underline"
                  >
                    Create a project token
                  </a>
                </>
              )}
            </p>
          )}
          <p>
            For a personal token, select Fine-grained token and limit it to the project. For a
            project token, select the Developer role and the <code>api</code> and{' '}
            <code>write_repository</code> scopes. See the{' '}
            <Link
              to="/manual"
              search={{ page: 'forge-tokens' }}
              hash="gitlab-project-access-token"
              className="text-sky-ink hover:underline"
            >
              token setup guide
            </Link>{' '}
            for the required fine-grained permissions and other details, then paste the token below.
          </p>
        </div>
      )}
      <input
        type="text"
        aria-label={`${label} token name`}
        disabled={busy}
        value={name}
        onChange={(event) => setName(event.currentTarget.value)}
        placeholder="Name"
        className="w-full rounded border border-line-strong bg-app px-3 py-2 text-sm text-fg"
      />
      <div className="flex gap-2">
        <PasswordInput
          label={`${label} token`}
          disabled={busy}
          value={token}
          onChange={setToken}
          placeholder="Paste token"
          className="min-w-0 flex-1 rounded border border-line-strong bg-app px-3 py-2 font-mono text-sm text-fg"
        />
      </div>
      <div className="flex justify-end gap-2">
        {onCancel !== undefined && (
          <button type="button" disabled={busy} onClick={onCancel} className={secondary}>
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={busy || name.trim() === '' || token.trim() === ''}
          className={secondary}
        >
          {busy ? 'Saving…' : 'Save token'}
        </button>
      </div>
      {error !== null && (
        <p role="alert" className="text-sm text-red-ink">
          {error}
        </p>
      )}
    </form>
  )
}

function CredentialRow({
  credential,
  onChanged,
}: {
  credential: ForgeCredential
  onChanged: () => void
}) {
  const { confirm } = useAlertDialog()
  const forge = FORGES.find((item) => item.kind === credential.kind)
  const urlPlaceholder = forge?.urlPlaceholder ?? null
  const [token, setToken] = useState('')
  const [url, setUrl] = useState(credential.url ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)

  useEffect(() => setUrl(credential.url ?? ''), [credential.url])

  const run = async (
    method: 'PATCH' | 'DELETE',
    body?: { token: string } | { url: string | null },
  ): Promise<boolean> => {
    setBusy(true)
    setError(null)
    const err = await send(method, `/api/forge-credentials/${credential.id}`, body)
    setBusy(false)
    if (err !== null) {
      setError(err)
      return false
    }
    setToken('')
    onChanged()
    return true
  }

  const remove = async () => {
    if (
      !(await confirm({
        title: `Delete token ${credential.name}?`,
        description: 'This removes the saved credential from Amagi.',
        action: 'Delete token',
        destructive: true,
      }))
    )
      return
    if (await run('DELETE')) setEditing(false)
  }

  return (
    <li className="py-2">
      <div className="flex flex-wrap items-center gap-3">
        <span className="rounded bg-raised px-2 py-1 text-xs text-fg-muted">
          {forge?.label ?? credential.kind}
        </span>
        <span className="min-w-32 flex-1 truncate text-sm text-fg-strong">{credential.name}</span>
        <span className="text-sm text-fg-faint">
          {credential.kind === 'github' ? 'github.com' : (credential.url ?? 'From origin')}
        </span>
        <button
          type="button"
          onClick={() => setEditing(true)}
          className={secondary}
          aria-haspopup="dialog"
        >
          Edit <span className="sr-only">{credential.name}</span>
        </button>
      </div>
      {editing && (
        <TokenDialog title={`Edit ${credential.name}`} onClose={() => setEditing(false)}>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <PasswordInput
                label={`New token for ${credential.name}`}
                disabled={busy}
                value={token}
                onChange={setToken}
                placeholder="Replace token"
                className="min-w-48 flex-1 rounded border border-line-strong bg-app px-3 py-1 font-mono text-sm text-fg"
              />
              <button
                type="button"
                disabled={busy || token.trim() === ''}
                onClick={() =>
                  void run('PATCH', { token: token.trim() }).then(
                    (saved) => saved && setEditing(false),
                  )
                }
                className={secondary}
              >
                Replace token
              </button>
            </div>
            {urlPlaceholder !== null && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="url"
                  aria-label={`Server URL for ${credential.name}`}
                  disabled={busy}
                  value={url}
                  onChange={(event) => setUrl(event.currentTarget.value)}
                  placeholder={`${urlPlaceholder} (empty: from origin)`}
                  className={urlInput}
                />
                <button
                  type="button"
                  disabled={busy || url.trim() === (credential.url ?? '')}
                  onClick={() =>
                    void run('PATCH', { url: url.trim() || null }).then(
                      (saved) => saved && setEditing(false),
                    )
                  }
                  className={secondary}
                >
                  Save URL
                </button>
              </div>
            )}
            <div className="flex justify-between">
              <button type="button" disabled={busy} onClick={remove} className={secondary}>
                Delete
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditing(false)}
                className={secondary}
              >
                Close
              </button>
            </div>
            {error !== null && (
              <p role="alert" className="text-sm text-red-ink">
                {error}
              </p>
            )}
          </div>
        </TokenDialog>
      )}
    </li>
  )
}

export function ForgeCredentials({
  credentials,
  onChanged,
}: {
  credentials: ForgeCredential[]
  onChanged: () => void
}) {
  const [adding, setAdding] = useState(false)

  return (
    <div className={`${card} mt-4`}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm text-fg-muted">Forge tokens</h2>
        <button
          type="button"
          onClick={() => setAdding(true)}
          className={secondary}
          aria-haspopup="dialog"
        >
          Add token
        </button>
      </div>
      <p className="mb-3 mt-1 text-sm text-fg-faint">Shared across repositories.</p>
      <ul className="divide-y divide-line">
        {credentials.map((credential) => (
          <CredentialRow key={credential.id} credential={credential} onChanged={onChanged} />
        ))}
      </ul>
      {credentials.length === 0 && <p className="py-3 text-sm text-fg-faint">No saved tokens.</p>}
      {adding && (
        <TokenDialog title="Add forge token" onClose={() => setAdding(false)}>
          <NewTokenForm
            kind="github"
            allowForgeSelection
            onCancel={() => setAdding(false)}
            onCreated={() => {
              setAdding(false)
              onChanged()
            }}
          />
        </TokenDialog>
      )}
    </div>
  )
}
