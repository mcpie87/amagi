import type { NodeFleetEntry } from '@amagi/core/node-operator-api'
import { Link } from '@tanstack/react-router'
import { Download, Plus, RotateCcw } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { apiBase } from '../api.ts'
import { Checkbox } from '../components/ui/checkbox.tsx'
import { Icon, useCopy } from '../ui.tsx'
import { type NodeFleet, saveNodePermissions } from './node-fleet.tsx'
import {
  buildBootstrapScript,
  buildNodeYaml,
  clearSavedNodeSetup,
  defaultControllerOrigin,
  defaultNodeSetupConfig,
  groupBySorted,
  loadSavedNodeSetup,
  type NodeSetupConfig,
  saveNodeSetup,
  shellDirExpr,
  validateNodeSetup,
} from './worker-node-setup.ts'
import { AddProfileDialog, HARNESS_LABELS } from './worker-profile-form.tsx'

export function downloadYamlFile(nodeId: string, yaml: string): void {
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

function CopyableCode({
  label,
  content,
  extraAction,
}: {
  label: string
  content: string
  extraAction?: { label: string; onClick: () => void }
}) {
  const [copied, copy] = useCopy(content)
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

export function SetupTab({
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
      await saveNodePermissions(node.id, repos, workers)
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
              {(
                [
                  ['Slots', 'slots', 1, 128, 1],
                  ['CPU per slot (cores)', 'cpu', 0.5, 1024, 0.5],
                  ['Memory per slot (MiB)', 'memoryMiB', 256, 1048576, 256],
                ] as const
              ).map(([label, field, min, max, step]) => (
                <label key={field} className="wn-field">
                  <span className="wn-field-label">{label}</span>
                  <input
                    type="number"
                    min={min}
                    max={max}
                    step={step}
                    className="wn-input font-mono"
                    value={config[field]}
                    onChange={(event) => updateNum(field, event.target.value)}
                  />
                </label>
              ))}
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
              {groupBySorted(fleet.workers, (worker) => worker.kind).map(([kind, groupWorkers]) => (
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
              {(
                [
                  ['script', 'One-shot script'],
                  ['yaml', 'YAML & command'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={mode === id}
                  onClick={() => setMode(id)}
                >
                  {label}
                </button>
              ))}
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
