import { expect, test, type App } from '../support/app.ts';

// The Help ribbon tab: links to the website, downloads, help, and the places to report a problem,
// ask for a feature or sponsor. Each button is a Help-menu command, so this checks the tab lists
// them and that the two website buttons open the right pages.

const ribbon = (app: App) => app.page.locator('.ribbon, .rb-tabs');
const button = (app: App, id: string) => ribbon(app).locator(`[data-ribbon-command="${id}"]`);

test.describe('help tab', () => {
  test.use({ toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('is the last tab and lists the links', async ({ app }) => {
    const tabs = await ribbon(app).getByRole('tab').allTextContents();
    expect(tabs.at(-1)).toBe('Help');
    await ribbon(app).getByRole('tab', { name: 'Help' }).click();
    for (const id of ['help.docs', 'help.support', 'help.suggest', 'help.home', 'help.downloads', 'help.sponsor', 'help.updates']) {
      await expect(button(app, id), id).toBeVisible();
    }
  });

  test('Home and Downloads open the website', async ({ app }) => {
    await ribbon(app).getByRole('tab', { name: 'Help' }).click();
    // Record the address instead of opening it, so the test needs no network.
    await app.page.evaluate(() => {
      const opened: string[] = [];
      (window as unknown as { __opened: string[] }).__opened = opened;
      window.open = (url) => {
        opened.push(String(url));
        return null;
      };
    });
    await button(app, 'help.home').click();
    await button(app, 'help.downloads').click();
    const opened = await app.page.evaluate(() => (window as unknown as { __opened: string[] }).__opened);
    expect(opened).toEqual(['https://redcolumn-web.vercel.app/home', 'https://redcolumn-web.vercel.app/downloads']);
  });
});
