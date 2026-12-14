// A tablet held landscape (1180 x 820) with a finger: menus, the Punch tool, the press-and-hold menu,
// the ribbon and the Markups list must all work without a mouse.
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

const r = PLAN.room;

/** Where a page point is on screen. */
const onScreen = (app: App, x: number, y: number) => app.page.evaluate(([px, py]) => window.__nb.viewer.pageToClient([px, py], 0), [x, y] as const);

/** A finger held still on the screen long enough for the press-and-hold menu, then lifted. */
async function pressAndHold(app: App, x: number, y: number) {
  const cdp = await app.page.context().newCDPSession(app.page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  // The hold itself is the gesture: the menu opens once the finger has stayed down this long.
  await app.page.waitForTimeout(900);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test.describe('tablet with a finger', () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true, toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a menu’s submenu opens on a tap, which gives no hover or focus on a tablet', async ({ app }) => {
    await app.page.getByRole('menuitem', { name: 'redcolumn menu' }).tap();
    // A tap on Safari for iPad is a click with no mouse over the row and no focus on it.
    const tools = app.page.locator('.menu-sub', { has: app.page.locator(':scope > .menu-item', { hasText: /^Tools/ }) }).first();
    await tools.locator(':scope > .menu-item').dispatchEvent('click');
    const punch = tools.locator('.menu-flyout .menu-sub', { has: app.page.locator(':scope > .menu-item', { hasText: /^Punch/ }) }).first();
    await expect(punch).toBeVisible();
    await punch.locator(':scope > .menu-item').dispatchEvent('click');
    await expect(punch.locator('.menu-flyout').getByRole('menuitem', { name: /^Punch Item/ })).toBeVisible();
  });

  test('a tap with the Punch Item tool asks what needs doing', async ({ app }) => {
    await app.cmd('punch.item');
    const [x, y] = await onScreen(app, r.x + 40, r.y + 30);
    await app.page.touchscreen.tap(x, y);
    const ask = app.page.getByRole('dialog', { name: /what needs doing\?$/ });
    await expect(ask).toBeVisible();
    await ask.getByRole('textbox').fill('Outlet cover missing');
    await ask.getByRole('button', { name: 'OK' }).tap();
    await expect.poll(async () => (await app.raw()).map((m) => [(m as { text?: string }).text, (m as { comment?: string }).comment])).toEqual([['P-001', 'Outlet cover missing']]);
  });

  test('the press-and-hold menu fits the screen, and Set Status, Check, Flag and Properties can be reached', async ({ app }) => {
    await app.tool('rect');
    await app.drag([r.x, r.y], [r.x + r.w, r.y + r.h]);
    await app.tool('select');
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const [x, y] = await onScreen(app, r.x + 1, r.y + r.h / 2);
    await pressAndHold(app, x, y);
    const menu = app.page.locator('.ctx-root > .ctx-menu');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(820);
    for (const name of [/^Set Status/, /^Check/, /^Flag/, /^Properties/]) {
      const item = menu.getByRole('menuitem', { name }).first();
      await item.scrollIntoViewIfNeeded();
      await expect(item, String(name)).toBeInViewport();
    }
    // Set Status opens in place on a tap, and its statuses can be tapped.
    await menu.getByRole('menuitem', { name: /^Set Status/ }).first().tap();
    const accepted = menu.getByRole('menuitem', { name: 'Accepted' });
    await accepted.scrollIntoViewIfNeeded();
    await accepted.tap();
    await expect.poll(async () => (await app.raw())[0]!.status).toBe('accepted');
  });

  test('the ribbon shows every row of buttons with its group names below them', async ({ app }) => {
    const layout = await app.page.evaluate(() => {
      const body = document.querySelector('.rb-body')!.getBoundingClientRect();
      return [...document.querySelectorAll('.rb-group')].map((g) => {
        const label = g.querySelector('.rb-group-label')!.getBoundingClientRect();
        const lowest = Math.max(...[...g.querySelectorAll('.rb-items button')].map((b) => b.getBoundingClientRect().bottom));
        return { name: g.querySelector('.rb-group-label')!.textContent, labelTop: label.top, labelBottom: label.bottom, lowest, bodyBottom: body.bottom };
      });
    });
    expect(layout.length).toBeGreaterThan(0);
    for (const g of layout) {
      expect(g.lowest, `${g.name}: buttons above the group name`).toBeLessThanOrEqual(g.labelTop + 1);
      expect(g.labelBottom, `${g.name}: group name inside the ribbon`).toBeLessThanOrEqual(g.bodyBottom + 1);
    }
  });

  test('the Markups list shows several rows', async ({ app }) => {
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { add(m: object): void };
      for (let i = 0; i < 6; i++) store.add({ id: `m${i}`, type: 'rect', pageIndex: 0, points: [[100 + i * 50, 100], [130 + i * 50, 130]], style: { stroke: '#e11d48', width: 2, opacity: 1 }, author: 'E2E Tester', createdAt: i + 1, modifiedAt: i + 1, status: 'none', subject: `Item ${i}` });
    });
    if (!(await app.page.locator('.markups-scroll').isVisible())) await app.cmd('window.markups');
    const scroller = app.page.locator('.markups-scroll');
    await expect(scroller).toBeVisible();
    const rowH = (await app.page.locator('.markups tbody tr[data-id]').first().boundingBox())!.height;
    const headH = (await app.page.locator('.markups thead').boundingBox())!.height;
    // Room for three rows under the header at least.
    expect(await scroller.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(headH + rowH * 3 - 1);
  });
});
