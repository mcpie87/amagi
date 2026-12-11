import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

test('enrolls a node, shows its token for setup, observes its heartbeat, and revokes it', async ({
  page,
  request,
}) => {
  let downloadTriggered = false
  const permissionSaves: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().includes('/permissions')) {
      permissionSaves.push(request.url())
    }
  })
  page.on('download', () => {
    downloadTriggered = true
  })
  await page.goto('/worker-nodes')
  await page.getByRole('button', { name: 'Add node', exact: true }).click()
  const inspector = page.getByRole('article', { name: /^Node [a-z0-9][a-z0-9-]*$/ })
  await expect(inspector).toContainText('Offline')
  await expect(inspector).toContainText('fixture-node-token')
  const id = (await inspector.getByRole('heading', { level: 2 }).textContent())?.trim() ?? ''
  expect(id).toMatch(/^[a-z0-9]+-[a-z0-9-]+$/)
  expect(downloadTriggered).toBe(false)
  await page.getByRole('checkbox', { name: /Sandbox/ }).check()
  await page.getByRole('checkbox', { name: /Codex 1/ }).check()
  await expect(inspector).toContainText('Save permissions to generate the setup for this node.')
  await expect(inspector).not.toContainText('codex-1 = "native-codex"')
  await inspector.getByRole('tab', { name: 'Overview', exact: true }).click()
  await inspector.getByRole('tab', { name: 'Setup', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: /Sandbox/ })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: /Codex 1/ })).toBeChecked()
  expect(permissionSaves).toHaveLength(0)
  const permissionSave = page.waitForRequest(
    (request) => request.method() === 'PUT' && request.url().includes('/permissions'),
  )
  await page.getByRole('button', { name: 'Save permissions' }).click()
  await permissionSave
  expect(permissionSaves).toHaveLength(1)
  await expect(inspector).toContainText('codex-1 = "native-codex"')
  expect((await request.post(`/fixture/node-online/${id}`)).status()).toBe(204)
  await expect(inspector).toContainText('edge-host', { timeout: 8000 })
  await expect(inspector).toContainText('192.0.2.12, 2001:db8::12')
  await inspector.getByRole('tab', { name: 'Overview', exact: true }).click()
  await expect(inspector).toContainText('1.5 / 8 cores')
  await expect(inspector).toContainText('6.0 GB / 16.0 GB')
  await expect(inspector).toContainText('72.0 GB free')
  await expect(inspector).toContainText('0.25 / 1 core')
  await expect(inspector).toContainText('1.0 GB / 4.0 GB')
  await expect(inspector).toContainText('0 / 1 slots in use')
  await expect(inspector).toContainText('codex-1')
  await expect(inspector).toContainText('Ready')
  await inspector.getByRole('tab', { name: 'Setup', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: /Sandbox/ })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: /Codex 1/ })).toBeChecked()
  await inspector.getByRole('button', { name: 'Revoke node', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke node' }).click()
  await expect(inspector).toContainText('Revoked')
  await expect(page.getByText('fixture-node-token')).toHaveCount(0)
  await expect(inspector).toContainText('Last sampled')
})

test('requires explicit assignment, keeps plan approval, and retains output after lease loss', async ({
  page,
  request,
}) => {
  const taskId = `node-${randomUUID()}`
  await page.goto(`/tasks/${taskId}?repo=sandbox`)
  await page.getByText(`Start task ${taskId}`, { exact: true }).click()
  await page
    .getByRole('combobox', { name: 'Workflow', exact: true })
    .selectOption({ label: 'Node coding workflow' })
  const location = page.getByRole('combobox', { name: 'Execution location', exact: true })
  await expect(location).toHaveValue('')
  for (const id of ['offline', 'revoked', 'sign-in', 'wrong-profile']) {
    await expect(location.locator(`option[value="${id}/codex-1"]`)).toHaveAttribute('disabled', '')
  }
  await page.getByText('Unavailable node Workers', { exact: true }).click()
  await expect(page.getByText(/Native sign-in required/)).toBeVisible()
  await location.selectOption('edge/codex-1')
  await expect(page.getByLabel('Model ID')).toHaveCount(0)
  await page.getByRole('button', { name: 'Start task', exact: true }).click()
  await expect(page.getByText('edge', { exact: true })).toBeVisible()
  await expect(page.getByText(/Execution node/)).toContainText('edge')
  await expect(page.getByText('Approve the node plan?', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  const output = page.getByRole('region', { name: 'Step output' })
  await expect(output).toHaveText('Node implementation progress.')
  expect((await request.post(`/fixture/node-loss/${taskId}`)).status()).toBe(204)
  await expect(page.getByRole('region', { name: 'Workflow run' })).toContainText(
    'Node coding workflow: interrupted',
  )
  await expect(page.getByText('Execution node lease lost')).toBeVisible()
  await expect(output).toHaveText('Node implementation progress.')
})
