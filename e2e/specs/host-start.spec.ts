// Starting hosting with a stand-in for the desktop bridge: the account asked for in the window, the
// reset and the new account, and the list of accounts.
import { expect, test, type App } from '../support/app.ts';
import { BACKUPS_SET_UP, emitHost, finishSetUp, hostCalls, hostRun, installFakeHost } from '../support/hostFake.ts';

const dialog = (app: App) => app.page.locator('.host-dialog');
const heading = (app: App, name: string) => dialog(app).getByRole('heading', { level: 3, name });
const signingIn = { phase: 'running', people: 0, connections: 0, run: hostRun('start', 'done', 'done', 'done', 'attention') };
const SIGNED_OUT = { accountState: { signedIn: false } };

async function open(app: App, options: Parameters<typeof installFakeHost>[1] = {}) {
  await installFakeHost(app, { state: { phase: 'stopped' }, ...options });
  await app.cmd('server.host');
}

async function fillAccount(app: App, password = 'correct horse') {
  await dialog(app).getByLabel('Your email').fill('sam@example.test');
  await dialog(app).getByLabel('Password', { exact: true }).fill(password);
}

test('a later start when signed in starts at once', async ({ app }) => {
  await open(app);
  await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await hostCalls(app)).toEqual([['start']]);
});

test('signed out, the account is asked for before anything starts', async ({ app }) => {
  await open(app, { answers: SIGNED_OUT });
  await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
  await expect(heading(app, 'Your account on this computer')).toBeFocused();
  // Said once to the eye, and the form still has it as its name.
  await expect(dialog(app).getByRole('form', { name: 'Your account on this computer' })).toBeVisible();
  await expect(dialog(app).locator('h4')).toHaveClass('host-sr');
  expect(await hostCalls(app)).toEqual([]);
  await dialog(app).getByRole('button', { name: 'Back' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
  await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
  await fillAccount(app);
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await hostCalls(app)).toEqual([['start', { email: 'sam@example.test', password: 'correct horse' }]]);
});

test('a wrong password is said at the step, and the right one finishes it', async ({ app }) => {
  await open(app, { state: { ...signingIn, ownHost: 'wrong_password' } });
  await expect(heading(app, 'Starting hosting')).toBeVisible();
  await expect(dialog(app).getByRole('listitem').filter({ hasText: 'Sign you in' })).toContainText('needs your attention');
  await expect(dialog(app).getByRole('alert')).toHaveText('That email and password were not accepted.');
  await fillAccount(app);
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await hostCalls(app)).toEqual([['signIn', { email: 'sam@example.test', password: 'correct horse' }]]);
});

test('“Not now” at the code leaves the sign-in, and coming back asks for the code again', async ({ app }) => {
  await open(app, { state: { ...signingIn, ownHost: 'wrong_code' } });
  await dialog(app).getByRole('button', { name: 'Not now' }).click();
  await expect(dialog(app)).toContainText('This app is not signed in to it.');
  await dialog(app).getByRole('button', { name: 'Sign this app in' }).click();
  await expect(dialog(app).getByLabel('Code from your authenticator app, or a recovery code')).toBeVisible();
  expect(await hostCalls(app)).toEqual([]);
});

test('a two-factor code is asked for at the step', async ({ app }) => {
  await open(app, { state: { ...signingIn, ownHost: 'code_needed' } });
  await dialog(app).getByLabel('Code from your authenticator app, or a recovery code').fill('123456');
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect(await hostCalls(app)).toEqual([['signInCode', '123456']]);
});

test('a forgotten password is reset from the list, which signs that account in', async ({ app }) => {
  await open(app, { state: { ...signingIn, ownHost: 'locked' } });
  await dialog(app).getByRole('button', { name: 'Forgot your password?' }).click();
  await expect(heading(app, 'Accounts')).toBeVisible();
  // An account that has been turned off is not quietly turned on again.
  await expect(dialog(app).getByRole('button', { name: 'Reset password for lee@example.test' })).toHaveCount(0);
  await expect(dialog(app)).toContainText('This account has been turned off, so its password was not changed.');
  await dialog(app).getByRole('button', { name: 'Reset password for kim@example.test' }).click();
  await expect(dialog(app)).toContainText('This signs that account out on every computer.');
  await expect(dialog(app)).toContainText('its code is still asked for');
  await dialog(app).getByLabel('New password', { exact: true }).fill('another horse');
  await dialog(app).getByLabel('New password again').fill('another house');
  await dialog(app).getByRole('button', { name: 'Reset password' }).click();
  await expect(dialog(app).getByLabel('New password again')).toHaveAccessibleDescription('The two passwords are not the same.');
  await dialog(app).getByLabel('New password again').fill('another horse');
  await dialog(app).getByRole('button', { name: 'Reset password' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect((await hostCalls(app)).filter((c) => c[0] !== 'accounts')).toEqual([['resetPassword', { email: 'kim@example.test', password: 'another horse', signIn: true }]]);
});

test('a reset asked for before hosting runs starts it first', async ({ app }) => {
  await open(app, { answers: { ...SIGNED_OUT, start: { ...signingIn, ownHost: 'needs_sign_in' } } });
  await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
  await dialog(app).getByRole('button', { name: 'Forgot your password?' }).click();
  await expect(dialog(app).getByRole('button', { name: 'Reset password for sam@example.test' })).toBeVisible();
  // Started with no account, and then the list is read.
  expect([...new Set((await hostCalls(app)).map((c) => c[0]))]).toEqual(['start', 'accounts']);
});

test('a new account is made before the start, and an address in use offers a reset', async ({ app }) => {
  await open(app, { answers: { ...SIGNED_OUT, start: { ...signingIn, ownHost: 'email_used' } } });
  await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
  await dialog(app).getByRole('button', { name: 'Create a new account' }).click();
  await expect(dialog(app)).toContainText('It does not become a member of existing projects by itself.');
  await dialog(app).getByLabel('Your name').fill('Sam Example');
  await fillAccount(app);
  await dialog(app).getByLabel('Password again').fill('correct horse');
  await dialog(app).getByRole('button', { name: 'Create account' }).click();
  await expect(dialog(app).getByRole('alert')).toHaveText('That address already has an account. Sign in with it, or reset its password.');
  await expect(dialog(app).getByRole('button', { name: 'Forgot your password?' })).toBeVisible();
  expect((await hostCalls(app))[0]).toEqual(['start', { name: 'Sam Example', email: 'sam@example.test', password: 'correct horse' }]);
});

test('the host resets a colleague’s password from the status screen', async ({ app }) => {
  await open(app, { state: { phase: 'running', people: 0, connections: 0, ownHost: 'connected' } });
  await dialog(app).getByRole('button', { name: 'Accounts…' }).click();
  await dialog(app).getByRole('button', { name: 'Reset password for kim@example.test' }).click();
  await dialog(app).getByLabel('New password', { exact: true }).fill('a temporary one');
  await dialog(app).getByLabel('New password again').fill('a temporary one');
  await dialog(app).getByRole('button', { name: 'Reset password' }).click();
  await expect(dialog(app)).toContainText('The password for kim@example.test was changed.');
  expect((await hostCalls(app)).find((c) => c[0] === 'resetPassword')).toEqual(['resetPassword', { email: 'kim@example.test', password: 'a temporary one' }]);
  await dialog(app).getByRole('button', { name: 'Back' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
});

test('taking up kept data asks for the account too', async ({ app }) => {
  await open(app, { state: { phase: 'not-set-up' }, check: { kept: { name: 'Studio PC', date: null } }, answers: SIGNED_OUT });
  await dialog(app).getByRole('button', { name: 'Host that data again' }).click();
  await fillAccount(app);
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  expect((await hostCalls(app))[0]).toEqual(['takeUp', { email: 'sam@example.test', password: 'correct horse' }]);
  await emitHost(app, { phase: 'running', people: 0, connections: 0, ownHost: 'connected' });
});

test('Back from backups opened on the last screen of setup returns to it', async ({ app }) => {
  await open(app, { state: { phase: 'not-set-up' } });
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await dialog(app).getByLabel('Your name').fill('Sam Example');
  await fillAccount(app);
  await dialog(app).getByLabel('Password again').fill('correct horse');
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await finishSetUp(app, { phase: 'running', people: 0, connections: 0 });
  await dialog(app).getByRole('button', { name: 'Later' }).click();
  await dialog(app).getByRole('button', { name: 'Only this computer for now' }).click();
  await expect(heading(app, 'Hosting is ready')).toBeFocused();
  await dialog(app).getByRole('button', { name: 'Set up backups…' }).click();
  await dialog(app).getByRole('button', { name: 'Back', exact: true }).click();
  await expect(heading(app, 'Hosting is ready')).toBeFocused();
});

test('Back goes through the backup screens the way they were opened', async ({ app }) => {
  await open(app, { backups: BACKUPS_SET_UP });
  await dialog(app).getByRole('button', { name: 'Backups…' }).click();
  await dialog(app).getByRole('button', { name: 'Change folder…' }).click();
  await dialog(app).getByRole('button', { name: 'Back', exact: true }).click();
  await expect(heading(app, 'Backups')).toBeFocused();
  await dialog(app).getByRole('button', { name: 'Back to hosting' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeFocused();
});

test('looking at a restore before setup does not skip the offer of backups', async ({ app }) => {
  await open(app, { state: { phase: 'not-set-up' } });
  await dialog(app).getByLabel('I agree to these terms for Microsoft’s files').check();
  await dialog(app).getByRole('button', { name: 'Restore from a backup' }).click();
  await dialog(app).getByRole('button', { name: 'Back', exact: true }).click();
  await dialog(app).getByRole('button', { name: 'Continue' }).click();
  await dialog(app).getByLabel('Your name').fill('Sam Example');
  await fillAccount(app);
  await dialog(app).getByLabel('Password again').fill('correct horse');
  await dialog(app).getByRole('button', { name: 'Set up hosting' }).click();
  await finishSetUp(app, { phase: 'running', people: 0, connections: 0 });
  await expect(heading(app, 'Set up backups')).toBeFocused();
});

test('a start that has not been answered can still be stopped', async ({ app }) => {
  const starting = { phase: 'starting', step: 'database', run: hostRun('start', 'current') };
  await open(app, { answers: { start: starting, holdStart: true } });
  await dialog(app).getByRole('button', { name: 'Start hosting' }).click();
  await dialog(app).getByRole('button', { name: 'Stop hosting' }).click();
  await expect(heading(app, 'Hosting on this computer')).toBeVisible();
  expect((await hostCalls(app)).map((c) => c[0])).toEqual(['start', 'stop']);
});

/** The ordinary sign-in screen, as of a redcolumn server, on a computer whose own server is `own`. */
async function signInScreen(app: App, own: (origin: string) => string) {
  const origin = new URL(app.page.url()).origin;
  await app.page.route('**/config.json', (route) => route.fulfill({ json: { mode: 'server', origin, version: '1.0.0', auth: { local: true } } }));
  await app.page.route(/\/auth\/me$/, (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
  await installFakeHost(app, { state: { phase: 'running', people: 0, connections: 0, ownHost: 'connected' }, answers: { accountState: { signedIn: false, server: own(origin) } } });
  // A sign-in names its server: by its address, where the server gives no name.
  await expect(app.page.getByRole('heading', { name: `Sign in to ${new URL(origin).host}` })).toBeVisible();
  await app.page.getByRole('button', { name: 'Forgot your password?' }).click();
}

// A server's page asks it things these routes do not answer, which the page logs.
test.describe('on the sign-in screen', () => {
  // The desktop app serves its own config.json, out of a route’s reach: host-own.spec.ts has this there.
  test.skip(() => test.info().project.name === 'desktop', 'the web stand-in for a server’s sign-in screen');

  test('for this computer’s own server, a forgotten password opens the hosting window at the accounts', async ({ app }) => {
    await signInScreen(app, (origin) => origin);
    await expect(heading(app, 'Accounts')).toBeVisible();
    await expect(dialog(app).getByRole('button', { name: 'Reset password for sam@example.test' })).toBeVisible();
  });

  test('for any other server, a forgotten password says whom to ask', async ({ app }) => {
    await signInScreen(app, () => `host:${'x'.repeat(43)}`);
    await expect(app.page.getByText('Ask the person who hosts or runs this server to reset it.')).toBeVisible();
    await expect(app.page.locator('.host-dialog')).toHaveCount(0);
  });
});
