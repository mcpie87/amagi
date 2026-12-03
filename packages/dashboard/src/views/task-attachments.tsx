import { fmtBytes } from '@amagi/core/format'
import { type ChangeEvent, useEffect, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { Icon } from '../ui.tsx'

type Attachment = { name: string; bytes: number; directory: boolean }
type AttachmentsView = { attachments: Attachment[]; declared: string[] }

async function readView(res: Response): Promise<AttachmentsView> {
  const body = (await res.json().catch(() => null)) as (AttachmentsView & { error?: string }) | null
  if (!res.ok || body === null) throw new Error(body?.error ?? `HTTP ${res.status}`)
  return body
}

/**
 * Reference files kept out of the repository that the runner copies into the
 * task's worktree; also the paths the issue declares in its metadata.
 */
export function TaskAttachments({ repo, id }: { repo: string; id: string }) {
  const { confirm } = useAlertDialog()
  const [view, setView] = useState<AttachmentsView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const base = `${apiBase}/api/repos/${encodeURIComponent(repo)}/tasks/${encodeURIComponent(id)}/attachments`

  useEffect(() => {
    let active = true
    setView(null)
    setError(null)
    fetch(base)
      .then(readView)
      .then((next) => {
        if (active) setView(next)
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      active = false
    }
  }, [base])

  const send = async (request: Promise<Response>) => {
    setBusy(true)
    setError(null)
    try {
      setView(await readView(await request))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  const upload = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])]
    event.target.value = ''
    if (files.length === 0) return
    const form = new FormData()
    for (const file of files) form.append('file', file)
    void send(fetch(base, { method: 'POST', body: form }))
  }

  const remove = async (name: string) => {
    if (
      !(await confirm({
        title: `Remove attachment ${name}?`,
        description: 'This removes the saved copy from the task.',
        action: 'Remove attachment',
        destructive: true,
      }))
    )
      return
    await send(fetch(`${base}/${encodeURIComponent(name)}`, { method: 'DELETE' }))
  }

  return (
    <div className="mt-6">
      <div className="mb-2 flex items-center gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-fg-muted">Attachments</h2>
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          title="copied into the task's worktree for every agent run, never committed"
          className="rounded border border-line-strong bg-raised px-2 py-0.5 text-xs text-fg hover:bg-raised-strong disabled:opacity-50"
        >
          <Icon name="plus" size={13} />
          {busy ? 'Saving...' : 'Attach files'}
        </button>
        <input ref={input} type="file" multiple hidden onChange={upload} />
      </div>
      {error !== null && (
        <p className="mb-2 text-sm text-red-ink" role="alert">
          {error}
        </p>
      )}
      {view === null ? (
        error === null && <p className="text-sm text-fg-faint">loading attachments...</p>
      ) : view.attachments.length === 0 && view.declared.length === 0 ? (
        <p className="text-sm text-fg-faint">
          No attachments. Agents see only the worktree, so attach files the task refers to that are
          not in git.
        </p>
      ) : (
        <>
          {view.attachments.length > 0 && (
            <ul className="rounded-lg border border-line bg-surface px-4 py-2 text-sm">
              {view.attachments.map((attachment) => (
                <li key={attachment.name} className="flex items-center gap-3 py-1">
                  {attachment.directory ? (
                    <span className="font-mono text-fg">{attachment.name}/</span>
                  ) : (
                    <a
                      href={`${base}/${encodeURIComponent(attachment.name)}`}
                      className="font-mono text-fg underline"
                    >
                      {attachment.name}
                    </a>
                  )}
                  <span className="text-fg-faint">{fmtBytes(attachment.bytes)}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void remove(attachment.name)}
                    aria-label={`Remove ${attachment.name}`}
                    className="ml-auto text-fg-muted hover:text-fg disabled:opacity-50"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {view.declared.length > 0 && (
            <div className="mt-2 text-sm text-fg-muted">
              Declared in the issue&apos;s <code>attachments</code> metadata, copied from the main
              checkout when a run starts:
              <ul className="mt-1 list-disc pl-5">
                {view.declared.map((path) => (
                  <li key={path} className="font-mono text-fg">
                    {path}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  )
}
