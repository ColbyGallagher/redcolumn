import { defineConfig } from '@playwright/test';
import base from './playwright.config.ts';

/**
 * The page-by-page report of `pnpm compat`. A config of its own, with a file name the Bluebeam visual
 * check does not match, so the release workflow never picks it up. No traces or screenshots: they
 * would keep pictures of the PDF under test-results/.
 */
export default defineConfig(base, { testMatch: 'compat.report.ts', outputDir: '../test-results/compat', use: { trace: 'off', screenshot: 'off' } });
