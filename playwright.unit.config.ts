import { defineConfig } from '@playwright/test'

/**
 * Units that need no deployed server, no credential and no network: code that
 * needs a real DOM (DOMParser), and the Node-side script helpers
 * (scripts/install-id.mjs). `pnpm test:unit`. The main config
 * (playwright.config.ts) is the end-to-end suite against production.
 */
export default defineConfig({
  testDir: './tests/unit',
  testMatch: /.*\.spec\.ts$/,
  workers: 1,
  // json for report-tests in CI (reports/ is gitignored); list for the console.
  reporter: [['list'], ['json', { outputFile: 'reports/unit.json' }]]
})
