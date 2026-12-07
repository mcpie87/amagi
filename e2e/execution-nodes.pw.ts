import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'

test('enrolls a node once, observes its heartbeat, and revokes it', async ({ page, request }) => {
  const id = `edge-${randomUUID().slice(0, 8)}`
  await page.goto('/settings?tab=workers')
  await page.getByRole('button', { name: 'Register node', exact: true }).click()
  await page.getByLabel('Node ID').fill(id)
  await page.getByRole('checkbox', { name: 'Sandbox (sandbox)' }).check()
  await page.getByRole('checkbox', { name: /Codex 1/ }).check()
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Register node', exact: true }).last().click()
  const token = await downloaded
  expect(token.suggestedFilename()).toBe(`${id}-node-token.txt`)
  expect(await readFile(await token.path(), 'utf8')).toBe('fixture-node-token\n')
  const node = page.getByRole('heading', { name: id, exact: true }).locator('../..')
  await expect(node).toContainText('Offline')
  expect((await request.post(`/fixture/node-online/${id}`)).status()).toBe(204)
  await expect(node).toContainText('Ready', { timeout: 8000 })
  await expect(node).toContainText('Capacity: 1')
  await node.getByRole('button', { name: 'Edit permissions' }).click()
  await expect(page.getByRole('checkbox', { name: 'Sandbox (sandbox)' })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: /Codex 1/ })).toBeChecked()
  await page.getByRole('button', { name: 'Save permissions' }).click()
  await expect(page.getByRole('button', { name: 'Save permissions' })).toHaveCount(0)
  await node.getByRole('button', { name: 'Revoke node' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke node' }).click()
  await expect(node).toContainText('Revoked')
  await expect(page.getByText('fixture-node-token')).toHaveCount(0)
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
  await expect(page.getByText('Execution node edge, Worker codex-1, seat codex-seat')).toBeVisible()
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
