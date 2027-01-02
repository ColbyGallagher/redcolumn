// With more than one server in the desktop app's list: each has its group in Projects, a new project
// says where it is made, and a sign-in says which server it is for. Against real redcolumn servers,
// as host-join.spec.ts; hosting on this computer is stood in for by the answer the main process
// gives about it, over the server that stands for this computer. Skipped without E2E_DATABASE_URL.
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { createHostKey } from '../../apps/desktop/src/host/certificate.ts';
import { createDb } from '../../services/server/src/db.ts';
import { buildJoinLink } from '../../apps/web/src/connect/joinLink.ts';
import { escapeRegExp, makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { DATABASE_URL, HOST, PASSWORD, freePort, hostIdOf, invite, launch, listenAs, remove, shot, startHosted } from '../support/hosted.ts';

const SECOND = 'site-pc';

interface Bridge {
  redcolumn: { servers: { select(server: string | null): Promise<unknown> }; join: { cancel(): Promise<unknown> } };
}

/** Two hosted workspaces, each with its own database, a project and an invite for Sam to it. */
async function twoServers() {
  const id = randomUUID().slice(0, 8);
  const profile = makeTempDir('rc-e2e-clarity-');
  const blobDir = makeTempDir('rc-e2e-blobs-');
  const children: ChildProcess[] = [];
  const relays: Awaited<ReturnType<typeof listenAs>>[] = [];
  const admin = createDb(DATABASE_URL!);
  const workspace = async (name: string, computer: string, project: string, suffix: string) => {
    const database = `rc_e2e_clarity_${suffix}_${id}`;
    await admin.pool.query(`CREATE DATABASE ${database}`);
    const databaseUrl = Object.assign(new URL(DATABASE_URL!), { pathname: `/${database}` }).href;
    const key = createHostKey();
    const email = `alex-${suffix}-${id}@example.test`;
    const person = `sam-${suffix}-${id}@example.test`;
    const port = await freePort();
    const server = await startHosted(blobDir, email, { id: hostIdOf(key), name: computer, addresses: [`${name}:${port}`] }, databaseUrl);
    children.push(server.child);
    const [token] = await invite(server.port, email, project, [person], 'project_admin');
    const link = buildJoinLink({ hostId: hostIdOf(key), addresses: [`${name}:${port}`], token: token! })!;
    const relay = await listenAs(key, port, server.port, name);
    relays.push(relay);
    return { id: hostIdOf(key), key: `host:${hostIdOf(key)}`, link, relay, person, project };
  };
  const first = await workspace(HOST, 'Studio PC', `Kestrel Road ${id}`, 'a');
  const second = await workspace(SECOND, 'Site PC', `Quay Offices ${id}`, 'b');
  // A run that offers hosting, with nothing set up: the screens are there, and nothing is started.
  const hostDir = joinPath(profile, 'host');
  mkdirSync(joinPath(hostDir, 'dist'), { recursive: true });
  writeFileSync(joinPath(hostDir, 'dist', 'hosted.mjs'), '');
  const running = await launch(profile, [HOST, SECOND], {
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: hostDir,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_DATA: joinPath(profile, 'host-data'),
    RECOLUMN_HOST_PORT: '47999',
  });
  return {
    id,
    first,
    second,
    ...running,
    end: async () => {
      await running.close();
      for (const relay of relays) await relay.close();
      for (const child of children) child.kill();
      await admin.pool.end();
      remove([profile, blobDir]);
    },
  };
}

/** Joins the workspace of `link` as a new person; `reload` finishes it, else it is left for later. */
async function join(app: ElectronApplication, page: Page, link: string, reload: boolean): Promise<void> {
  await app.evaluate(({ app }, url) => void app.emit('open-url', { preventDefault: () => {} }, url), link);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Join', exact: true }).click();
  await dialog.getByLabel('Name').fill('Sam Example', { timeout: 60_000 });
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Create account and join' }).click();
  await dialog.getByRole('button', { name: reload ? 'Reload to finish' : 'Later' }).click({ timeout: 60_000 });
  await expect(dialog).toHaveCount(0);
  // Left for later: given up, so that no window of its comes back once the page is loaded again.
  if (!reload) await page.evaluate(() => (window as unknown as Bridge).redcolumn.join.cancel());
}

const select = (page: Page, key: string | null) => page.evaluate((k) => (window as unknown as Bridge).redcolumn.servers.select(k), key);

/** From here the main process says that the server `key` is hosted on this computer, or that hosting has been removed. */
async function hosting(app: ElectronApplication, key: string | null, more: Record<string, unknown> = {}): Promise<void> {
  await app.evaluate(({ ipcMain, BrowserWindow }, [server, more]) => {
    const view = server ? { phase: 'running', people: 0, connections: 0, ownHost: 'connected', server, ...more } : { phase: 'not-set-up' };
    ipcMain.removeHandler('host:state');
    ipcMain.handle('host:state', () => view);
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('host:changed', view);
  }, [key, more] as const);
}

const panelOf = (page: Page) => page.locator('.panel.side .server-projects');
const groupOf = (page: Page, computer: string) => panelOf(page).getByRole('region', { name: new RegExp(`^${escapeRegExp(computer)}`) });

async function create(page: Page, group: string, name: string, on: string): Promise<void> {
  await groupOf(page, group).getByRole('button', { name: 'New project' }).click();
  const form = panelOf(page).locator('form');
  await expect(form.getByLabel('Create on:').locator('option:checked')).toHaveText(on, { timeout: 30_000 });
  await form.getByLabel('Project name').fill(name);
  await form.getByRole('button', { name: 'Create project' }).click();
  await expect(form).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible({ timeout: 60_000 });
}

test('joined to one server, then hosting another: both are shown, and each new project is made where it says', async () => {
  test.skip(test.info().project.name !== 'desktop', 'servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on Windows x64 only');
  test.setTimeout(400_000);
  const run = await twoServers();
  const { app, page, first, second, id } = run;
  try {
    await join(app, page, first.link, true);
    await expect(page.getByRole('region', { name: `Documents in ${first.project}` })).toBeVisible({ timeout: 60_000 });
    // One server: its name is the heading.
    await expect(panelOf(page).getByText('Studio PC', { exact: true })).toBeVisible();
    await expect(panelOf(page).getByRole('region')).toHaveCount(0);

    // As the app's sign-in to a server just hosted leaves things: added and signed in to, not
    // selected, and not to be connected to until the page is loaded again.
    await join(app, page, second.link, false);
    await select(page, first.key);
    await hosting(app, second.key);

    await expect(groupOf(page, 'Site PC')).toBeVisible({ timeout: 60_000 });
    await expect(groupOf(page, 'Site PC').getByText('This computer', { exact: true })).toBeVisible();
    await expect(groupOf(page, 'Studio PC').getByRole('button', { name: first.project })).toBeVisible({ timeout: 30_000 });
    await expect(groupOf(page, 'Site PC').getByRole('button', { name: second.project })).toBeVisible({ timeout: 30_000 });
    await expect(panelOf(page).getByRole('button', { name: 'Hosting on this computer' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Start hosting on this computer' })).toHaveCount(0);
    await shot(page, 'clarity-1-two-servers');

    // The form says where, with the server it was opened from chosen.
    await groupOf(page, 'Site PC').getByRole('button', { name: 'New project' }).click();
    await expect(panelOf(page).getByLabel('Create on:').locator('option:checked')).toHaveText('Site PC, this computer');
    await panelOf(page).getByLabel('Project name').fill(`Harbour Shed ${id}`);
    await shot(page, 'clarity-2-new-project');
    await panelOf(page).getByRole('button', { name: 'Create project' }).click();
    await expect(page.getByText('Created on Site PC')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { level: 1, name: `Harbour Shed ${id}` })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.server-view').getByText('On Site PC')).toBeVisible();

    // An invite for this computer's server while others cannot reach it: said right there, and
    // making one brings back a notice that was put off.
    await hosting(app, second.key, { reachable: false, others: 'local' });
    await page.evaluate(() => localStorage.setItem('redcolumn.hosting.onlyThisComputer', '1'));
    await page.getByRole('button', { name: 'Members' }).click();
    const members = page.getByRole('dialog', { name: 'Members' });
    await expect(members.getByTestId('host-attention')).toContainText('Other computers can’t connect yet');
    await expect(members.getByRole('button', { name: 'Allow on this network' })).toBeVisible();
    await members.getByRole('button', { name: 'Create invite link' }).click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('redcolumn.hosting.onlyThisComputer')), { timeout: 30_000 }).toBeNull();
    await shot(page, 'clarity-invite-network');
    await members.getByRole('button', { name: 'Close' }).first().click();
    await expect(members).toHaveCount(0);
    await hosting(app, second.key);

    await create(page, 'Studio PC', `Mill Lane ${id}`, 'Studio PC');
    await expect(groupOf(page, 'Studio PC').getByRole('button', { name: `Mill Lane ${id}` })).toBeVisible();
    await expect(groupOf(page, 'Studio PC').getByRole('button', { name: `Harbour Shed ${id}` })).toHaveCount(0);
    await expect(groupOf(page, 'Site PC').getByRole('button', { name: `Harbour Shed ${id}` })).toBeVisible({ timeout: 30_000 });
    await expect(groupOf(page, 'Site PC').getByRole('button', { name: `Mill Lane ${id}` })).toHaveCount(0);

    // A project on the other server: that one is chosen, then the project opened.
    await groupOf(page, 'Site PC').getByRole('button', { name: second.project }).click();
    await expect(page.getByRole('region', { name: `Documents in ${second.project}` })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.server-view').getByText('On Site PC')).toBeVisible();

    // The overview says whose projects it shows.
    await groupOf(page, 'Site PC').getByRole('button', { name: 'All projects' }).click();
    await expect(page.getByText('These are the projects on Site PC.', { exact: false })).toBeVisible();
    await shot(page, 'clarity-3-overview');
  } finally {
    await run.end();
  }
});

test('hosting set up without making a project, then making one later; and choosing a server to sign in to', async () => {
  test.skip(test.info().project.name !== 'desktop', 'servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on Windows x64 only');
  test.setTimeout(400_000);
  const run = await twoServers();
  const { app, page, first, second, id } = run;
  try {
    // Nothing selected, and this computer's server not yet to be connected to.
    await join(app, page, second.link, false);
    await select(page, null);
    await hosting(app, second.key);
    await page.getByRole('button', { name: /^Collaborate/ }).first().click();
    await expect(panelOf(page).getByRole('button', { name: 'New project' }).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Start hosting on this computer' })).toHaveCount(0);
    await shot(page, 'clarity-4-hosting-no-project');
    // Somebody who hosts can still join a colleague's server, or choose another, without scrolling.
    await expect(page.locator('.panel.side').getByRole('button', { name: 'Choose a server…' })).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.panel.side').getByRole('button', { name: 'Join a Shared Workspace…' })).toBeInViewport({ ratio: 1 });
    // The list takes only its own height, so that what follows it (the shared folders' Projects) is not
    // pushed below the panel.
    const both = page.locator('.projects-tab-both');
    expect(await both.evaluate((el) => el.querySelector('.server-projects')!.getBoundingClientRect().height < el.clientHeight)).toBe(true);
    await panelOf(page).getByRole('button', { name: 'New project' }).first().click();
    await expect(panelOf(page).getByText('Create on: Site PC, this computer')).toBeVisible();
    await panelOf(page).getByLabel('Project name').fill(`Harbour Shed ${id}`);
    await panelOf(page).getByRole('button', { name: 'Create project' }).click();
    await expect(page.getByRole('heading', { level: 1, name: `Harbour Shed ${id}` })).toBeVisible({ timeout: 60_000 });

    // A second server, signed out of, and the first away.
    await join(app, page, first.link, true);
    await expect(page.getByRole('region', { name: `Documents in ${first.project}` })).toBeVisible({ timeout: 60_000 });
    await groupOf(page, 'Studio PC').getByRole('button', { name: 'Sign out' }).click();
    const panel = panelOf(page);
    await expect(panel.getByRole('heading', { name: 'Sign in to Studio PC' })).toBeVisible({ timeout: 30_000 });
    await second.relay.close();
    await panel.getByRole('button', { name: 'Choose another server' }).click();
    const chooser = page.getByRole('dialog', { name: 'Choose a server' });
    await expect(chooser.getByRole('button', { name: /^Site PC.*Cannot be reached/ })).toBeVisible({ timeout: 30_000 });
    const studio = chooser.getByRole('button', { name: new RegExp(`^Studio PC.*${escapeRegExp(first.person)}.*Signed out`) });
    await expect(studio).toBeVisible();
    await expect(chooser.getByRole('button', { name: 'Join with an invite link…' })).toBeVisible();
    await expect(chooser.getByRole('button', { name: 'Add a server by address…' })).toBeVisible();
    await shot(page, 'clarity-5-choose');
    await studio.click();
    await expect(chooser).toHaveCount(0);
    await expect(panel.getByRole('heading', { name: 'Sign in to Studio PC' })).toBeVisible();
    await expect(panel.getByText(new RegExp(`^${escapeRegExp(HOST)}:`))).toBeVisible();
    await shot(page, 'clarity-6-sign-in');
  } finally {
    await run.end();
  }
});

test('the chooser: Escape, Tab, adding by address, and Remove, which this computer’s own server has not', async () => {
  test.skip(test.info().project.name !== 'desktop', 'servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on Windows x64 only');
  test.setTimeout(400_000);
  const run = await twoServers();
  const { app, page, first, second } = run;
  try {
    await join(app, page, first.link, true);
    await expect(page.getByRole('region', { name: `Documents in ${first.project}` })).toBeVisible({ timeout: 60_000 });
    await join(app, page, second.link, false);
    await select(page, first.key);
    await hosting(app, second.key);
    await expect(groupOf(page, 'Site PC').getByText('This computer', { exact: true })).toBeVisible({ timeout: 60_000 });

    const opener = page.locator('.panel.side').getByRole('button', { name: 'Choose a server…' });
    const chooser = page.getByRole('dialog', { name: 'Choose a server' });
    const question = page.getByRole('dialog', { name: 'Remove server' });
    const removeOf = (name: string) => chooser.getByRole('button', { name: new RegExp(`^Remove ${escapeRegExp(name)}`) });
    await opener.click();
    await expect(removeOf('Studio PC')).toBeVisible();
    await expect(chooser.getByText('Hosted on this computer')).toBeVisible();
    await expect(removeOf('Site PC')).toHaveCount(0);

    // Tab goes round inside the dialog, both ways.
    const close = chooser.getByRole('button', { name: 'Close' });
    await close.focus();
    await page.keyboard.press('Tab');
    await expect(chooser.getByRole('button').first()).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).toBeFocused();
    // Escape closes it, and focus goes back to what opened it.
    await page.keyboard.press('Escape');
    await expect(chooser).toHaveCount(0);
    await expect(opener).toBeFocused();

    // A server added by its address is listed.
    const address = `127.0.0.1:${await freePort()}`;
    await opener.click();
    await chooser.getByRole('button', { name: 'Add a server by address…' }).click();
    await chooser.getByLabel('Server address').fill(`http://${address}`);
    await chooser.getByRole('button', { name: 'Add server' }).click();
    const added = chooser.locator('.server-choice', { hasText: address });
    await expect(added).toBeVisible();

    // Remove asks first, naming the server. Escape and Cancel leave it, with the chooser still up.
    const removeAdded = chooser.locator('li', { hasText: address }).getByRole('button', { name: /^Remove / });
    await removeAdded.click();
    await expect(question).toContainText(address);
    await shot(page, 'clarity-7-remove');
    await page.keyboard.press('Escape');
    await expect(question).toHaveCount(0);
    await expect(chooser).toBeVisible();
    await expect(removeAdded).toBeFocused();
    await removeAdded.click();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(added).toBeVisible();
    await removeAdded.click();
    await question.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(added).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Preferences > Servers: the same question, and no Remove for this computer's own.
    await page.evaluate(() => window.__nb.commands().get('file.preferences')!.run());
    await page.locator('.prefs-nav button', { hasText: /^Servers$/ }).click();
    const prefs = page.locator('.servers-prefs');
    const item = (name: string) => prefs.locator('.servers-prefs-item', { hasText: name });
    const removeIn = (name: string) => item(name).getByRole('button', { name: 'Remove', exact: true });
    await expect(removeIn('Studio PC')).toBeVisible();
    await expect(item('Site PC')).toBeVisible();
    await expect(removeIn('Site PC')).toHaveCount(0);
    await removeIn('Studio PC').click();
    await expect(question).toContainText('Studio PC');
    await page.keyboard.press('Escape');
    await expect(question).toHaveCount(0);
    await expect(item('Studio PC')).toBeVisible();

    // Hosting removed: what is left in the list can be taken out of it.
    await hosting(app, null);
    await expect(removeIn('Site PC')).toBeVisible({ timeout: 30_000 });
    await removeIn('Site PC').click();
    await question.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(item('Site PC')).toHaveCount(0);
    await expect(item('Studio PC')).toBeVisible();
  } finally {
    await run.end();
  }
});

test('closing the window or quitting while a file is being added asks first', async () => {
  test.skip(test.info().project.name !== 'desktop', 'servers belong to the desktop app');
  test.skip(!DATABASE_URL, 'E2E_DATABASE_URL is not set');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on Windows x64 only');
  test.setTimeout(400_000);
  const run = await twoServers();
  const { app, page, first } = run;
  try {
    await join(app, page, first.link, true);
    await expect(page.getByRole('region', { name: `Documents in ${first.project}` })).toBeVisible({ timeout: 60_000 });
    // The upload is never answered.
    let held = 0;
    await page.route('**/api/projects/*/uploads', () => void held++);
    await page.getByTestId('add-pdf-input').setInputFiles({ name: 'Q-1.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n%%EOF\n') });
    await expect.poll(() => held, { timeout: 30_000 }).toBe(1);

    const question = page.getByRole('dialog', { name: 'Files still going' });
    const window = await app.browserWindow(page);
    await window.evaluate((win) => void win.close());
    await expect(question).toContainText('Files are still being added or exported, and closing stops that. Close anyway?');
    await shot(page, 'close-while-adding');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toHaveCount(0);
    await expect(page.getByRole('region', { name: `Documents in ${first.project}` })).toBeVisible();

    const proc = app.process();
    await app.evaluate(({ app }) => void setImmediate(() => app.quit()));
    await question.getByRole('button', { name: 'Close anyway' }).click();
    await expect.poll(() => proc.exitCode, { timeout: 30_000 }).not.toBeNull();
  } finally {
    await run.end();
  }
});
