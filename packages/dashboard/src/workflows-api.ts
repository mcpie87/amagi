import type { ExecResult } from '@amagi/core'
import type { NodeAssignment, WorkflowLaunchOptions } from '@amagi/core/run-service'
import type { TaskWorkflow } from '@amagi/core/workflow'
import { apiBase } from './api.ts'

export type WorkflowCategory = 'task' | 'chore'
type WorkflowInput = {
  name: string
  description?: string | undefined
  category: WorkflowCategory
  atomCategory?: string | undefined
  workflow: TaskWorkflow
}
export type SavedWorkflow = WorkflowInput & { id: string }

const endpoint = `${apiBase}/api/workflows`

async function checkResponse(response: Response): Promise<void> {
  if (response.ok) return
  const body = (await response.json().catch(() => null)) as { error?: string } | null
  throw new Error(body?.error || `Workflow request failed (HTTP ${response.status}).`)
}

export async function getWorkflows(signal?: AbortSignal): Promise<SavedWorkflow[]> {
  const response = await fetch(endpoint, signal === undefined ? undefined : { signal })
  await checkResponse(response)
  return response.json()
}

export async function saveWorkflow(input: WorkflowInput, id?: string): Promise<SavedWorkflow> {
  const response = await fetch(
    id === undefined ? endpoint : `${endpoint}/${encodeURIComponent(id)}`,
    {
      method: id === undefined ? 'POST' : 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  )
  await checkResponse(response)
  return response.json()
}

export async function runWorkflow(id: string, inputs: Record<string, string>): Promise<ExecResult> {
  const response = await fetch(`${endpoint}/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inputs }),
  })
  await checkResponse(response)
  return response.json()
}

export async function startWorkflowTask(
  repo: string,
  workflowId: string,
  inputs: Record<string, string>,
  options: WorkflowLaunchOptions | { assignment: NodeAssignment },
  signal?: AbortSignal,
): Promise<{ id: string }> {
  const response = await fetch(`${apiBase}/api/repos/${encodeURIComponent(repo)}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowId, inputs, ...options }),
    ...(signal === undefined ? {} : { signal }),
  })
  await checkResponse(response)
  return response.json()
}

export async function recordWorkflowDemo(
  repo: string,
  taskId: string,
  workflowId: string,
): Promise<void> {
  const response = await fetch(
    `${apiBase}/api/repos/${encodeURIComponent(repo)}/tasks/${encodeURIComponent(taskId)}/record-demo`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflowId }),
    },
  )
  await checkResponse(response)
}

export async function deleteWorkflow(id: string): Promise<void> {
  await checkResponse(await fetch(`${endpoint}/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}

type TriggerSelection = { workflowId: string; label: string }
export type IssueFilingTarget = TriggerSelection & { workflowName: string; inputs: string[] }

const triggerEndpoint = `${endpoint}/triggers`

export async function getIssueFilingTarget(
  repo: string,
  signal: AbortSignal,
): Promise<IssueFilingTarget | null> {
  const response = await fetch(`${triggerEndpoint}/${encodeURIComponent(repo)}`, {
    signal,
    cache: 'no-store',
  })
  await checkResponse(response)
  return response.json()
}
