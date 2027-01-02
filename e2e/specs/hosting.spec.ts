import { expect, test, type App } from '../support/app.ts';
import { emitHost, finishSetUp, hostCalls, installFakeHost, hostRun } from '../support/hostFake.ts';

// File › Host on This Computer…, against a stand-in for the desktop app's hosting bridge. The bridge
// and the controller behind it have their own tests in apps/desktop/src/host.

const dialog = (app: App) => app.page.getByRole('dialog').filter({ has: app.page.locator('#host-title') });
const heading = (app: App, name: string) => dialog(app).getByRole('heading', { name });

async function fillDetails(app: App, values: Partial<Record<'computer' | 'name' | 'email' | 'password' | 'again', string>> = {}) {
  const { computer, name = 'Sam Example', email = 'sam@example.test', password = 'correct horse', again = password } = values;
  const box = dialog(app);
  if (computer !== undefined) await box.getByLabel('Name of this computer').fill(computer);
  await box.getByLabel('Your name').fill(name);
  await box.getByLabel('Your email').fill(email);
  await box.getByLabel('Password', { exact: true }).fill(password);
  await box.getByLabel('Password again').fill(again);
}

async function toDetails(app: App) {
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await expect(heading(app, 'Your details')).toBeFocused();
}

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test('without the desktop bridge there is no command', async ({ app }) => {
  expect((await app.commands()).map((c) => c.id)).not.toContain('server.host');
});

test('server.host sets hosting up, step by step', async ({ app }) => {
  await installFakeHost(app);
  await app.cmd('server.host');
  await expect(heading(app, 'Host on This Computer')).toBeFocused();
  // 27 MiB to download, 5 GiB needed of the 50 free.
  await expect(dialog(app)).toContainText('Download: 27 MB');
  await expect(dialog(app)).toContainText('Free space needed: 5.0 GB');
  const go = dialog(app).getByRole('button', { name: 'Continue' });
  await expect(go).toBeDisabled();
  await toDetails(app);

  // The computer's name is suggested.
  await expect(dialog(app).getByLabel('Name of this computer')).toHaveValue('STUDIO-PC');
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  const name = dialog(app).getByLabel('Your name');
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toHaveAccessibleDescription('Fill this in.');
  await fillDetails(app, { computer: 'Studio PC', again: 'correct hose' });
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await expect(dialog(app).getByLabel('Password again')).toBeFocused();
  await expect(dialog(app).getByLabel('Password again')).toHaveAccessibleDescription('The two passwords are not the same.');
  expect(await hostCalls(app)).toEqual([]);

  await dialog(app).getByLabel('Password again').fill('correct horse');
  await dialog(app).getByLabel('Password again').press('Enter');
  expect(await hostCalls(app)).toEqual([['setUp', { displayName: 'Studio PC', name: 'Sam Example', email: 'sam@example.test', password: 'correct horse', termsAccepted: true }]]);
  await expect(heading(app, 'Setting up hosting')).toBeFocused();
  const now = dialog(app).getByRole('status');
  await emitHost(app, { phase: 'setting-up', run: hostRun('setup', 'current') });
  await expect(now).toHaveText('Step 1 of 5: Get the database program');
  await expect(dialog(app)).toContainText('You can close this message, but keep redcolumn open');
  await emitHost(app, { phase: 'downloading', progress: { phase: 'download', received: 1, total: 4 }, run: hostRun('setup', 'current') });
  await expect(dialog(app).getByRole('progressbar', { name: 'Download' })).toHaveAttribute('value', '25');
  await emitHost(app, { phase: 'setting-up', step: 'account', run: hostRun('setup', 'done', 'done', 'current') });
  await expect(now).toHaveText('Step 3 of 5: Create your account');
  // A finished step says so, and is not told by the tick and the line alone.
  await expect(dialog(app).getByRole('listitem').filter({ hasText: 'Set up the database' })).toContainText('done');
  await expect(dialog(app).getByRole('progressbar', { name: 'Progress' })).toHaveAttribute('value', '2');
  // Between setup and the start the server is stopped; the steps stay.
  await emitHost(app, { phase: 'starting', run: hostRun('setup', 'done', 'done', 'done', 'current') });
  await expect(now).toHaveText('Step 4 of 5: Start hosting');
  await expect(dialog(app).getByRole('button', { name: 'Cancel setup' })).toHaveCount(0);

  await finishSetUp(app, { phase: 'running', people: 0, connections: 0 });
  // Backups come first, and can be put off.
  await expect(heading(app, 'Set up backups')).toBeFocused();
  await dialog(app).getByRole('button', { name: 'Later' }).click();
  // The last step: letting others in, which can be left.
  await expect(heading(app, 'Let others connect')).toBeFocused();
  await expect(dialog(app)).toContainText('Windows Firewall needs a rule for redcolumn.');
  await dialog(app).getByRole('button', { name: 'Only this computer for now' }).click();
  await expect(heading(app, 'Hosting is ready')).toBeFocused();
  await expect(dialog(app)).toContainText('Only this computer can use it for now.');
  await expect(dialog(app)).toContainText('Backups are not set up.');
  expect((await hostCalls(app)).map((c) => c[0])).toEqual(['setUp']);
  await dialog(app).getByRole('button', { name: 'Close' }).click();
  await expect(dialog(app)).toHaveCount(0);
});

test('setup can be cancelled, keeping what was typed apart from the password', async ({ app }) => {
  await installFakeHost(app);
  await app.cmd('server.host');
  await toDetails(app);
  await fillDetails(app);
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await emitHost(app, { phase: 'setting-up', step: 'database' });
  await dialog(app).getByRole('button', { name: 'Cancel setup' }).click();
  await expect(dialog(app)).toContainText('Setup was cancelled and nothing is running. Finished steps are kept');
  await expect(dialog(app).getByLabel('Your name')).toHaveValue('Sam Example');
  await expect(dialog(app).getByLabel('Password', { exact: true })).toHaveValue('');
  expect((await hostCalls(app)).map((c) => c[0])).toEqual(['setUp', 'stop']);
});

test('a folder that is kept in step, or a full disk, stops setup before it begins', async ({ app }) => {
  await installFakeHost(app, { check: { blocked: 'synced_folder', freeBytes: 1024 ** 3 } });
  await app.cmd('server.host');
  await expect(dialog(app)).toContainText('such as OneDrive or Dropbox');
  await expect(dialog(app)).toContainText('Free up some space');
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await expect(dialog(app).getByRole('button', { name: 'Continue' })).toBeDisabled();
});

test('a failed setup says why and offers to try again', async ({ app }) => {
  await installFakeHost(app);
  await app.cmd('server.host');
  await toDetails(app);
  await fillDetails(app);
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await finishSetUp(app, { phase: 'failed', failure: { code: 'download_failed', canRetry: true } });
  await expect(heading(app, 'Hosting could not continue')).toBeFocused();
  await expect(dialog(app).getByRole('alert')).toHaveText('The download did not finish. Check your internet connection, then try again.');
  await dialog(app).getByRole('button', { name: 'Open logs' }).click();
  await dialog(app).getByRole('button', { name: 'Try again' }).click();
  await expect(heading(app, 'Your details')).toBeVisible();
  await expect(dialog(app).getByLabel('Your email')).toHaveValue('sam@example.test');
  expect((await hostCalls(app)).map((c) => c[0])).toEqual(['setUp', 'openLogs', 'retry']);
});

test('keeping the computer awake is on, and can be turned off', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0 } });
  await app.cmd('server.host');
  const box = dialog(app).getByLabel('Keep this computer awake while hosting');
  await expect(box).toBeChecked();
  await expect(dialog(app)).toContainText('Closing a laptop’s lid may still put it to sleep.');
  await box.uncheck();
  await expect(box).not.toBeChecked();
  const atSignIn = dialog(app).getByLabel('Start hosting when I sign in to Windows');
  await expect(atSignIn).not.toBeChecked();
  await atSignIn.check();
  await expect(atSignIn).toBeChecked();
  expect(await hostCalls(app)).toEqual([['setKeepAwake', false], ['setStartAtSignIn', true]]);
});

test('a choice about this computer that is refused says why, and stays as it was', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0, refuseChoice: 'startup_refused' } });
  await app.cmd('server.host');
  const atSignIn = dialog(app).getByLabel('Start hosting when I sign in to Windows');
  await atSignIn.click();
  await expect(dialog(app).getByRole('alert')).toHaveText('Windows did not allow that change, so nothing has changed.');
  await expect(atSignIn).not.toBeChecked();
});

test('a run from source says that starting at sign-in needs the installed app', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'stopped', settings: { keepAwake: true, startAtSignIn: null } } });
  await app.cmd('server.host');
  await expect(dialog(app)).toContainText('offered in the installed app only.');
  await expect(dialog(app).getByLabel('Start hosting when I sign in to Windows')).toHaveCount(0);
});

test('Invite people from the notification area opens the hosting window where the app cannot go there', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0, asked: 'invite' } });
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
});

test('the Collaborate panel offers hosting when no server is chosen', async ({ app }) => {
  await installFakeHost(app);
  await app.page.getByRole('button', { name: /^Collaborate/ }).click();
  // Only as tall as its button: the panel gives each child an equal share of its height otherwise.
  await expect.poll(async () => (await app.page.locator('.host-entry').boundingBox())!.height).toBeLessThan(60);
  await app.page.getByRole('button', { name: 'Start hosting on this computer' }).click();
  await expect(heading(app, 'Host on This Computer')).toBeVisible();
});

test('Preferences › Servers offers hosting, above Preferences', async ({ app }) => {
  test.skip(app.kind === 'web', 'Preferences › Servers is in the desktop app only');
  await installFakeHost(app);
  await app.cmd('file.preferences');
  await app.page.locator('.prefs-dialog').getByRole('tab', { name: 'Servers', exact: true }).first().click();
  await app.page.locator('.modal').getByRole('button', { name: 'Start hosting on this computer' }).click();
  await expect(heading(app, 'Host on This Computer')).toBeVisible();
  await dialog(app).getByRole('button', { name: 'Cancel' }).click();
  await expect(app.page.locator('.prefs-dialog')).toBeVisible();
});

const OWN_SERVER = `host:${'h'.repeat(43)}`;

test('the last screen of setup offers invitations only where another computer could use one', async ({ app }) => {
  test.skip(app.kind === 'web', 'going to the server is in the desktop app only');
  await installFakeHost(app);
  await app.cmd('server.host');
  await toDetails(app);
  await fillDetails(app);
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await finishSetUp(app, { phase: 'running', people: 0, connections: 0, ownHost: 'connected', server: OWN_SERVER, reachable: false });
  await dialog(app).getByRole('button', { name: 'Later' }).click();
  await dialog(app).getByRole('button', { name: 'Only this computer for now' }).click();
  await expect(dialog(app).getByRole('status')).toContainText('This app is signed in to it.');
  await expect(dialog(app).getByRole('button', { name: 'Create a project' })).toBeVisible();
  await expect(dialog(app).getByRole('button', { name: 'Invite people' })).toHaveCount(0);
  await emitHost(app, { phase: 'running', people: 0, connections: 0, ownHost: 'connected', server: OWN_SERVER, reachable: true });
  await expect(dialog(app).getByRole('button', { name: 'Invite people' })).toBeVisible();
  await expect(dialog(app)).toContainText('It is open to your network.');
  // Windows may be keeping others out: an invitation would not work.
  await emitHost(app, { phase: 'running', people: 0, connections: 0, ownHost: 'connected', server: OWN_SERVER, reachable: true, others: 'shut' });
  await expect(dialog(app)).toContainText('Windows may be keeping others out. To see why, choose');
  await expect(dialog(app)).not.toContainText('It is open to your network.');
  await expect(dialog(app).getByRole('button', { name: 'Invite people' })).toHaveCount(0);
});

test('the network step asks Windows, says what came of it, and finishes setup once it is allowed', async ({ app }) => {
  await installFakeHost(app);
  await app.cmd('server.host');
  await toDetails(app);
  await fillDetails(app);
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  const running = { phase: 'running', people: 0, connections: 0 };
  await finishSetUp(app, { ...running, allowResult: 'refused' });
  // Backups come first.
  await dialog(app).getByRole('button', { name: 'Later' }).click();
  await expect(heading(app, 'Let others connect')).toBeFocused();
  await dialog(app).getByRole('button', { name: 'Copy details for IT' }).click();
  await expect(dialog(app).getByRole('status')).toHaveText('Copied.');
  const allow = dialog(app).getByRole('button', { name: 'Allow on this network' });
  await allow.click();
  await expect(dialog(app).getByRole('alert')).toContainText('Windows did not get permission, so nothing has changed.');
  await app.page.screenshot({ path: test.info().outputPath('host-network-1-step.png') });

  await emitHost(app, { ...running, allowResult: 'needs_admin' });
  await allow.click();
  await expect(dialog(app).getByRole('alert')).toContainText('needs an administrator');

  await emitHost(app, running);
  await allow.click();
  await expect(heading(app, 'Hosting is ready')).toBeFocused();
  await expect(dialog(app)).toContainText('It is open to your network. Waiting for the first person to connect.');
  expect((await hostCalls(app)).map((c) => c[0])).toEqual(['setUp', 'copyItDetails', 'allowNetwork', 'allowNetwork', 'allowNetwork']);
});

test.describe('once set up', () => {
  const status = (app: App) => dialog(app).getByRole('status');

  test('the status screen says who is connected and asks before stopping', async ({ app }) => {
    await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0, reachable: false } });
    await app.cmd('server.host');
    await expect(heading(app, 'Hosting on this computer')).toBeFocused();
    await expect(status(app)).toHaveText('Hosting. Only this computer can use it.');
    await expect(dialog(app)).toContainText('Backups are not set up.');
    await emitHost(app, { phase: 'running', people: 3, connections: 4 });
    await expect(status(app)).toHaveText('Hosting. 3 other people are connected.');

    await dialog(app).getByRole('button', { name: 'Stop hosting', exact: true }).click();
    await expect(dialog(app).getByRole('button', { name: 'Keep hosting' })).toBeFocused();
    await expect(dialog(app)).toContainText('3 other people are connected. Stop hosting?');
    await expect(dialog(app)).toContainText('sync when you start again');
    await dialog(app).getByRole('button', { name: 'Keep hosting' }).click();
    // The button has gone: focus stays in the window, so the keyboard still reaches it.
    await expect(heading(app, 'Hosting on this computer')).toBeFocused();
    expect(await hostCalls(app)).toEqual([]);

    await dialog(app).getByRole('button', { name: 'Stop hosting', exact: true }).click();
    await dialog(app).getByRole('button', { name: 'Stop hosting', exact: true }).click();
    await expect(status(app)).toContainText('Not hosting. Others can keep working on documents they have opened');
    await expect(heading(app, 'Hosting on this computer')).toBeFocused();
    await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
    await expect(status(app)).toHaveText('Hosting. Nobody else is connected yet.');
    expect((await hostCalls(app)).map((c) => c[0])).toEqual(['stop', 'start']);
    await app.page.keyboard.press('Escape');
    await expect(dialog(app)).toHaveCount(0);
  });

  test('the status screen lets others in, and says what is in the way', async ({ app }) => {
    const running = { phase: 'running', people: 0, connections: 0 };
    await installFakeHost(app, { state: { ...running, network: { publicNetwork: true } } });
    await app.cmd('server.host');
    await expect(dialog(app)).toContainText('Windows treats the network you are on as public');
    await expect(dialog(app)).toContainText('set its network profile to Private');
    await app.page.screenshot({ path: test.info().outputPath('host-network-2-public.png') });

    await emitHost(app, { ...running, elsewhere: true, others: 'local', network: { policy: true } });
    await expect(dialog(app)).toContainText('Your organisation’s settings do not let this computer open its firewall');

    await emitHost(app, running);
    await dialog(app).getByRole('button', { name: 'Allow on this network' }).click();
    await expect(status(app)).toHaveText('Hosting. Waiting for the first person to connect.');
    await expect(dialog(app)).toContainText('Open to your network.');
    await expect(dialog(app).getByRole('button', { name: 'Allow on this network' })).toHaveCount(0);
    await app.page.screenshot({ path: test.info().outputPath('host-network-3-open.png') });

    // Another computer has signed in, and gone again.
    const open = { ...running, reachable: true, network: { chosen: true, rule: 'ok', deviceSeen: true } };
    await emitHost(app, { ...open, elsewhere: true, others: 'nobody' });
    await expect(status(app)).toHaveText('Hosting. Nobody else is connected yet.');

    // Changed in Windows while this window stays open: it is looked at again as the window is come back
    // to. (The stand-in changes nothing the page is told about until it asks.)
    await emitHost(app, { ...open, others: 'shut', network: { ...open.network, publicNetwork: true } });
    await app.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(dialog(app)).toContainText('Windows now treats the network you are on as public');
    await expect(status(app)).toHaveText('Hosting. Windows may be keeping others out.');
    await expect(dialog(app)).not.toContainText('Open to your network.');

    // An update has moved the program: the rule is for the old one.
    await emitHost(app, { ...running, network: { chosen: true, rule: 'stale', deviceSeen: true } });
    await expect(dialog(app)).toContainText('no longer matches this program or port');
    await expect(dialog(app).getByRole('button', { name: 'Allow on this network' })).toBeVisible();
  });

  test('letting others in can be undone, after asking where someone is connected', async ({ app }) => {
    const open = { phase: 'running', people: 2, connections: 2, reachable: true, others: 'nobody', network: { chosen: true, rule: 'ok', deviceSeen: true } };
    await installFakeHost(app, { state: { ...open, onlyResult: 'busy' } });
    await app.cmd('server.host');
    const stop = dialog(app).getByRole('button', { name: 'Stop letting others connect' });
    await stop.click();
    await expect(dialog(app)).toContainText('2 other people are connected. Stop letting others connect?');
    await expect(dialog(app).getByRole('button', { name: 'Keep letting them connect' })).toBeFocused();
    await app.page.screenshot({ path: test.info().outputPath('host-network-4-ask.png') });
    await dialog(app).getByRole('button', { name: 'Keep letting them connect' }).click();
    expect(await hostCalls(app)).toEqual([]);

    // Refused, as while a restore is under way: nothing changes, and the screen says why.
    await stop.click();
    await stop.click();
    await expect(dialog(app).getByRole('alert')).toContainText('still busy with the last request');
    await expect(dialog(app)).toContainText('Open to your network.');

    await emitHost(app, { ...open, people: 0 });
    await stop.click();
    await expect(status(app)).toHaveText('Hosting. Only this computer can use it.');
    await expect(dialog(app)).toContainText('letting others on your network connect again needs no permission');
    await expect(stop).toHaveCount(0);
    await dialog(app).getByRole('button', { name: 'Allow on this network' }).click();
    await expect(status(app)).toHaveText('Hosting. Waiting for the first person to connect.');
    expect((await hostCalls(app)).map((c) => c[0])).toEqual(['onlyThisComputer', 'onlyThisComputer', 'allowNetwork']);
  });

  test('who may create projects is a switch, off until the host turns it on', async ({ app }) => {
    const running = { phase: 'running', people: 0, connections: 0 };
    await installFakeHost(app, { state: { ...running, projectCreation: 'admins' } });
    await app.cmd('server.host');
    const others = dialog(app).getByRole('checkbox', { name: 'Let other people create projects on this server' });
    await expect(others).not.toBeChecked();
    await expect(others).toHaveAccessibleDescription('When this is off, only you and other server admins can create projects. Everyone else works in the projects they are invited to.');
    await others.click();
    await expect(others).toBeChecked();
    // Focus stays on the switch, so the keyboard carries on from it.
    await expect(others).toBeFocused();
    await app.page.keyboard.press('Space');
    await expect(others).not.toBeChecked();
    expect(await hostCalls(app)).toEqual([
      ['setProjectCreation', 'everyone'],
      ['setProjectCreation', 'admins'],
    ]);

    await emitHost(app, { ...running, projectCreation: 'admins', refuseChoice: 'not_saved' });
    await others.click();
    await expect(dialog(app).getByRole('alert')).toHaveText('That choice could not be saved, so nothing has changed. Try again.');
    await expect(others).not.toBeChecked();
    await emitHost(app, { ...running, projectCreation: 'admins', refuseChoice: 'not_applied' });
    await others.click();
    await expect(dialog(app).getByRole('alert')).toHaveText('The choice is saved, but hosting did not take it. Stop hosting and start it again to apply it.');
    // The switch shows what is saved, and beside it what is still in force, also after reopening.
    const stillAdmins = dialog(app).getByText('The running server still lets only you and other server admins create projects. Stop hosting and start it again to apply your choice.');
    await expect(others).toBeChecked();
    await expect(stillAdmins).toBeVisible();
    await app.page.keyboard.press('Escape');
    await app.cmd('server.host');
    await expect(dialog(app).getByRole('alert')).toHaveCount(0);
    await expect(stillAdmins).toBeVisible();
    await expect(others).toHaveAccessibleDescription(/The running server still lets only you/);
    // The other way round, which leaves more open than the host has chosen.
    await emitHost(app, { ...running, projectCreation: 'admins', activeProjectCreation: 'everyone' });
    await expect(dialog(app).getByText('The running server still lets other people create projects. Stop hosting and start it again to apply your choice.')).toBeVisible();
    // Gone once a later change is taken.
    await others.click();
    await expect(dialog(app).getByText(/The running server still/)).toHaveCount(0);
  });

  test('an app that is not signed in to its own server is asked for the account in the window', async ({ app }) => {
    await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0, ownHost: 'needs_sign_in', server: OWN_SERVER } });
    await app.cmd('server.host');
    await expect(dialog(app).getByRole('heading', { name: 'Your account on this computer' })).toBeVisible();
    // Put off, the status still says so and leads back.
    await dialog(app).getByRole('button', { name: 'Not now' }).click();
    await expect(heading(app, 'Hosting on this computer')).toBeFocused();
    await expect(dialog(app)).toContainText('This app is not signed in to it.');
    await dialog(app).getByRole('button', { name: 'Sign this app in' }).click();
    await expect(dialog(app).getByLabel('Your email')).toBeVisible();
    expect(await hostCalls(app)).toEqual([]);
  });

  test('a start after a crash, and a failure, are said plainly', async ({ app }) => {
    await installFakeHost(app, { state: { phase: 'starting', step: 'recovering', run: hostRun('start', 'done', 'current') } });
    await app.cmd('server.host');
    await expect(heading(app, 'Starting hosting')).toBeFocused();
    await expect(dialog(app).getByRole('status')).toHaveText('Step 2 of 4: Check your data after an unexpected stop');
    await emitHost(app, { phase: 'failed', failure: { code: 'update_backup_failed', canRetry: true }, run: hostRun('start', 'done', 'failed') });
    // The list stays, with the step that failed marked.
    await expect(dialog(app).getByRole('listitem').filter({ hasText: 'Check your data' })).toContainText('failed');
    await expect(dialog(app).getByRole('alert')).toContainText('could not back it up first, so nothing has been changed');
    await emitHost(app, { phase: 'failed', failure: { code: 'instance_exists', canRetry: false } });
    await expect(dialog(app).getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await expect(dialog(app).getByRole('button', { name: 'Open logs' })).toBeVisible();
  });
});

test('the status bar says that this computer is hosting, and opens the hosting window', async ({ app }) => {
  const item = app.page.locator('.status-hosting');
  await expect(item).toHaveCount(0);
  await installFakeHost(app, { state: { phase: 'stopped' } });
  await expect(item).toHaveCount(0);
  await emitHost(app, { phase: 'running', people: 0, connections: 0 });
  await expect(item).toHaveText('Hosting');
  await emitHost(app, { phase: 'running', people: 2, connections: 3 });
  await expect(item).toHaveText('Hosting · 2 connected');
  await app.page.screenshot({ path: test.info().outputPath('host-who-1-status-bar.png') });
  await item.getByRole('button').click();
  await expect(dialog(app)).toBeVisible();
  await app.page.keyboard.press('Escape');
  await emitHost(app, { phase: 'starting', step: 'server' });
  await expect(item).toHaveText('Hosting is starting…');
  await emitHost(app, { phase: 'starting', step: 'waiting' });
  await expect(item).toHaveText('Hosting stopped unexpectedly');
  await emitHost(app, { phase: 'failed', failure: { code: 'crashed', canRetry: true } });
  await expect(item).toHaveText('Hosting failed');
  await app.page.screenshot({ path: test.info().outputPath('host-who-2-failed.png') });
});

test('the hosting note takes its room from itself on a narrow window', async ({ app }) => {
  test.skip(test.info().project.name !== 'web', 'the window is sized in the browser');
  await installFakeHost(app, { state: { phase: 'stopped' } });
  const boxes = (selector: string) => app.page.locator(selector).evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON() as { x: number; right: number; width: number }));
  const item = app.page.locator('.status-hosting');
  for (const width of [1100, 900, 500]) {
    await app.page.setViewportSize({ width, height: 700 });
    await emitHost(app, { phase: 'stopped' });
    await expect(item).toHaveCount(0);
    // The toggles, where they are without it.
    const before = await boxes('.statusbar .status-group:not(.right) > *');
    await emitHost(app, { phase: 'running', people: 12, connections: 12 });
    await expect(item).toHaveCount(1);
    expect(await boxes('.statusbar .status-group:not(.right) > *'), `at ${width}`).toEqual(before);
    const [bar] = await boxes('.statusbar');
    const [note] = await boxes('.status-hosting');
    // At the end of the bar, inside it.
    expect(note!.right, `at ${width}`).toBeLessThanOrEqual(bar!.right);
    expect(note!.right, `at ${width}`).toBeGreaterThan(bar!.right - 10);
    // With room for it, all of it shows.
    if (width > 800) expect(await item.locator('button').evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientWidth > 80), `at ${width}`).toBe(true);
    await app.page.screenshot({ path: test.info().outputPath(`host-who-3-narrow-${width}.png`) });
  }
});

test('a later start takes the place of the status with its steps, and then gives it back', async ({ app }) => {
  await installFakeHost(app, { state: { phase: 'stopped', projectCreation: 'admins' } });
  await app.cmd('server.host');
  await emitHost(app, { phase: 'starting', step: 'database', run: hostRun('start', 'current') });
  await expect(heading(app, 'Starting hosting')).toBeFocused();
  // Nothing of the status screen is left while it starts.
  await expect(dialog(app).getByRole('button', { name: 'Stop hosting on this computer…' })).toHaveCount(0);
  await expect(dialog(app).getByRole('button', { name: 'Back up now' })).toHaveCount(0);
  await expect(dialog(app).getByRole('checkbox')).toHaveCount(0);
  await expect(dialog(app).getByRole('button')).toHaveText(['Close', 'Stop hosting']);
  await emitHost(app, { phase: 'running', people: 0, connections: 0, ownHost: 'connected', run: hostRun('start', 'done', 'done', 'done', 'done') });
  await expect(dialog(app).getByRole('status')).toHaveText('Hosting is ready');
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
});
