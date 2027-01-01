import { expect, test, type App } from '../support/app.ts';
import { BACKUPS_SET_UP, finishSetUp, hostCalls, installFakeHost, type FakeHost } from '../support/hostFake.ts';

// The backup screens of the hosting window, against the stand-in bridge. host-backups.spec.ts goes
// through them in the desktop app, with a real database.

const dialog = (app: App) => app.page.getByRole('dialog').filter({ has: app.page.locator('#host-title') });
const heading = (app: App, name: string) => dialog(app).getByRole('heading', { name });
const button = (app: App, name: string) => dialog(app).getByRole('button', { name, exact: true });
const names = async (app: App) => (await hostCalls(app)).map((c) => c[0]);

const RUNNING = { phase: 'running', people: 0, connections: 0 };
const openBackups = async (app: App) => {
  await app.cmd('server.host');
  await button(app, 'Backups…').click();
  await expect(heading(app, 'Backups')).toBeFocused();
};
const change = (app: App, backups: Record<string, unknown>) =>
  app.page.evaluate((more) => {
    const fake = (window as unknown as { __hostFake: FakeHost }).__hostFake;
    Object.assign(fake.backups, more);
    fake.activity(null);
  }, backups);

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test('setup goes on to backups: a folder, the recovery key, and its last group', async ({ app }) => {
  await installFakeHost(app);
  await app.cmd('server.host');
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await button(app, 'Continue').click();
  await dialog(app).getByLabel('Your name').fill('Sam Example');
  await dialog(app).getByLabel('Your email').fill('sam@example.test');
  await dialog(app).getByLabel('Password', { exact: true }).fill('correct horse');
  await dialog(app).getByLabel('Password again').fill('correct horse');
  await button(app, 'Set up hosting').click();
  await finishSetUp(app, RUNNING);
  await expect(heading(app, 'Set up backups')).toBeFocused();

  await button(app, 'Choose folder…').click();
  await expect(heading(app, 'Set up backups')).toBeVisible();
  await expect(dialog(app)).toContainText('Nobody can recover it for you');
  await expect(dialog(app).locator('.host-key')).toHaveText('7QF2M-9KD4T-XW83R-5HNJC-B6VZA');
  await button(app, 'Save as a text file…').click();
  await expect(dialog(app).getByRole('status')).toHaveText('Saved.');

  const group = dialog(app).getByLabel('To show that you have kept it, type its last group');
  await group.fill('WRONG');
  await group.press('Enter');
  await expect(dialog(app).getByRole('alert')).toHaveText('That is not the last group. Look at the key again and type its last group.');
  await group.fill('b6vza');
  await group.press('Enter');
  await expect(dialog(app)).toContainText('Backups are set up.');
  await button(app, 'Done').click();
  await expect(heading(app, 'Let others connect')).toBeFocused();
  await button(app, 'Only this computer for now').click();
  await expect(heading(app, 'Hosting is ready')).toBeFocused();
  await expect(dialog(app)).toContainText('No backup has been made yet.');
  await expect(dialog(app)).not.toContainText('Backups are not set up.');
  // The key is read again by React's second run of effects in development.
  expect((await names(app)).filter((name) => name !== 'recoveryKey')).toEqual(['setUp', 'chooseBackupFolder', 'useBackupFolder', 'saveRecoveryKey', 'confirmRecoveryKey', 'confirmRecoveryKey']);
});

test('a folder that holds backups asks for their key, and a folder on the same drive is warned about', async ({ app }) => {
  await installFakeHost(app, { state: RUNNING, answers: { useBackupFolder: { ok: false, code: 'recovery_key_needed' } } });
  await app.cmd('server.host');
  await button(app, 'Set up backups…').click();
  await button(app, 'Choose folder…').click();
  await expect(dialog(app)).toContainText('Chosen: Backups (E:)');
  await dialog(app).getByLabel('Recovery key').fill('7QF2M-typed');
  await app.page.evaluate(() => {
    const fake = (window as unknown as { __hostFake: FakeHost }).__hostFake;
    delete fake.answers.useBackupFolder;
    fake.backups.sameDrive = true;
  });
  await button(app, 'Use this key').click();
  await expect(dialog(app)).toContainText('The backups are on the same drive as your projects.');
  expect((await hostCalls(app)).filter((c) => c[0] === 'useBackupFolder').map((c) => c[1])).toEqual([{}, { recoveryKey: '7QF2M-typed' }]);
});

test('the backup screen shows the last and next backup, and backs up now', async ({ app }) => {
  await installFakeHost(app, { state: RUNNING, backups: { ...BACKUPS_SET_UP, lastSuccess: '2026-01-05T09:30:00.000Z', warnings: ['stale'] } });
  await openBackups(app);
  await expect(dialog(app)).toContainText('Backups go to: Backups (E:)');
  await expect(dialog(app)).toContainText('Last backup:');
  await expect(dialog(app)).toContainText('No backup has been made for more than 2 days.');
  await app.page.evaluate(() => (window as unknown as { __hostFake: FakeHost }).__hostFake.activity({ step: 'encrypting', done: 2, total: 5 }));
  await expect(dialog(app).getByRole('status')).toHaveText('Copying files: 2 of 5');
  await expect(button(app, 'Back up now').last()).toBeDisabled();
  await app.page.evaluate(() => (window as unknown as { __hostFake: FakeHost }).__hostFake.activity(null));
  await button(app, 'Back up now').last().click();
  await expect(dialog(app)).not.toContainText('more than 2 days');
  expect(await names(app)).toEqual(['backUpNow']);
  // Escape closes the window from here too.
  await app.page.keyboard.press('Escape');
  await expect(dialog(app)).toHaveCount(0);
});

test('an update that waits for a backup says what is wrong and can be tried again', async ({ app }) => {
  await installFakeHost(app, {
    state: { phase: 'failed', failure: { code: 'update_backup_failed', canRetry: true } },
    backups: { ...BACKUPS_SET_UP, updateRefused: 'folder_unreachable', folderAway: true },
  });
  await openBackups(app);
  await expect(dialog(app)).toContainText('An update is waiting for a backup. The backup folder could not be reached.');
  await button(app, 'Try again').click();
  expect(await names(app)).toEqual(['retry']);
});

test('files left out are named, and going on without them sends what was shown', async ({ app }) => {
  const file = { sha256: 'a'.repeat(64), reason: 'missing', uses: [{ project: 'Harbour House', document: 'Ground floor' }] };
  await installFakeHost(app, { state: RUNNING, backups: { ...BACKUPS_SET_UP, warnings: ['files_missing'], filesLeftOut: [{ ...file, accepted: false }] } });
  await openBackups(app);
  await button(app, 'See which files').click();
  await expect(heading(app, 'Files left out of backups')).toBeFocused();
  await expect(dialog(app)).toContainText('Ground floor in the project Harbour House');
  await button(app, 'Go on without these files').click();
  await expect(dialog(app)).toContainText('You chose to go on without this one.');
  await expect(button(app, 'Go on without these files')).toHaveCount(0);
  expect(await hostCalls(app)).toEqual([['acceptLeftOut', [file]]]);
  await button(app, 'Back').click();
  await expect(heading(app, 'Backups')).toBeFocused();
});

test('a check says which backups are bad, and one can be removed after being asked', async ({ app }) => {
  const bad = { name: '20260105T093000Z-0011223344556677', problem: 'damaged' };
  await installFakeHost(app, { state: RUNNING, backups: BACKUPS_SET_UP, answers: { checkBackups: { ok: true, backups: [bad, { name: '20260106T093000Z-0011223344556677', problem: null }], damaged: 1, missing: 0 } } });
  await openBackups(app);
  await button(app, 'Check backups').click();
  await expect(dialog(app)).toContainText('1 of 2 backups have a problem.');
  await button(app, 'Remove this backup…').click();
  await expect(button(app, 'Keep it')).toBeFocused();
  await button(app, 'Remove').click();
  expect((await hostCalls(app)).filter((c) => c[0] === 'removeBackup')).toEqual([['removeBackup', bad.name]]);
});

test('backups that appeared or went are listed, and decided about', async ({ app }) => {
  const unknown = '20260105T093000Z-0011223344556677';
  const gone = '20260104T093000Z-0011223344556677';
  await installFakeHost(app, { state: RUNNING, backups: { ...BACKUPS_SET_UP, warnings: ['clean_up_stopped'], unknownBackups: [unknown], goneBackups: [gone] } });
  await openBackups(app);
  await button(app, 'See which backups').click();
  await expect(dialog(app)).toContainText('this computer did not make them');
  await button(app, 'This is as it should be').click();
  await expect(dialog(app)).toContainText('There is nothing left to decide.');
  expect(await hostCalls(app)).toEqual([['decideBackups', [unknown, gone]]]);
});

test('a record of the backups that cannot be used is replaced by choosing the folder again', async ({ app }) => {
  await installFakeHost(app, { state: RUNNING, backups: { ...BACKUPS_SET_UP, problem: 'state_lost' } });
  await openBackups(app);
  await button(app, 'Choose folder…').click();
  await button(app, 'Choose folder…').click();
  expect((await hostCalls(app)).find((c) => c[0] === 'useBackupFolder')).toEqual(['useBackupFolder', { replaceDamagedState: true }]);
  await change(app, { problem: null });
});

const RESULT = {
  ok: true,
  madeAt: '2026-01-05T09:30:00.000Z',
  kept: 'instance.before-restore-20260106T000000Z-0011aabb',
  backups: { ok: true },
  admins: [{ name: 'Sam Example', email: 'sam@example.test' }],
  notices: ['everyone_signs_in_again', 'later_work_lost', 'old_host_must_stay_off', 'old_data_kept'],
};
const finish = (app: App, result: unknown) => app.page.evaluate((r) => (window as unknown as { __hostFake: FakeHost }).__hostFake.finishRestore(r), result);

async function toConfirm(app: App) {
  await button(app, 'Restore from a backup…').click();
  await expect(heading(app, 'Restore from a backup')).toBeFocused();
  await button(app, 'Choose folder…').click();
  await dialog(app).getByLabel('Recovery key').fill('7QF2M-typed');
  await button(app, 'Find backups').click();
  await expect(dialog(app).getByRole('radio')).toBeChecked();
  await button(app, 'Continue').click();
}

test('a restore says what it means first, then how it went', async ({ app }) => {
  await installFakeHost(app, { state: RUNNING, backups: BACKUPS_SET_UP });
  await openBackups(app);
  await toConfirm(app);
  for (const said of ['Hosting stops.', 'Everyone has to sign in again.', 'is not in it', 'is kept, and can be put back', 'Two computers must not host the same workspace.']) {
    await expect(dialog(app)).toContainText(said);
  }
  await expect(button(app, 'Restore')).toBeDisabled();
  await dialog(app).getByLabel('No other computer is still hosting this workspace').check();
  await button(app, 'Restore').click();
  await expect(dialog(app).getByRole('status')).toHaveText('Reading the backup and checking it…');
  await app.page.evaluate(() => (window as unknown as { __hostFake: FakeHost }).__hostFake.activity(null, 'switching'));
  await expect(button(app, 'Cancel the restore')).toBeDisabled();
  await finish(app, RESULT);
  await expect(dialog(app)).toContainText('has been restored.');
  await expect(dialog(app)).toContainText('Sam Example (sam@example.test)');
  await expect(dialog(app)).toContainText('Do not host this workspace on the old computer again.');
  await button(app, 'Start hosting').click();
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
  expect((await hostCalls(app)).find((c) => c[0] === 'restore')![1]).toEqual({ store: 'one', name: '20260105T093000Z-0011223344556677', recoveryKey: '7QF2M-typed', confirmOldHostOff: true });
  expect((await names(app)).slice(-2)).toEqual(['start', 'clearRestoreOutcome']);
});

test('a restore can be cancelled', async ({ app }) => {
  await installFakeHost(app, { state: RUNNING, backups: BACKUPS_SET_UP });
  await openBackups(app);
  await toConfirm(app);
  await dialog(app).getByLabel('No other computer is still hosting this workspace').check();
  await button(app, 'Restore').click();
  await button(app, 'Cancel the restore').click();
  await expect(dialog(app).getByRole('alert')).toHaveText('The restore was cancelled. Nothing was changed.');
  await button(app, 'Done').click();
  await expect(heading(app, 'Backups')).toBeFocused();
});

test('the window can be closed with Escape as soon as a restore is under way', async ({ app }) => {
  await installFakeHost(app, { state: RUNNING, backups: BACKUPS_SET_UP, answers: { quietRestore: true } });
  await openBackups(app);
  await toConfirm(app);
  await dialog(app).getByLabel('No other computer is still hosting this workspace').check();
  await button(app, 'Restore').click();
  await expect(button(app, 'Cancel the restore')).toBeVisible();
  await app.page.keyboard.press('Escape');
  await expect(dialog(app)).toHaveCount(0);
});

test('a restore that ended while the window was closed is told when the app is opened', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'stopped' }, backups: BACKUPS_SET_UP, answers: { restoreOutcome: { at: '2026-01-06T00:00:00.000Z', kind: 'result', result: { ok: false, code: 'disk_full', needed: 3 * 1024 ** 3 } } } });
  await expect(heading(app, 'Restore from a backup')).toBeVisible();
  await expect(dialog(app).getByRole('alert')).toContainText('There is not enough free space.');
  await expect(dialog(app)).toContainText('It needs 3.0 GB of free space.');
  await button(app, 'Done').click();
  expect(await names(app)).toEqual(['clearRestoreOutcome']);
});

test('a computer that does not host yet restores once the terms are agreed to', async ({ app }) => {
  await installFakeHost(app);
  await app.cmd('server.host');
  await expect(button(app, 'Restore from a backup')).toBeDisabled();
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await button(app, 'Restore from a backup').click();
  await button(app, 'Choose folder…').click();
  await dialog(app).getByLabel('Recovery key').fill('7QF2M-typed');
  await button(app, 'Find backups').click();
  await button(app, 'Continue').click();
  await dialog(app).getByLabel('No other computer is still hosting this workspace').check();
  await button(app, 'Restore').click();
  expect((await hostCalls(app)).find((c) => c[0] === 'restore')![1]).toMatchObject({ termsAccepted: true });
});

test('a restore that was left half way is finished, or chosen between', async ({ app }) => {
  const failed = { phase: 'failed', failure: { code: 'restore_unfinished', canRetry: true } };
  const workspaces = [{ id: 'instance.restoring-00', kind: 'restored', label: 'Studio', date: '2026-01-05T09:30:00.000Z', bytes: 5 * 1024 ** 2, whole: true }];
  await installFakeHost(app, { state: failed, backups: { ...BACKUPS_SET_UP, restoreUnfinished: true }, answers: { restoreChoices: { ok: true, workspaces } } });
  await openBackups(app);
  await button(app, 'Finish the restore').click();
  await expect(dialog(app)).toContainText('The restored copy');
  await expect(dialog(app)).toContainText('Studio');
  await button(app, 'Host this one').click();
  await expect(dialog(app)).toContainText('The restore is finished.');
  expect((await hostCalls(app)).find((c) => c[0] === 'chooseRestore')).toEqual(['chooseRestore', 'instance.restoring-00']);
});

test('a window opened while a restore is still stopping hosting shows it under way', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'stopping', busy: 'restore' }, backups: BACKUPS_SET_UP });
  await app.cmd('server.host');
  await expect(button(app, 'Cancel the restore')).toBeVisible();
  await expect(button(app, 'Choose folder…')).toHaveCount(0);
});

test('a set-aside workspace with the only copy of a recovery key is deleted only when that is said', async ({ app }) => {
  const aside = [{ id: 'instance.before-restore-1', label: 'Studio', date: '2026-01-05T09:30:00.000Z', bytes: 1024, whole: true, unconfirmedKey: true }];
  await installFakeHost(app, { state: RUNNING, backups: BACKUPS_SET_UP, answers: { aside } });
  await openBackups(app);
  await button(app, 'Workspaces set aside…').click();
  await button(app, 'Delete…').click();
  await expect(dialog(app)).toContainText('its backups could never be opened');
  await expect(button(app, 'Delete Studio')).toBeDisabled();
  await dialog(app).getByLabel('Delete the key too. I understand that the backups can never be opened.').check();
  await button(app, 'Delete Studio').click();
  await expect(dialog(app).getByRole('status')).toHaveText('Deleted.');
  expect(await hostCalls(app)).toEqual([['deleteSetAsideWorkspace', aside[0]!.id, true]]);
});

test('workspaces set aside can be put back, or deleted by name after being asked', async ({ app }) => {
  const aside = [
    { id: 'instance.before-restore-1', label: 'Studio', date: '2026-01-05T09:30:00.000Z', bytes: 5 * 1024 ** 2, whole: true },
    { id: 'instance.before-restore-2', label: null, date: null, bytes: 1024, whole: false },
  ];
  await installFakeHost(app, { state: RUNNING, backups: BACKUPS_SET_UP, answers: { aside } });
  await openBackups(app);
  await button(app, 'Workspaces set aside…').click();
  await expect(heading(app, 'Workspaces set aside')).toBeFocused();
  await expect(dialog(app)).toContainText('5.0 MB');
  await expect(dialog(app)).toContainText('It is not complete, so it cannot be put back.');
  await expect(button(app, 'Put back…')).toHaveCount(1);
  await button(app, 'Put back…').click();
  await expect(dialog(app)).toContainText('Put Studio back? Hosting stops.');
  await expect(button(app, 'Cancel')).toBeFocused();
  await button(app, 'Put it back').click();
  await expect(dialog(app).getByRole('status')).toContainText('It has been put back.');
  await dialog(app).getByRole('button', { name: 'Delete…' }).first().click();
  await expect(dialog(app)).toContainText('for good?');
  await button(app, 'Delete Studio').click();
  await expect(dialog(app).getByRole('status')).toHaveText('Deleted.');
  await expect(dialog(app)).not.toContainText('Studio');
  expect(await hostCalls(app)).toEqual([['putBackWorkspace', aside[0]!.id], ['deleteSetAsideWorkspace', aside[0]!.id]]);
});

test('a recovery key that was never confirmed, and that backups need, is replaced only once that is said and ticked', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0 }, backups: BACKUPS_SET_UP, answers: { useBackupFolder: { ok: false, code: 'recovery_key_needed' } } });
  await app.cmd('server.host');
  const dialog = app.page.locator('.host-dialog');
  await dialog.getByRole('button', { name: 'Backups…' }).click();
  await dialog.getByRole('button', { name: 'Change folder…' }).click();
  await dialog.getByRole('button', { name: 'Choose folder…' }).click();
  await app.page.evaluate(() => ((window as unknown as { __hostFake: FakeHost }).__hostFake.answers.useBackupFolder = { ok: false, code: 'recovery_key_unconfirmed' }));
  await dialog.getByRole('button', { name: 'Make a new recovery key' }).click();
  await expect(dialog.getByRole('alert')).toContainText('those backups can never be opened');
  const replace = dialog.getByRole('button', { name: 'Replace the recovery key' });
  await expect(replace).toBeDisabled();
  await dialog.getByLabel('Replace the key. I understand that those backups can never be opened.').check();
  await replace.click();
  const sent = (await hostCalls(app)).filter((c) => c[0] === 'useBackupFolder').map((c) => c[1]);
  expect(sent).toEqual([{}, { newRecoveryKey: true }, { newRecoveryKey: true, loseKey: true }]);
});
