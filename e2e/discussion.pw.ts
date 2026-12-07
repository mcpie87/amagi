import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

test('discusses a workflow step and keeps its history after handoff', async ({ page }) => {
  await page.goto(`/tasks/discussion-${randomUUID()}?repo=sandbox`)

  const step = page.getByRole('region', { name: 'Selected step' })
  await expect(step.getByRole('heading', { name: 'Start the discussion' })).toBeVisible()
  const opener = step.getByRole('textbox', { name: 'Opening message' })
  const start = step.getByRole('button', { name: 'Start discussion', exact: true })
  await expect(start).toBeDisabled()

  await opener.fill('Audit the settings page.')
  await opener.press('Shift+Enter')
  await expect(opener).toHaveValue('Audit the settings page.\n')
  await opener.pressSequentially('Keep the scope narrow.')
  await opener.press('Enter')
  await expect(step.getByRole('alert')).toHaveText('Could not send the opening message.')
  await expect(opener).toHaveValue('Audit the settings page.\nKeep the scope narrow.')
  await start.click()

  await expect(step.getByRole('alert')).toHaveCount(0)
  await expect(step.getByText('Keep the scope narrow.')).toBeVisible()
  await expect(step.getByRole('heading', { name: 'Proposed plan' })).toBeVisible()
  const reply = step.getByRole('textbox', { name: 'Reply to the agent' })
  await expect(reply).toHaveValue('')
  await reply.fill('What about the defaults?')
  await reply.press('Enter')
  await expect(step.getByText('What about the defaults?')).toBeVisible()
  await expect(step.getByRole('heading', { name: 'Refined plan' })).toBeVisible()
  await expect(reply).toHaveValue('')

  await step.getByText('Review handoff summary', { exact: true }).click()
  const finish = step.getByRole('button', { name: 'Finish discussion' })
  await expect(finish).toBeDisabled()
  const summary = 'Audit the settings page and leave the defaults unchanged.'
  await step.getByRole('textbox', { name: 'Handoff summary' }).fill(summary)
  await finish.click()

  const workflow = page.getByRole('region', { name: 'Workflow run' })
  await expect(workflow).toContainText('Discussion workflow: completed')
  await expect(step.getByText(summary, { exact: true })).toBeVisible()

  await page.reload()
  await expect(workflow).toContainText('Discussion workflow: completed')
  await expect(step.getByText('Handoff summary', { exact: true })).toBeVisible()
  await expect(step.getByText(summary, { exact: true })).toBeVisible()
  await expect(step.getByRole('heading', { name: 'Proposed plan' })).toBeVisible()
  await expect(step.getByRole('heading', { name: 'Refined plan' })).toBeVisible()
  await expect(step.getByRole('textbox')).toHaveCount(0)
  await expect(step.getByText('Review handoff summary', { exact: true })).toHaveCount(0)

  const output = step.getByRole('region', { name: 'Step output' })
  await expect(output).toBeHidden()
  await step.getByText('Step log', { exact: true }).click()
  await expect(output).toBeVisible()
  await expect(output).toContainText('Discussion turn recorded.')
})
