// A start that has to update the data and has no backup folder, with a stand-in for the desktop bridge:
// the step that waits, the way through the folder and recovery key screens, and the ways a folder that
// is set can still fail it.
import { join } from 'node:path';
import { expect, test, type App } from '../support/app.ts';
import { hostCalls, installFakeHost } from '../support/hostFake.ts';

const dialog = (app: App) => app.page.locator('.host-dialog');
const heading = (app: App, name: string) => dialog(app).getByRole('heading', { level: 3, name });
const button = (app: App, name: string) => dialog(app).getByRole('button', { name, exact: true });
const step = (app: App) => dialog(app).getByRole('listitem').filter({ hasText: 'Update your data' });

const steps = (update: 'attention' | 'failed') => ({
  kind: 'start',
  steps: ['database', 'check', 'update', 'server', 'signin'].map((id, i) => ({ id, mark: i < 2 ? 'done' : i === 2 ? update : 'todo' })),
});
const stopped = (updateRefused: string) => ({
  phase: 'failed',
  failure: { code: 'update_backup_failed', canRetry: true },
  updateRefused,
  run: steps(updateRefused === 'no_folder' ? 'attention' : 'failed'),
});
const WAITING = stopped('no_folder');

async function open(app: App, options: Parameters<typeof installFakeHost>[1] = {}) {
  await installFakeHost(app, { state: { phase: 'stopped' }, answers: { start: WAITING }, ...options });
  await app.cmd('server.host');
}

/** Chooses a folder and confirms the recovery key, from the step that waits. */
async function chooseFolder(app: App) {
  await button(app, 'Choose a backup folder…').click();
  await expect(heading(app, 'Set up backups')).toBeFocused();
  await button(app, 'Choose folder…').click();
  const key = (await dialog(app).locator('.host-key').textContent())!;
  await dialog(app).getByLabel('To show that you have kept it, type its last group').fill(key.split('-').at(-1)!);
  await button(app, 'Confirm').click();
  await button(app, 'Done').click();
}

const asked = async (app: App) => (await hostCalls(app)).map((c) => c[0]).filter((name) => ['start', 'retry', 'stop', 'takeUp'].includes(name as string));

/** The window in the light theme and in a dark one, where RC_E2E_SHOTS names a folder for them. */
async function shots(app: App, name: string) {
  const dir = process.env.RC_E2E_SHOTS;
  if (!dir) return;
  const before = await app.page.evaluate(() => document.documentElement.dataset.theme);
  for (const [scheme, theme] of [['light', 'light'], ['dark', 'graphite']]) {
    await app.page.evaluate((id) => (document.documentElement.dataset.theme = id), theme);
    await app.page.screenshot({ path: join(dir, `${name}-${scheme}.png`) });
  }
  await app.page.evaluate((id) => (document.documentElement.dataset.theme = id), before);
}

test('with no backup folder the update waits for one, and the start then finishes by itself', async ({ app }) => {
  await open(app);
  await button(app, 'Start hosting').click();
  await expect(heading(app, 'Starting hosting')).toBeVisible();
  await expect(step(app)).toContainText('needs your attention');
  await expect(dialog(app)).toContainText('This version of redcolumn has to update your data, and makes a backup first. Choose where backups go.');
  await expect(dialog(app).getByRole('alert')).toHaveCount(0);
  await expect(button(app, 'Try again')).toHaveCount(0);
  await shots(app, 'update-attention');
  // Looking and coming back changes nothing.
  await button(app, 'Choose a backup folder…').click();
  await button(app, 'Back').click();
  await expect(step(app)).toContainText('needs your attention');
  expect(await asked(app)).toEqual(['start']);
  await chooseFolder(app);
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await asked(app)).toEqual(['start', 'retry']);
});

test('“Not now” leaves hosting stopped', async ({ app }) => {
  await open(app);
  await button(app, 'Start hosting').click();
  await button(app, 'Not now').click();
  await expect(button(app, 'Start hosting')).toBeVisible();
  expect(await asked(app)).toEqual(['start', 'stop']);
});

test('a window opened again with a folder since set carries the start on', async ({ app }) => {
  await open(app, { state: WAITING, backups: { folder: { name: 'Backups', drive: 'E:', network: false }, recoveryKey: 'unconfirmed', warnings: [] } });
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await asked(app)).toEqual(['retry']);
});

test('a forgotten password asked for before the start is still served after the folder is chosen', async ({ app }) => {
  await open(app, { answers: { start: WAITING, accountState: { signedIn: false } } });
  await button(app, 'Start hosting').click();
  await button(app, 'Forgot your password?').click();
  await chooseFolder(app);
  await expect(heading(app, 'Accounts')).toBeVisible();
  await expect(button(app, 'Reset password for sam@example.test')).toBeVisible();
});

test('taking up the data kept here waits for a folder the same way', async ({ app }) => {
  await open(app, { state: { phase: 'not-set-up' }, check: { kept: { name: 'Studio PC', date: '2026-03-04T05:06:07.000Z' } }, answers: { takeUp: WAITING } });
  await button(app, 'Host that data again').click();
  await expect(step(app)).toContainText('needs your attention');
  await chooseFolder(app);
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await asked(app)).toEqual(['takeUp', 'retry']);
});

test('a folder that is away is a failure that leads to the folder screen', async ({ app }) => {
  await open(app, { state: stopped('folder_unreachable') });
  await expect(heading(app, 'Hosting could not continue')).toBeVisible();
  await expect(step(app)).toContainText('failed');
  await expect(dialog(app).getByRole('alert')).toHaveText('This version of redcolumn has to update your data, and it could not back it up first, so nothing has been changed.');
  await expect(dialog(app)).toContainText('The backup folder could not be reached.');
  await button(app, 'Choose a backup folder…').click();
  await expect(heading(app, 'Set up backups')).toBeVisible();
  await button(app, 'Back').click();
  await button(app, 'Try again').click();
  // The old line is gone.
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  await expect(dialog(app)).not.toContainText('could not be reached');
});

test('files that are lost lead to the list of them', async ({ app }) => {
  await open(app, { state: stopped('files_lost') });
  await button(app, 'See which files').click();
  await expect(heading(app, 'Files left out of backups')).toBeVisible();
});
