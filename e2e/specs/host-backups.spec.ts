// Backups of this computer's own server, end to end (Windows desktop only): hosting is set up with the
// real server and PostgreSQL programs, backed up to a folder, restored from it and started again: once
// through the calls of the bridge, and once through the screens. The backup runs in the app's own utility process. Folders are
// picked by a stand-in for the dialog. Skipped unless RC_PG_BIN names a folder of PostgreSQL 17 programs.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as electron, expect, test } from '@playwright/test';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import type { DesktopHostBridge } from '../../apps/web/src/desktop/host.ts';
import { freePort } from '../support/freePort.ts';
import { reapIfKilled } from '../support/reap.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const PG_BIN = process.env.RC_PG_BIN;
const PASSWORD = 'correct horse battery staple';
const run = promisify(execFile);

type Page = { redcolumn: { host: DesktopHostBridge } };
type Tray = { __rcTray: { model: () => { status: string; actions: { id: string }[] } | null; click: (id: string) => void } };

/** The app, whose dialogs answer what `__answers` says: questions are noted in `__asked`. */
async function launch(profile: string, env: Record<string, string>, folder: string) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '', ...env },
  });
  await app.evaluate(({ dialog }, folder) => {
    const state = globalThis as unknown as { __asked: string[]; __answer: number };
    state.__asked = [];
    state.__answer = 0;
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      state.__asked.push((args.at(-1) as { message: string }).message);
      return { response: state.__answer, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, folder);
  const page = await app.firstWindow();
  await page.waitForSelector('.menubar', { timeout: 30_000 });
  await page.waitForFunction(() => !!(window as unknown as Page).redcolumn?.host);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const proc = app.process();
    if (proc.exitCode !== null) return;
    const exited = new Promise<void>((done) => proc.once('exit', () => done()));
    await app.evaluate(({ app }) => {
      (globalThis as unknown as { __answer: number }).__answer = 0;
      setImmediate(() => app.quit());
    }).catch(() => {});
    await Promise.race([exited, new Promise((done) => setTimeout(done, 60_000))]);
    if (proc.exitCode === null) proc.kill();
  };
  return { app, page, close };
}

test('this computer is backed up, restored from its backup, and hosts again', async () => {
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
  let started: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
    started = await launch(profile, env, folder);
    let { app, page } = started;
    const phase = () => page.evaluate(async () => (await (window as unknown as Page).redcolumn.host.state()).phase);

    const set = await page.evaluate((password) => (window as unknown as Page).redcolumn.host.setUp({ displayName: 'Studio PC', name: 'Alex Example', email: 'alex@example.test', password, termsAccepted: true }), PASSWORD);
    expect(set.phase).toBe('running');

    // Set up backups: the folder, then the recovery key and its last group.
    const key = await page.evaluate(async () => {
      const { host } = (window as unknown as Page).redcolumn;
      const label = await host.chooseBackupFolder();
      const used = await host.useBackupFolder();
      const shown = await host.recoveryKey();
      if (!shown.ok || !shown.key) throw new Error(JSON.stringify({ used, shown }));
      const confirmed = await host.confirmRecoveryKey(shown.key.split('-').at(-1)!);
      return { label: label?.name, used, confirmed, key: shown.key };
    });
    expect([key.label, key.used, key.confirmed]).toEqual(['Backups', { ok: true }, { ok: true }]);

    expect(await page.evaluate(() => (window as unknown as Page).redcolumn.host.backUpNow())).toEqual({ ok: true });
    expect(await phase()).toBe('running');
    const made = await page.evaluate(async () => {
      const { host } = (window as unknown as Page).redcolumn;
      return { list: await host.listBackups(), check: await host.checkBackups(), status: await host.backupStatus() };
    });
    expect(made.list.ok && made.list.backups.map((b) => [b.kind, b.status])).toEqual([['manual', 'ok']]);
    expect(made.check).toMatchObject({ ok: true, damaged: 0, missing: 0 });
    expect(made.status.recoveryKey).toBe('confirmed');
    expect(made.status.lastSuccess).not.toBeNull();
    // Nothing the page is told holds a path.
    expect(JSON.stringify(made)).not.toContain('rc-e2e-');

    const input = await page.evaluate(async (recoveryKey) => {
      const { host } = (window as unknown as Page).redcolumn;
      await host.chooseRestoreFolder();
      const found = await host.restorableBackups(recoveryKey);
      if (!found.ok) throw new Error(found.code);
      return { store: found.stores[0]!.id, name: found.stores[0]!.backups[0]!.name, recoveryKey, confirmOldHostOff: true };
    }, key.key);
    const begin = () =>
      page.evaluate((input) => {
        const w = window as unknown as Page & { __restored?: unknown };
        w.__restored = undefined;
        void w.redcolumn.host.restore(input).then((result) => (w.__restored = result));
      }, input);
    const restored = async () => {
      await page.waitForFunction(() => !!(window as unknown as { __restored?: unknown }).__restored, undefined, { timeout: 300_000 });
      return page.evaluate(() => (window as unknown as { __restored: Awaited<ReturnType<DesktopHostBridge['restore']>> }).__restored);
    };
    const tray = () => app.evaluate(() => (globalThis as unknown as Tray).__rcTray.model());
    const asked = () => app.evaluate(() => (globalThis as unknown as { __asked: string[] }).__asked.splice(0));

    // In mid-restore: a quit asks first, and the icon offers to stop the restore.
    await begin();
    await expect.poll(async () => (await tray())?.status).toBe('Restoring a backup…');
    await app.evaluate(({ app }) => {
      (globalThis as unknown as { __answer: number }).__answer = 1;
      setImmediate(() => app.quit());
    });
    await expect.poll(async () => asked()).toEqual(['Stop the restore and quit?']);
    await app.evaluate(() => {
      (globalThis as unknown as { __answer: number }).__answer = 0;
      (globalThis as unknown as Tray).__rcTray.click('stop');
    });
    expect(await restored()).toEqual({ ok: false, code: 'cancelled' });
    expect(await asked()).toEqual(['Stop the restore?']);
    // The restore has answered; the stop that called it off is finishing.
    await expect.poll(phase).toBe('stopped');

    // Left to finish: what was here is set aside, and hosting stays stopped until it is started.
    await begin();
    const result = await restored();
    expect(result).toMatchObject({ ok: true, backups: { ok: true } });
    expect(await phase()).toBe('stopped');
    const aside = await page.evaluate(() => (window as unknown as Page).redcolumn.host.setAsideWorkspaces());
    expect(aside.ok && aside.workspaces.map((w) => [w.label, w.whole])).toEqual([['Studio PC', true]]);
    const again = await page.evaluate(() => (window as unknown as Page).redcolumn.host.start());
    expect(again.phase).toBe('running');
    // The new store takes a backup.
    expect(await page.evaluate(() => (window as unknown as Page).redcolumn.host.backUpNow())).toEqual({ ok: true });

    // And the app, started again, hosts what was restored.
    await started.close();
    started = await launch(profile, env, folder);
    ({ app, page } = started);
    expect((await page.evaluate(() => (window as unknown as Page).redcolumn.host.start())).phase).toBe('running');
    const status = await page.evaluate(() => (window as unknown as Page).redcolumn.host.backupStatus());
    expect([status.recoveryKey, status.restoreUnfinished, status.updateRefused]).toEqual(['confirmed', false, null]);
  } finally {
    await started?.close();
    // Only if quitting left this test's own database running.
    const pgdata = join(data, 'redcolumn-host', 'instance', 'pgdata');
    if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    for (const dir of [bundle, data, profile, drive]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
      } catch (err) {
        console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
});

test('through the screens: set up, confirm the key, back up, restore, and put back', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosting belongs to the desktop app');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only');
  test.skip(!PG_BIN || !existsSync(join(PG_BIN, 'pg_ctl.exe')), 'RC_PG_BIN does not name a folder of PostgreSQL 17 programs');
  test.setTimeout(600_000);

  const bundle = makeTempDir('rc-e2e-bundle-');
  const data = makeTempDir('rc-e2e-hostdata-');
  const profile = makeTempDir('rc-e2e-host-');
  const drive = makeTempDir('rc-e2e-drive-');
  const papers = makeTempDir('rc-e2e-papers-');
  const folder = join(drive, 'Backups');
  const keyFile = join(papers, 'recovery-key.txt');
  mkdirSync(folder);
  reapIfKilled([bundle, data, profile, drive, papers], PG_BIN!);
  const env = {
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: bundle,
    RECOLUMN_HOST_DATA: data,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_PG_BIN: PG_BIN!,
    RECOLUMN_HOST_PORT: String(await freePort()),
  };
  let started: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
    started = await launch(profile, env, folder);
    const { app, page } = started;
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as typeof dialog.showSaveDialog;
    }, keyFile);

    const box = page.getByRole('dialog').filter({ has: page.locator('#host-title') });
    const heading = (name: string) => box.getByRole('heading', { name });
    const button = (name: string) => box.getByRole('button', { name, exact: true });
    const shot = (name: string) => box.screenshot({ path: test.info().outputPath(`${name}.png`) });
    const open = () => page.evaluate(() => (window as unknown as { __nb: { commands(): Map<string, { run(): void }> } }).__nb.commands().get('server.host')!.run());

    await page.waitForFunction(() => !!(window as unknown as { __nb?: unknown }).__nb);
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
    await shot('real-1-recovery-key');
    await button('Save as a text file…').click();
    await expect(box.getByRole('status')).toHaveText('Saved.');
    expect(readFileSync(keyFile, 'utf8')).toContain(key);
    await box.getByLabel('To show that you have kept it, type its last group').fill(key.split('-').at(-1)!);
    await button('Confirm').click();
    await expect(box).toContainText('Backups are set up.');
    await button('Done').click();
    await button('Only this computer for now').click();
    await expect(heading('Hosting is ready')).toBeVisible();

    await button('Backups…').click();
    await button('Back up now').last().click();
    await expect(box).toContainText('Last backup:', { timeout: 120_000 });
    await shot('real-2-backed-up');

    await button('Restore from a backup…').click();
    await button('Choose folder…').click();
    await box.getByLabel('Recovery key').fill(key);
    await button('Find backups').click();
    await expect(box.getByRole('radio').first()).toBeChecked({ timeout: 60_000 });
    await button('Continue').click();
    await box.getByLabel('No other computer is still hosting this workspace').check();
    await shot('real-3-confirm');
    await button('Restore').click();
    // The window is closed while it runs, and the app tells how it went when it is opened again.
    await expect(button('Cancel the restore')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as Page).redcolumn.host.restoreOutcome())?.kind ?? null), { timeout: 300_000 }).toBe('result');
    await page.reload();
    await page.waitForSelector('.menubar');
    await expect(box).toContainText('has been restored.', { timeout: 30_000 });
    await expect(box).toContainText('Alex Example (alex@example.test)');
    await shot('real-4-restored');
    await button('Done').click();

    await button('Workspaces set aside…').click();
    await button('Put back…').click();
    await button('Put it back').click();
    await expect(box.getByRole('status')).toContainText('It has been put back.', { timeout: 120_000 });
    await shot('real-5-put-back');
    await button('Back').click();
    await button('Back to hosting').click();
    await button('Start hosting').click();
    await expect(box).toContainText('Hosting. Only this computer can use it.', { timeout: 120_000 });
    await shot('real-6-hosting-again');
  } finally {
    await started?.close();
    const pgdata = join(data, 'redcolumn-host', 'instance', 'pgdata');
    if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    for (const dir of [bundle, data, profile, drive, papers]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
      } catch (err) {
        console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
});
