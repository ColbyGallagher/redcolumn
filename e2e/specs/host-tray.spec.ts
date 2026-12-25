// Hosting and the life of the app, end to end (Windows desktop only): closing the window keeps
// hosting in the notification area, quitting asks first and leaves nothing running, and a start at
// sign-in has no window. The notification area itself cannot be reached from a test, so the app hands
// an unpackaged e2e run its menu (host/lifecycleGlue.ts). The tests with a server are skipped unless
// RC_PG_BIN names a folder of PostgreSQL 17 programs.
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const PG_BIN = process.env.RC_PG_BIN;
const PASSWORD = 'correct horse battery staple';
const run = promisify(execFile);

type Menu = { status: string; actions: { id: string }[] } | null;
type Tray = { model: () => Menu; click: (id: string) => void };

/** Kept from the launch: Playwright forgets an app that has ended. */
const procs = new WeakMap<ElectronApplication, ChildProcess>();

async function launch(profile: string, extra: Record<string, string> = {}, args: string[] = []) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, ...args],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '', RECOLUMN_HOSTING: '', ...extra },
  });
  procs.set(app, app.process());
  return app;
}

async function ready(page: Page): Promise<Page> {
  await page.waitForSelector('.menubar', { timeout: 30_000 });
  await page.waitForFunction(() => !!window.__nb?.commands);
  return page;
}

const menu = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __rcTray?: Tray }).__rcTray?.model() ?? null);
const click = (app: ElectronApplication, id: string) => app.evaluate((_electron, action) => (globalThis as unknown as { __rcTray: Tray }).__rcTray.click(action), id);
const windows = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
const closeWindow = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => void setImmediate(() => BrowserWindow.getAllWindows()[0]!.close()));

/** Answers every question with the button at `response`, and keeps what was asked. */
const answer = (app: ElectronApplication, response: number) =>
  app.evaluate(({ dialog }, choice) => {
    const asked = ((globalThis as unknown as { __asked?: string[] }).__asked ??= []);
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args[args.length - 1] as { message: string; detail?: string };
      asked.push(`${options.message} | ${options.detail?.split('\n')[0]}`);
      return { response: choice, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, response);
const asked = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __asked?: string[] }).__asked ?? []);

/** The processes started by `pid`, and by those, as Windows lists them now. */
async function descendants(pid: number): Promise<number[]> {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { maxBuffer: 4 * 1024 * 1024 });
  const rows = stdout.trim().split(/\r?\n/).map((line) => line.split(' ').map(Number) as [number, number]);
  const found = [pid];
  for (let i = 0; i < found.length; i++) for (const [child, parent] of rows) if (parent === found[i] && !found.includes(child)) found.push(child);
  return found;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exited = (app: ElectronApplication) => procs.get(app)!.exitCode !== null;
const pid = (app: ElectronApplication) => procs.get(app)!.pid!;
const kill = (app: ElectronApplication) => void procs.get(app)!.kill();

function remove(dirs: string[]) {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
    } catch (err) {
      console.warn(`Could not remove a test folder: ${(err as Error).message}`);
    }
  }
}

test.beforeEach(() => {
  test.skip(test.info().project.name !== 'desktop', 'the desktop app');
});

test('with hosting not offered, closing the window quits, and --hosting leaves nothing behind', async () => {
  const profile = makeTempDir('rc-e2e-tray-');
  let app: ElectronApplication | null = null;
  try {
    app = await launch(profile);
    await ready(await app.firstWindow());
    expect(await menu(app)).toBeNull();
    await closeWindow(app);
    await expect.poll(() => exited(app!), { timeout: 30_000 }).toBe(true);

    // What a login item left from a build that offered hosting would do.
    const binary = createRequire(join(ROOT, 'apps/desktop/package.json'))('electron') as unknown as string;
    await run(binary, ['.', `--user-data-dir=${profile}`, '--hosting'], { cwd: join(ROOT, 'apps/desktop'), env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, RECOLUMN_HOSTING: '' }, timeout: 60_000 });
  } finally {
    if (app && !exited(app)) kill(app);
    remove([profile]);
  }
});

test('closing the window keeps hosting, quitting asks and leaves no process, and a sign-in start has no window', async () => {
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only');
  test.skip(!PG_BIN || !existsSync(join(PG_BIN, 'pg_ctl.exe')), 'RC_PG_BIN does not name a folder of PostgreSQL 17 programs');
  test.setTimeout(600_000);

  const bundle = makeTempDir('rc-e2e-bundle-');
  const data = makeTempDir('rc-e2e-hostdata-');
  const profile = makeTempDir('rc-e2e-tray-');
  const env = { RECOLUMN_HOSTING: '1', RECOLUMN_HOST_DIR: bundle, RECOLUMN_HOST_DATA: data, RECOLUMN_HOST_NODE: process.execPath, RECOLUMN_HOST_PG_BIN: PG_BIN! };
  const pgdata = join(data, 'redcolumn-host', 'instance', 'pgdata');
  let app: ElectronApplication | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });

    app = await launch(profile, env);
    let page = await ready(await app.firstWindow());
    // Not set up: no icon.
    expect(await menu(app)).toBeNull();
    await page.evaluate(() => window.__nb.commands().get('server.host')!.run());
    const dialog = page.getByRole('dialog').filter({ has: page.locator('#host-title') });
    await dialog.getByLabel('I agree to these terms for Microsoft’s files').check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByLabel('Name of this computer').fill('Studio PC');
    await dialog.getByLabel('Your name').fill('Alex Example');
    await dialog.getByLabel('Your email').fill('alex@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByLabel('Password again').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Set up hosting' }).click();
    await expect(dialog.getByRole('heading', { name: 'Hosting is ready' })).toBeVisible({ timeout: 300_000 });
    await expect.poll(() => menu(app!)).toEqual(expect.objectContaining({ status: 'Hosting. Nobody else is connected yet.' }));
    expect((await menu(app))!.actions.map((a) => a.id)).toEqual(['open', 'stop', 'quit']);

    // The last window closes: the app, the server and the database stay.
    await closeWindow(app);
    await expect.poll(() => windows(app!)).toBe(0);
    await new Promise((done) => setTimeout(done, 3000));
    expect(exited(app)).toBe(false);
    const running = await descendants(pid(app));
    expect(running.length).toBeGreaterThan(3);
    expect(existsSync(join(pgdata, 'postmaster.pid'))).toBe(true);

    // Opened again from the icon, then, closed again, by starting the app a second time.
    let next = app.waitForEvent('window');
    await click(app, 'open');
    await ready(await next);
    await closeWindow(app);
    await expect.poll(() => windows(app!)).toBe(0);
    next = app.waitForEvent('window');
    await app.evaluate(({ app }) => void app.emit('second-instance', {}, ['redcolumn.exe'], process.cwd()));
    page = await ready(await next);
    await closeWindow(app);
    await expect.poll(() => windows(app!)).toBe(0);

    // Quit asks; keeping on hosting changes nothing.
    await answer(app, 1);
    await click(app, 'quit');
    await expect.poll(() => asked(app!)).toEqual(['Stop hosting and quit? | Nobody else is connected.']);
    expect(exited(app)).toBe(false);
    await answer(app, 0);
    const all = await descendants(pid(app));
    await click(app, 'quit');
    await expect.poll(() => exited(app!), { timeout: 100_000 }).toBe(true);
    await expect.poll(() => all.filter(alive), { timeout: 30_000 }).toEqual([]);
    expect(existsSync(join(pgdata, 'postmaster.pid'))).toBe(false);

    // Started with hosting not running: closing the window quits.
    app = await launch(profile, env);
    await ready(await app.firstWindow());
    await closeWindow(app);
    await expect.poll(() => exited(app!), { timeout: 30_000 }).toBe(true);

    // As the login item starts it: no window, hosting starts.
    app = await launch(profile, env, ['--hosting']);
    await expect.poll(() => menu(app!), { timeout: 120_000 }).toEqual(expect.objectContaining({ status: 'Hosting. Nobody else is connected yet.' }));
    expect(await windows(app)).toBe(0);
    const started = await descendants(pid(app));
    // Windows says the session is ending, to the window that is there for that: nothing is asked.
    await answer(app, 1);
    await app.evaluate(({ BaseWindow }) => {
      for (const win of BaseWindow.getAllWindows()) {
        win.emit('query-session-end', { reasons: ['shutdown'] });
        win.emit('session-end', { reasons: ['shutdown'] });
      }
    });
    await expect.poll(() => existsSync(join(pgdata, 'postmaster.pid')), { timeout: 60_000 }).toBe(false);
    expect(exited(app)).toBe(false);
    await app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
    await expect.poll(() => exited(app!), { timeout: 100_000 }).toBe(true);
    await expect.poll(() => started.filter(alive), { timeout: 30_000 }).toEqual([]);
  } finally {
    // Only this test's own app and database.
    if (app && !exited(app)) kill(app);
    if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    remove([bundle, data, profile]);
  }
});
