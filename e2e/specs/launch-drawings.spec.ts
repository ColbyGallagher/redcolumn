// Drawings and scans the app is started with open as they do through File > Open.
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { driver } from '../support/driver.ts';

const FIXTURES = resolve(import.meta.dirname, '../../apps/web/test/fixtures');

/** A drawing that does not say what units it is drawn in: one line, `length` long. */
const unitless = (length: number) => ['0', 'SECTION', '2', 'ENTITIES', '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', String(length), '21', '500', '0', 'ENDSEC', '0', 'EOF', ''].join('\n');

test('the desktop app opens the drawings and scans it is started with, and those of a later launch', async ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'starts the Electron app with files');
  test.setTimeout(180_000);
  const profile = makeTempDir('rc-e2e-');
  const copy = (from: string, name: string) => {
    const to = join(profile, name);
    copyFileSync(join(FIXTURES, from), to);
    return to;
  };
  const atStart = [copy('cad/dwg/basic-entities.R2018.dwg', 'first-dwg.dwg'), copy('cad/imperial.dxf', 'first-dxf.dxf'), copy('tiff/sheet-g4-2page-200dpi.tif', 'first-tif.tif')];
  const later = [copy('cad/dwg/blocks.R2018.dwg', 'later-dwg.dwg'), copy('cad/leaders.dxf', 'later-dxf.dxf'), copy('tiff/scan-g4-1strip-300dpi.tif', 'later-tiff.tiff')];
  const app = await electron.launch({
    cwd: resolve(import.meta.dirname, '../../apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, ...atStart],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '' },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => !!window.__nb, undefined, { timeout: 30_000 });
    const names = async () => (await driver(page).documents().catch(() => [])).map((d) => d.name);
    const opened = async (name: string) => expect.soft.poll(names, { message: `${name} did not open`, timeout: 15_000 }).toContain(name);
    for (const name of ['first-dwg.pdf', 'first-dxf.pdf', 'first-tif.pdf']) await opened(name);

    const second = (file: string) => app.evaluate(({ app }, f) => void app.emit('second-instance', {}, ['redcolumn', f]), file);
    for (const file of later) await second(file);
    for (const name of ['later-dwg.pdf', 'later-dxf.pdf', 'later-tiff.pdf']) await opened(name);

    // Picked together in Explorer, files arrive one launch each: every question is still asked.
    const asking = [join(profile, 'ask-1.dxf'), join(profile, 'ask-2.dxf')];
    writeFileSync(asking[0]!, unitless(1000));
    writeFileSync(asking[1]!, unitless(2000));
    for (const file of asking) await second(file);
    const dialog = page.getByRole('dialog', { name: 'Drawing Units' });
    for (const name of ['ask-1', 'ask-2']) {
      await expect(dialog).toContainText(`${name}.dxf does not say what units`);
      await dialog.getByRole('button', { name: 'Convert' }).click();
      await opened(`${name}.pdf`);
    }
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch {
      // Windows can hold the profile a few seconds after the app has gone.
    }
  }
});
