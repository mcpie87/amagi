import { apiBase } from '../api.ts'

type PostResult = {
  ok: boolean
  status: number
  body: { error?: string; errorTask?: { id: string } } | null
  error: string
}

export async function postJson(path: string, payload?: unknown): Promise<PostResult> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      ...(payload === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
    })
    const body = (await res.json().catch(() => null)) as PostResult['body']
    return { ok: res.ok, status: res.status, body, error: body?.error ?? `HTTP ${res.status}` }
  } catch {
    return { ok: false, status: 0, body: null, error: 'could not reach the amagi server' }
  }
}

export const taskPath = (repo: string, taskId: string, action: string) =>
  `${apiBase}/api/repos/${repo}/tasks/${taskId}/${action}`
