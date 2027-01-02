// Host on This Computer, end to end (Windows desktop only): one app sets hosting up with the real
// server and PostgreSQL programs, signs in to it, makes a project and an invite, and a second app
// with a profile of its own joins. Skipped unless RC_PG_BIN names a folder of PostgreSQL 17
// programs. The server listens on this computer only, so the address it gives out is `studio-pc`
// (RECOLUMN_HOST_ADDRESS, which a packaged app ignores), and the second app is told that is 127.0.0.1.
import { execFile } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { freePort } from '../support/freePort.ts';
import { reapIfKilled } from '../support/reap.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const PG_BIN = process.env.RC_PG_BIN;
const HOST = 'studio-pc';
const PASSWORD = 'correct horse battery staple';
const run = promisify(execFile);

/** The app on this profile folder, told where `studio-pc` is. */
async function launch(profile: string, extra: Record<string, string> = {}) {
  const app = await electron.launch({
    cwd: join(ROOT, 'apps/desktop'),
    args: ['.', `--user-data-dir=${profile}`, `--host-resolver-rules=MAP ${HOST} 127.0.0.1`],
    env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: '', RECOLUMN_HOSTING: '', ...extra },
  });
  // The main process asks which key the computer has through Node, which has its own name lookup.
  await app.evaluate((_electron, host) => {
    const dns = process.getBuiltinModule('node:dns');
    const lookup = dns.lookup;
    dns.lookup = ((name: string, ...rest: unknown[]) => (lookup as (...args: unknown[]) => void)(name === host ? '127.0.0.1' : name, ...rest)) as typeof dns.lookup;
  }, HOST);
  const page = await app.firstWindow();
  await page.waitForSelector('.menubar', { timeout: 30_000 });
  await page.waitForFunction(() => !!window.__nb?.commands);
  /** Quits as a person would, so that hosting stops the server and the database. */
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const proc = app.process();
    if (proc.exitCode !== null) return;
    const exited = new Promise<void>((done) => proc.once('exit', () => done()));
    // A quit while hosting asks first (host-tray.spec.ts has that question's own test).
    await app.evaluate(({ app, dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox;
      setImmediate(() => app.quit());
    }).catch(() => {});
    await Promise.race([exited, new Promise((done) => setTimeout(done, 60_000))]);
    if (proc.exitCode === null) proc.kill();
  };
  return { app, page, close };
}

const command = (page: Page, id: string) => page.evaluate((c) => window.__nb.commands().get(c)!.run(), id);
const hosting = (page: Page) => page.getByRole('dialog').filter({ has: page.locator('#host-title') });

/** Ends this app's sign-in to the server it is on, which leaves the sign-in screen. */
async function signOut(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { servers } = (window as unknown as { redcolumn: { servers: { list(): Promise<{ servers: { hostId?: string }[] }>; signOut(name: string): Promise<unknown> } } }).redcolumn;
    const { hostId } = (await servers.list()).servers.find((s) => s.hostId)!;
    await servers.signOut(`host:${hostId}`);
  });
  await page.reload();
  await page.waitForSelector('.menubar', { timeout: 30_000 });
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.RC_E2E_SHOTS;
  await page.screenshot({ path: dir ? join(dir, `${name}.png`) : test.info().outputPath(`${name}.png`) });
}

/** The window in the light theme and in a dark one, whichever this app is set to. */
async function shotInBothThemes(page: Page, name: string): Promise<void> {
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const put = (id: string | undefined) => page.evaluate((to) => (document.documentElement.dataset.theme = to), id);
  const before = await theme();
  for (const [scheme, id] of [['light', 'light'], ['dark', 'graphite']] as const) {
    await put(id);
    await shot(page, `${name}-${scheme}`);
  }
  await put(before);
}

test('this computer hosts, its app signs in by itself, and a second app joins from an invite', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosting belongs to the desktop app');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only');
  test.skip(!PG_BIN || !existsSync(join(PG_BIN, 'pg_ctl.exe')), 'RC_PG_BIN does not name a folder of PostgreSQL 17 programs');
  test.setTimeout(600_000);

  const bundle = makeTempDir('rc-e2e-bundle-');
  const data = makeTempDir('rc-e2e-hostdata-');
  const hostProfile = makeTempDir('rc-e2e-host-');
  const guestProfile = makeTempDir('rc-e2e-guest-');
  reapIfKilled([bundle, data, hostProfile, guestProfile], PG_BIN!);
  const port = await freePort();
  const env = {
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: bundle,
    RECOLUMN_HOST_DATA: data,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_PG_BIN: PG_BIN!,
    RECOLUMN_HOST_ADDRESS: HOST,
    RECOLUMN_HOST_PORT: String(port),
  };
  let host: Awaited<ReturnType<typeof launch>> | null = null;
  let guest: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });

    host = await launch(hostProfile, env);
    let page = host.page;
    await command(page, 'server.host');
    let dialog = hosting(page);
    await dialog.getByLabel('I agree to these terms for Microsoft’s files').check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByLabel('Name of this computer').fill('Studio PC');
    await dialog.getByLabel('Your name').fill('Alex Example');
    await dialog.getByLabel('Your email').fill('alex@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByLabel('Password again').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Set up hosting' }).click();
    // Backups come first, and can be put off.
    await expect(dialog.getByRole('heading', { name: 'Set up backups' })).toBeVisible({ timeout: 300_000 });
    await dialog.getByRole('button', { name: 'Later' }).click();
    await expect(dialog.getByRole('heading', { name: 'Hosting is ready' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Invite people' })).toBeVisible({ timeout: 60_000 });
    await expect(dialog.getByRole('button', { name: 'Create a project' })).toBeVisible();
    await shot(page, 'host-1-ready');

    // The page reloads once to reach the new server, then goes on to the project form.
    await dialog.getByRole('button', { name: 'Invite people' }).click();
    await expect(page.getByText('Invitations are made for a project. Create one, then invite people to it.')).toBeVisible({ timeout: 60_000 });
    await page.getByLabel('Project name').fill('Kestrel Road');
    await shot(page, 'host-2-new-project');
    await page.getByRole('button', { name: 'Create project' }).click();
    const members = page.getByRole('dialog', { name: 'Members' });
    await members.getByLabel('Email (optional for link-only invite)').fill('sam@example.test');
    // “Only this computer for now”, chosen earlier, no longer holds once someone is invited.
    const onlyHere = () => page.evaluate(() => localStorage.getItem('redcolumn.hosting.onlyThisComputer'));
    await page.evaluate(() => localStorage.setItem('redcolumn.hosting.onlyThisComputer', '1'));
    await members.getByRole('button', { name: 'Create invite link' }).click();
    await expect.poll(onlyHere).toBeNull();
    const field = members.getByLabel('Shareable single-use invite link');
    await expect(field).toHaveValue(/^redcolumn:\/\/join\/\?v=1&k=[A-Za-z0-9_-]+&a=studio-pc:\d+&t=[A-Za-z0-9_-]+$/);
    const link = await field.inputValue();
    await members.getByRole('button', { name: 'Close' }).first().click();

    // The host's own app is not counted among the people connected, and nothing on this computer is
    // another device.
    await command(page, 'server.host');
    dialog = hosting(page);
    await expect(dialog.getByRole('status')).toHaveText('Hosting. Waiting for the first person to connect.');
    await expect(dialog).not.toContainText('This app is not signed in to it.');
    await shot(page, 'host-3-status');
    await page.keyboard.press('Escape');

    guest = await launch(guestProfile);
    const join = guest.page.getByRole('dialog');
    await guest.app.evaluate(({ app }, url) => void app.emit('open-url', { preventDefault: () => {} }, url), link);
    await join.getByRole('button', { name: 'Join', exact: true }).click();
    await join.getByLabel('Name').fill('Sam Example', { timeout: 60_000 });
    await join.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await join.getByRole('button', { name: 'Create account and join' }).click();
    await join.getByRole('button', { name: 'Reload to finish' }).click({ timeout: 60_000 });
    await expect(guest.page.getByRole('region', { name: 'Documents in Kestrel Road' })).toBeVisible({ timeout: 60_000 });
    await shot(guest.page, 'guest-1-joined');

    // Only the host creates projects, until they say that others may.
    const guestPanel = guest.page.locator('.panel.side');
    if (!(await guestPanel.getByRole('button', { name: 'Refresh' }).isVisible())) await guest.page.getByRole('button', { name: /^Collaborate/ }).first().click();
    await expect(guestPanel.getByRole('button', { name: 'Refresh' })).toBeVisible();
    await expect(guestPanel.locator('.server-project-list')).toContainText('Kestrel Road');
    await expect(guestPanel.getByRole('button', { name: 'New project' })).toHaveCount(0);
    await shot(guest.page, 'guest-2-no-new-project');

    await command(page, 'server.host');
    dialog = hosting(page);
    const others = dialog.getByRole('checkbox', { name: 'Let other people create projects on this server' });
    await expect(others).not.toBeChecked();
    await others.click();
    await expect(others).toBeChecked();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await shotInBothThemes(page, 'host-6-others-may');
    await page.keyboard.press('Escape');

    await guestPanel.getByRole('button', { name: 'Refresh' }).click();
    await expect(guestPanel.getByRole('button', { name: 'New project' })).toBeVisible();
    await shot(guest.page, 'guest-3-new-project');

    // A forgotten password on someone else's server is for them to reset.
    await signOut(guest.page);
    await guest.page.getByRole('button', { name: 'Forgot your password?' }).click();
    await expect(guest.page.getByText('Ask the person who hosts or runs this server to reset it.')).toBeVisible();
    await expect(hosting(guest.page)).toHaveCount(0);
    await guest.close();

    // A later run of the host's app: once hosting is started, the app is signed in without asking.
    await host.close();
    host = await launch(hostProfile, env);
    page = host.page;
    await command(page, 'server.host');
    dialog = hosting(page);
    await dialog.getByRole('button', { name: 'Start hosting' }).click();
    await expect(dialog.getByRole('status').first()).toHaveText('Hosting. Waiting for the first person to connect.', { timeout: 120_000 });
    await expect(dialog.getByText('Signing this app in to it…')).toHaveCount(0, { timeout: 60_000 });
    await expect(dialog).not.toContainText('This app is not signed in to it.');
    // The choice is kept, and can be taken back.
    const kept = dialog.getByRole('checkbox', { name: 'Let other people create projects on this server' });
    await expect(kept).toBeChecked();
    await kept.click();
    await expect(kept).not.toBeChecked();
    await shotInBothThemes(page, 'host-7-only-the-host');
    await shot(page, 'host-4-started-again');
    // The page opened before the server was up, on its saved copy, and catches up by itself.
    await page.keyboard.press('Escape');
    await expect(page.getByText('Signed in as Alex Example')).toBeVisible();
    // Sooner than the page's own next try, which is 15 seconds after the last.
    await expect(page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0, { timeout: 5_000 });
    await shot(page, 'host-5-reconnected');
    // With a server chosen, the panel still leads to joining another and to hosting.
    const panel = page.locator('.panel.side');
    await expect(panel.getByRole('button', { name: 'Join a Shared Workspace…' })).toBeVisible();
    // Once this computer's own server is listed, the way to hosting is named for it, under its projects.
    await expect(panel.getByRole('button', { name: 'Hosting on this computer' })).toBeVisible();

    // With a drawing from a project in front, the window is closed and opened again from the
    // notification area. The drawing is not opened again, as after a restart, and a tab is selected.
    await panel.locator('.server-project-row', { hasText: 'Kestrel Road' }).click();
    const documents = page.getByRole('region', { name: 'Documents in Kestrel Road' });
    await documents.getByTestId('add-pdf-input').setInputFiles(resolve(ROOT, 'e2e/fixtures/plan.pdf'));
    await documents.getByRole('button', { name: 'Open', exact: true }).click({ timeout: 60_000 });
    await expect(page.locator('.doc-tab:not(.view-tab)')).toHaveAttribute('aria-selected', 'true');
    await host.app.evaluate(({ BrowserWindow }) => void setImmediate(() => BrowserWindow.getAllWindows()[0]!.close()));
    const open = () => host!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    await expect.poll(open, { message: 'the last window closes', timeout: 30_000 }).toBe(0);
    const reopened = host.app.waitForEvent('window');
    await host.app.evaluate(() => (globalThis as unknown as { __rcTray: { click(id: string): void } }).__rcTray.click('open'));
    page = await reopened;
    await page.waitForSelector('.menubar', { timeout: 30_000 });
    await expect(page.locator('.doc-tab.view-tab', { hasText: 'Kestrel Road' })).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await expect(page.getByRole('region', { name: 'Documents in Kestrel Road' })).toBeVisible();
    await expect(page.locator('.doc-tab:not(.view-tab)')).toHaveCount(0);
    await shot(page, 'host-9-opened-again');

    // For this computer's own server, a forgotten password opens the hosting window at the accounts.
    await signOut(page);
    await page.getByRole('button', { name: 'Forgot your password?' }).click();
    await expect(hosting(page).getByRole('button', { name: 'Reset password for alex@example.test' })).toBeVisible();
    await shot(page, 'host-8-forgotten-password');
  } finally {
    await guest?.close();
    await host?.close();
    // Only if quitting left this test's own database running.
    const pgdata = join(data, 'redcolumn-host', 'instance', 'pgdata');
    if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    for (const dir of [bundle, data, hostProfile, guestProfile]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
      } catch (err) {
        console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
});

test('the Collaborate panel follows who this app is signed in as from the hosting window, and hosting again', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosting belongs to the desktop app');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only');
  test.skip(!PG_BIN || !existsSync(join(PG_BIN, 'pg_ctl.exe')), 'RC_PG_BIN does not name a folder of PostgreSQL 17 programs');
  test.setTimeout(600_000);

  const bundle = makeTempDir('rc-e2e-bundle-');
  const data = makeTempDir('rc-e2e-hostdata-');
  const profile = makeTempDir('rc-e2e-host-');
  reapIfKilled([bundle, data, profile], PG_BIN!);
  const env = {
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: bundle,
    RECOLUMN_HOST_DATA: data,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_PG_BIN: PG_BIN!,
    RECOLUMN_HOST_ADDRESS: HOST,
    RECOLUMN_HOST_PORT: String(await freePort()),
  };
  let host: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
    host = await launch(profile, env);
    const { page } = host;
    const box = hosting(page);
    const button = (name: string) => box.getByRole('button', { name, exact: true });
    const panel = page.locator('.panel.side');
    // Marks this load of the page, to tell whether it has been loaded again since.
    const mark = () => page.evaluate(() => void ((window as unknown as { marked?: true }).marked = true));
    const marked = () => page.evaluate(() => !!(window as unknown as { marked?: true }).marked);
    /** The panel, which may still be on its way up after a load: its button closes it again where it is open. */
    const showProjects = () =>
      expect(panel.getByRole('button', { name: 'Refresh' }))
        .toBeVisible()
        .catch(() => page.getByRole('button', { name: /^Collaborate/ }).first().click());
    const signedIn = async (name: string, email: string) => {
      await expect(panel.getByText(`Signed in as ${name} (${email})`)).toBeVisible({ timeout: 60_000 });
      await expect(panel.getByRole('button', { name: 'New project' }).first()).toBeVisible();
    };
    const fill = async (email: string) => {
      await box.getByLabel('Your email').fill(email);
      await box.getByLabel('Password', { exact: true }).fill(PASSWORD);
    };
    /** Signed out in the panel, then hosting stopped, so that the next start asks for the account. */
    const signOutAndStop = async () => {
      await panel.getByRole('button', { name: 'Sign out' }).click();
      await expect(panel.getByRole('heading', { name: 'Sign in to Studio PC' })).toBeVisible({ timeout: 30_000 });
      await mark();
      await command(page, 'server.host');
      // The window asks for the sign-in again. Put off, this computer's group says so and leads to it.
      await expect(box.getByRole('heading', { name: 'Sign this app in' })).toBeVisible();
      await button('Not now').click();
      await expect(panel.getByRole('heading', { name: 'Sign in to Studio PC' })).toBeVisible();
      await button('Stop hosting').click();
      // The question before stopping.
      await button('Stop hosting').click();
      await button('Start hosting').click();
    };
    const closeOnceHosting = async () => {
      await expect(box.getByRole('status').first()).toContainText('Hosting.', { timeout: 120_000 });
      await expect(box.getByText('Signing this app in to it…')).toHaveCount(0, { timeout: 60_000 });
      expect(await marked()).toBe(true);
      await page.keyboard.press('Escape');
    };

    // First setup.
    await command(page, 'server.host');
    await box.getByLabel('I agree to these terms for Microsoft’s files').check();
    await button('Continue').click();
    await box.getByLabel('Name of this computer').fill('Studio PC');
    await box.getByLabel('Your name').fill('Alex Example');
    await fill('alex@example.test');
    await box.getByLabel('Password again').fill(PASSWORD);
    await mark();
    await button('Set up hosting').click();
    await expect(box.getByRole('heading', { name: 'Set up backups' })).toBeVisible({ timeout: 300_000 });
    await button('Later').click();
    await expect(button('Create a project')).toBeVisible({ timeout: 60_000 });
    // Not loaded again behind the window; once it closes, it is, with nothing to press.
    expect(await marked()).toBe(true);
    await page.keyboard.press('Escape');
    await showProjects();
    await signedIn('Alex Example', 'alex@example.test');
    expect(await marked()).toBe(false);
    await panel.getByRole('button', { name: 'New project' }).first().click();
    await panel.getByLabel('Project name').fill('Kestrel Road');
    await panel.getByRole('button', { name: 'Create project' }).click();
    await expect(panel.getByRole('button', { name: 'Kestrel Road' })).toBeVisible({ timeout: 60_000 });

    // Started with a typed account, by a window already on the server.
    await signOutAndStop();
    await fill('alex@example.test');
    await button('Continue').click();
    await closeOnceHosting();
    await signedIn('Alex Example', 'alex@example.test');
    expect(await marked()).toBe(true);

    // As another account: nothing of the earlier person's is left, here or in the chooser.
    await signOutAndStop();
    await button('Create a new account').click();
    await box.getByLabel('Your name').fill('Kim Example');
    await fill('kim@example.test');
    await box.getByLabel('Password again').fill(PASSWORD);
    await button('Create account').click();
    await closeOnceHosting();
    await signedIn('Kim Example', 'kim@example.test');
    // A new account is an admin, listed the project but not on it: the row is Kim’s reading of it.
    await expect(panel.getByRole('button', { name: 'Kestrel Road' })).toBeDisabled();
    await expect(page.getByText('alex@example.test')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Choose a server…' }).click();
    const chooser = page.getByRole('dialog', { name: 'Choose a server' });
    await expect(chooser).toContainText('kim@example.test');
    await expect(chooser).not.toContainText('alex@example.test');
    await page.keyboard.press('Escape');

    // A forgotten password, on the sign-in screen reached from this computer's group while another
    // server is chosen: the hosting window at the accounts, and the panel signed in afterwards.
    await panel.getByRole('button', { name: 'Sign out' }).click();
    await expect(panel.getByRole('heading', { name: 'Sign in to Studio PC' })).toBeVisible({ timeout: 30_000 });
    const other = `http://127.0.0.1:${await freePort()}`;
    await page.evaluate(async (address) => {
      const { servers } = (window as unknown as { redcolumn: { servers: { add(a: string): Promise<unknown>; select(a: string): Promise<unknown> } } }).redcolumn;
      await servers.add(address);
      await servers.select(address);
    }, other);
    await page.reload();
    await page.waitForSelector('.menubar', { timeout: 30_000 });
    await showProjects();
    await panel.getByRole('button', { name: 'Sign in to Studio PC' }).click();
    await page.locator('.connect-screen').getByRole('button', { name: 'Forgot your password?' }).click();
    await button('Reset password for alex@example.test').click();
    await box.getByLabel('New password', { exact: true }).fill(PASSWORD);
    await box.getByLabel('New password again').fill(PASSWORD);
    await button('Reset password').click();
    await expect(box.getByText('Signing this app in to it…')).toHaveCount(0, { timeout: 60_000 });
    await page.keyboard.press('Escape');
    await signedIn('Alex Example', 'alex@example.test');
    await expect(panel.getByRole('button', { name: 'Kestrel Road' })).toBeVisible();

    // Hosting removed, the data kept, and hosted again in a page that never had the server.
    await command(page, 'server.host');
    await button('Stop hosting on this computer…').click();
    await button('Stop hosting here').click();
    await expect(box.getByRole('status')).toHaveText('This computer no longer hosts. The data is kept here.', { timeout: 120_000 });
    await expect(panel.getByRole('region', { name: /^Studio PC/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.reload();
    await page.waitForSelector('.menubar', { timeout: 30_000 });
    await mark();
    await command(page, 'server.host');
    await button('Host that data again').click();
    await fill('alex@example.test');
    await button('Continue').click();
    await closeOnceHosting();
    await showProjects();
    await expect(panel.getByRole('region', { name: /^Studio PC/ })).toHaveCount(1, { timeout: 60_000 });
    // Loaded again by itself, once.
    await expect.poll(marked, { timeout: 30_000 }).toBe(false);
    await expect(panel.getByRole('button', { name: 'Reload now' })).toHaveCount(0);
  } finally {
    await host?.close();
    const pgdata = join(data, 'redcolumn-host', 'instance', 'pgdata');
    if (existsSync(join(pgdata, 'postmaster.pid'))) await run(join(PG_BIN!, 'pg_ctl.exe'), ['stop', '-D', pgdata, '-m', 'fast']).catch(() => {});
    for (const dir of [bundle, data, profile]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
      } catch (err) {
        console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
});

test('an update with no backup folder waits for one, then finishes and signs in with what was typed', async () => {
  test.skip(test.info().project.name !== 'desktop', 'hosting belongs to the desktop app');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only');
  test.skip(!PG_BIN || !existsSync(join(PG_BIN, 'pg_ctl.exe')), 'RC_PG_BIN does not name a folder of PostgreSQL 17 programs');
  test.setTimeout(600_000);

  const bundle = makeTempDir('rc-e2e-bundle-');
  const data = makeTempDir('rc-e2e-hostdata-');
  const profile = makeTempDir('rc-e2e-host-');
  const drive = makeTempDir('rc-e2e-drive-');
  reapIfKilled([bundle, data, profile, drive], PG_BIN!);
  const env = {
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: bundle,
    RECOLUMN_HOST_DATA: data,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_PG_BIN: PG_BIN!,
    RECOLUMN_HOST_ADDRESS: HOST,
    RECOLUMN_HOST_PORT: String(await freePort()),
  };
  let host: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await run(process.execPath, ['apps/desktop/scripts/build-host.mjs', `--out=${bundle}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
    // The data is set up by the version before review sessions: its server has no migration 0014.
    const added = join(bundle, 'migrations', '0014_review_sessions.sql');
    renameSync(added, join(drive, 'held.sql'));

    host = await launch(profile, env);
    let page = host.page;
    await command(page, 'server.host');
    let dialog = hosting(page);
    await dialog.getByLabel('I agree to these terms for Microsoft’s files').check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByLabel('Name of this computer').fill('Studio PC');
    await dialog.getByLabel('Your name').fill('Alex Example');
    await dialog.getByLabel('Your email').fill('alex@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByLabel('Password again').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Set up hosting' }).click();
    await dialog.getByRole('button', { name: 'Later' }).click({ timeout: 300_000 });
    await expect(dialog.getByRole('button', { name: 'Create a project' })).toBeVisible({ timeout: 60_000 });
    // Something to lose, so that an update needs its backup.
    await dialog.getByRole('button', { name: 'Create a project' }).click();
    await page.getByLabel('Project name').fill('Kestrel Road');
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page.getByRole('region', { name: 'Documents in Kestrel Road' })).toBeVisible({ timeout: 60_000 });
    await signOut(page);
    await host.close();

    // The next version of the app brings the migration that this data has not had.
    renameSync(join(drive, 'held.sql'), added);
    host = await launch(profile, env);
    page = host.page;
    await host.app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
    }, drive);
    await command(page, 'server.host');
    dialog = hosting(page);
    await dialog.getByRole('button', { name: 'Start hosting' }).click();
    await dialog.getByLabel('Your email').fill('alex@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    const update = dialog.getByRole('listitem').filter({ hasText: 'Update your data' });
    await expect(update).toContainText('needs your attention', { timeout: 120_000 });
    await shotInBothThemes(page, 'host-9-update-waits');

    await dialog.getByRole('button', { name: 'Choose a backup folder…' }).click();
    await dialog.getByRole('button', { name: 'Choose folder…' }).click();
    const key = (await dialog.locator('.host-key').textContent({ timeout: 60_000 }))!;
    await dialog.getByLabel('To show that you have kept it, type its last group').fill(key.split('-').at(-1)!);
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    await dialog.getByRole('button', { name: 'Done' }).click();
    // No Try again: it carries on, and the account typed before the start signs the app in.
    await expect(dialog.getByRole('status').first()).toHaveText('Hosting. Waiting for the first person to connect.', { timeout: 180_000 });
    await expect(dialog).not.toContainText('This app is not signed in to it.');
    await expect(dialog.getByLabel('Your email')).toHaveCount(0);
    // What was there is still there, and what the update added works on it.
    await dialog.getByRole('button', { name: 'Close' }).first().click();
    const panel = page.locator('.panel.side');
    if (!(await panel.locator('.server-project-list').isVisible())) await page.getByRole('button', { name: /^Collaborate/ }).first().click();
    await panel.locator('.server-project-list').getByText('Kestrel Road').click();
    const sessions = page.getByRole('region', { name: 'Review sessions', exact: true });
    await expect(sessions.getByText('No review sessions yet.')).toBeVisible({ timeout: 60_000 });
  } finally {
    await host?.close();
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
