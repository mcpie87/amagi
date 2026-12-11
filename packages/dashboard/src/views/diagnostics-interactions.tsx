import type {
  ActionTiming,
  InteractionSample,
  InteractionSnapshot,
} from '@amagi/core/interaction-timings'
import { useState } from 'react'
import { fmtAgo } from '../format.ts'
import { EmptyState, Time } from '../ui.tsx'
import {
  DataTable,
  type DiagColumn,
  Field,
  fmtMs,
  inputClass,
  Modal,
  msColumn,
  msTone,
  numColumn,
  Stat,
  usePolled,
} from './diagnostics-ui.tsx'

const paintTone = (ms: number | null) => (ms === null ? 'text-fg-faint' : msTone(ms, 200, 500))
const settledTone = (ms: number) => msTone(ms, 500, 2000)
const fmtPaint = (ms: number | null) => (ms === null ? '-' : fmtMs(ms))

const OUTCOME_TONE: Record<InteractionSample['outcome'], string> = {
  settled: 'text-fg-muted',
  superseded: 'text-fg-faint',
  timeout: 'text-red-ink',
}

function ActionLabel({ action, context }: { action: string; context: string | null }) {
  return (
    <>
      {action}
      {context !== null && <span className="text-fg-faint"> in {context}</span>}
    </>
  )
}

function SampleTable({
  title,
  samples,
  onSelect,
}: {
  title: string
  samples: InteractionSample[]
  onSelect: (sample: InteractionSample) => void
}) {
  const columns: DiagColumn<InteractionSample>[] = [
    {
      id: 'at',
      label: 'At',
      value: (s) => s.at,
      cell: (s) => <Time ts={s.at} />,
      tdClass: 'whitespace-nowrap px-4 py-2 text-xs text-fg-muted',
    },
    {
      id: 'action',
      label: 'Action',
      value: (s) => `${s.action} ${s.context ?? ''}`,
      cell: (s) => (
        <button type="button" onClick={() => onSelect(s)} className="text-left">
          <ActionLabel action={s.action} context={s.context} />
        </button>
      ),
      tdClass: 'break-all px-4 py-2 font-mono text-xs',
    },
    {
      id: 'page',
      label: 'Page',
      value: (s) => s.path,
      cell: (s) => s.path,
      tdClass: 'break-all px-4 py-2 font-mono text-xs text-fg-muted',
    },
    {
      id: 'paint',
      label: 'Paint',
      right: true,
      value: (s) => s.paintMs ?? -1,
      cell: (s) => fmtPaint(s.paintMs),
      tdClass: (s) => `px-4 py-2 text-right tabular-nums ${paintTone(s.paintMs)}`,
    },
    {
      id: 'duration',
      label: 'Duration',
      right: true,
      value: (s) => s.ms,
      cell: (s) => fmtMs(s.ms),
      tdClass: (s) => `px-4 py-2 text-right tabular-nums ${settledTone(s.ms)}`,
    },
    {
      id: 'outcome',
      label: 'Outcome',
      value: (s) => s.outcome,
      cell: (s) => s.outcome,
      tdClass: (s) => `px-4 py-2 text-xs ${OUTCOME_TONE[s.outcome]}`,
    },
    numColumn('requests', 'Requests', (s) => s.requests.length),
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

/** One interaction with its requests laid out on a shared timeline. */
function InteractionDetailDialog({
  sample,
  onClose,
}: {
  sample: InteractionSample
  onClose: () => void
}) {
  const span = Math.max(
    sample.ms,
    ...sample.requests.map((r) => r.startMs + (r.ms ?? sample.ms - r.startMs)),
    1,
  )
  return (
    <Modal title={sample.action} wide onClose={onClose}>
      <dl className="mt-4 grid grid-cols-4 gap-x-6 gap-y-3 text-sm">
        <Field label="Paint" value={fmtPaint(sample.paintMs)} tone={paintTone(sample.paintMs)} />
        <Field label="Duration" value={fmtMs(sample.ms)} tone={settledTone(sample.ms)} />
        <Field label="Outcome">
          <span className={OUTCOME_TONE[sample.outcome]}>{sample.outcome}</span>
        </Field>
        <Field label="Kind">{sample.kind}</Field>
        <Field label="Started">
          <Time ts={sample.at} />
          <span className="ml-2 text-xs text-fg-faint">{fmtAgo(sample.at)}</span>
        </Field>
        <Field label="Page">
          <span className="font-mono text-xs">{sample.path}</span>
        </Field>
        <Field label="Route">
          <span className="font-mono text-xs">{sample.route}</span>
        </Field>
        <Field label="Dialog">{sample.context ?? '-'}</Field>
      </dl>
      <section className="mt-5 border-t border-line pt-4">
        <h3 className="text-xs uppercase tracking-wide text-fg-faint">
          Requests started while it was open
        </h3>
        {sample.requests.length === 0 ? (
          <p className="mt-2 text-xs text-fg-faint">none: the time is all rendering</p>
        ) : (
          <table className="mt-2 w-full text-sm">
            <thead className="text-left text-xs text-fg-faint">
              <tr>
                <th className="py-1 pr-3 font-medium">Request</th>
                <th className="py-1 pr-3 text-right font-medium">Start</th>
                <th className="py-1 pr-3 text-right font-medium">Duration</th>
                <th className="py-1 pr-3 text-right font-medium">Status</th>
                <th className="w-1/3 py-1 font-medium">Timeline</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {sample.requests.map((r, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the same request may repeat; order is fixed.
                <tr key={index}>
                  <td className="break-all py-1 pr-3 font-mono text-xs">
                    {r.method} {r.path}
                  </td>
                  <td className="py-1 pr-3 text-right tabular-nums text-fg-muted">
                    +{fmtMs(r.startMs)}
                  </td>
                  <td
                    className={`py-1 pr-3 text-right tabular-nums ${r.ms === null ? 'text-fg-faint' : msTone(r.ms, 250, 1000)}`}
                  >
                    {r.ms === null ? 'unfinished' : fmtMs(r.ms)}
                  </td>
                  <td
                    className={`py-1 pr-3 text-right tabular-nums ${r.status === 0 || (r.status ?? 0) >= 400 ? 'text-red-ink' : ''}`}
                  >
                    {r.status === null ? '-' : r.status === 0 ? 'failed' : r.status}
                  </td>
                  <td className="py-1">
                    <div className="relative h-2 rounded bg-raised">
                      <div
                        className="absolute h-2 rounded bg-accent"
                        style={{
                          left: `${(r.startMs / span) * 100}%`,
                          width: `${Math.max(1, ((r.ms ?? span - r.startMs) / span) * 100)}%`,
                        }}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Modal>
  )
}

type Filters = { action: string; page: string; kind: string; minMs: string }

const NO_FILTERS: Filters = { action: '', page: '', kind: '', minMs: '' }

function filterQuery(filters: Filters): string {
  const params = new URLSearchParams()
  for (const key of ['action', 'page', 'kind', 'minMs'] as const) {
    const value = filters[key].trim()
    if (value !== '') params.set(key, value)
  }
  return params.toString()
}

export function InteractionsPanel({ paused }: { paused: boolean }) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS)
  const [selected, setSelected] = useState<InteractionSample | null>(null)
  const query = filterQuery(filters)
  const snapshot = usePolled<InteractionSnapshot>(
    paused,
    `/api/diagnostics/interactions${query === '' ? '' : `?${query}`}`,
  )
  const actionColumns: DiagColumn<ActionTiming>[] = [
    {
      id: 'action',
      label: 'Action',
      value: (a) => `${a.action} ${a.context ?? ''}`,
      cell: (a) => <ActionLabel action={a.action} context={a.context} />,
      tdClass: 'break-all px-4 py-2 font-mono text-xs',
    },
    {
      id: 'page',
      label: 'Page',
      value: (a) => a.route,
      cell: (a) => a.route,
      tdClass: 'break-all px-4 py-2 font-mono text-xs text-fg-muted',
    },
    numColumn('count', 'Count', (a) => a.count),
    numColumn(
      'unsettled',
      'Unsettled',
      (a) => a.unsettled,
      (a) => (a.unsettled > 0 ? '' : 'text-fg-faint'),
    ),
    msColumn('paint50', 'Paint p50', (a) => a.p50PaintMs, paintTone),
    msColumn('paint95', 'Paint p95', (a) => a.p95PaintMs, paintTone),
    msColumn('p50', 'p50', (a) => a.p50Ms, settledTone),
    msColumn('p95', 'p95', (a) => a.p95Ms, settledTone),
    msColumn('max', 'Max', (a) => a.maxMs, settledTone),
    msColumn(
      'total',
      'Total',
      (a) => a.totalMs,
      () => '',
    ),
  ]
  const setFilter = (key: keyof Filters) => (e: { target: { value: string } }) =>
    setFilters((f) => ({ ...f, [key]: e.target.value }))

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(
          [
            ['action', 'Search actions…', 'w-60'],
            ['page', 'Search pages…', 'w-48'],
          ] as const
        ).map(([key, placeholder, width]) => (
          <input
            key={key}
            type="search"
            value={filters[key]}
            onChange={setFilter(key)}
            placeholder={placeholder}
            className={`${width} ${inputClass}`}
          />
        ))}
        <select
          value={filters.kind}
          onChange={setFilter('kind')}
          aria-label="Kind"
          className={inputClass}
        >
          <option value="">all kinds</option>
          <option value="click">clicks</option>
          <option value="key">keys</option>
          <option value="change">picker changes</option>
          <option value="input">typing</option>
        </select>
        <input
          type="number"
          min={0}
          value={filters.minMs}
          onChange={setFilter('minMs')}
          placeholder="Min ms"
          className={`w-28 ${inputClass}`}
        />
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
            {snapshot.matched} of {snapshot.total} interactions
          </span>
        )}
      </div>
      {snapshot === 'error' ? (
        <EmptyState title="Timings unavailable">Could not load interaction timings.</EmptyState>
      ) : snapshot === null ? (
        <p className="text-sm text-fg-faint">loading interaction timings...</p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {(
              [
                ['Paint p50', fmtMs(snapshot.p50PaintMs), paintTone(snapshot.p50PaintMs)],
                ['Paint p95', fmtMs(snapshot.p95PaintMs), paintTone(snapshot.p95PaintMs)],
                ['Settled p50', fmtMs(snapshot.p50Ms), settledTone(snapshot.p50Ms)],
                ['Settled p95', fmtMs(snapshot.p95Ms), settledTone(snapshot.p95Ms)],
              ] as const
            ).map(([label, value, tone]) => (
              <Stat key={label} label={label} value={value} tone={tone} />
            ))}
            <Stat
              label={`Interactions held, ${Math.round(snapshot.retentionMs / 86_400_000)}d`}
              value={String(snapshot.total)}
            />
          </div>
          {snapshot.matched === 0 ? (
            <div className="mt-6">
              {snapshot.total === 0 ? (
                <EmptyState title="No interactions yet">
                  Interactions upload a few seconds after you click or type in the dashboard.
                </EmptyState>
              ) : (
                <EmptyState title="No matching interactions">
                  None of the {snapshot.total} held interactions match the filters.
                </EmptyState>
              )}
            </div>
          ) : (
            <>
              {snapshot.analysed < snapshot.matched && (
                <p className="mt-4 text-sm text-fg-muted">
                  Tables cover the newest {snapshot.analysed} of {snapshot.matched} matching
                  interactions.
                </p>
              )}
              <DataTable
                title="By action"
                rows={snapshot.actions}
                columns={actionColumns}
                rowKey={(a) => JSON.stringify([a.kind, a.action, a.context, a.route])}
              />
              <SampleTable
                title="Slowest interactions"
                samples={snapshot.slowest}
                onSelect={setSelected}
              />
              <SampleTable
                title="Most recent interactions"
                samples={snapshot.recent}
                onSelect={setSelected}
              />
            </>
          )}
        </>
      )}
      {selected !== null && (
        <InteractionDetailDialog sample={selected} onClose={() => setSelected(null)} />
      )}
    </>
  )
}
