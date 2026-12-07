import { type NodeFleetEntry, nodeFleet } from '@amagi/core/node-operator-api'
import { type FormEvent, useState } from 'react'
import { apiBase } from '../api.ts'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { pollOk, refreshPoll, usePoll } from '../hub-client.ts'
import { card, field, input, secondary, send } from './settings-ui.tsx'

type Editor = { id: string; repos: string[]; workers: string[]; isNew: boolean }
const fleetUrl = `${apiBase}/api/fleet/nodes`

export function ExecutionNodesSettings() {
  const { confirm } = useAlertDialog()
  const poll = usePoll(fleetUrl, 5000)
  const loadStatus = poll?.status
  const fleet = pollOk(poll) ? (nodeFleet.safeParse(poll.body).data ?? null) : null
  const loadError =
    poll !== undefined && fleet === null
      ? poll === null
        ? 'Could not reach the Amagi server.'
        : pollOk(poll)
          ? 'Invalid execution node inventory.'
          : `Could not load nodes (HTTP ${loadStatus}).`
      : null
  const [editor, setEditor] = useState<Editor | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (editor === null) return
    setBusy(true)
    setError(null)
    try {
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
        const blob = await response.blob()
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = `${editor.id.trim()}-node-token.txt`
        document.body.appendChild(link)
        link.click()
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      setEditor(null)
      refreshPoll(fleetUrl)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (node: NodeFleetEntry) => {
    if (
      !(await confirm({
        title: `Revoke node ${node.id}?`,
        description: 'This revokes the node and its token.',
        action: 'Revoke node',
        destructive: true,
      }))
    )
      return
    setBusy(true)
    setError(null)
    const result = await send('DELETE', `/api/fleet/nodes/${encodeURIComponent(node.id)}`)
    setBusy(false)
    if (result !== null) setError(result)
    else {
      if (editor?.id === node.id) setEditor(null)
      refreshPoll(fleetUrl)
    }
  }

  const toggle = (values: string[], value: string) =>
    values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value]

  return (
    <section className="mt-6">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm text-fg-muted">Execution nodes</h2>
        <button
          type="button"
          className={secondary}
          disabled={fleet === null || busy}
          onClick={() => {
            setError(null)
            setEditor({ id: '', repos: [], workers: [], isNew: true })
          }}
        >
          Register node
        </button>
      </div>
      {loadError !== null && <p className="text-sm text-red-ink">{loadError}</p>}
      {error !== null && <p className="text-sm text-red-ink">{error}</p>}
      {fleet?.nodes.length === 0 && (
        <p className="text-sm text-fg-muted">No execution nodes enrolled.</p>
      )}
      <div className="space-y-2">
        {fleet?.nodes.map((node) => (
          <div className={card} key={node.id}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="font-medium text-fg-strong">{node.id}</h3>
                <p className="text-sm text-fg-muted">
                  {node.status} · Capacity: {node.slots} · Last heartbeat:{' '}
                  {node.lastHeartbeat === null
                    ? 'never'
                    : new Date(node.lastHeartbeat).toLocaleString()}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={secondary}
                  disabled={busy || node.status === 'Revoked'}
                  onClick={() => {
                    setError(null)
                    setEditor({
                      id: node.id,
                      repos: [...node.allowedRepos],
                      workers: [...node.allowedWorkers],
                      isNew: false,
                    })
                  }}
                >
                  Edit permissions
                </button>
                <button
                  type="button"
                  className={secondary}
                  disabled={busy || node.status === 'Revoked'}
                  onClick={() => void revoke(node)}
                >
                  Revoke node
                </button>
              </div>
            </div>
            <p className="mt-2 text-sm text-fg-muted">
              Allowed repositories: {node.allowedRepos.join(', ') || 'none'}
            </p>
            <p className="text-sm text-fg-muted">
              Allowed workers: {node.allowedWorkers.join(', ') || 'none'}
            </p>
            <p className="mt-2 text-sm text-fg-muted">Advertised workers:</p>
            {node.workers.length === 0 ? (
              <p className="text-sm text-fg-muted">None</p>
            ) : (
              node.workers.map((worker) => (
                <p className="text-sm" key={worker.id}>
                  {worker.id}
                  {worker.kind ? ` (${worker.kind})` : ''}: {worker.ready ? 'ready' : 'not ready'}
                  {worker.reason ? `: ${worker.reason}` : ''}
                </p>
              ))
            )}
            <p className="mt-2 text-sm text-fg-muted">Assignments:</p>
            {node.assignments.length === 0 ? (
              <p className="text-sm text-fg-muted">None</p>
            ) : (
              node.assignments.map((assignment) => (
                <p
                  className="text-sm"
                  key={`${assignment.repo}:${assignment.taskId}:${assignment.attempt}`}
                >
                  {assignment.repo} / {assignment.taskId} · {assignment.workerId} · seat{' '}
                  {assignment.seat} · {assignment.state} · attempt {assignment.attempt}
                </p>
              ))
            )}
          </div>
        ))}
      </div>
      {editor !== null && fleet !== null && (
        <form className={`${card} mt-3 space-y-3`} onSubmit={(event) => void save(event)}>
          <h3 className="font-medium">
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
                required
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, id: event.target.value })}
              />
              <p className="mt-1 text-sm text-fg-muted">
                The node token is downloaded once when registered.
              </p>
            </div>
          )}
          <fieldset disabled={busy}>
            <legend className={field}>Allowed repositories</legend>
            {fleet.repos.length === 0 && (
              <p className="text-sm text-fg-muted">No repositories available.</p>
            )}
            {fleet.repos.map((repo) => (
              <label className="block text-sm" key={repo.key}>
                <input
                  type="checkbox"
                  checked={editor.repos.includes(repo.key)}
                  onChange={() => {
                    const repos = toggle(editor.repos, repo.key)
                    setEditor({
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
                />{' '}
                {repo.name} ({repo.key})
              </label>
            ))}
          </fieldset>
          <fieldset disabled={busy}>
            <legend className={field}>Allowed workers</legend>
            {fleet.workers
              .filter((worker) => worker.repos.some((key) => editor.repos.includes(key)))
              .map((worker) => (
                <label className="block text-sm" key={worker.id}>
                  <input
                    type="checkbox"
                    checked={editor.workers.includes(worker.id)}
                    onChange={() =>
                      setEditor({ ...editor, workers: toggle(editor.workers, worker.id) })
                    }
                  />{' '}
                  {worker.name} ({worker.id}, {worker.kind}, {worker.seat})
                </label>
              ))}
          </fieldset>
          <div className="flex gap-2">
            <button
              type="submit"
              className={secondary}
              disabled={
                busy ||
                editor.repos.length === 0 ||
                editor.workers.length === 0 ||
                (editor.isNew && editor.id.trim() === '')
              }
            >
              {editor.isNew ? 'Register node' : 'Save permissions'}
            </button>
            <button
              type="button"
              className={secondary}
              disabled={busy}
              onClick={() => setEditor(null)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
