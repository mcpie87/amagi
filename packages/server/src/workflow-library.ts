import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hostStateHome } from '@amagi/core'
import { TaskWorkflow } from '@amagi/core/workflow'
import * as z from 'zod'

export const WorkflowCategory = z.enum(['task', 'chore'])
export const WorkflowInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  category: WorkflowCategory.default('task'),
  atomCategory: z
    .string()
    .trim()
    .max(40)
    .transform((value) =>
      value.toLowerCase() === 'uncategorized' ? undefined : value || undefined,
    )
    .optional(),
  workflow: TaskWorkflow,
})
const StoredWorkflow = WorkflowInput.extend({ id: z.uuid() })
const SavedWorkflows = z.array(StoredWorkflow)
const WorkflowLibrary = z.strictObject({ version: z.literal(1), workflows: SavedWorkflows })
const WorkflowLibraryFile = z.union([WorkflowLibrary, SavedWorkflows])
export type SavedWorkflow = z.infer<typeof StoredWorkflow>

export const workflowLibraryPath = () => join(hostStateHome(), 'amagi', 'workflows.json')

export function readWorkflowState<T>(path: string, schema: z.ZodType<T>, empty: T): T {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty
    throw error
  }
  return schema.parse(JSON.parse(content))
}

export function writeWorkflowState(path: string, state: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(tmp, { force: true })
    throw error
  }
}

export function readWorkflowLibrary(path: string): SavedWorkflow[] {
  const state = readWorkflowState(path, WorkflowLibraryFile, [])
  return Array.isArray(state) ? state : state.workflows
}

export function writeWorkflowLibrary(path: string, workflows: SavedWorkflow[]): void {
  writeWorkflowState(path, { version: 1, workflows })
}
