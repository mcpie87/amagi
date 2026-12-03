export const apiBase = (import.meta.env.VITE_API_BASE ?? '') as string

export async function getTrackerList<T>(path: string, optional = false): Promise<T[]> {
  const response = await fetch(`${apiBase}${path}`)
  if (optional && response.status === 501) return []
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string
      code?: string
    } | null
    if (response.status === 503 && body?.code === 'beads_database_missing') return []
    throw new Error(body?.error ?? `HTTP ${response.status}`)
  }
  return (await response.json()) as T[]
}
