import { defineConfig } from '@playwright/test';

/**
 * The Bluebeam visual check (`pnpm visual:bluebeam`). It has its own config so the end-to-end suite,
 * which runs on every pull request, never picks it up: it needs real Chrome and runs only before a
 * release.
 */
const PORT = Number(process.env.E2E_PORT ?? 5181);
const URL = `http://127.0.0.1:${PORT}/`;

export default defineConfig({
  testDir: '.',
  testMatch: '*.visual.ts',
  outputDir: '../test-results/visual',
  timeout: 600_000,
  reporter: 'list',
  use: { baseURL: URL },
  webServer: {
    command: `pnpm --filter @nb/web dev --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: URL,
    reuseExistingServer: process.env.E2E_REUSE === '1',
    timeout: 120_000,
    cwd: '../..',
  },
});
