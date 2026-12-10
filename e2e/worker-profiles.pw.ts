import { expect, test } from '@playwright/test'

test('opens shared worker profiles without registering a repository', async ({
  context,
  page,
  baseURL,
}) => {
  await context.addCookies([
    { name: 'fixture-no-repos', value: '1', url: new URL('/', baseURL).href },
  ])
  await page.route('**/api/profiles', (route) =>
    route.fulfill({
      json: {
        profiles: [
          { profile_name: 'Reviewer', harness: 'claude', model: 'sonnet', effort: 'high' },
        ],
        models: { claude: ['sonnet'] },
        efforts: { claude: ['high'] },
      },
    }),
  )

  await page.goto('/worker-nodes')
  await expect(page.getByRole('heading', { name: 'Add a repository to start' })).toBeVisible()
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Profiles', exact: true })).toHaveCount(0)
  await page.getByRole('link', { name: 'Worker profiles', exact: true }).click()
  await expect(page).toHaveURL(/\/worker-profiles$/)
  const claudeGroup = page.getByRole('region', { name: 'Claude' })
  await expect(claudeGroup).toBeVisible()
  await expect(claudeGroup).toContainText('Reviewer')
  await expect(claudeGroup).toContainText('sonnet')
  await expect(claudeGroup).toContainText('high')
  await page.reload()
  await expect(claudeGroup).toContainText('Reviewer')

  await page.goto('/settings')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const search = page.getByPlaceholder('search tasks and pages…')
  await search.fill('worker profiles')
  await search.press('Enter')
  await expect(claudeGroup).toContainText('Reviewer')
})

test('opens profile creation while profiles are still loading', async ({ page }) => {
  const profilesPending = Promise.withResolvers<void>()
  await page.route('**/api/profiles', async (route) => {
    await profilesPending.promise
    await route.fulfill({ json: { profiles: [], models: {}, efforts: {} } })
  })

  await page.goto('/worker-profiles')
  await page.getByRole('button', { name: 'Add profile', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New profile' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Profile name')).toBeDisabled()

  profilesPending.resolve()
  await expect(dialog.getByLabel('Profile name')).toBeEnabled()
})

test('refreshes a stale OpenCode catalog and saves a custom model', async ({ page }) => {
  const profiles: Array<{
    profile_name: string
    harness: 'opencode'
    model: string
    effort: string
  }> = []

  await page.route('**/api/profiles', async (route) => {
    if (route.request().method() === 'PUT') {
      profiles.splice(
        0,
        profiles.length,
        ...(route.request().postDataJSON() as { profiles: typeof profiles }).profiles,
      )
      await route.fulfill({ json: { ok: true } })
      return
    }
    await route.fulfill({
      json: {
        profiles,
        models: { opencode: ['anthropic/claude-opus-4-6'] },
        efforts: { opencode: [] },
        modelSources: {
          opencode: {
            source: 'cli',
            error:
              'opencode exited 1: Unexpected error Database is not empty and has no session table',
          },
        },
      },
    })
  })
  await page.route('**/api/profiles/models/refresh', (route) =>
    route.fulfill({
      json: {
        models: { opencode: ['anthropic/claude-opus-4-6', 'local/coder'] },
        efforts: { opencode: [] },
        modelSources: { opencode: { source: 'cli' } },
      },
    }),
  )

  await page.goto('/worker-profiles')
  await page.getByRole('button', { name: 'Add profile', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: 'New profile' })
  const profileName = dialog.getByLabel('Profile name')
  await expect(profileName).toHaveValue('')
  await expect(profileName).toHaveAttribute('placeholder', 'claude · model · effort')
  await dialog.getByLabel('Harness').selectOption('opencode')
  await expect(profileName).toHaveAttribute('placeholder', 'opencode · model · effort')
  const model = dialog.getByRole('combobox', { name: 'Model' })
  const warning = dialog.getByRole('alert')
  await expect(warning).toContainText('Database is not empty')
  const bounds = await dialog.boundingBox()
  const fieldBounds = await model.boundingBox()
  if (bounds === null || fieldBounds === null) throw new Error('Model picker is not visible')
  expect(fieldBounds.x + fieldBounds.width).toBeLessThan(bounds.x + bounds.width)

  await dialog.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(warning).toBeHidden()
  await model.click()
  await dialog.getByRole('option', { name: 'local/coder', exact: true }).click()
  await expect(model).toHaveValue('local/coder')
  await model.fill('enigma/coder-pro')
  await page.getByRole('option', { name: /enigma\/coder-pro/ }).click()
  await expect(profileName).toHaveAttribute('placeholder', 'opencode · enigma/coder-pro · default')
  await expect(model).toHaveValue('enigma/coder-pro')
  const effort = dialog.getByLabel('Effort')
  await expect(effort).toHaveAttribute(
    'placeholder',
    'Reasoning effort (optional, default if blank)',
  )
  await profileName.fill('Custom label')
  await expect(profileName).toHaveValue('Custom label')
  await profileName.clear()
  await expect(profileName).toHaveAttribute('placeholder', 'opencode · enigma/coder-pro · default')
  await expect(dialog.getByRole('button', { name: 'Create profile', exact: true })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Create profile', exact: true }).click()
  await expect(profiles[0]?.profile_name).toBe('opencode · enigma/coder-pro · default')
  await expect(profiles[0]?.effort).toBe('default')
  await expect(
    page.getByText('opencode · enigma/coder-pro · default', { exact: true }),
  ).toBeVisible()

  await expect(dialog).toBeHidden()
  await expect(page.getByText('enigma/coder-pro')).toBeVisible()
})

test('adds a profile from worker nodes setup tab using the shared dialog', async ({
  context,
  page,
  baseURL,
}) => {
  await context.addCookies([
    { name: 'fixture-node-profiles', value: '1', url: new URL('/', baseURL).href },
  ])

  await page.goto('/worker-nodes')
  await page.getByRole('button', { name: 'Add node', exact: true }).click()
  await page.getByRole('button', { name: 'Add profile', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: 'New profile' })
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Profile name').fill('Deep Codex')
  await dialog.getByLabel('Harness').selectOption('codex')
  await dialog.getByRole('combobox', { name: 'Model' }).fill('gpt-5-codex')
  await dialog.getByLabel('Effort').selectOption('high')
  await dialog.getByRole('button', { name: 'Create profile', exact: true }).click()

  await expect(dialog).toBeHidden()
  await expect(page.getByText('Deep Codex')).toBeVisible()
})

test('edits roles and maps them to profiles in a profile group', async ({ page }) => {
  const saves: unknown[] = []
  await page.route('**/api/profiles', (route) =>
    route.fulfill({
      json: {
        profiles: [
          { profile_name: 'Opus', harness: 'claude', model: 'opus', effort: 'high' },
          { profile_name: 'Coder', harness: 'opencode', model: 'local/coder', effort: 'default' },
        ],
        roles: ['Implementer', 'Reviewer'],
        profileGroups: [],
        models: {},
        efforts: {},
      },
    }),
  )
  await page.route('**/api/profile-groups', async (route) => {
    saves.push(route.request().postDataJSON())
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto('/worker-profiles')
  const roles = page.getByRole('region', { name: 'Roles' })
  await roles.getByRole('button', { name: 'Add role', exact: true }).click()
  await expect(roles.getByLabel('Role 3')).toBeFocused()
  await page.keyboard.type('Tester')
  await roles.getByRole('button', { name: 'Save roles', exact: true }).click()
  await expect.poll(() => saves.length).toBe(1)
  expect(saves[0]).toEqual({ roles: ['Implementer', 'Reviewer', 'Tester'], profileGroups: [] })

  const groups = page.getByRole('region', { name: 'Profile groups' })
  await groups.getByRole('button', { name: 'Add group', exact: true }).click()
  const group = groups.getByRole('group', { name: 'Group 1' })
  await expect(group.getByLabel('Row 1 role')).toHaveValue('')
  await expect(group.getByLabel('Row 1 profile')).toHaveValue('')
  await expect(group.getByLabel('Name')).toHaveAttribute('placeholder', 'group-1')
  await group.getByLabel('Row 1 role').selectOption('Implementer')
  await group.getByLabel('Row 1 profile').selectOption('Coder')
  await group.getByRole('button', { name: 'Add role', exact: true }).click()
  await expect(group.getByLabel('Row 2 role')).toBeFocused()
  await expect(
    group.getByLabel('Row 2 role').locator('option', { hasText: 'Implementer' }),
  ).toHaveCount(0)
  await group.getByLabel('Row 2 role').selectOption('Tester')
  await group.getByLabel('Row 2 profile').selectOption('Opus')
  await groups.getByRole('button', { name: 'Save groups', exact: true }).click()

  await expect.poll(() => saves.length).toBe(2)
  expect(saves[1]).toEqual({
    roles: ['Implementer', 'Reviewer', 'Tester'],
    profileGroups: [{ group_name: 'group-1', roles: { Implementer: 'Coder', Tester: 'Opus' } }],
  })
  await expect(groups.getByRole('button', { name: 'Save groups', exact: true })).toBeDisabled()
})
