import { randomUUID } from 'node:crypto'
import { directWorkflowSteps } from '@amagi/core/workflow'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import * as z from 'zod'
import { valid } from './route-utils.ts'
import {
  executeWorkflow,
  MockWorkflowIssue,
  TriggerSelection,
  type WorkflowAutomation,
  WorkflowValues,
} from './workflow-automation.ts'
import {
  readWorkflowLibrary,
  WorkflowInput,
  workflowLibraryPath,
  writeWorkflowLibrary,
} from './workflow-library.ts'

const ManualInputs = z.strictObject({ inputs: WorkflowValues })

export function createWorkflowRoutes(
  path = workflowLibraryPath(),
  automation?: WorkflowAutomation,
) {
  return new Hono()
    .get('/api/workflows/triggers', (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(automation?.state() ?? { lab: false, repositories: [], triggers: [], runs: [] })
    })
    .get('/api/workflows/triggers/:repo', (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(automation?.filingTarget(c.req.param('repo')) ?? null)
    })
    .put('/api/workflows/triggers/:repo', valid('json', TriggerSelection), (c) => {
      if (automation === undefined) throw new HTTPException(404)
      automation.enable(c.req.param('repo'), c.req.valid('json'))
      return c.body(null, 204)
    })
    .delete('/api/workflows/triggers/:repo', (c) => {
      if (automation === undefined) throw new HTTPException(404)
      automation.disable(c.req.param('repo'))
      return c.body(null, 204)
    })
    .post('/api/workflows/triggers/:repo/test', valid('json', MockWorkflowIssue), (c) => {
      if (automation === undefined) throw new HTTPException(404)
      const id = automation.enqueue(c.req.param('repo'), c.req.valid('json'))
      return c.json({ id }, 201)
    })
    .get('/api/workflows', (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(readWorkflowLibrary(path))
    })
    .post('/api/workflows', valid('json', WorkflowInput), (c) => {
      const workflows = readWorkflowLibrary(path)
      const saved = { id: randomUUID(), ...c.req.valid('json') }
      workflows.push(saved)
      writeWorkflowLibrary(path, workflows)
      return c.json(saved, 201)
    })
    .post('/api/workflows/:id/run', async (c) => {
      const saved = readWorkflowLibrary(path).find(({ id }) => id === c.req.param('id'))
      if (saved === undefined) return c.json({ error: 'workflow not found' }, 404)
      const { workflow } = saved
      const steps = directWorkflowSteps(workflow.graph)
      if (steps === undefined) return c.json({ error: 'This workflow needs an issue' }, 409)
      if (
        [...steps.values()].some(({ sandboxImage }) => sandboxImage !== undefined) &&
        automation?.state().lab
      ) {
        return c.json({ error: 'Podman sandboxes cannot run in the workflow lab' }, 409)
      }
      const values =
        workflow.inputs && workflow.inputs.length > 0
          ? ManualInputs.safeParse(await c.req.json().catch(() => undefined))
          : undefined
      if (values?.success === false) {
        return c.json({ error: 'Expected workflow inputs as JSON strings' }, 400)
      }
      return c.json(
        await executeWorkflow(
          workflow,
          steps,
          values?.data.inputs ?? {},
          c.req.raw.signal,
          automation?.runStandaloneCommand,
        ),
      )
    })
    .put('/api/workflows/:id', valid('json', WorkflowInput), (c) => {
      const id = c.req.param('id')
      const workflows = readWorkflowLibrary(path)
      const index = workflows.findIndex((workflow) => workflow.id === id)
      if (index === -1) return c.json({ error: 'workflow not found' }, 404)
      const saved = { id, ...c.req.valid('json') }
      automation?.allowsEdit(id, saved.workflow)
      workflows[index] = saved
      writeWorkflowLibrary(path, workflows)
      return c.json(saved)
    })
    .delete('/api/workflows/:id', (c) => {
      const id = c.req.param('id')
      const workflows = readWorkflowLibrary(path)
      const index = workflows.findIndex((workflow) => workflow.id === id)
      if (index === -1) return c.json({ error: 'workflow not found' }, 404)
      if (automation?.uses(id))
        return c.json({ error: 'Disable this workflow’s triggers first' }, 409)
      workflows.splice(index, 1)
      writeWorkflowLibrary(path, workflows)
      return c.body(null, 204)
    })
    .onError((err, c) => {
      if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
      console.error('workflow library:', err)
      return c.json({ error: 'workflow request failed' }, 500)
    })
}
