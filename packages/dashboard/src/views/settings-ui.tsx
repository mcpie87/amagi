import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { apiBase } from '../api.ts'

export async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${apiBase}${path}`, init)
  } catch {
    throw new Error('could not reach the amagi server')
  }
  if (!res.ok) {
    const parsed = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(parsed?.error ?? `HTTP ${res.status}`)
  }
  return (await res.json()) as T
}

/** GET JSON into state: `data` is null until loaded, `error` is the failure message. Refetches when `path` or `refreshKey` changes. */
export function useJson<T>(path: string | null, refreshKey?: unknown) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey only retriggers the fetch.
  useEffect(() => {
    if (path === null) {
      setData(null)
      setError(null)
      return
    }
    let active = true
    setData(null)
    setError(null)
    fetchJson<T>(path)
      .then((body) => {
        if (active) setData(body)
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      active = false
    }
  }, [path, refreshKey])
  return { data, setData, error, setError }
}

export async function sendJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  return fetchJson<T>(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** PATCH/POST/DELETE with a JSON body; resolves to the error message, or null on success. */
async function send(method: string, path: string, body?: unknown): Promise<string | null> {
  try {
    await sendJson(method, path, body)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : 'could not reach the amagi server'
  }
}

const card = 'rounded-lg border border-line bg-surface p-4'
const input = 'w-full rounded border border-line-strong bg-sunken px-3 py-1 text-sm text-fg-strong'
const field = 'mb-1 block text-sm text-fg-muted'
const secondary =
  'rounded border border-line-strong bg-surface px-3 py-1 text-sm hover:bg-raised disabled:opacity-50'

export { card, field, input, ListEditor, secondary, send, Toggle }

export function SectionCard({
  title,
  description,
  children,
  className = '',
}: {
  title: string
  description?: string
  children: ReactNode
  className?: string
}) {
  return (
    <div className={`${card} ${className}`}>
      <h2 className="mb-1 text-sm text-fg-muted">{title}</h2>
      {description !== undefined && <p className="mb-3 text-sm text-fg-faint">{description}</p>}
      {children}
    </div>
  )
}

export function ErrorText({
  error,
  className = 'mt-2',
}: {
  error: string | null
  className?: string
}) {
  if (error === null) return null
  return (
    <p role="alert" className={`${className} text-sm text-red-ink`}>
      {error}
    </p>
  )
}

function Toggle({
  on,
  label: text,
  title,
  disabled,
  onClick,
}: {
  on: boolean
  label: string
  title: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={`rounded px-3 py-1 text-sm font-medium disabled:opacity-50 ${
        on
          ? 'bg-emerald-ink text-on-solid hover:opacity-90'
          : 'border border-line-strong bg-surface text-fg-muted hover:bg-raised'
      }`}
    >
      {text}: {on ? 'on' : 'off'}
    </button>
  )
}

const clean = (rows: string[]) => rows.map((row) => row.trim()).filter((row) => row !== '')

/** Edits a list of strings one row at a time; blank rows are dropped on change. */
function ListEditor({
  label: text,
  items,
  placeholder,
  disabled,
  onChange,
}: {
  label: string
  items: string[]
  placeholder?: string
  disabled?: boolean
  onChange: (items: string[]) => void
}) {
  const [rows, setRows] = useState(items.length === 0 ? [''] : items)
  // Resync only on an outside change: echoing our own trimmed list back would eat a typed space.
  useEffect(() => {
    setRows((current) =>
      JSON.stringify(clean(current)) === JSON.stringify(items)
        ? current
        : items.length === 0
          ? ['']
          : items,
    )
  }, [items])
  const update = (next: string[]) => {
    setRows(next)
    onChange(clean(next))
  }
  return (
    <fieldset className="space-y-1" disabled={disabled}>
      <legend className={field}>{text}</legend>
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional and may repeat.
        <div key={index} className="flex gap-2">
          <input
            aria-label={`${text} ${index + 1}`}
            value={row}
            placeholder={placeholder}
            onChange={(event) => update(rows.map((r, i) => (i === index ? event.target.value : r)))}
            className={`${input} font-mono`}
          />
          <button
            type="button"
            aria-label={`Remove ${text} ${index + 1}`}
            onClick={() => update(rows.filter((_, i) => i !== index))}
            className={secondary}
          >
            Remove
          </button>
        </div>
      ))}
      <button type="button" onClick={() => setRows([...rows, ''])} className={secondary}>
        Add
      </button>
    </fieldset>
  )
}
