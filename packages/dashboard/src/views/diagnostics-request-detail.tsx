import type {
  RequestSample,
  RouteTiming,
  SourceTiming,
  TimingSnapshot,
} from '@amagi/core/request-timings'
import { fmtAgo } from '../format.ts'
import { Time } from '../ui.tsx'
import {
  DataTable,
  type DiagColumn,
  errorColumn,
  Field,
  fmtMs,
  Modal,
  msColumn,
  msTone,
  numColumn,
  usePolled,
} from './diagnostics-ui.tsx'

function statusTone(status: number): string {
  if (status >= 500) return 'text-red-ink'
  if (status >= 400) return 'text-amber-ink'
  return ''
}

export const useTimings = (paused: boolean, query: string, loadWhilePaused = false) =>
  usePolled<TimingSnapshot>(
    paused,
    `/api/diagnostics/requests${query === '' ? '' : `?${query}`}`,
    loadWhilePaused,
  )

/** SourceTiming columns shared by the by-source table and the route dialog's callers table. */
export function timingSourceColumns(): DiagColumn<SourceTiming>[] {
  return [
    {
      id: 'source',
      label: 'Source',
      value: (s) => s.source,
      cell: (s) => s.source,
      tdClass: 'break-all px-4 py-2 font-mono text-xs',
    },
    numColumn('calls', 'Calls', (s) => s.count),
    errorColumn((s) => s.errors),
    msColumn('avg', 'Avg', (s) => s.avgMs),
    msColumn(
      'total',
      'Total',
      (s) => s.totalMs,
      () => '',
    ),
  ]
}

export function SampleTable({
  title,
  samples,
  onSelect,
}: {
  title: string
  samples: RequestSample[]
  onSelect: (sample: RequestSample) => void
}) {
  const columns: DiagColumn<RequestSample>[] = [
    {
      id: 'at',
      label: 'At',
      value: (s) => s.at,
      cell: (s) => <Time ts={s.at} />,
      tdClass: 'whitespace-nowrap px-4 py-2 text-xs text-fg-muted',
    },
    {
      id: 'request',
      label: 'Request',
      value: (s) => `${s.method} ${s.path}${s.query === '' ? '' : `?${s.query}`}`,
      cell: (s) => (
        <button type="button" onClick={() => onSelect(s)} className="text-left">
          {s.method} {s.path}
          {s.query !== '' && <span className="text-fg-faint">?{s.query}</span>}
        </button>
      ),
      tdClass: 'break-all px-4 py-2 font-mono text-xs',
    },
    {
      id: 'source',
      label: 'Source',
      value: (s) => s.source,
      cell: (s) => s.source,
      tdClass: 'break-all px-4 py-2 font-mono text-xs text-fg-muted',
    },
    {
      id: 'status',
      label: 'Status',
      right: true,
      value: (s) => s.status,
      cell: (s) => s.status,
      tdClass: (s) => `px-4 py-2 text-right tabular-nums ${statusTone(s.status)}`,
    },
    {
      id: 'duration',
      label: 'Duration',
      right: true,
      value: (s) => s.ms,
      cell: (s) => fmtMs(s.ms),
      tdClass: (s) => `px-4 py-2 text-right tabular-nums ${msTone(s.ms, 250, 1000)}`,
    },
  ]
  return (
    <DataTable
      title={title}
      rows={samples}
      columns={columns}
      rowKey={(s) => s.id}
      onRow={onSelect}
    />
  )
}

/**
 * Everything held for one request sample. `route` is looked up live from the
 * polled snapshot, so it reflects the current filters and may be missing once
 * the filters exclude the route.
 */
export function RequestDetailDialog({
  sample,
  route,
  onClose,
}: {
  sample: RequestSample
  route: RouteTiming | null
  onClose: () => void
}) {
  const params = [...new URLSearchParams(sample.query)]
  return (
    <Modal title={`${sample.method} ${sample.path}`} onClose={onClose}>
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
        <Field label="Status" value={sample.status} tone={statusTone(sample.status)} />
        <Field label="Duration" value={fmtMs(sample.ms)} tone={msTone(sample.ms, 250, 1000)} />
        <Field label="Finished">
          <Time ts={sample.at} />
          <span className="ml-2 text-xs text-fg-faint">{fmtAgo(sample.at)}</span>
        </Field>
        <Field label="Route">
          <span className="font-mono text-xs">{sample.route}</span>
        </Field>
        <Field label="Source">
          <span className="font-mono text-xs">{sample.source}</span>
        </Field>
        <Field label="Request #" value={sample.id} />
      </dl>
      <dl className="mt-3 space-y-3 text-sm">
        {params.length > 0 && (
          <Field label="Query">
            <ul className="font-mono text-xs">
              {params.map(([key, value], index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: query keys may repeat; the index disambiguates.
                <li key={`${key}-${index}`}>
                  <span className="text-fg-muted">{key}</span>={value}
                </li>
              ))}
            </ul>
          </Field>
        )}
        <Field label="Referer">
          <span className="font-mono text-xs">{sample.referer ?? '-'}</span>
        </Field>
        <Field label="User agent">
          <span className="font-mono text-xs">{sample.userAgent ?? '-'}</span>
        </Field>
      </dl>
      <div className="mt-5 border-t border-line pt-4">
        <h3 className="text-xs uppercase tracking-wide text-fg-faint">Route, current filters</h3>
        {route === null ? (
          <p className="mt-2 text-xs text-fg-faint">no requests to this route in view</p>
        ) : (
          <>
            <dl className="mt-2 grid grid-cols-4 gap-x-4 gap-y-3 text-sm">
              <Field label="Calls" value={route.count} />
              <Field label="p50" value={fmtMs(route.p50Ms)} tone={msTone(route.p50Ms, 250, 1000)} />
              <Field label="p95" value={fmtMs(route.p95Ms)} tone={msTone(route.p95Ms, 250, 1000)} />
              <Field label="Max" value={fmtMs(route.maxMs)} tone={msTone(route.maxMs, 250, 1000)} />
            </dl>
            {route.p50Ms > 0 && (
              <p className="mt-3 text-xs text-fg-muted">
                {(sample.ms / route.p50Ms).toFixed(1)}x the route median
                {route.errors > 0 && `, ${route.errors} of ${route.count} calls failed with 5xx`}
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

export type RouteKey = { method: string; route: string }

/** One route under the current filters, polled on its own while open. */
export function RouteDetailDialog({
  selected,
  query,
  paused,
  onSelect,
  onClose,
}: {
  selected: RouteKey
  /** The page's filter query; the route is narrowed on top of it. */
  query: string
  paused: boolean
  onSelect: (sample: RequestSample) => void
  onClose: () => void
}) {
  const params = new URLSearchParams(query)
  params.set('method', selected.method)
  params.set('route', selected.route)
  const snapshot = useTimings(paused, params.toString(), true)
  const timing = snapshot === null || snapshot === 'error' ? undefined : snapshot.routes[0]
  const callerColumns = timingSourceColumns()
  return (
    <Modal title={`${selected.method} ${selected.route}`} wide onClose={onClose}>
      {snapshot === 'error' ? (
        <p className="mt-4 text-sm text-red-ink">Could not load requests for this route.</p>
      ) : snapshot === null ? (
        <p className="mt-4 text-sm text-fg-faint">loading route requests...</p>
      ) : timing === undefined ? (
        <p className="mt-4 text-sm text-fg-faint">
          No requests to this route match the current filters.
        </p>
      ) : (
        <>
          <dl className="mt-4 grid grid-cols-4 gap-x-6 gap-y-3 text-sm">
            <Field label="Calls" value={timing.count} />
            <Field
              label="5xx"
              value={timing.errors}
              tone={timing.errors > 0 ? 'text-red-ink' : 'text-fg-faint'}
            />
            <Field label="Avg" value={fmtMs(timing.avgMs)} tone={msTone(timing.avgMs, 250, 1000)} />
            <Field label="Total" value={fmtMs(timing.totalMs)} />
            <Field label="p50" value={fmtMs(timing.p50Ms)} tone={msTone(timing.p50Ms, 250, 1000)} />
            <Field label="p95" value={fmtMs(timing.p95Ms)} tone={msTone(timing.p95Ms, 250, 1000)} />
            <Field label="Max" value={fmtMs(timing.maxMs)} tone={msTone(timing.maxMs, 250, 1000)} />
            <Field label="Last call">
              <Time ts={timing.lastAt} />
            </Field>
          </dl>
          <DataTable
            title="Callers"
            rows={snapshot.sources}
            columns={callerColumns}
            rowKey={(s) => s.source}
          />
          <SampleTable title="Slowest requests" samples={snapshot.slowest} onSelect={onSelect} />
          <SampleTable title="Most recent requests" samples={snapshot.recent} onSelect={onSelect} />
        </>
      )}
    </Modal>
  )
}
