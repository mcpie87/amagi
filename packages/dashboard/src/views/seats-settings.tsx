import { MAX_HARNESS_PROCESSES } from '@amagi/core/limits'
import { useEffect, useState } from 'react'
import { ErrorText, input, SectionCard, secondary, send, useJson } from './settings-ui.tsx'

export function ProcessCapSettings() {
  const { data, setData, error, setError } = useJson<{ maxProcesses: number }>(
    '/api/harness-process-cap',
  )
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const saved = data?.maxProcesses ?? null

  useEffect(() => {
    if (data !== null) setDraft(String(data.maxProcesses))
  }, [data])

  const value = Number(draft)
  const valid = Number.isInteger(value) && value >= 1 && value <= MAX_HARNESS_PROCESSES

  const save = async () => {
    if (!valid) return
    setBusy(true)
    setError(null)
    const err = await send('PUT', '/api/harness-process-cap', { maxProcesses: value })
    setBusy(false)
    if (err !== null) setError(err)
    else setData({ maxProcesses: value })
  }

  return (
    <SectionCard
      title="Harness process cap"
      description="Most agent processes running at once on this host: workers and chats. A launch past the cap waits for one to exit. Chats wait only on this cap, never on seats."
      className="mt-6"
    >
      <div className="flex items-center gap-2">
        <input
          aria-label="Harness process cap"
          type="number"
          min={1}
          max={MAX_HARNESS_PROCESSES}
          value={draft}
          disabled={saved === null || busy}
          onChange={(event) => setDraft(event.target.value)}
          className={`${input} w-24`}
        />
        <button
          type="button"
          onClick={() => void save()}
          disabled={!valid || busy || value === saved}
          className={secondary}
        >
          {busy ? 'Saving...' : 'Save cap'}
        </button>
        {saved !== null && !valid && (
          <span className="text-sm text-amber-ink">
            Enter a whole number from 1 to {MAX_HARNESS_PROCESSES}.
          </span>
        )}
      </div>
      <ErrorText error={error} />
    </SectionCard>
  )
}
