import { errMsg } from '@amagi/core/errors'
import { fmtBytes, fmtDuration } from '@amagi/core/format'
import { type NodeFleetEntry, nodeWorkerChoices } from '@amagi/core/node-operator-api'
import { Link, useNavigate } from '@tanstack/react-router'
import { Download, Eye, EyeOff, Play, Plus, RefreshCw, RotateCcw } from 'lucide-react'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { Checkbox } from '../components/ui/checkbox.tsx'
import { pollOk, usePoll } from '../hub-client.ts'
import { EmptyState, Icon, Time } from '../ui.tsx'
import { getWorkflows, type SavedWorkflow, startWorkflowTask } from '../workflows-api.ts'
import {
  createExecutionNode,
  deleteExecutionNode,
  type NodeFleet,
  revokeExecutionNode,
  saveNodeEditor,
  useNodeFleet,
} from './node-fleet.tsx'
import {
  buildBootstrapScript,
  buildNodeYaml,
  clearSavedNodeSetup,
  defaultControllerOrigin,
  defaultNodeSetupConfig,
  loadSavedNodeSetup,
  type NodeSetupConfig,
  saveNodeSetup,
  shellDirExpr,
  validateNodeSetup,
} from './worker-node-setup.ts'
import { AddProfileDialog, HARNESS_LABELS } from './worker-profiles.tsx'
import './worker-nodes.css'

const fmtCores = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format

function groupWorkersByHarness(workers: NodeFleet['workers']) {
  const groups = new Map<string, NodeFleet['workers']>()
  for (const worker of workers) {
    const list = groups.get(worker.kind)
    if (list !== undefined) list.push(worker)
    else groups.set(worker.kind, [worker])
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
}

type NodeFilter = 'all' | 'online' | 'offline' | 'revoked'
type DetailTab = 'overview' | 'setup'

function isOnlineStatus(status: NodeFleetEntry['status']): boolean {
  return status !== 'Offline' && status !== 'Revoked'
}

function statusTone(status: NodeFleetEntry['status']): string {
  switch (status) {
    case 'Ready':
      return 'ready'
    case 'Busy':
      return 'busy'
    case 'Draining':
      return 'draining'
    case 'Sign-in required':
      return 'login'
    case 'Not ready':
    case 'Revoked':
      return 'error'
    case 'Offline':
      return 'offline'
  }
}

function downloadYamlFile(nodeId: string, yaml: string): void {
  const blob = new Blob([`${yaml}\n`], { type: 'application/yaml' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${nodeId}.yaml`
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const toggleValue = (values: string[], value: string) =>
  values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value]

function TokenRow({ token }: { token: string }) {
  const [revealed, setRevealed] = useState(false)
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void navigator.clipboard?.writeText(token).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }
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

function CopyableCode({
  label,
  content,
  extraAction,
}: {
  label: string
  content: string
  extraAction?: { label: string; onClick: () => void }
}) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void navigator.clipboard?.writeText(content).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }
  return (
    <div className="wn-code">
      <div className="wn-code-bar">
        <span className="truncate font-mono">{label}</span>
        <div className="flex items-center gap-1.5">
          {extraAction !== undefined && (
            <button
              type="button"
              className="wn-btn h-7 px-2.5 text-xs"
              onClick={extraAction.onClick}
            >
              <Download className="size-3.5" />
              {extraAction.label}
            </button>
          )}
          <button type="button" className="wn-btn h-7 px-2.5 text-xs" onClick={copy}>
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      <pre>{content}</pre>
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

function SetupTab({
  node,
  fleet,
  token,
  onSaved,
}: {
  node: NodeFleetEntry
  fleet: NodeFleet
  token: string | null
  onSaved: () => void
}) {
  const fallbackOrigin = defaultControllerOrigin(apiBase)
  const idPrefix = useId()
  const [config, setConfig] = useState<NodeSetupConfig>(() =>
    loadSavedNodeSetup(node, fleet, fallbackOrigin),
  )
  const [mode, setMode] = useState<'script' | 'yaml'>('script')
  const [repos, setRepos] = useState<string[]>(() => [...node.allowedRepos])
  const [workers, setWorkers] = useState<string[]>(() => [...node.allowedWorkers])
  const [addingProfile, setAddingProfile] = useState(false)
  const [savingPermissions, setSavingPermissions] = useState(false)
  const [permissionsError, setPermissionsError] = useState<string | null>(null)
  const permissionsDirty =
    JSON.stringify([repos, workers]) !== JSON.stringify([node.allowedRepos, node.allowedWorkers])

  const serverPermissions = JSON.stringify([node.allowedRepos, node.allowedWorkers])
  useEffect(() => {
    if (permissionsDirty) return
    const [nextRepos, nextWorkers] = JSON.parse(serverPermissions) as [string[], string[]]
    setRepos(nextRepos)
    setWorkers(nextWorkers)
  }, [permissionsDirty, serverPermissions])

  const commitPermissions = async () => {
    setPermissionsError(null)
    setSavingPermissions(true)
    try {
      await saveNodeEditor({ id: node.id, repos, workers, isNew: false })
      onSaved()
    } catch (err) {
      setPermissionsError(err instanceof Error ? err.message : 'could not reach the amagi server')
    } finally {
      setSavingPermissions(false)
    }
  }

  const updateConfig = (updater: (prev: NodeSetupConfig) => NodeSetupConfig) => {
    setConfig((prev) => {
      const next = updater(prev)
      saveNodeSetup(node.id, next)
      return next
    })
  }

  const updateNum = (field: 'slots' | 'cpu' | 'memoryMiB', raw: string) => {
    const parsed = Number(raw)
    if (!Number.isNaN(parsed)) updateConfig((prev) => ({ ...prev, [field]: parsed }))
  }

  const resetDefaults = () => {
    clearSavedNodeSetup(node.id)
    setConfig(defaultNodeSetupConfig(node, fleet, fallbackOrigin))
  }

  const effectiveNode = { ...node, allowedRepos: repos, allowedWorkers: workers }
  // The controller filters a node's hello by its saved permissions, so a script built from
  // unsaved or empty selections starts a node that stays online but never ready.
  const scriptBlocked = permissionsDirty
    ? 'Save permissions to generate the setup for this node.'
    : repos.length === 0 || workers.length === 0
      ? 'Allow at least one repository and one profile, then save permissions.'
      : null
  const nodeId = node.id.trim() || 'linux-1'
  const issues = validateNodeSetup(effectiveNode, fleet, config)
  const yaml = buildNodeYaml(effectiveNode, fleet, config, fallbackOrigin)
  const development = import.meta.env.DEV
  const script = buildBootstrapScript(effectiveNode, fleet, yaml, config, token, development)
  const startCmd = development
    ? `just node-start "${shellDirExpr(config.configDir)}/${nodeId}.yaml"`
    : `amagi node start --config "${shellDirExpr(config.configDir)}/${nodeId}.yaml"`
  const configPath = `${config.configDir.trim() || '~/.config/amagi-node'}/${nodeId}.yaml`

  return (
    <div className="wn-setup-layout">
      <div className="wn-setup-controls">
        <section className="wn-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="wn-section-label">Slots &amp; per-slot limits</h3>
            <button type="button" className="wn-btn h-7 px-2.5 text-xs" onClick={resetDefaults}>
              <RotateCcw className="size-3.5" />
              Reset defaults
            </button>
          </div>
          <div className="wn-setup-card">
            <div className="wn-form-grid-3">
              <label className="wn-field">
                <span className="wn-field-label">Slots</span>
                <input
                  type="number"
                  min={1}
                  max={128}
                  step={1}
                  className="wn-input font-mono"
                  value={config.slots}
                  onChange={(event) => updateNum('slots', event.target.value)}
                />
              </label>
              <label className="wn-field">
                <span className="wn-field-label">CPU per slot (cores)</span>
                <input
                  type="number"
                  min={0.5}
                  max={1024}
                  step={0.5}
                  className="wn-input font-mono"
                  value={config.cpu}
                  onChange={(event) => updateNum('cpu', event.target.value)}
                />
              </label>
              <label className="wn-field">
                <span className="wn-field-label">Memory per slot (MiB)</span>
                <input
                  type="number"
                  min={256}
                  max={1048576}
                  step={256}
                  className="wn-input font-mono"
                  value={config.memoryMiB}
                  onChange={(event) => updateNum('memoryMiB', event.target.value)}
                />
              </label>
            </div>
          </div>
        </section>

        <fieldset className="wn-section">
          <div className="flex items-center justify-between gap-2">
            <legend className="wn-section-label">Allowed repositories</legend>
            <button
              type="button"
              className="wn-btn h-7 px-2.5 text-xs"
              disabled={!permissionsDirty || savingPermissions}
              onClick={() => void commitPermissions()}
            >
              {savingPermissions ? 'Saving...' : 'Save permissions'}
            </button>
          </div>
          {fleet.repos.length === 0 ? (
            <p className="text-sm text-fg-muted">No repositories configured yet.</p>
          ) : (
            <div className="wn-list">
              {fleet.repos.map((repo) => {
                const checkboxId = `${idPrefix}-repo-${repo.key}`
                return (
                  <label className="wn-check-row" htmlFor={checkboxId} key={repo.key}>
                    <Checkbox
                      id={checkboxId}
                      checked={repos.includes(repo.key)}
                      onCheckedChange={() => {
                        setRepos(toggleValue(repos, repo.key))
                        setPermissionsError(null)
                      }}
                    />
                    <span className="font-medium text-fg-strong">{repo.name}</span>
                    <span className="font-mono text-xs text-fg-dim">{repo.key}</span>
                  </label>
                )
              })}
            </div>
          )}
        </fieldset>

        <fieldset className="wn-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <legend className="wn-section-label">Allowed profiles</legend>
            <button
              type="button"
              className="wn-btn h-7 px-2.5 text-xs"
              onClick={() => setAddingProfile(true)}
            >
              <Plus className="size-3.5" />
              Add profile
            </button>
          </div>
          {fleet.workers.length === 0 ? (
            <p className="text-sm text-fg-muted">
              No profiles configured yet. Add one here or in{' '}
              <Link to="/worker-profiles" className="underline">
                Worker profiles
              </Link>
              .
            </p>
          ) : (
            <div className="wn-list">
              {groupWorkersByHarness(fleet.workers).map(([kind, groupWorkers]) => (
                <div className="wn-check-group" key={kind}>
                  <div className="wn-check-group-head">{HARNESS_LABELS[kind] ?? kind}</div>
                  {groupWorkers.map((worker) => {
                    const checkboxId = `${idPrefix}-worker-${worker.id}`
                    const meta = [worker.model, worker.effort, worker.seat]
                      .filter((part): part is string => Boolean(part))
                      .join(' · ')
                    return (
                      <label className="wn-check-row" htmlFor={checkboxId} key={worker.id}>
                        <Checkbox
                          id={checkboxId}
                          checked={workers.includes(worker.id)}
                          onCheckedChange={() => {
                            setWorkers(toggleValue(workers, worker.id))
                            setPermissionsError(null)
                          }}
                        />
                        <span className="font-mono font-medium text-fg-strong">{worker.name}</span>
                        {meta !== '' && <span className="text-xs text-fg-dim">{meta}</span>}
                      </label>
                    )
                  })}
                </div>
              ))}
            </div>
          )}
        </fieldset>

        {addingProfile && (
          <AddProfileDialog onCreated={() => onSaved()} onClose={() => setAddingProfile(false)} />
        )}

        {permissionsError !== null && (
          <p role="alert" className="text-sm text-red-ink">
            {permissionsError}
          </p>
        )}

        {issues.length > 0 && (
          <div role="alert" className="wn-banner wn-banner-amber">
            <div className="min-w-0">
              <p className="font-medium text-fg-strong">Check configuration before starting</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-fg">
                {issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>

      <section className="wn-section wn-setup-output">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="wn-section-label">Write config and start the node</h3>
          <div className="flex items-center gap-2">
            <fieldset className="wn-segmented" aria-label="Bootstrap output format">
              <button
                type="button"
                aria-pressed={mode === 'script'}
                onClick={() => setMode('script')}
              >
                One-shot script
              </button>
              <button type="button" aria-pressed={mode === 'yaml'} onClick={() => setMode('yaml')}>
                YAML &amp; command
              </button>
            </fieldset>
            <button
              type="button"
              className="wn-btn h-7 px-2.5 text-xs"
              disabled={scriptBlocked !== null}
              onClick={() => downloadYamlFile(nodeId, yaml)}
            >
              <Download className="size-3.5" />
              {nodeId}.yaml
            </button>
          </div>
        </div>

        {scriptBlocked !== null ? (
          <p role="status" className="text-sm text-fg-muted">
            {scriptBlocked}
          </p>
        ) : mode === 'script' ? (
          <CopyableCode label="Run on node host" content={script} />
        ) : (
          <div className="flex flex-col gap-3">
            <CopyableCode label="Start command" content={startCmd} />
            <CopyableCode
              label={configPath}
              content={yaml}
              extraAction={{
                label: 'Download',
                onClick: () => downloadYamlFile(nodeId, yaml),
              }}
            />
          </div>
        )}

        <p className="text-xs text-fg-dim">
          Ensure bare Git mirrors (<code className="font-mono">git clone --mirror</code>) and the
          configured harness CLIs are on <code className="font-mono">PATH</code> on the host before
          starting.
        </p>
      </section>
    </div>
  )
}

function OverviewTab({ node, fleet }: { node: NodeFleetEntry; fleet: NodeFleet }) {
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
                    assignment.state === 'active'
                      ? 'wn-tone-ready'
                      : assignment.state === 'offered'
                        ? 'wn-tone-busy'
                        : 'wn-tone-error'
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

function StartWorkflowDialog({
  node,
  fleet,
  onClose,
  onStarted,
}: {
  node: NodeFleetEntry
  fleet: NodeFleet
  onClose: () => void
  onStarted: (repo: string, id: string) => void
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const allowedRepos = node.allowedRepos.map((key) => ({
    key,
    name: fleet.repos.find((entry) => entry.key === key)?.name ?? key,
  }))
  const [repo, setRepo] = useState(allowedRepos[0]?.key ?? '')
  const [workflows, setWorkflows] = useState<SavedWorkflow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [workflowId, setWorkflowId] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void getWorkflows(controller.signal).then(
      (entries) => {
        if (controller.signal.aborted) return
        const standalone = entries
          .filter(({ category, workflow }) => category === 'task' && workflow.graph.customOnly)
          .sort((a, b) => a.name.localeCompare(b.name))
        setWorkflows(standalone)
        setWorkflowId((current) =>
          current !== '' && standalone.some((entry) => entry.id === current)
            ? current
            : (standalone[0]?.id ?? ''),
        )
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setLoadError(errMsg(cause))
      },
    )
    return () => controller.abort()
  }, [])

  const selectedWorkflow = workflows?.find((entry) => entry.id === workflowId)
  const nodePoll = usePoll(
    repo !== '' && selectedWorkflow !== undefined
      ? `${apiBase}/api/repos/${encodeURIComponent(repo)}/node-workers?workflowId=${encodeURIComponent(selectedWorkflow.id)}&standalone=1`
      : null,
    4000,
  )
  const choices = pollOk(nodePoll)
    ? (nodeWorkerChoices.safeParse(nodePoll.body).data?.choices ?? []).filter(
        (choice) => choice.nodeId === node.id,
      )
    : []
  const readyChoice = choices.find((choice) => choice.reason === null)
  const unavailableReason =
    nodePoll !== undefined && readyChoice === undefined
      ? (choices.find((choice) => choice.reason !== null)?.reason ??
        'No ready worker profile on this node.')
      : null
  const canStart =
    !starting && repo !== '' && selectedWorkflow !== undefined && readyChoice !== undefined

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canStart) return
    setError(null)
    setStarting(true)
    const inputs = Object.fromEntries(
      (selectedWorkflow.workflow.inputs ?? []).map((name) => [name, '']),
    )
    try {
      const { id: taskId } = await startWorkflowTask(repo, selectedWorkflow.id, inputs, {
        assignment: { nodeId: node.id, workerId: readyChoice.workerId },
      })
      onStarted(repo, taskId)
    } catch (cause) {
      setError(errMsg(cause))
      setStarting(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault()
        if (!starting) onClose()
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-line-strong bg-surface p-0 text-fg shadow-xl backdrop:bg-black/60"
    >
      <form onSubmit={(event) => void submit(event)}>
        <div className="border-b border-line px-5 py-4">
          <h2 id={`${id}-title`} className="text-base font-semibold text-fg-strong">
            Start workflow on {node.id}
          </h2>
        </div>
        <fieldset disabled={starting} className="min-w-0 space-y-4 p-5">
          <label className="block text-sm text-fg-muted">
            Repository
            <select
              className="mt-1 w-full rounded border border-line-strong bg-sunken px-3 py-2 text-sm text-fg-strong"
              value={repo}
              onChange={(event) => {
                setRepo(event.target.value)
                setError(null)
              }}
              required
            >
              {allowedRepos.length === 0 ? (
                <option value="">No repositories allowed on this node</option>
              ) : (
                allowedRepos.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.name}
                  </option>
                ))
              )}
            </select>
          </label>

          <label className="block text-sm text-fg-muted">
            Workflow
            <select
              className="mt-1 w-full rounded border border-line-strong bg-sunken px-3 py-2 text-sm text-fg-strong"
              value={workflowId}
              onChange={(event) => {
                setWorkflowId(event.target.value)
                setError(null)
              }}
              required
            >
              {workflows === null ? (
                <option value="">Loading workflows...</option>
              ) : workflows.length === 0 ? (
                <option value="">No standalone Task workflows</option>
              ) : (
                workflows.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))
              )}
            </select>
          </label>

          {loadError !== null && (
            <p role="alert" className="text-sm text-red-ink">
              Could not load workflows: {loadError}
            </p>
          )}

          {workflows !== null && workflows.length === 0 && (
            <p className="text-sm text-fg-muted">
              Create a standalone Task workflow in{' '}
              <Link to="/workflows" className="text-sky-ink underline" onClick={onClose}>
                Workflows
              </Link>
              .
            </p>
          )}

          {unavailableReason !== null && (
            <p role="status" className="text-sm text-red-ink">
              {unavailableReason}
            </p>
          )}

          {error !== null && (
            <p role="alert" className="text-sm text-red-ink">
              {error}
            </p>
          )}
        </fieldset>
        <div className="flex justify-end gap-2 border-t border-line bg-sunken/40 px-5 py-3">
          <button type="button" className="wn-btn" disabled={starting} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="wn-btn wn-btn-primary" disabled={!canStart}>
            <Play className="size-3.5" />
            {starting ? 'Starting...' : 'Start workflow'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

function NodeInspector({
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
  onStartWorkflow,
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
  onStartWorkflow: () => void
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
                className="wn-btn wn-btn-primary"
                disabled={
                  busy ||
                  !isOnlineStatus(status) ||
                  status === 'Draining' ||
                  node.allowedRepos.length === 0
                }
                title={
                  !isOnlineStatus(status)
                    ? 'Node is offline'
                    : status === 'Draining'
                      ? 'Node is draining'
                      : node.allowedRepos.length === 0
                        ? 'Allow a repository in Setup before starting a workflow'
                        : undefined
                }
                onClick={onStartWorkflow}
              >
                <Play className="size-3.5" />
                Start workflow
              </button>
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
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'overview'}
              className="wn-tab"
              onClick={() => setTab('overview')}
            >
              Overview
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'setup'}
              className="wn-tab"
              onClick={() => setTab('setup')}
            >
              Setup
            </button>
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

export function WorkerNodesView() {
  const navigate = useNavigate()
  const { confirm } = useAlertDialog()
  const { fleet, loadError, refresh } = useNodeFleet()
  const [filter, setFilter] = useState<NodeFilter>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [initialDetailTab, setInitialDetailTab] = useState<DetailTab>('overview')
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [startingWorkflowOn, setStartingWorkflowOn] = useState<string | null>(null)
  const [registeredNotice, setRegisteredNotice] = useState<{
    id: string
    token: string | null
  } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const nodes = fleet?.nodes ?? []
  const onlineCount = nodes.filter((node) => isOnlineStatus(node.status)).length
  const offlineCount = nodes.filter((node) => node.status === 'Offline').length
  const revokedCount = nodes.filter((node) => node.status === 'Revoked').length
  const totalSlots = nodes.reduce(
    (sum, node) => sum + (isOnlineStatus(node.status) ? node.slots : 0),
    0,
  )
  const reservedSlots = nodes.reduce(
    (sum, node) => sum + (isOnlineStatus(node.status) ? node.assignments.length : 0),
    0,
  )

  const filteredNodes = nodes.filter((node) => {
    if (filter === 'online') return isOnlineStatus(node.status)
    if (filter === 'offline') return node.status === 'Offline'
    if (filter === 'revoked') return node.status === 'Revoked'
    return true
  })

  const selectedNode =
    filteredNodes.find((node) => node.id === selectedId) ?? filteredNodes[0] ?? null

  const handleAddNode = async () => {
    setBusy(true)
    setActionError(null)
    try {
      const { id, token } = await createExecutionNode()
      setRegisteredNotice({ id, token })
      setFilter('all')
      setInitialDetailTab('setup')
      setSelectedId(id)
      refresh()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  const handleRevoke = async (node: NodeFleetEntry) => {
    if (
      !(await confirm({
        title: `Revoke node ${node.id}?`,
        description:
          'This revokes the node and its bearer token permanently. You can delete the node once its active leases stop.',
        action: 'Revoke node',
        destructive: true,
      }))
    )
      return
    setBusy(true)
    setActionError(null)
    const result = await revokeExecutionNode(node.id)
    setBusy(false)
    if (result !== null) setActionError(result)
    else refresh()
  }

  const handleDelete = async (node: NodeFleetEntry) => {
    if (
      !(await confirm({
        title: `Delete node ${node.id}?`,
        description:
          'This permanently removes the revoked node and its finished lease history from the controller.',
        action: 'Delete node',
        destructive: true,
      }))
    )
      return
    setBusy(true)
    setActionError(null)
    const result = await deleteExecutionNode(node.id)
    setBusy(false)
    if (result !== null) setActionError(result)
    else {
      if (selectedId === node.id) setSelectedId(null)
      refresh()
    }
  }

  const summaryParts: string[] = []
  if (onlineCount > 0) summaryParts.push(`${onlineCount} online`)
  if (offlineCount > 0) summaryParts.push(`${offlineCount} offline`)
  if (revokedCount > 0) summaryParts.push(`${revokedCount} revoked`)
  if (totalSlots > 0) summaryParts.push(`${reservedSlots}/${totalSlots} slots active`)

  return (
    <div className="wn-shell">
      <header className="wn-topbar">
        <div className="wn-topbar-left">
          <h1 className="wn-topbar-title">Worker nodes</h1>
          {fleet !== null && summaryParts.length > 0 && (
            <span className="wn-topbar-summary">{summaryParts.join(' · ')}</span>
          )}
        </div>
        <div className="wn-actions">
          <button
            type="button"
            className="wn-btn wn-btn-icon"
            onClick={refresh}
            title="Refresh"
            aria-label="Refresh worker nodes"
          >
            <RefreshCw className="size-3.5" />
          </button>
          <button
            type="button"
            className="wn-btn wn-btn-primary"
            disabled={fleet === null || busy}
            onClick={() => void handleAddNode()}
          >
            <Plus className="size-4" />
            Add node
          </button>
        </div>
      </header>

      {actionError !== null && (
        <p
          role="alert"
          className="border-b border-red-edge bg-red-soft px-5 py-2.5 text-sm text-red-ink"
        >
          {actionError}
        </p>
      )}

      {loadError !== null ? (
        <p role="alert" className="p-5 text-sm text-red-ink">
          {loadError}
        </p>
      ) : fleet === null ? (
        <p role="status" className="p-5 text-sm text-fg-muted">
          Loading worker nodes...
        </p>
      ) : nodes.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState icon="agent" title="No worker nodes">
            Add a Linux host to run tasks remotely and track its health here.
          </EmptyState>
        </div>
      ) : (
        <div className="wn-split">
          <aside className="wn-roster" aria-label="Worker node list">
            <div className="wn-roster-head">
              <fieldset className="wn-filters" aria-label="Filter nodes by status">
                {(
                  [
                    ['all', 'All', nodes.length],
                    ['online', 'Online', onlineCount],
                    ['offline', 'Offline', offlineCount],
                    ...(revokedCount > 0 ? ([['revoked', 'Revoked', revokedCount]] as const) : []),
                  ] as const
                ).map(([value, label, count]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={filter === value}
                    onClick={() => setFilter(value)}
                  >
                    <span>{label}</span>
                    <span className="wn-filter-count">{count}</span>
                  </button>
                ))}
              </fieldset>
            </div>
            <div className="wn-roster-list">
              {filteredNodes.length === 0 ? (
                <p className="p-3 text-xs text-fg-muted">No nodes match this filter.</p>
              ) : (
                filteredNodes.map((node) => {
                  const tone = statusTone(node.status)
                  const online = isOnlineStatus(node.status)
                  const isActive = selectedNode?.id === node.id
                  return (
                    <button
                      key={node.id}
                      type="button"
                      aria-pressed={isActive}
                      className="wn-roster-item"
                      onClick={() => {
                        setActionError(null)
                        setInitialDetailTab(
                          node.status === 'Offline' && node.lastHeartbeat === null
                            ? 'setup'
                            : 'overview',
                        )
                        setSelectedId(node.id)
                      }}
                    >
                      <div className="wn-roster-top">
                        <span className={`wn-dot wn-dot-${tone}`} />
                        <span className="wn-roster-name">{node.id}</span>
                        <span className={`wn-pill wn-tone-${tone}`}>{node.status}</span>
                      </div>
                      <div className="wn-roster-sub">
                        <span className="truncate font-mono">
                          {node.health?.hostname ??
                            (node.status === 'Revoked'
                              ? 'Revoked'
                              : node.lastHeartbeat === null
                                ? 'Waiting for setup'
                                : 'Offline')}
                        </span>
                        {online && (
                          <span>
                            {node.assignments.length}/{node.slots} slots
                          </span>
                        )}
                      </div>
                    </button>
                  )
                })
              )}
            </div>
          </aside>

          {selectedNode === null ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-fg-muted">
              Select a node to inspect its status.
            </div>
          ) : (
            <NodeInspector
              key={selectedNode.id}
              node={selectedNode}
              fleet={fleet}
              now={now}
              busy={busy}
              initialTab={initialDetailTab}
              registeredNotice={registeredNotice}
              onDismissNotice={() => setRegisteredNotice(null)}
              onSaved={refresh}
              onRevoke={() => void handleRevoke(selectedNode)}
              onDelete={() => void handleDelete(selectedNode)}
              onStartWorkflow={() => setStartingWorkflowOn(selectedNode.id)}
            />
          )}
        </div>
      )}
      {fleet !== null &&
        startingWorkflowOn !== null &&
        (() => {
          const target = nodes.find((entry) => entry.id === startingWorkflowOn)
          if (target === undefined || target.status === 'Revoked') return null
          return (
            <StartWorkflowDialog
              key={target.id}
              node={target}
              fleet={fleet}
              onClose={() => setStartingWorkflowOn(null)}
              onStarted={(repo, id) => {
                setStartingWorkflowOn(null)
                refresh()
                void navigate({ to: '/tasks/$id', params: { id }, search: { repo } })
              }}
            />
          )
        })()}
    </div>
  )
}
