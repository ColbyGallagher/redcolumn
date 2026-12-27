// Starting the app with a file that cannot be read says which file, and why.
import { copyFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { driver } from '../support/driver.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const PLAN = join(ROOT, 'e2e/fixtures/plan.pdf');
const gone = (name: string) => `"${name}" is no longer in its folder. It may have been moved, renamed or deleted, so it was not opened. Open it from where it is now with File › Open.`;

test('the installed web app names a launched file that cannot be read', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'web', 'the desktop app has its own test below');
  await page.addInitScript(() => {
    const handle = { kind: 'file', name: 'A-101.pdf', getFile: () => Promise.reject(new DOMException('', 'NotFoundError')) };
    Object.defineProperty(window, 'launchQueue', { configurable: true, value: { setConsumer: (fn: (p: unknown) => void) => fn({ files: [handle] }) } });
  });
  await page.goto('/');
  await expect(page.locator('.error')).toHaveText(gone('A-101.pdf'));
  await page.locator('.error').click();
  await expect(page.locator('.error')).toHaveCount(0);
});

test('a launched file that cannot be read is named with the second of two panes in use', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'web', 'the desktop test below splits the view too');
  await page.addInitScript(() => {
    Object.defineProperty(window, 'launchQueue', { configurable: true, value: { setConsumer: (fn: unknown) => Object.assign(window, { __launch: fn }) } });
  });
  await page.goto('/');
  const app = driver(page);
  await app.open('plan.pdf', 'sheets.pdf');
  await app.cmd('view.split');
  await page.locator('.pane').nth(1).click();
  await page.evaluate(() => {
    const handle = { kind: 'file', name: 'A-101.pdf', getFile: () => Promise.reject(new DOMException('', 'NotFoundError')) };
    (window as unknown as { __launch: (p: unknown) => void }).__launch({ files: [handle] });
  });
  await expect(page.locator('.error')).toHaveText(gone('A-101.pdf'));
  await page.locator('.error').click();
  await expect(page.locator('.error')).toHaveCount(0);
});

test('the desktop app opens what it can and names the files it cannot, at start and while running', async ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'starts the Electron app with files');
  const profile = makeTempDir('rc-e2e-');
  const readable = join(profile, 'plan.pdf');
  const later = join(profile, 'later.pdf');
  copyFileSync(PLAN, readable);
  copyFileSync(join(ROOT, 'e2e/fixtures/sheets.pdf'), later);
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, join(profile, 'deleted.pdf'), readable, join(profile, 'also deleted.pdf')],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '' },
  });
  try {
    const page = await app.firstWindow();
    const banner = page.locator('.error');
    await expect(banner).toHaveText(`${gone('deleted.pdf')} ${gone('also deleted.pdf')}`, { timeout: 30_000 });
    await expect(page.getByRole('tab', { name: /^plan/ })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('launch-file.png') });
    await banner.click();

    // A second start of the app hands its files to this one, one at a time when several are picked.
    const second = (file: string) => app.evaluate(({ app }, f) => void app.emit('second-instance', {}, ['redcolumn', f]), file);
    await second(join(profile, 'S-201.pdf'));
    await expect(banner).toHaveText(gone('S-201.pdf'));
    await second(later);
    await expect(page.getByRole('tab', { name: /^later/ })).toBeVisible();
    // Opening the readable one does not take the message away.
    await expect(banner).toHaveText(gone('S-201.pdf'));

    // Side by side, working in the second document.
    await banner.click();
    await driver(page).cmd('view.split');
    await page.locator('.pane').nth(1).click();
    await second(join(profile, 'S-202.pdf'));
    await expect(banner).toHaveText(gone('S-202.pdf'));
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch {
      // Windows can hold the profile a few seconds after the app has gone.
    }
  }
});
