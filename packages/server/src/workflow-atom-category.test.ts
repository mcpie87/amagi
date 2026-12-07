import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskWorkflow } from '@amagi/core/workflow'
import { createWorkflowRoutes } from './workflow-routes.ts'

const defaultWorkflow = TaskWorkflow.parse({
  plan: 'Plan',
  planReview: 'Review the plan',
  implement: 'Implement',
  review: 'Review',
  maxReviewRounds: 1,
  demo: 'Demo',
  pullRequest: 'Open a pull request',
})
const endpoint = '/api/workflows'

function json(method: string, body: unknown) {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }
}

test('persists and clears an atom category without changing Task/Chore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'amagi-atom-category-'))
  try {
    const path = join(root, 'workflows.json')
    const app = createWorkflowRoutes(path)
    const id = crypto.randomUUID()
    const atom = {
      name: 'Show changed files',
      category: 'task',
      workflow: {
        ...defaultWorkflow,
        graph: {
          customOnly: true,
          positions: defaultWorkflow.graph.positions,
          routes: { start: id },
          steps: [
            {
              id,
              title: 'Show changed files',
              kind: 'terminal',
              command: 'git status --short',
              prompt: '',
              position: defaultWorkflow.graph.positions.plan,
            },
          ],
        },
      },
    }
    const created = await app.request(
      endpoint,
      json('POST', { ...atom, atomCategory: ' Worktrees ' }),
    )
    expect(created.status).toBe(201)
    const saved = await created.json()
    expect(saved).toMatchObject({ category: 'task', atomCategory: 'Worktrees' })

    const item = `${endpoint}/${saved.id}`
    const reopened = createWorkflowRoutes(path)
    expect(await (await reopened.request(endpoint)).json()).toEqual([saved])

    const moved = await reopened.request(
      item,
      json('PUT', { ...atom, atomCategory: 'Local checks' }),
    )
    expect(moved.status).toBe(200)
    const updated = await moved.json()
    expect(updated).toMatchObject({ id: saved.id, category: 'task', atomCategory: 'Local checks' })

    const invalid = await app.request(item, json('PUT', { ...atom, atomCategory: 'a'.repeat(41) }))
    expect(invalid.status).toBe(400)
    expect(await (await app.request(endpoint)).json()).toEqual([updated])

    const cleared = await reopened.request(item, json('PUT', atom))
    expect(cleared.status).toBe(200)
    expect(await (await app.request(endpoint)).json()).toEqual([{ id: saved.id, ...atom }])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
