import type { NodeFleetEntry } from '@amagi/core/node-operator-api'
import { Plus, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useAlertDialog } from '../components/ui/alert-dialog.tsx'
import { EmptyState, useNow } from '../ui.tsx'
import {
  createExecutionNode,
  deleteExecutionNode,
  revokeExecutionNode,
  useNodeFleet,
} from './node-fleet.tsx'
import { type DetailTab, isOnlineStatus, NodeInspector, statusTone } from './worker-node-detail.tsx'
import './worker-nodes.css'

type NodeFilter = 'all' | 'online' | 'offline' | 'revoked'

export function WorkerNodesView() {
  const { confirm } = useAlertDialog()
  const { fleet, loadError, refresh } = useNodeFleet()
  const [filter, setFilter] = useState<NodeFilter>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [initialDetailTab, setInitialDetailTab] = useState<DetailTab>('overview')
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [registeredNotice, setRegisteredNotice] = useState<{
    id: string
    token: string | null
  } | null>(null)
  const now = useNow()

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

  const nodeAction = async (
    node: NodeFleetEntry,
    title: string,
    description: string,
    action: string,
    run: (id: string) => Promise<string | null>,
    onSuccess?: () => void,
  ) => {
    if (!(await confirm({ title, description, action, destructive: true }))) return
    setBusy(true)
    setActionError(null)
    const result = await run(node.id)
    setBusy(false)
    if (result !== null) setActionError(result)
    else {
      onSuccess?.()
      refresh()
    }
  }

  const handleRevoke = (node: NodeFleetEntry) =>
    nodeAction(
      node,
      `Revoke node ${node.id}?`,
      'This revokes the node and its bearer token permanently. You can delete the node once its active leases stop.',
      'Revoke node',
      revokeExecutionNode,
    )

  const handleDelete = (node: NodeFleetEntry) =>
    nodeAction(
      node,
      `Delete node ${node.id}?`,
      'This permanently removes the revoked node and its finished lease history from the controller.',
      'Delete node',
      deleteExecutionNode,
      () => {
        if (selectedId === node.id) setSelectedId(null)
      },
    )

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
            />
          )}
        </div>
      )}
    </div>
  )
}
