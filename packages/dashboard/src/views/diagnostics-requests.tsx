import type { RequestSample, RouteTiming, SourceTiming } from '@amagi/core/request-timings'
import { useState } from 'react'
import { EmptyState, Time } from '../ui.tsx'
import {
  RequestDetailDialog,
  RouteDetailDialog,
  type RouteKey,
  SampleTable,
  timingSourceColumns,
  useTimings,
} from './diagnostics-request-detail.tsx'
import {
  DataTable,
  type DiagColumn,
  errorColumn,
  fmtMs,
  inputClass,
  msColumn,
  msTone,
  numColumn,
  Stat,
} from './diagnostics-ui.tsx'

type Filters = {
  request: string
  source: string
  /** `datetime-local` input values, local time. */
  from: string
  to: string
  minMs: string
  maxMs: string
}

const NO_FILTERS: Filters = { request: '', source: '', from: '', to: '', minMs: '', maxMs: '' }

function filterQuery(filters: Filters): string {
  const params = new URLSearchParams()
  for (const key of ['request', 'source'] as const) {
    const value = filters[key].trim()
    if (value !== '') params.set(key, value)
  }
  for (const key of ['from', 'to'] as const) {
    const ts = new Date(filters[key]).getTime()
    if (filters[key] !== '' && !Number.isNaN(ts)) params.set(key, String(ts))
  }
  for (const key of ['minMs', 'maxMs'] as const) {
    if (filters[key] !== '') params.set(key, filters[key])
  }
  return params.toString()
}

export function RequestsPanel({ paused }: { paused: boolean }) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS)
  const [advanced, setAdvanced] = useState(false)
  const [selected, setSelected] = useState<RequestSample | null>(null)
  const [selectedRoute, setSelectedRoute] = useState<RouteKey | null>(null)
  const query = filterQuery(filters)
  const snapshot = useTimings(paused, query)
  const routeColumns: DiagColumn<RouteTiming>[] = [
    {
      id: 'route',
      label: 'Route',
      value: (r) => `${r.method} ${r.route}`,
      cell: (r) => (
        <button type="button" onClick={() => setSelectedRoute(r)} className="text-left">
          {r.method} {r.route}
        </button>
      ),
      tdClass: 'break-all px-4 py-2 font-mono text-xs',
    },
    numColumn('calls', 'Calls', (r) => r.count),
    errorColumn((r) => r.errors),
    msColumn('avg', 'Avg', (r) => r.avgMs),
    msColumn('p50', 'p50', (r) => r.p50Ms),
    msColumn('p95', 'p95', (r) => r.p95Ms),
    msColumn('max', 'Max', (r) => r.maxMs),
    msColumn(
      'total',
      'Total',
      (r) => r.totalMs,
      () => '',
    ),
  ]
  const sourceColumns: DiagColumn<SourceTiming>[] = [
    ...timingSourceColumns(),
    {
      id: 'last',
      label: 'Last',
      right: true,
      value: (s) => s.lastAt,
      cell: (s) => <Time ts={s.lastAt} />,
      tdClass: 'whitespace-nowrap px-4 py-2 text-right text-xs text-fg-muted',
    },
  ]
  const requestRoute =
    selected === null || snapshot === null || snapshot === 'error'
      ? null
      : (snapshot.routes.find((r) => r.method === selected.method && r.route === selected.route) ??
        null)
  const setFilter = (key: keyof Filters) => (e: { target: { value: string } }) =>
    setFilters((f) => ({ ...f, [key]: e.target.value }))

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(
          [
            ['request', 'Search requests…'],
            ['source', 'Search sources…'],
          ] as const
        ).map(([key, placeholder]) => (
          <input
            key={key}
            type="search"
            value={filters[key]}
            onChange={setFilter(key)}
            placeholder={placeholder}
            className={`w-60 ${inputClass}`}
          />
        ))}
        <button
          type="button"
          aria-expanded={advanced}
          onClick={() => setAdvanced((a) => !a)}
          className="rounded border border-line-strong px-3 py-1.5 text-sm text-fg-muted hover:text-fg"
        >
          Advanced
        </button>
        {query !== '' && (
          <button
            type="button"
            onClick={() => setFilters(NO_FILTERS)}
            className="px-2 py-1.5 text-sm text-fg-muted hover:text-fg"
          >
            Clear
          </button>
        )}
        {query !== '' && typeof snapshot === 'object' && snapshot !== null && (
          <span className="text-sm text-fg-faint">
            {snapshot.matched} of {snapshot.total} requests
          </span>
        )}
      </div>
      {advanced && (
        <div className="mb-4 flex flex-wrap items-end gap-3 text-xs text-fg-faint">
          {(
            [
              ['From', 'from', 'datetime-local', undefined],
              ['To', 'to', 'datetime-local', undefined],
              ['Min duration (ms)', 'minMs', 'number', 'w-36'],
              ['Max duration (ms)', 'maxMs', 'number', 'w-36'],
            ] as const
          ).map(([label, key, type, width]) => (
            <label key={key} className="flex flex-col gap-1">
              {label}
              <input
                type={type}
                step={type === 'datetime-local' ? '1' : undefined}
                min={type === 'number' ? 0 : undefined}
                value={filters[key]}
                onChange={setFilter(key)}
                className={width === undefined ? inputClass : `${width} ${inputClass}`}
              />
            </label>
          ))}
        </div>
      )}
      {snapshot === 'error' ? (
        <EmptyState title="Timings unavailable">Could not load request timings.</EmptyState>
      ) : snapshot === null ? (
        <p className="text-sm text-fg-faint">loading request timings...</p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {(
              [
                ['Event-loop lag', snapshot.eventLoop?.lagMs],
                ['Max lag, last minute', snapshot.eventLoop?.maxLagMs],
              ] as const
            ).map(([label, lag]) => (
              <Stat
                key={label}
                label={label}
                value={lag === undefined ? '-' : fmtMs(lag)}
                tone={lag === undefined ? '' : msTone(lag, 50, 250)}
              />
            ))}
            <Stat
              label={`Requests held, ${Math.round(snapshot.retentionMs / 86_400_000)}d`}
              value={String(snapshot.total)}
            />
            <div className="rounded-lg border border-line bg-surface px-4 py-3">
              <div className="text-xs uppercase tracking-wide text-fg-faint">Window start</div>
              <div className="mt-1 text-sm text-fg">
                {snapshot.windowStart === null ? '-' : <Time ts={snapshot.windowStart} />}
              </div>
            </div>
          </div>
          {snapshot.matched === 0 ? (
            <div className="mt-6">
              {snapshot.total === 0 ? (
                <EmptyState title="No requests yet">
                  Timings appear once the dashboard calls the API.
                </EmptyState>
              ) : (
                <EmptyState title="No matching requests">
                  None of the {snapshot.total} held requests match the filters.
                </EmptyState>
              )}
            </div>
          ) : (
            <>
              {snapshot.analysed < snapshot.matched && (
                <p className="mt-4 text-sm text-fg-muted">
                  Tables cover the newest {snapshot.analysed} of {snapshot.matched} matching
                  requests. Narrow the time range under Advanced to look further back.
                </p>
              )}
              <DataTable
                title="By route"
                rows={snapshot.routes}
                columns={routeColumns}
                rowKey={(r) => `${r.method} ${r.route}`}
                onRow={setSelectedRoute}
              />
              <DataTable
                title="By source"
                rows={snapshot.sources}
                columns={sourceColumns}
                rowKey={(s) => s.source}
              />
              <SampleTable
                title="Slowest requests"
                samples={snapshot.slowest}
                onSelect={setSelected}
              />
              <SampleTable
                title="Most recent requests"
                samples={snapshot.recent}
                onSelect={setSelected}
              />
            </>
          )}
        </>
      )}
      {selectedRoute !== null && (
        <RouteDetailDialog
          selected={selectedRoute}
          query={query}
          paused={paused}
          onSelect={setSelected}
          onClose={() => setSelectedRoute(null)}
        />
      )}
      {selected !== null && (
        <RequestDetailDialog
          sample={selected}
          route={requestRoute}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  )
}
