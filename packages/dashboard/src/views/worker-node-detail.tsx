import { fmtBytes, fmtDuration } from '@amagi/core/format'
import type { NodeFleetEntry } from '@amagi/core/node-operator-api'
import { Link } from '@tanstack/react-router'
import { Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { Icon, Time, useCopy } from '../ui.tsx'
import type { NodeFleet } from './node-fleet.tsx'
import { SetupTab } from './worker-node-setup-tab.tsx'

const fmtCores = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format
export type DetailTab = 'overview' | 'setup'

export function isOnlineStatus(status: NodeFleetEntry['status']): boolean {
  return status !== 'Offline' && status !== 'Revoked'
}

const STATUS_TONES: Record<NodeFleetEntry['status'], string> = {
  Ready: 'ready',
  Busy: 'busy',
  Draining: 'draining',
  'Sign-in required': 'login',
  'Not ready': 'error',
  Revoked: 'error',
  Offline: 'offline',
}

export function statusTone(status: NodeFleetEntry['status']): string {
  return STATUS_TONES[status]
}
function TokenRow({ token }: { token: string }) {
  const [revealed, setRevealed] = useState(false)
  const [copied, copy] = useCopy(token)
  return (
    <div className="wn-code">
      <div className="wn-code-bar">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="shrink-0 font-mono text-fg-dim">Node token</span>
          <span className="truncate font-mono text-fg">
            {revealed ? token : '••••••••••••••••••••••••'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            className="wn-btn h-7 px-2.5 text-xs"
            onClick={() => setRevealed((prev) => !prev)}
          >
            {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            {revealed ? 'Hide' : 'Show'}
          </button>
          <button type="button" className="wn-btn h-7 px-2.5 text-xs" onClick={copy}>
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
    </div>
  )
}

function MetricItem({
  label,
  used,
  capacity,
  format,
  unit,
  available,
  stale,
}: {
  label: string
  used?: number | undefined
  capacity?: number | undefined
  format: (n: number) => string
  unit?: string
  available?: number | undefined
  stale: boolean
}) {
  const pct =
    used !== undefined && capacity !== undefined && capacity > 0
      ? Math.min(100, Math.round((used / capacity) * 100))
      : null
  const fillColor = stale
    ? 'bg-fg-dim'
    : pct !== null && pct >= 90
      ? 'bg-red-ink'
      : pct !== null && pct >= 75
        ? 'bg-amber-ink'
        : 'bg-accent'
  return (
    <div>
      <div className="wn-metric-head">
        <dt>{label}</dt>
        {pct !== null && <span className="font-mono text-fg-dim">{pct}%</span>}
      </div>
      <dd>
        <div className="wn-metric-val">
          {capacity === undefined
            ? 'Unavailable'
            : `${used === undefined ? 'Sampling...' : format(used)} / ${format(capacity)}${unit ?? ''}`}
        </div>
        {used !== undefined && capacity !== undefined && capacity > 0 && (
          <div
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={capacity}
            aria-valuenow={Math.min(used, capacity)}
            className="wn-bar-track"
          >
            <div className={`wn-bar-fill ${fillColor}`} style={{ width: `${pct ?? 0}%` }} />
          </div>
        )}
        {available !== undefined && (
          <p className="mt-1.5 text-xs text-fg-dim">{format(available)} free</p>
        )}
      </dd>
    </div>
  )
}

export function OverviewTab({ node, fleet }: { node: NodeFleetEntry; fleet: NodeFleet }) {
  const { health, status } = node
  const stale = status === 'Offline' || status === 'Revoked'
  const online = isOnlineStatus(status)
  const advertisedById = new Map(node.workers.map((worker) => [worker.id, worker]))
  const allWorkerIds = [...new Set([...node.allowedWorkers, ...node.workers.map((w) => w.id)])]

  return (
    <div className="flex flex-col gap-6">
      <section className="wn-section">
        <div className="flex items-center justify-between gap-2">
          <h3 className="wn-section-label">Active tasks</h3>
          <span className="text-xs text-fg-dim tabular-nums">
            {node.assignments.length} / {node.slots} slots in use
          </span>
        </div>
        {node.assignments.length === 0 ? (
          <div className="wn-list px-4 py-3 text-sm text-fg-muted">
            Idle. {node.slots} {node.slots === 1 ? 'slot' : 'slots'} available.
          </div>
        ) : (
          <div className="wn-list">
            {node.assignments.map((assignment) => (
              <div
                key={`${assignment.repo}:${assignment.taskId}:${assignment.attempt}`}
                className="wn-item-row"
              >
                <div className="min-w-0 flex-1">
                  <Link
                    to="/tasks/$id"
                    params={{ id: assignment.taskId }}
                    search={{ repo: assignment.repo }}
                    className="inline-flex items-center gap-1.5 font-medium text-fg-strong hover:text-accent hover:underline"
                  >
                    <span className="truncate">
                      {assignment.repo} / {assignment.taskId}
                    </span>
                    <Icon name="external" size={12} />
                  </Link>
                  <p className="mt-0.5 text-xs text-fg-dim">
                    worker <span className="font-mono text-fg-muted">{assignment.workerId}</span> ·
                    seat <span className="font-mono text-fg-muted">{assignment.seat}</span> ·
                    attempt {assignment.attempt}
                  </p>
                  {assignment.state === 'quarantined' && (
                    <p className="mt-1 text-xs text-red-ink">
                      Quarantined: seat stays reserved until cleanup finishes.
                    </p>
                  )}
                </div>
                <span
                  className={`wn-pill ${
                    assignment.state === 'active' ? 'wn-tone-ready' : 'wn-tone-error'
                  }`}
                >
                  {assignment.state}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {health !== null && (
        <section className="wn-section">
          <div className="flex items-center justify-between gap-2">
            <h3 className="wn-section-label">Resources</h3>
            <span className="text-xs text-fg-dim">
              {stale ? 'Last sampled ' : 'Sampled '}
              <Time ts={health.reportedAt} />
            </span>
          </div>
          <dl className="wn-metrics-strip">
            <MetricItem
              label="CPU"
              used={health.cpu?.usedCores}
              capacity={health.cpu?.cores}
              format={fmtCores}
              unit={health.cpu?.cores === 1 ? ' core' : ' cores'}
              stale={stale}
            />
            <MetricItem
              label="Memory"
              used={health.memory?.usedBytes}
              capacity={health.memory?.totalBytes}
              format={fmtBytes}
              stale={stale}
            />
            <MetricItem
              label="Disk"
              used={health.storage?.usedBytes}
              capacity={health.storage?.totalBytes}
              available={health.storage?.availableBytes}
              format={fmtBytes}
              stale={stale}
            />
            {health.cgroupCpu !== undefined && (
              <MetricItem
                label="Cgroup CPU"
                used={health.cgroupCpu.usedCores}
                capacity={health.cgroupCpu.cores}
                format={fmtCores}
                unit={health.cgroupCpu.cores === 1 ? ' core' : ' cores'}
                stale={stale}
              />
            )}
            {health.cgroupMemory !== undefined && (
              <MetricItem
                label="Cgroup memory"
                used={health.cgroupMemory.usedBytes}
                capacity={health.cgroupMemory.totalBytes}
                format={fmtBytes}
                stale={stale}
              />
            )}
          </dl>
        </section>
      )}

      <section className="wn-section">
        <h3 className="wn-section-label">Workers</h3>
        {allWorkerIds.length === 0 ? (
          <p className="text-sm text-fg-muted">No workers configured.</p>
        ) : (
          <div className="wn-list">
            {allWorkerIds.map((workerId) => {
              const advertised = advertisedById.get(workerId)
              const allowed = node.allowedWorkers.includes(workerId)
              const info = fleet.workers.find((entry) => entry.id === workerId)
              const dotClass = !online
                ? 'wn-dot-offline'
                : advertised === undefined
                  ? 'wn-dot-busy'
                  : advertised.ready
                    ? 'wn-dot-ready'
                    : 'wn-dot-error'
              const label = !online
                ? 'Offline'
                : advertised === undefined
                  ? 'Not advertised'
                  : !allowed
                    ? 'Not allowed'
                    : advertised.ready
                      ? 'Ready'
                      : 'Not ready'

              return (
                <div key={workerId} className="wn-item-row">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2.5">
                      <span className={`wn-dot ${dotClass}`} />
                      <span className="font-mono font-medium text-fg-strong">{workerId}</span>
                      {(info || advertised?.kind) && (
                        <span className="text-xs text-fg-dim">
                          {info
                            ? info.seat
                              ? `${info.kind} · ${info.seat}`
                              : info.kind
                            : advertised?.kind}
                        </span>
                      )}
                    </div>
                    {advertised && !advertised.ready && advertised.reason && (
                      <p className="mt-1 pl-5 text-xs text-red-ink">{advertised.reason}</p>
                    )}
                    {online && advertised === undefined && (
                      <p className="mt-1 pl-5 text-xs text-amber-ink">
                        Allowed on controller, but missing from this node&apos;s config.
                      </p>
                    )}
                  </div>
                  <span className="text-xs text-fg-muted">{label}</span>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="wn-section">
        <h3 className="wn-section-label">Allowed repositories</h3>
        {node.allowedRepos.length === 0 ? (
          <p className="text-sm text-fg-muted">None</p>
        ) : (
          <div className="wn-tags">
            {node.allowedRepos.map((repoKey) => {
              const repo = fleet.repos.find((entry) => entry.key === repoKey)
              return (
                <span key={repoKey} className="wn-tag">
                  <span className="font-medium text-fg-strong">{repo?.name ?? repoKey}</span>
                  {repo?.name !== undefined && repo.name !== repoKey && (
                    <span className="font-mono text-xs text-fg-dim">{repoKey}</span>
                  )}
                </span>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}

export function NodeInspector({
  node,
  fleet,
  now,
  busy,
  initialTab,
  registeredNotice,
  onDismissNotice,
  onSaved,
  onRevoke,
  onDelete,
}: {
  node: NodeFleetEntry
  fleet: NodeFleet
  now: number
  busy: boolean
  initialTab: DetailTab
  registeredNotice: { id: string; token: string | null } | null
  onDismissNotice: () => void
  onSaved: () => void
  onRevoke: () => void
  onDelete: () => void
}) {
  const [tab, setTab] = useState<DetailTab>(initialTab)
  const { health, status } = node
  const visibleToken =
    status === 'Revoked'
      ? null
      : (node.token ?? (registeredNotice?.id === node.id ? registeredNotice.token : null))
  const tone = statusTone(status)
  const neverConnected = status === 'Offline' && node.lastHeartbeat === null
  const heartbeatAge =
    node.lastHeartbeat === null ? null : fmtDuration(Math.max(0, now - node.lastHeartbeat))
  const notReadyReasons = node.workers.filter((worker) => !worker.ready && worker.reason)

  return (
    <article className="wn-inspector" aria-label={`Node ${node.id}`}>
      <div className="wn-inspector-inner">
        <header className="wn-node-header">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="wn-node-title">{node.id}</h2>
              <span className={`wn-pill wn-tone-${tone}`}>
                <span className="wn-dot" />
                {status}
              </span>
            </div>
            <p className="wn-node-meta">
              {health !== null ? (
                <>
                  <span className="font-mono text-fg">{health.hostname}</span>
                  {health.addresses.length > 0 && ` · ${health.addresses.join(', ')}`}
                  {heartbeatAge !== null && <> · seen {heartbeatAge} ago</>}
                </>
              ) : neverConnected ? (
                'Enrolled, waiting for first connection'
              ) : heartbeatAge !== null ? (
                <>Last seen {heartbeatAge} ago</>
              ) : (
                'No host metadata reported'
              )}
            </p>
          </div>
          {status !== 'Revoked' ? (
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                className="wn-btn wn-btn-danger"
                disabled={busy}
                onClick={onRevoke}
              >
                Revoke node
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="wn-btn wn-btn-danger"
              disabled={busy || node.assignments.length > 0}
              title={
                node.assignments.length > 0
                  ? 'Wait for active or quarantined leases to finish before deleting'
                  : undefined
              }
              onClick={onDelete}
            >
              Delete node
            </button>
          )}
        </header>

        {registeredNotice?.id === node.id && (
          <div role="status" className="wn-banner wn-banner-emerald">
            <div className="min-w-0">
              <p className="font-medium text-fg-strong">Registered {node.id}</p>
              <p className="mt-0.5 text-xs text-fg-muted">
                Copy the token below or run the setup script on your Linux host.
              </p>
            </div>
            <button type="button" className="wn-btn h-7 px-2.5 text-xs" onClick={onDismissNotice}>
              Dismiss
            </button>
          </div>
        )}

        {status !== 'Revoked' && (
          <section className="wn-section" aria-label="Node token">
            {visibleToken !== null ? (
              <TokenRow token={visibleToken} />
            ) : (
              <p className="text-xs text-fg-dim">
                No saved token for this node (registered before tokens were stored in Amagi).
              </p>
            )}
          </section>
        )}

        {(status === 'Sign-in required' || status === 'Not ready') && (
          <div
            className={`wn-banner ${status === 'Sign-in required' ? 'wn-banner-orange' : 'wn-banner-red'}`}
          >
            <div className="min-w-0">
              <p className="font-medium text-fg-strong">
                {status === 'Sign-in required'
                  ? 'Provider sign-in required on this host'
                  : 'Node online, but no workers are ready'}
              </p>
              {notReadyReasons.length > 0 ? (
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-fg">
                  {notReadyReasons.map((worker) => (
                    <li key={worker.id}>
                      <span className="font-mono font-medium">{worker.id}</span>: {worker.reason}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-0.5 text-xs text-fg-muted">
                  Verify that the node config matches the allowed profiles on this controller.
                </p>
              )}
            </div>
          </div>
        )}

        {status === 'Draining' && (
          <div className="wn-banner wn-banner-amber">
            <p className="text-fg">
              <span className="font-medium text-fg-strong">Node is draining.</span> Active runs will
              finish and no new tasks will be assigned.
            </p>
          </div>
        )}

        {status === 'Offline' && tab !== 'setup' && (
          <div className="wn-banner wn-banner-amber">
            <p className="text-fg">
              {neverConnected
                ? 'This node has not connected yet.'
                : `No heartbeat for ${heartbeatAge}. Check that amagi node start is running${health ? ` on ${health.hostname}` : ''}.`}
            </p>
            <button
              type="button"
              className="wn-btn h-7 shrink-0 px-2.5 text-xs"
              onClick={() => setTab('setup')}
            >
              View setup
            </button>
          </div>
        )}

        {status !== 'Revoked' && (
          <div role="tablist" aria-label="Node sections" className="wn-tabs">
            {(
              [
                ['overview', 'Overview'],
                ['setup', 'Setup'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className="wn-tab"
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <div hidden={tab !== 'setup' || status === 'Revoked'}>
          {status !== 'Revoked' && (
            <SetupTab node={node} fleet={fleet} token={visibleToken} onSaved={onSaved} />
          )}
        </div>
        <div hidden={tab === 'setup' && status !== 'Revoked'}>
          <OverviewTab node={node} fleet={fleet} />
        </div>
      </div>
    </article>
  )
}
