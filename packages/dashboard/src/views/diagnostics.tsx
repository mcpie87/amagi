import { useState } from 'react'
import { InteractionsPanel } from './diagnostics-interactions.tsx'
import { RequestsPanel } from './diagnostics-requests.tsx'

const TABS = [
  {
    id: 'requests',
    label: 'Requests',
    blurb:
      "API request timings, kept across server restarts until they age out. Stream routes measure time to first byte. Source is the dashboard page that was open, or the client's user agent for the TUI, CLI and other callers.",
  },
  {
    id: 'interactions',
    label: 'Interactions',
    blurb:
      'Every click, key press, picker change and keystroke in the dashboard, timed from the input to the first painted frame and to settled: painted with every request it started finished. Kept as long as request timings.',
  },
] as const

export function DiagnosticsView() {
  const [paused, setPaused] = useState(false)
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('requests')
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Diagnostics</h1>
          <p className="text-sm text-fg-muted">{TABS.find((t) => t.id === tab)?.blurb}</p>
        </div>
        <button
          type="button"
          aria-pressed={paused}
          onClick={() => setPaused((p) => !p)}
          className="rounded border border-line-strong px-3 py-1.5 text-sm text-fg-muted hover:text-fg"
        >
          {paused ? 'Resume' : 'Pause'}
        </button>
      </header>
      <div
        role="tablist"
        aria-label="Diagnostics sections"
        className="mb-4 flex gap-1 border-b border-line"
      >
        {TABS.map(({ id, label }) => (
          <button
            key={id}
            id={`diagnostics-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls={`diagnostics-panel-${id}`}
            onClick={() => setTab(id)}
            className={`rounded-t px-3 py-2 text-sm ${
              tab === id
                ? 'bg-raised text-fg-strong'
                : 'text-fg-muted hover:bg-raised hover:text-fg'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        id={`diagnostics-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`diagnostics-tab-${tab}`}
      >
        {tab === 'requests' ? (
          <RequestsPanel paused={paused} />
        ) : (
          <InteractionsPanel paused={paused} />
        )}
      </div>
    </div>
  )
}
