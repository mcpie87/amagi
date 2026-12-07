import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4174'
const executablePath = process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.pw.ts',
  use: {
    baseURL,
    browserName: 'webkit',
    headless: true,
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  webServer: {
    command: 'bun --no-env-file e2e/dashboard-fixture.ts',
    url: `${baseURL}/api/auth-status`,
    reuseExistingServer: false,
  },
})
