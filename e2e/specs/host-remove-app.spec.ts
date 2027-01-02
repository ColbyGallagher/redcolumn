// Stop hosting on this computer…, in the real app with the real server and PostgreSQL programs (Windows
// desktop only): host and back up, remove keeping the data, host it again, then delete everything, and
// look at what is on disk after each. Skipped unless RC_PG_BIN names a folder of PostgreSQL 17 programs.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import type { DesktopServersBridge } from '../../apps/web/src/desktop/host.ts';
import { freePort } from '../support/freePort.ts';
import { reapIfKilled } from '../support/reap.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const PG_BIN = process.env.RC_PG_BIN;
const PASSWORD = 'correct horse battery staple';
const run = promisify(execFile);

async function launch(profile: string, env: Record<string, string>, folder: string) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '', ...env },
  });
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox;
  }, folder);
  const page = await app.firstWindow();
  await page.waitForSelector('.menubar', { timeout: 30_000 });
  await page.waitForFunction(() => !!(window as unknown as { __nb?: { commands?: unknown } }).__nb?.commands);
  const close = async () => {
    const proc = app.process();
    if (proc.exitCode !== null) return;
    const exited = new Promise<void>((done) => proc.once('exit', () => done()));
    await app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
    await Promise.race([exited, new Promise((done) => setTimeout(done, 60_000))]);
    if (proc.exitCode === null) proc.kill();
  };
  return { app, page, close };
}

/** The window in the light theme and in a dark one, whichever this app is set to. */
async function shot(page: Page, name: string): Promise<void> {
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const put = (id: string | undefined) => page.evaluate((to) => (document.documentElement.dataset.theme = to), id);
  const before = await theme();
  for (const [scheme, id] of [['light', 'light'], ['dark', 'graphite']] as const) {
    await put(id);
    const dir = process.env.RC_E2E_SHOTS;
    await page.screenshot({ path: dir ? join(dir, `${name}-${scheme}.png`) : test.info().outputPath(`${name}-${scheme}.png`) });
  }
  await put(before);
}

test('hosting is removed keeping the data, taken up again, and removed with everything deleted', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosting belongs to the desktop app');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only');
  test.skip(!PG_BIN || !existsSync(join(PG_BIN, 'pg_ctl.exe')), 'RC_PG_BIN does not name a folder of PostgreSQL 17 programs');
  test.setTimeout(600_000);

  const bundle = makeTempDir('rc-e2e-bundle-');
  const data = makeTempDir('rc-e2e-hostdata-');
  const profile = makeTempDir('rc-e2e-host-');
  const drive = makeTempDir('rc-e2e-drive-');
  const folder = join(drive, 'Backups');
  mkdirSync(folder);
  reapIfKilled([bundle, data, profile, drive], PG_BIN!);
  const env = {
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: bundle,
    RECOLUMN_HOST_DATA: data,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_PG_BIN: PG_BIN!,
    RECOLUMN_HOST_PORT: String(await freePort()),
  };
  const root = join(data, 'redcolumn-host');
  const inRoot = () => (existsSync(root) ? readdirSync(root).sort() : null);
  const backupFiles = () => readdirSync(folder, { recursive: true }).map(String).sort();
  let started: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
    started = await launch(profile, env, folder);
    const { page } = started;
    const box = page.getByRole('dialog').filter({ has: page.locator('#host-title') });
    const heading = (name: string) => box.getByRole('heading', { name });
    const button = (name: string) => box.getByRole('button', { name, exact: true });
    const open = () => page.evaluate(() => (window as unknown as { __nb: { commands(): Map<string, { run(): void }> } }).__nb.commands().get('server.host')!.run());
    const servers = () => page.evaluate(async () => (await (window as unknown as { redcolumn: { servers: DesktopServersBridge } }).redcolumn.servers.list()).servers.length);

    await open();
    await box.getByLabel('I agree to these terms for Microsoft’s files').check();
    await button('Continue').click();
    await box.getByLabel('Name of this computer').fill('Studio PC');
    await box.getByLabel('Your name').fill('Alex Example');
    await box.getByLabel('Your email').fill('alex@example.test');
    await box.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await box.getByLabel('Password again').fill(PASSWORD);
    await button('Set up hosting').click();
    await expect(heading('Set up backups')).toBeVisible({ timeout: 300_000 });
    await button('Choose folder…').click();
    const key = (await box.locator('.host-key').textContent())!;
    await box.getByLabel('To show that you have kept it, type its last group').fill(key.split('-').at(-1)!);
    await button('Confirm').click();
    await expect(box).toContainText('Backups are set up.');
    await button('Done').click();
    await button('Only this computer for now').click();
    await expect(heading('Hosting is ready')).toBeVisible();
    await expect.poll(servers, { timeout: 60_000 }).toBe(1);
    await button('Backups…').click();
    await button('Back up now').last().click();
    await expect(box).toContainText('Last backup:', { timeout: 120_000 });
    await button('Back to hosting').click();
    const backedUp = backupFiles();
    expect(backedUp.length).toBeGreaterThan(0);

    // Keeping the data.
    await page.keyboard.press('Escape');
    await open();
    await expect(heading('Hosting on this computer')).toBeVisible();
    await shot(page, 'remove-1-status');
    await button('Stop hosting on this computer…').click();
    await expect(box.getByLabel('Keep the data')).toBeChecked();
    await shot(page, 'remove-2-keep');
    await button('Stop hosting here').click();
    await expect(box.getByRole('status')).toHaveText('This computer no longer hosts. The data is kept here.', { timeout: 120_000 });
    await shot(page, 'remove-3-kept');
    expect(inRoot()!.filter((name) => name.startsWith('instance'))).toEqual([expect.stringMatching(/^instance\.kept-/)]);
    const kept = join(root, inRoot()!.find((name) => name.startsWith('instance.kept-'))!);
    expect(existsSync(join(kept, 'host.json'))).toBe(true);
    expect(existsSync(join(kept, 'pgdata', 'PG_VERSION'))).toBe(true);
    expect(existsSync(join(kept, 'pgdata', 'postmaster.pid'))).toBe(false);
    expect(await servers()).toBe(0);
    expect(backupFiles()).toEqual(backedUp);

    // Taking it up again.
    await button('Host that data again').click();
    // The app's sign-in went with the removal, so the account is asked for before anything starts.
    await box.getByLabel('Your email').fill('alex@example.test');
    await box.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await button('Continue').click();
    // Taken up, it asks about other computers again, as a new setup does.
    await button('Only this computer for now').click({ timeout: 120_000 });
    await expect(heading('Hosting on this computer')).toBeVisible({ timeout: 120_000 });
    await expect(box).toContainText('Hosting. Only this computer can use it.', { timeout: 120_000 });
    await expect(box).not.toContainText('This app is not signed in to it.');
    await shot(page, 'remove-4-taken-up');
    expect(inRoot()!.filter((name) => name.startsWith('instance'))).toEqual(['instance']);
    expect(existsSync(join(root, 'instance', 'pgdata', 'postmaster.pid'))).toBe(true);

    // Deleting everything.
    await button('Stop hosting on this computer…').click();
    await box.getByLabel('Delete everything').check();
    await expect(box).toContainText('Last backup:');
    await expect(button('Delete everything')).toBeDisabled();
    await box.getByLabel('To delete everything, type this computer’s name: Studio PC').fill('Studio PC');
    await shot(page, 'remove-5-delete');
    await button('Delete everything').click();
    await expect(box.getByRole('status')).toContainText('has been deleted', { timeout: 120_000 });
    await shot(page, 'remove-6-deleted');
    expect(inRoot()).toBeNull();
    expect(backupFiles()).toEqual(backedUp);
    await expect(button('Host that data again')).toHaveCount(0);

    // Nor does a later run of the app make anything of the hosting folder.
    await started.close();
    started = await launch(profile, env, folder);
    await started.page.waitForTimeout(3000);
    expect(inRoot()).toBeNull();
  } finally {
    await started?.close();
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const pgdata = join(root, name, 'pgdata');
      if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    }
    for (const dir of [bundle, data, profile, drive]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
