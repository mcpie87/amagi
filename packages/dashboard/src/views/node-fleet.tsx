import { nodeFleet } from '@amagi/core/node-operator-api'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useCallback, useMemo } from 'react'
import { apiBase } from '../api.ts'
import { pollOk, refreshPoll, usePoll } from '../hub-client.ts'
import { card, field, input, secondary, send } from './settings-ui.tsx'

export type NodeFleet = NonNullable<ReturnType<typeof nodeFleet.safeParse>['data']>
export type NodeEditor = { id: string; repos: string[]; workers: string[]; isNew: boolean }
export const fleetUrl = `${apiBase}/api/fleet/nodes`

export function useNodeFleet() {
  const poll = usePoll(fleetUrl, 5000)
  const loadStatus = poll?.status
  const fleet = useMemo(
    () => (pollOk(poll) ? (nodeFleet.safeParse(poll.body).data ?? null) : null),
    [poll],
  )
  const loadError =
    poll !== undefined && fleet === null
      ? poll === null
        ? 'Could not reach the Amagi server.'
        : pollOk(poll)
          ? 'Invalid execution node inventory.'
          : `Could not load nodes (HTTP ${loadStatus}).`
      : null
  const refresh = useCallback(() => refreshPoll(fleetUrl), [])
  return { fleet, loadError, refresh }
}

export async function createExecutionNode(): Promise<{ id: string; token: string | null }> {
  const response = await fetch(`${apiBase}/api/fleet/nodes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `HTTP ${response.status}`)
  }
  const body = (await response.json().catch(() => null)) as {
    id?: string
    token?: string
  } | null
  if (typeof body?.id !== 'string' || body.id === '') {
    throw new Error('Invalid node creation response')
  }
  return { id: body.id, token: typeof body.token === 'string' ? body.token : null }
}

export async function saveNodeEditor(editor: NodeEditor): Promise<{ token?: string }> {
  const path = editor.isNew
    ? '/api/fleet/nodes'
    : `/api/fleet/nodes/${encodeURIComponent(editor.id)}/permissions`
  const response = await fetch(`${apiBase}${path}`, {
    method: editor.isNew ? 'POST' : 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      editor.isNew
        ? { id: editor.id.trim(), repos: editor.repos, workers: editor.workers }
        : { repos: editor.repos, workers: editor.workers },
    ),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `HTTP ${response.status}`)
  }
  if (editor.isNew) {
    const body = (await response.json().catch(() => null)) as { token?: string } | null
    return body?.token !== undefined ? { token: body.token } : {}
  }
  return {}
}

export async function revokeExecutionNode(id: string): Promise<string | null> {
  return send('DELETE', `/api/fleet/nodes/${encodeURIComponent(id)}`)
}

export async function deleteExecutionNode(id: string): Promise<string | null> {
  return send('DELETE', `/api/fleet/nodes/${encodeURIComponent(id)}?purge=1`)
}

const toggleValue = (values: string[], value: string) =>
  values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value]

export function NodeEditorForm({
  editor,
  fleet,
  busy,
  error,
  onChange,
  onSubmit,
  onCancel,
  className = `${card} mt-3 space-y-3`,
}: {
  editor: NodeEditor
  fleet: NodeFleet
  busy: boolean
  error: string | null
  onChange: (next: NodeEditor) => void
  onSubmit: (event: FormEvent) => void
  onCancel: () => void
  className?: string
}) {
  const availableWorkers = fleet.workers.filter((worker) =>
    worker.repos.some((key) => editor.repos.includes(key)),
  )
  return (
    <form className={className} onSubmit={onSubmit}>
      <h3 className="text-base font-semibold text-fg-strong">
        {editor.isNew ? 'Register node' : `Edit permissions: ${editor.id}`}
      </h3>
      {editor.isNew && (
        <div>
          <label className={field} htmlFor="execution-node-id">
            Node ID
          </label>
          <input
            id="execution-node-id"
            className={input}
            value={editor.id}
            placeholder="e.g. linux-1"
            required
            disabled={busy}
            onChange={(event) => onChange({ ...editor, id: event.target.value })}
          />
          <p className="mt-1 text-sm text-fg-muted">
            A bearer token is generated and saved in Amagi so you can copy it during setup.
          </p>
        </div>
      )}
      <fieldset disabled={busy} className="space-y-1.5">
        <legend className={field}>Allowed repositories</legend>
        {fleet.repos.length === 0 && (
          <p className="text-sm text-fg-muted">No repositories available.</p>
        )}
        {fleet.repos.map((repo) => (
          <label className="flex items-center gap-2 text-sm text-fg" key={repo.key}>
            <input
              type="checkbox"
              checked={editor.repos.includes(repo.key)}
              onChange={() => {
                const repos = toggleValue(editor.repos, repo.key)
                onChange({
                  ...editor,
                  repos,
                  workers: editor.workers.filter((id) =>
                    fleet.workers.some(
                      (worker) =>
                        worker.id === id && worker.repos.some((key) => repos.includes(key)),
                    ),
                  ),
                })
              }}
            />
            <span>
              {repo.name} ({repo.key})
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset disabled={busy} className="space-y-1.5">
        <legend className={field}>Allowed profiles</legend>
        {editor.repos.length === 0 ? (
          <p className="text-sm text-fg-muted">Select at least one repository first.</p>
        ) : availableWorkers.length === 0 ? (
          <p className="text-sm text-fg-muted">
            No profiles defined. Add one in{' '}
            <Link to="/worker-profiles" className="underline">
              Worker profiles
            </Link>
            .
          </p>
        ) : (
          availableWorkers.map((worker) => (
            <label className="flex items-center gap-2 text-sm text-fg" key={worker.id}>
              <input
                type="checkbox"
                checked={editor.workers.includes(worker.id)}
                onChange={() =>
                  onChange({ ...editor, workers: toggleValue(editor.workers, worker.id) })
                }
              />
              <span>
                {worker.name} ({worker.kind})
              </span>
            </label>
          ))
        )}
      </fieldset>
      {error !== null && (
        <p role="alert" className="text-sm text-red-ink">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className={secondary} disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="rounded bg-accent px-3 py-1 text-sm font-medium text-on-solid hover:bg-accent/90 disabled:opacity-50"
          disabled={
            busy ||
            editor.repos.length === 0 ||
            editor.workers.length === 0 ||
            (editor.isNew && editor.id.trim() === '')
          }
        >
          {editor.isNew ? 'Register node' : 'Save permissions'}
        </button>
      </div>
    </form>
  )
}
