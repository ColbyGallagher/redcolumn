// What the host has to see to: that others cannot connect is said in the hosting window, in the
// Collaborate panel and on the button that leads to hosting, stays as the last step of a start, can be
// put off, and comes back. Against a stand-in for the desktop app's hosting bridge.
import { expect, test, type App } from '../support/app.ts';
import { BACKUPS_SET_UP, emitHost, hostCalls, hostRun, installFakeHost } from '../support/hostFake.ts';
import { shot } from '../support/hosted.ts';

const dialog = (app: App) => app.page.locator('.host-dialog');
const panel = (app: App) => app.page.locator('.panel.side');
const notice = (app: App) => panel(app).getByTestId('host-attention');
const local = { phase: 'running', people: 0, connections: 0, reachable: false, others: 'local' };
const open = { phase: 'running', people: 0, connections: 0, reachable: true, others: 'waiting', network: { chosen: true, rule: 'ok' } };

const projects = async (app: App) => {
  await app.page.getByRole('button', { name: /^Collaborate/ }).first().click();
};
const entry = (app: App, name: string) => panel(app).getByRole('button', { name, exact: true });

test('the button to hosting says what hosting is doing', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'not-set-up' }, backups: BACKUPS_SET_UP });
  await projects(app);
  await expect(entry(app, 'Start hosting on this computer')).toBeVisible();
  await expect(notice(app)).toHaveCount(0);
  await emitHost(app, { phase: 'stopped' });
  await expect(entry(app, 'Start hosting on this computer')).toBeVisible();
  await emitHost(app, { phase: 'starting', step: 'database' });
  await expect(entry(app, 'Starting hosting on this computer…')).toBeVisible();
  await emitHost(app, open);
  await expect(entry(app, 'Hosting on this computer')).toBeVisible();
  await expect(panel(app).locator('.host-entry-running')).toBeVisible();
  await expect(panel(app).locator('.host-entry-mark')).toHaveCount(0);
  await emitHost(app, { phase: 'failed', failure: { code: 'unexpected', canRetry: true } });
  await expect(entry(app, 'Hosting on this computer failed')).toBeVisible();
});

test('that others cannot connect is said in the panel and the window, and allowed from either', async ({ app }) => {
  await installFakeHost(app, { state: local });
  await projects(app);
  await expect(notice(app)).toContainText('Needs your attention');
  await expect(notice(app)).toContainText('Other computers can’t connect yet');
  await expect(panel(app).locator('.host-entry-mark')).toBeVisible();
  await shot(app.page, 'attention-panel');
  // Windows is not asked until the button is pressed.
  expect((await hostCalls(app)).filter(([name]) => name === 'allowNetwork')).toEqual([]);

  await entry(app, 'Hosting on this computer').click();
  const top = dialog(app).getByTestId('host-attention');
  await expect(top).toContainText('Other computers can’t connect yet');
  // One button that allows, at the top.
  await expect(dialog(app).getByRole('button', { name: 'Allow on this network' })).toHaveCount(1);
  await emitHost(app, { ...open, others: 'unsure' });
  await expect(top).toContainText('Other computers may not be able to connect');
  await emitHost(app, local);
  await top.getByRole('button', { name: 'Allow on this network' }).click();
  await expect(dialog(app).getByTestId('host-attention').locator('[data-attention="network"]')).toHaveCount(0);
  await expect(notice(app).locator('[data-attention="network"]')).toHaveCount(0);
});

test('“Only this computer for now” leaves a quieter line, and is kept', async ({ app }) => {
  await installFakeHost(app, { state: local });
  await projects(app);
  await notice(app).getByRole('button', { name: 'Only this computer for now' }).click();
  await expect(notice(app).locator('[data-attention="network"]')).toHaveCount(0);
  await entry(app, 'Hosting on this computer').click();
  await expect(dialog(app)).toContainText('You chose to use only this computer for now, so others cannot connect.');
  await expect(dialog(app).getByTestId('host-attention').locator('[data-attention="network"]')).toHaveCount(0);
  await expect(dialog(app).getByRole('button', { name: 'Allow on this network' })).toBeVisible();
  expect(await app.page.evaluate(() => localStorage.getItem('redcolumn.hosting.onlyThisComputer'))).toBe('1');
});

test('a start is not shown as finished while others cannot connect', async ({ app }) => {
  const done = { ...local, run: hostRun('start', 'done', 'done', 'done', 'done') };
  await installFakeHost(app, { state: { phase: 'stopped' } });
  await app.cmd('server.host');
  await expect(dialog(app).getByRole('button', { name: 'Start hosting' })).toBeVisible();
  await emitHost(app, { phase: 'starting', step: 'database', run: hostRun('start', 'current') });
  await expect(dialog(app).getByRole('heading', { level: 3, name: 'Starting hosting' })).toBeVisible();
  await emitHost(app, done);
  const more = dialog(app).locator('.host-steps li[data-mark="more"]');
  await expect(more).toContainText('One more thing: let others connect');
  // Longer than a finished list stays by itself.
  await app.page.waitForTimeout(2500);
  await expect(more).toBeVisible();
  await expect(dialog(app).getByRole('button', { name: 'Allow on this network' })).toBeVisible();
  await shot(app.page, 'attention-step');
  await dialog(app).getByRole('button', { name: 'Only this computer for now' }).click();
  await expect(dialog(app).getByRole('heading', { level: 3, name: 'Hosting on this computer' })).toBeVisible();
});

test('the other things that want the host are listed with it, what is certain first', async ({ app }) => {
  await installFakeHost(app, {
    state: { ...local, others: 'shut', reachable: true },
    backups: { warnings: ['no_folder'], folder: null, lastError: 'database_unavailable' },
  });
  await projects(app);
  await expect(notice(app).locator('li')).toHaveCount(3);
  await expect(notice(app).locator('li').nth(0)).toContainText('The last backup did not work');
  await expect(notice(app).locator('li').nth(1)).toContainText('No backup folder is chosen');
  await expect(notice(app).locator('li').nth(2)).toContainText('Other computers may not be able to connect');
});

const choice = 'redcolumn.hosting.onlyThisComputer';
const choose = (app: App) => app.page.evaluate((key) => localStorage.setItem(key, '1'), choice);
const chosen = (app: App) => app.page.evaluate((key) => localStorage.getItem(key), choice);

test('removing hosting forgets “Only this computer for now”', async ({ app }) => {
  await installFakeHost(app, { state: local });
  await choose(app);
  await app.cmd('server.host');
  await dialog(app).getByRole('button', { name: 'Stop hosting on this computer…' }).click();
  await dialog(app).getByRole('button', { name: 'Stop hosting here' }).click();
  await expect(dialog(app)).toContainText('This computer no longer hosts.');
  expect(await chosen(app)).toBeNull();
});

test('a new setup, and kept data taken up, ask about other computers again', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'not-set-up' } });
  await choose(app);
  await app.cmd('server.host');
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await dialog(app).getByLabel('Your name').fill('Sam Example');
  await dialog(app).getByLabel('Your email').fill('sam@example.test');
  await dialog(app).getByLabel('Password', { exact: true }).fill('correct horse');
  await dialog(app).getByLabel('Password again').fill('correct horse');
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await expect.poll(() => chosen(app)).toBeNull();

  await installFakeHost(app, { state: { phase: 'not-set-up' }, check: { kept: { name: 'Studio PC', date: null } } });
  await choose(app);
  await app.cmd('server.host');
  await dialog(app).getByRole('button', { name: 'Host that data again' }).click();
  await expect.poll(() => chosen(app)).toBeNull();
});
