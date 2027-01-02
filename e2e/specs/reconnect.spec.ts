// Reconnect and Try again for a server: seen to be working, and a result every time. The server is
// stood in for by routes, which answer or do not. The desktop app serves its own config.json, out of
// a route's reach, so this runs on the web; the buttons are the same there.
import { expect, test, type App } from '../support/app.ts';

test.beforeEach(({}, info) => test.skip(info.project.name !== 'web', 'the server is stood in for by routes'));
test.use({ timezoneId: 'UTC' });

/** A redcolumn server's page whose server answers only while `up`. */
async function serverPage(app: App) {
  const server = { up: false, broken: false, asked: 0 };
  const origin = new URL(app.page.url()).origin;
  await app.page.route('**/config.json', (route) => route.fulfill({ json: { mode: 'server', origin, version: '1.0.0', auth: { local: true } } }));
  await app.page.route(/\/(auth|api)\//, (route) => {
    server.asked++;
    if (server.broken) return route.fulfill({ status: 500, json: { error: 'internal_error' } });
    if (!server.up) return route.abort('connectionrefused');
    return route.fulfill({ status: 401, json: { error: 'unauthenticated' } });
  });
  await app.page.reload();
  await app.page.getByRole('button', { name: /^Collaborate/ }).first().click();
  return { server, host: new URL(origin).host };
}

test('a server that cannot be reached says so each time it is tried, and says when it is back', async ({ app }) => {
  const { server, host } = await serverPage(app);
  const view = app.page.locator('.panel.side');
  const again = view.getByRole('button', { name: /Try again|Connecting/ }).first();
  await expect(again).toBeVisible();
  const failed = view.locator('.retry-failed').first();
  const said = app.page.getByTestId('said');

  await again.click();
  // At once, though the answer is instant: busy, and a second press asks nothing.
  await expect(again).toHaveText('Connecting…');
  await expect(again).toHaveAttribute('aria-disabled', 'true');
  await expect(again).toBeFocused();
  const asked = server.asked;
  await again.click({ force: true });
  expect(server.asked).toBe(asked);
  await expect(failed).toContainText(`Still can’t connect to ${host}. Last tried`);
  await expect(said).toContainText(`Still can’t connect to ${host}.`);
  await expect(again).toHaveText('Try again');
  await expect(again).toBeFocused();
  // One message, not the page's own beside the try's.
  await expect(view.locator('.connect-error, .retry-failed')).toHaveCount(1);
  await expect(failed).toContainText('The server cannot be reached.');
  const first = await failed.textContent();

  await again.press('Enter');
  await expect(again).toHaveText('Connecting…');
  await expect(again).toHaveText('Try again');
  await expect(failed).toContainText('Last tried');
  expect(await failed.textContent()).not.toBe(first);

  server.up = true;
  await again.press('Enter');
  await expect(app.page.locator('.notice')).toHaveText(`Connected to ${host}.`);
  await expect(said).toHaveText(`Connected to ${host}.`);
  await expect(app.page.locator('.retry-failed')).toHaveCount(0);
  // The button has gone; the focus is in what held it, not lost to the page.
  expect(await app.page.evaluate(() => document.activeElement !== document.body)).toBe(true);
});

test('a server that answers with an error is not called unreachable', async ({ app }) => {
  const { server, host } = await serverPage(app);
  const view = app.page.locator('.panel.side');
  const again = view.getByRole('button', { name: /Try again|Connecting/ }).first();
  await expect(again).toBeVisible();
  server.broken = true;
  await again.click();
  const failed = view.locator('.retry-failed');
  await expect(failed).toContainText(`${host} answered, but with an error. Last tried`);
  await expect(app.page.getByTestId('said')).toContainText('answered, but with an error');
  await expect(view.locator('.connect-error, .retry-failed')).toHaveCount(1);
  await expect(view).not.toContainText('cannot be reached');
});
