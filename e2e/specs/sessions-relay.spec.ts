import { test, expect, type Browser } from '@playwright/test';
import { driver } from '../support/driver.ts';
import { startTestRelay } from '../../services/relay/src/server.ts';

// A Live Session on a relay (services/relay), in the browser: two people in two separate browser
// profiles, no sign-in. The host starts the session on the relay, the guest opens the invite link,
// and each sees the other's markups and chat; the guest leaves by reloading and is back in.

async function attendee(browser: Browser, baseURL: string, name: string) {
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezoneId: 'UTC' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await context.addInitScript((name) => {
    try {
      if (sessionStorage.getItem('e2e.seeded')) return;
      sessionStorage.setItem('e2e.seeded', '1');
      localStorage.setItem('nb.author', name);
    } catch {}
  }, name);
  const page = await context.newPage();
  await page.goto('/');
  await page.waitForFunction(() => !!window.__nb?.commands);
  return { context, page, d: driver(page) };
}

test('two people mark up one document together through a relay', async ({ browser, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'web', 'The desktop app reaches a relay only once its address is allowed in Preferences › Servers.');
  test.setTimeout(120_000);
  const relay = await startTestRelay();
  const host = await attendee(browser, baseURL!, 'Host');
  const guest = await attendee(browser, baseURL!, 'Consultant');
  try {
    await host.d.open('plan.pdf');
    await host.d.cmd('window.sessions');
    await host.page.getByRole('button', { name: 'New session', exact: true }).click();
    await host.page.getByRole('menuitem', { name: 'Start session', exact: true }).click();
    await host.page.getByLabel('Session name', { exact: true }).fill('Consultant review');
    // Without Microsoft set up or a shared folder, the relay is the only place, so it is chosen already.
    await host.page.getByLabel('Relay address', { exact: true }).fill(relay.url);
    await host.page.getByRole('button', { name: 'Start session', exact: true }).click();
    await expect(host.page.locator('.rc-doc-main')).toHaveText('plan.pdf', { timeout: 20_000 });

    await host.page.getByRole('button', { name: 'Session commands', exact: true }).click();
    await host.page.getByRole('menuitem', { name: 'Copy invitation link', exact: true }).click();
    const link = await host.page.evaluate(() => navigator.clipboard.readText());
    expect(link).toMatch(/\?relay=rl(!|%21).+#rk=/);

    await guest.page.goto(link);
    await guest.page.waitForFunction(() => !!window.__nb?.commands);
    // The key after # is taken out of the address bar once kept.
    await expect.poll(() => guest.page.evaluate(() => window.location.hash)).toBe('');
    await expect(guest.page.getByText('You\'re invited to a Live Session.')).toBeVisible();
    await guest.page.getByRole('button', { name: 'Join session', exact: true }).click();
    await expect(guest.page.locator('.rc-doc-main')).toHaveText('plan.pdf', { timeout: 20_000 });
    await guest.page.locator('.rc-doc-main').click();
    await host.page.locator('.rc-doc-main').click();
    for (const client of [host, guest]) {
      await expect.poll(async () => (await client.d.documents()).some((d) => d.active && d.id.startsWith('studio:'))).toBe(true);
      await client.d.fit();
    }

    await host.d.tool('rect');
    await host.d.drag([300, 450], [350, 500]);
    await expect.poll(async () => (await guest.d.raw()).length, { timeout: 20_000 }).toBe(1);
    await guest.d.tool('rect');
    await guest.d.drag([400, 450], [450, 500]);
    await expect.poll(async () => (await host.d.raw()).length, { timeout: 20_000 }).toBe(2);
    expect((await host.d.raw()).map((m) => m.author).sort()).toEqual(['Consultant', 'Host']);

    await guest.page.getByRole('textbox', { name: 'Chat', exact: true }).fill('Please check this clearance.');
    await guest.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(host.page.locator('.rc-log li').filter({ hasText: 'Please check this clearance.' })).toBeVisible({ timeout: 20_000 });
    await expect(host.page.getByRole('status', { name: 'Session sync status' })).toContainText('No pending changes', { timeout: 20_000 });

    // Closing the tab and coming back rejoins the session by itself, markups and all.
    await guest.page.reload();
    await guest.page.waitForFunction(() => !!window.__nb?.commands);
    await guest.d.cmd('window.sessions');
    await expect(guest.page.locator('.rc-doc-main')).toHaveText('plan.pdf', { timeout: 20_000 });
    await guest.page.locator('.rc-doc-main').click();
    await expect.poll(async () => (await guest.d.documents()).some((d) => d.active && d.id.startsWith('studio:'))).toBe(true);
    await expect.poll(async () => (await guest.d.raw()).length, { timeout: 20_000 }).toBe(2);
    await expect(guest.page.locator('.rc-log li').filter({ hasText: 'Please check this clearance.' })).toBeVisible();
    await host.d.tool('rect');
    await host.d.drag([500, 450], [550, 500]);
    await expect.poll(async () => (await guest.d.raw()).length, { timeout: 20_000 }).toBe(3);
  } finally {
    await host.context.close();
    await guest.context.close();
    await relay.close();
  }
});
