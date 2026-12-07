import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { newLibraryWorkflow } from '../packages/dashboard/src/views/workflow-templates.ts'

const terminal = {
  id: randomUUID(),
  kind: 'terminal',
  title: 'Print greeting',
  command: 'echo hello',
  position: { x: 180, y: 58 },
}
const agent = { id: randomUUID(), kind: 'agent', title: 'Review', position: terminal.position }
const uncategorized = { ...terminal, id: randomUUID(), title: 'Print another greeting' }
const library = [terminal, uncategorized, agent].map((step) => ({
  id: randomUUID(),
  name: step.title,
  atomCategory: step === terminal ? 'worktrees' : undefined,
  category: 'chore',
  workflow: {
    ...newLibraryWorkflow,
    graph: { ...newLibraryWorkflow.graph, routes: { start: step.id }, steps: [step] },
  },
}))

test('selects built-in and saved atoms by category', async ({ page }) => {
  await page.route('**/api/workflows', (route) => route.fulfill({ json: library }))
  await page.goto('/workflows?tab=editor')
  await page.getByRole('button', { name: 'Add step', exact: true }).click()

  const kind = page.getByRole('combobox', { name: 'Step type' })
  const title = page.getByRole('textbox', { name: 'Step title' })
  await expect(kind.locator('option')).toHaveText([
    'Terminal',
    'Human',
    'Agent',
    'Workflow',
    'Atom',
  ])
  await kind.selectOption('workflow')
  const workflow = page.getByRole('combobox', { name: 'Source workflow' })
  await expect(workflow.getByRole('option', { name: 'Print greeting' })).toHaveCount(0)
  await workflow.selectOption({ label: 'Review' })
  await expect(title).toHaveValue('Review')

  await kind.selectOption('atom')
  const atom = page.getByRole('combobox', { name: 'Source atom' })
  const groups = atom.locator('optgroup')
  await expect(groups).toHaveCount(4)
  const labels = await groups.evaluateAll((items) =>
    items.map((item) => item.getAttribute('label')),
  )
  expect(labels).toEqual(['Worktrees', 'Sandboxes', 'Issue trackers', 'Uncategorized'])
  const worktrees = atom.locator('optgroup[label="Worktrees"]')
  await expect(worktrees.getByRole('option', { name: 'Print greeting' })).toHaveCount(1)
  await expect(worktrees.getByRole('option', { name: 'Prepare worktree' })).toHaveCount(1)
  await expect(atom.locator('optgroup[label="Uncategorized"]')).toHaveText('Print another greeting')
  await expect(atom.getByRole('option', { name: 'Review' })).toHaveCount(0)
  await atom.selectOption({ label: 'Print greeting' })
  await expect(title).toHaveValue('Print greeting')
  await atom.selectOption({ label: 'Prepare worktree' })
  await expect(title).toHaveValue('Prepare worktree')
  await expect(page.getByRole('button', { name: 'Prepare worktree', exact: true })).toBeVisible()

  const sandboxes = atom.locator('optgroup[label="Sandboxes"]')
  await expect(
    sandboxes.getByRole('option', { name: 'Start Podman container', exact: true }),
  ).toHaveCount(1)
  await atom.selectOption({ label: 'Start network-enabled Podman container' })
  await expect(title).toHaveValue('Start network-enabled Podman container')
})
