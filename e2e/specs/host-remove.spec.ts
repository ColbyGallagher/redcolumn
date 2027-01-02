// Stop hosting on this computer…, with a stand-in for the desktop app's hosting (hostFake.ts). The
// real thing, on disk, is in apps/desktop/src/host/removal.test.ts and host-own.spec.ts.
import { expect, test, type App } from '../support/app.ts';
import { hostCalls, installFakeHost, type FakeOptions } from '../support/hostFake.ts';

const dialog = (app: App) => app.page.getByRole('dialog').filter({ has: app.page.locator('#host-title') });
const heading = (app: App, name: string) => dialog(app).getByRole('heading', { name });
const button = (app: App, name: string) => dialog(app).getByRole('button', { name, exact: true });

async function open(app: App, state: Record<string, unknown>, more: FakeOptions = {}) {
  await installFakeHost(app, { ...more, state: { phase: 'running', people: 2, connections: 2, ...state } });
  await app.cmd('server.host');
  await button(app, 'Stop hosting on this computer…').click();
  await expect(heading(app, 'Stop hosting on this computer')).toBeVisible();
}

test('keeping the data says who is disconnected, and offers it again from the first screen', async ({ app }) => {
  await open(app, {});
  await expect(dialog(app)).toContainText('2 other people are connected and will be disconnected.');
  await expect(dialog(app).getByLabel('Keep the data')).toBeChecked();
  await expect(dialog(app)).toContainText('redcolumn host stays');
  await expect(button(app, 'Cancel')).toBeFocused();
  await app.page.screenshot({ path: test.info().outputPath('remove-keep.png') });
  await button(app, 'Stop hosting here').click();
  await expect(dialog(app).getByRole('status')).toHaveText('This computer no longer hosts. The data is kept here.');
  await expect(dialog(app)).toContainText('when this computer hosted before as “Studio PC”');
  await button(app, 'Host that data again').click();
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
  expect(await hostCalls(app)).toEqual([['removeHosting', { data: 'keep' }], ['takeUp']]);
});

test('deleting everything says there is no backup, and waits for the computer’s name', async ({ app }) => {
  await open(app, {});
  await dialog(app).getByLabel('Delete everything').check();
  await expect(dialog(app)).toContainText('There is no backup. What is deleted is gone for good.');
  await expect(dialog(app)).toContainText('Backups in the folder you chose are never deleted.');
  const remove = button(app, 'Delete everything');
  await expect(remove).toBeDisabled();
  const name = dialog(app).getByLabel('To delete everything, type this computer’s name: Studio PC');
  await name.fill('Studio');
  await expect(remove).toBeDisabled();
  await name.fill('studio pc');
  await remove.click();
  await expect(dialog(app).getByRole('status')).toContainText('has been deleted');
  expect(await hostCalls(app)).toEqual([['removeHosting', { data: 'delete', name: 'studio pc' }]]);
});

test('the last backup is dated, and a refusal keeps the question', async ({ app }) => {
  await open(app, { removalInfo: { lastBackup: '2026-03-04T05:06:07.000Z' }, removeResult: { phase: 'running', refused: 'busy' } });
  await dialog(app).getByLabel('Delete everything').check();
  await expect(dialog(app)).toContainText('Last backup:');
  await dialog(app).getByLabel(/type this computer’s name/).fill('Studio PC');
  await button(app, 'Delete everything').click();
  await expect(dialog(app).getByRole('alert')).toContainText('still busy');
  await expect(heading(app, 'Stop hosting on this computer')).toBeVisible();
  await button(app, 'Cancel').click();
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
});

test('deleting a recovery key that was never confirmed offers it first, and otherwise needs that said', async ({ app }) => {
  await open(app, { removalInfo: { key: 'unconfirmed', lastBackup: '2026-03-04T05:06:07.000Z' } });
  await dialog(app).getByLabel('Delete everything').check();
  await expect(dialog(app)).toContainText('the backups could never be opened again');
  await button(app, 'Show the recovery key').click();
  await expect(dialog(app)).toContainText('This is your recovery key.');
  await button(app, 'Later').click();
  await expect(heading(app, 'Stop hosting on this computer')).toBeVisible();
  await dialog(app).getByLabel('Delete everything').check();
  await dialog(app).getByLabel(/type this computer’s name/).fill('Studio PC');
  await expect(button(app, 'Delete everything')).toBeDisabled();
  await dialog(app).getByLabel('Delete the key too. I understand that the backups can never be opened.').check();
  await button(app, 'Delete everything').click();
  await expect(dialog(app).getByRole('status')).toContainText('has been deleted');
  expect((await hostCalls(app)).at(-1)).toEqual(['removeHosting', { data: 'delete', name: 'Studio PC', loseKey: true }]);
});

test('a backup folder that cannot be reached is not offered as reassurance', async ({ app }) => {
  await open(app, { removalInfo: { lastBackup: '2026-03-04T05:06:07.000Z', folderAway: true } });
  await dialog(app).getByLabel('Delete everything').check();
  await expect(dialog(app)).toContainText('The backup folder cannot be reached now');
  await expect(dialog(app)).not.toContainText('Last backup:');
});

test('the window stays while hosting is being removed, so that a refusal is seen', async ({ app }) => {
  await open(app, { holdRemove: true, removeResult: { phase: 'running', refused: 'busy' } });
  await button(app, 'Stop hosting here').click();
  await expect(dialog(app).getByRole('status')).toHaveText('Removing hosting…');
  await app.page.keyboard.press('Escape');
  await app.page.mouse.click(5, 5);
  await expect(dialog(app)).toBeVisible();
  await app.page.evaluate(() => (window as unknown as { __releaseRemove: () => void }).__releaseRemove());
  await expect(dialog(app).getByRole('alert')).toContainText('still busy');
  await app.page.keyboard.press('Escape');
  await expect(dialog(app)).toHaveCount(0);
});

test('what could not be deleted is listed, with nothing to restore over it', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'failed', failure: { code: 'removal_unfinished', canRetry: true }, removalInfo: { left: ['data', 'program'] } } });
  await app.cmd('server.host');
  await expect(dialog(app).getByRole('alert')).toContainText('not everything could be deleted');
  await expect(dialog(app).getByRole('listitem')).toHaveText(['The hosted data', 'The database program']);
  await expect(button(app, 'Try again')).toBeVisible();
  await expect(button(app, 'Backups…')).toHaveCount(0);
});
