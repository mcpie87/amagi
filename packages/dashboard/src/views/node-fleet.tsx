import { nodeFleet } from '@amagi/core/node-operator-api'
import { useCallback, useMemo } from 'react'
import { apiBase } from '../api.ts'
import { pollOk, refreshPoll, usePoll } from '../hub-client.ts'
import { fetchJson, send } from './settings-ui.tsx'

export type NodeFleet = NonNullable<ReturnType<typeof nodeFleet.safeParse>['data']>
export const fleetUrl = `${apiBase}/api/fleet/nodes`

export function useNodeFleet() {
  const poll = usePoll(fleetUrl, 5000)
  const loadStatus = poll?.status
  const fleet = useMemo(
    () => (pollOk(poll) ? (nodeFleet.safeParse(poll.body).data ?? null) : null),
    [poll],
  )
  const loadError =
    poll !== undefined && fleet === null
      ? poll === null
        ? 'Could not reach the Amagi server.'
        : pollOk(poll)
          ? 'Invalid execution node inventory.'
          : `Could not load nodes (HTTP ${loadStatus}).`
      : null
  const refresh = useCallback(() => refreshPoll(fleetUrl), [])
  return { fleet, loadError, refresh }
}

export async function createExecutionNode(): Promise<{ id: string; token: string | null }> {
  const body = await fetchJson<{ id?: string; token?: string }>('/api/fleet/nodes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (typeof body?.id !== 'string' || body.id === '') {
    throw new Error('Invalid node creation response')
  }
  return { id: body.id, token: typeof body.token === 'string' ? body.token : null }
}

export async function saveNodePermissions(id: string, repos: string[], workers: string[]) {
  await fetchJson(`/api/fleet/nodes/${encodeURIComponent(id)}/permissions`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repos, workers }),
  })
}

export async function revokeExecutionNode(id: string): Promise<string | null> {
  return send('DELETE', `/api/fleet/nodes/${encodeURIComponent(id)}`)
}

export async function deleteExecutionNode(id: string): Promise<string | null> {
  return send('DELETE', `/api/fleet/nodes/${encodeURIComponent(id)}?purge=1`)
}
