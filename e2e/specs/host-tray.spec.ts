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
import { driver } from '../support/driver.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { freePort } from '../support/freePort.ts';
import { descendants, running } from '../support/processes.ts';
import { reapIfKilled } from '../support/reap.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const PG_BIN = process.env.RC_PG_BIN;
const PASSWORD = 'correct horse battery staple';
const run = promisify(execFile);

type Menu = { status: string; actions: { id: string; label: string }[] } | null;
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
      // The window the question belongs to, as it was when asked.
      if (args.length > 1) (globalThis as unknown as { __askedMinimised?: boolean }).__askedMinimised = (args[0] as { isMinimized: () => boolean }).isMinimized();
      return { response: choice, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, response);
const asked = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __asked?: string[] }).__asked ?? []);

const baseWindows = (app: ElectronApplication) => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
/** Waits for the app to have this many windows, and says so when it does not. */
const expectWindows = (app: ElectronApplication, count: number, why: string) => expect.poll(() => windows(app), { message: why, timeout: 30_000 }).toBe(count);
/** The one window there is, once its page is up. */
async function onlyWindow(app: ElectronApplication, why: string): Promise<Page> {
  await expectWindows(app, 1, why);
  await expect.poll(() => app.windows().filter((w) => !w.isClosed()).length, { message: why }).toBe(1);
  return ready(app.windows().find((w) => !w.isClosed())!);
}
const minimise = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());
const minimised = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized());
/** How many holds on the computer's sleep the app has, counted from when this is first called. */
const holds = (app: ElectronApplication) =>
  app.evaluate(({ powerSaveBlocker }) => {
    const g = globalThis as unknown as { __holds?: Set<number> };
    if (!g.__holds) {
      const held = (g.__holds = new Set<number>());
      const { start, stop } = powerSaveBlocker;
      powerSaveBlocker.start = (type) => {
        const id = start.call(powerSaveBlocker, type);
        held.add(id);
        return id;
      };
      powerSaveBlocker.stop = (id) => {
        held.delete(id);
        return stop.call(powerSaveBlocker, id);
      };
    }
    return g.__holds.size;
  });
/** Stands in for electron-updater (updater.ts). */
type Updater = { emit: (event: string, info: unknown) => void; installs: number; missing: boolean; autoInstallOnAppQuit: boolean };
/** The function is handed to the app as it is written, to work on the stand-in there. */
const updater = async <T>(app: ElectronApplication, work: (u: Updater) => T): Promise<T> => {
  const handle = await app.evaluateHandle(() => (globalThis as unknown as { __rcUpdater: Updater }).__rcUpdater);
  try {
    return (await handle.evaluate(work as never)) as T;
  } finally {
    await handle.dispose();
  }
};
const downloaded = (app: ElectronApplication) => updater(app, (u) => u.emit('update-downloaded', { version: '99.0.0' }));
const restartToUpdate = (page: Page) => page.evaluate(() => (window as unknown as { redcolumn: { installUpdate: () => Promise<{ ok: boolean; reason?: string }> } }).redcolumn.installUpdate());

// Hosting that was never opened to the network, which is what these tests leave it.
const RUNNING = expect.objectContaining({ status: 'Hosting. Only this computer can use it.' });
const secondStart = (app: ElectronApplication, ...args: string[]) => app.evaluate(({ app }, argv) => void app.emit('second-instance', {}, ['redcolumn.exe', ...argv], process.cwd()), args);
/** Another copy of the app, started as a program. It hands over to the one running, and ends. */
const secondProcess = (profile: string, env: Record<string, string>, ...args: string[]) =>
  run(createRequire(join(ROOT, 'apps/desktop/package.json'))('electron') as unknown as string, ['.', `--user-data-dir=${profile}`, ...args], {
    cwd: join(ROOT, 'apps/desktop'),
    env: { ...process.env, ...env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile },
    timeout: 60_000,
  });
/** Windows says it may shut down, or that it is, to every window that listens. */
const sessionSays = (app: ElectronApplication, ...events: string[]) =>
  app.evaluate(({ BaseWindow }, names) => {
    for (const win of BaseWindow.getAllWindows()) for (const name of names) (win.emit as (event: string, details: unknown) => void)(name, { reasons: ['shutdown'] });
  }, events);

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
  reapIfKilled([bundle, data, profile], PG_BIN!);
  const env = { RECOLUMN_HOSTING: '1', RECOLUMN_HOST_DIR: bundle, RECOLUMN_HOST_DATA: data, RECOLUMN_HOST_NODE: process.execPath, RECOLUMN_HOST_PG_BIN: PG_BIN!, RECOLUMN_HOST_PORT: String(await freePort()), RECOLUMN_E2E_UPDATER: '1' };
  const pgdata = join(data, 'redcolumn-host', 'instance', 'pgdata');
  let app: ElectronApplication | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });

    app = await launch(profile, env);
    let page = await ready(await app.firstWindow());
    // Not set up: no icon.
    expect(await menu(app)).toBeNull();
    expect(await holds(app)).toBe(0);
    await page.evaluate(() => window.__nb.commands().get('server.host')!.run());
    const dialog = page.getByRole('dialog').filter({ has: page.locator('#host-title') });
    await dialog.getByLabel('I agree to these terms for Microsoft’s files').check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByLabel('Name of this computer').fill('Studio PC');
    await dialog.getByLabel('Your name').fill('Alex Example');
    await dialog.getByLabel('Your email').fill('alex@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByLabel('Password again').fill(PASSWORD);
    // Stands in for PowerShell, which an end-to-end run never reaches: there is no rule, and the
    // question Windows would ask is answered with No. The server must not end up on the network here.
    // The clipboard is stood in for too: whoever runs this keeps theirs.
    await app.evaluate(({ clipboard }) => {
      clipboard.writeText = async (text: string) => void ((globalThis as unknown as { __rcCopied: string }).__rcCopied = text);
      const fake = globalThis as unknown as { __rcAsked: number; __rcPowerShell: (file: string, args: string[]) => Promise<unknown> };
      fake.__rcAsked = 0;
      fake.__rcPowerShell = async (_file, args) => {
        fake.__rcAsked++;
        const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
        return script.includes("'runas'") ? { code: 20, stdout: '', stderr: '' } : { code: 0, stdout: 'none|False|False|False\r\n', stderr: '' };
      };
    });
    await dialog.getByRole('button', { name: 'Set up hosting' }).click();
    // Backups come first, and can be put off.
    await expect(dialog.getByRole('heading', { name: 'Set up backups' })).toBeVisible({ timeout: 300_000 });
    await dialog.getByRole('button', { name: 'Later' }).click();
    // The last step, through the real main process.
    await expect(dialog.getByRole('heading', { name: 'Let others connect' })).toBeVisible({ timeout: 300_000 });
    await expect(dialog).toContainText('Windows Firewall needs a rule for redcolumn.');
    expect(await app.evaluate(() => (globalThis as unknown as { __rcAsked: number }).__rcAsked), 'the stand-in is the one asked').toBeGreaterThan(0);
    await dialog.getByRole('button', { name: 'Allow on this network' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Windows did not get permission, so nothing has changed.');
    await dialog.getByRole('button', { name: 'Copy details for IT' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Copied.');
    const details = await app.evaluate(() => (globalThis as unknown as { __rcCopied: string }).__rcCopied);
    expect(details).toContain(`TCP ${env.RECOLUMN_HOST_PORT}`);
    expect(details).toContain('redcolumn host');
    await dialog.getByRole('button', { name: 'Only this computer for now' }).click();
    await expect(dialog.getByRole('heading', { name: 'Hosting is ready' })).toBeVisible();
    await expect.poll(() => menu(app!)).toEqual(RUNNING);
    expect((await menu(app))!.actions.map((a) => a.id)).toEqual(['open', 'stop', 'quit']);
    await expect.poll(() => holds(app!), { message: 'the computer is held awake while hosting' }).toBe(1);

    // Another language reaches the icon at once.
    await page.evaluate(() => (window as unknown as { redcolumn: { setInterfaceStrings: (s: Record<string, string>) => void } }).redcolumn.setInterfaceStrings({ Quit: 'Beenden' }));
    await expect.poll(async () => (await menu(app!))!.actions.at(-1)!.label, { message: 'the icon is drawn again' }).toBe('Beenden');

    // A question about unsaved changes comes before the one about hosting.
    await page.keyboard.press('Escape');
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as typeof dialog.showOpenDialog;
    }, join(ROOT, 'e2e/fixtures/plan.pdf'));
    await page.evaluate(() => window.__nb.commands().get('file.open')!.run());
    const drawing = driver(page);
    await expect.poll(async () => (await drawing.documents()).length).toBe(1);
    await drawing.tool('rect');
    await drawing.drag([300, 450], [520, 560]);
    await expect.poll(async () => (await drawing.raw()).length).toBe(1);
    await answer(app, 1);
    await click(app, 'quit');
    const save = page.getByRole('dialog', { name: 'Save changes?' });
    await expect(save).toBeVisible();
    expect(await asked(app), 'nothing about hosting until the changes are dealt with').toEqual([]);
    await save.getByRole('button', { name: 'Cancel' }).click();
    await expect(save).toBeHidden();

    // Stopped with a window open, then a start at sign-in finds the app running: hosting starts and
    // the window stays where it was put.
    await click(app, 'stop');
    await expect.poll(() => menu(app!), { timeout: 60_000 }).toBeNull();
    await expect.poll(() => holds(app!), { message: 'sleep is let go once hosting stops' }).toBe(0);
    await minimise(app);
    await secondStart(app, '--hosting');
    await expect.poll(() => menu(app!), { message: 'a second start at sign-in starts hosting', timeout: 120_000 }).toEqual(RUNNING);
    expect(await minimised(app), 'no window is raised').toBe(true);

    // Asked while the window is minimised, the question comes with it in front.
    await answer(app, 1);
    await click(app, 'quit');
    await expect(save).toBeVisible();
    await save.getByRole('button', { name: "Don't Save" }).click();
    await expect.poll(() => asked(app!), { message: 'then the question about hosting' }).toHaveLength(1);
    await minimise(app);
    await click(app, 'quit');
    await expect.poll(() => asked(app!)).toHaveLength(2);
    expect(await app.evaluate(() => (globalThis as unknown as { __askedMinimised?: boolean }).__askedMinimised)).toBe(false);
    await app.evaluate(() => void ((globalThis as unknown as { __asked: string[] }).__asked.length = 0));

    // Restart and update while hosting. Saying no leaves it all as it was.
    const marker = join(profile, 'resume-hosting');
    await downloaded(app);
    await answer(app, 1);
    expect(await restartToUpdate(page)).toEqual({ ok: false, reason: '' });
    expect(await asked(app)).toEqual(['Stop hosting and update? | Nobody else is connected.']);
    expect(await menu(app)).toEqual(RUNNING);
    // An installer that will not start: hosting comes back, and the person is told.
    await updater(app, (u) => void (u.missing = true));
    await answer(app, 0);
    expect(await restartToUpdate(page)).toEqual({ ok: false, reason: 'The update could not be installed.' });
    await expect.poll(() => menu(app!), { message: 'hosting comes back', timeout: 120_000 }).toEqual(RUNNING);
    expect(existsSync(marker)).toBe(false);
    // One that starts: hosting is stopped first, and a note is left for the app it starts.
    await updater(app, (u) => void (u.missing = false));
    expect(await restartToUpdate(page)).toEqual({ ok: true });
    expect(await updater(app, (u) => u.installs)).toBe(1);
    expect(await menu(app), 'hosting is stopped before the installer').toBeNull();
    expect(existsSync(join(pgdata, 'postmaster.pid'))).toBe(false);
    expect(existsSync(marker)).toBe(true);
    await app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
    await expect.poll(() => exited(app!), { timeout: 100_000 }).toBe(true);
    app = await launch(profile, env);
    page = await ready(await app.firstWindow());
    await expect.poll(() => menu(app!), { message: 'hosting resumes after the update', timeout: 120_000 }).toEqual(RUNNING);
    expect(existsSync(marker)).toBe(false);

    // Unsaved changes are asked about before anything of hosting.
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as typeof dialog.showOpenDialog;
    }, join(ROOT, 'e2e/fixtures/plan.pdf'));
    await page.evaluate(() => window.__nb.commands().get('file.open')!.run());
    const again = driver(page);
    await expect.poll(async () => (await again.documents()).length).toBe(1);
    await again.tool('rect');
    await again.drag([300, 450], [520, 560]);
    await expect.poll(async () => (await again.raw()).length).toBe(1);
    await downloaded(app);
    await answer(app, 0);
    expect(await restartToUpdate(page)).toEqual({ ok: false, reason: 'Save or close the documents with unsaved changes first.' });
    expect(await asked(app)).toEqual([]);
    expect(await menu(app)).toEqual(RUNNING);
    await page.evaluate(() => window.__nb.commands().get('file.close')!.run());
    await page.getByRole('dialog', { name: 'Save changes?' }).getByRole('button', { name: "Don't Save" }).click();
    await expect.poll(async () => (await again.documents()).length).toBe(0);

    // The last window closes: the app, the server and the database stay.
    await closeWindow(app);
    await expectWindows(app, 0, 'the last window closes');
    await new Promise((done) => setTimeout(done, 3000));
    expect(exited(app)).toBe(false);
    const hosting = await descendants(pid(app));
    expect(hosting.length).toBeGreaterThan(3);
    expect(existsSync(join(pgdata, 'postmaster.pid'))).toBe(true);

    // Opened again from the icon, then, closed again, by starting the app a second time.
    await click(app, 'open');
    await onlyWindow(app, 'the icon opens a window');

    // The installer's request, from a process of its own, as the installer starts it: hosting
    // stops, the window stays, and a note is left for the next start.
    await secondProcess(profile, env, '--stop-hosting');
    await expect.poll(() => menu(app!), { message: 'the request stops hosting', timeout: 60_000 }).toBeNull();
    await expect.poll(() => existsSync(join(pgdata, 'postmaster.pid')), { timeout: 60_000 }).toBe(false);
    expect(existsSync(marker)).toBe(true);
    expect(await windows(app)).toBe(1);
    // With no window the app, with nothing left to stay for, ends.
    await secondStart(app, '--hosting');
    await expect.poll(() => menu(app!), { timeout: 120_000 }).toEqual(RUNNING);
    await closeWindow(app);
    await expectWindows(app, 0, 'closed again');
    const held = await descendants(pid(app));
    await secondProcess(profile, env, '--stop-hosting');
    await expect.poll(() => exited(app!), { message: 'the app ends', timeout: 100_000 }).toBe(true);
    await expect.poll(() => running(held), { timeout: 30_000 }).toEqual([]);
    // Not running: the request ends at once and starts nothing. Then hosting comes back with the app.
    await secondProcess(profile, env, '--stop-hosting');
    expect(existsSync(join(pgdata, 'postmaster.pid'))).toBe(false);
    expect(existsSync(marker), 'left for the next real start').toBe(true);
    app = await launch(profile, env);
    page = await ready(await app.firstWindow());
    await expect.poll(() => menu(app!), { message: 'hosting resumes', timeout: 120_000 }).toEqual(RUNNING);
    expect(existsSync(marker)).toBe(false);
    await closeWindow(app);
    await expectWindows(app, 0, 'closed again');
    await secondStart(app);
    await onlyWindow(app, 'a second start opens a window');
    await closeWindow(app);
    await expectWindows(app, 0, 'closed again');

    // Quit asks; keeping on hosting changes nothing.
    await answer(app, 1);
    await click(app, 'quit');
    await expect.poll(() => asked(app!)).toEqual(['Stop hosting and quit? | Nobody else is connected.']);
    expect(exited(app)).toBe(false);
    await answer(app, 0);
    const all = await descendants(pid(app));
    await click(app, 'quit');
    // The server and the database take a moment to stop, and the icon says so meanwhile.
    await expect.poll(() => menu(app!), { intervals: [50] }).toEqual({ status: 'Stopping…', actions: [] });
    await expect.poll(() => exited(app!), { timeout: 100_000 }).toBe(true);
    await expect.poll(() => running(all), { timeout: 30_000 }).toEqual([]);
    expect(existsSync(join(pgdata, 'postmaster.pid'))).toBe(false);

    // Started with hosting not running: closing the window quits.
    app = await launch(profile, env);
    await ready(await app.firstWindow());
    await closeWindow(app);
    await expect.poll(() => exited(app!), { timeout: 30_000 }).toBe(true);

    // As the login item starts it: no window, hosting starts.
    app = await launch(profile, env, ['--hosting']);
    await expect.poll(() => menu(app!), { timeout: 120_000 }).toEqual(RUNNING);
    expect(await windows(app)).toBe(0);
    await expect.poll(() => baseWindows(app!), { message: 'a window that is never shown listens for Windows' }).toBe(1);
    // A shutdown that is called off: hosting stops, and comes back after the wait.
    await sessionSays(app, 'query-session-end');
    await expect.poll(() => existsSync(join(pgdata, 'postmaster.pid')), { timeout: 60_000 }).toBe(false);
    await expect.poll(() => menu(app!), { message: 'hosting comes back', timeout: 150_000, intervals: [2000] }).toEqual(RUNNING);
    const started = await descendants(pid(app));
    // Windows says the session is ending, to the window that is there for that: nothing is asked.
    await answer(app, 1);
    await sessionSays(app, 'query-session-end', 'session-end');
    expect(await updater(app, (u) => u.autoInstallOnAppQuit), 'no installer runs as Windows closes').toBe(false);
    await expect.poll(() => existsSync(join(pgdata, 'postmaster.pid')), { timeout: 60_000 }).toBe(false);
    expect(exited(app)).toBe(false);
    await app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
    await expect.poll(() => exited(app!), { timeout: 100_000 }).toBe(true);
    await expect.poll(() => running(started), { timeout: 30_000 }).toEqual([]);

    // Stopped from the icon just as Windows asks, with no window: once the wait is over the app,
    // with nothing to stay for, ends.
    app = await launch(profile, env, ['--hosting']);
    await expect.poll(() => menu(app!), { timeout: 120_000 }).toEqual(RUNNING);
    await app.evaluate(({ BaseWindow }) => {
      (globalThis as unknown as { __rcTray: Tray }).__rcTray.click('stop');
      // The stop is under way, and the question has not been answered by Windows.
      setImmediate(() => BaseWindow.getAllWindows().forEach((win) => (win.emit as (event: string, details: unknown) => void)('query-session-end', { reasons: ['shutdown'] })));
    });
    await expect.poll(() => exited(app!), { message: 'no icon is left saying Stopping', timeout: 150_000, intervals: [2000] }).toBe(true);
  } finally {
    // Only this test's own app and database.
    if (app && !exited(app)) kill(app);
    if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    remove([bundle, data, profile]);
  }
});
