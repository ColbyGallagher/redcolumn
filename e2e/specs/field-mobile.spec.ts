import type { CDPSession, Page } from '@playwright/test';
import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// A punch walk on a phone (390 x 844) and a tablet (820 x 1180), with touch: open the plan, pinch and
// pan with two fingers, place a punch item with a finger from the field bar, attach a photo, move it
// through its statuses, and do the same with the network gone. Web only: the desktop app is not
// used on phones.

type Raw = { id: string; type: string; subject?: string; text?: string; status: string; comment?: string; photos?: unknown[] };

const r = PLAN.room;
const inRoom = (fx: number, fy: number): Pt => [r.x + r.w * fx, r.y + r.h * fy];

/** Sends touch events through the DevTools protocol, as a finger on the screen would. */
async function touch(page: Page, steps: { x: number; y: number }[][]) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const points = (i: number) => steps[i]!.map((p, id) => ({ x: p.x, y: p.y, id }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) });
  for (let i = 1; i < steps.length; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(i) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

const lerp = (a: { x: number; y: number }, b: { x: number; y: number }, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const path = (from: { x: number; y: number }, to: { x: number; y: number }, n = 10) => Array.from({ length: n + 1 }, (_, i) => lerp(from, to, i / n));

/** A one-finger drag between two page points. */
async function fingerDrag(app: App, from: Pt, to: Pt) {
  const a = await app.at(from);
  const b = await app.at(to);
  await touch(app.page, path(a, b).map((p) => [p]));
}

const fieldButton = (app: App, id: string) => app.page.locator(`.field-bar [data-field-command="${id}"]`);

/** Places a punch item with the field bar and a finger, and answers its comment window. */
async function placePunch(app: App, comment: string): Promise<Raw> {
  const before = new Set((await app.raw()).map((m) => m.id));
  await fieldButton(app, 'punch.item').tap();
  // From inside the room to well outside it: far enough (200 pt) to be a drag at a phone's fit zoom.
  await fingerDrag(app, inRoom(0.3, 0.3), [r.x + r.w * 0.3 + 200, r.y - 100]);
  const ask = app.page.getByRole('dialog', { name: /what needs doing\?$/ });
  await expect(ask).toBeVisible();
  await ask.getByRole('textbox').fill(comment);
  await ask.getByRole('button', { name: 'OK' }).tap();
  await expect(ask).toBeHidden();
  await expect.poll(async () => ((await app.raw()) as Raw[]).some((m) => !before.has(m.id) && m.comment === comment)).toBe(true);
  return ((await app.raw()) as Raw[]).find((m) => !before.has(m.id) && m.comment === comment)!;
}

async function attachPhoto(app: App, id: string) {
  await app.page.evaluate((id) => window.__nb.tools.select([id]), id);
  const chooser = app.page.waitForEvent('filechooser');
  await fieldButton(app, 'capture.addPhotos').tap();
  await (await chooser).setFiles(app.fixture('picture.png'));
  await expect.poll(async () => (((await app.raw()) as Raw[]).find((m) => m.id === id)?.photos ?? []).length).toBe(1);
}

const statusOf = async (app: App, id: string) => ((await app.raw()) as Raw[]).find((m) => m.id === id)!.status;

for (const [device, width, height] of [
  ['phone', 390, 844],
  ['tablet', 820, 1180],
] as const) {
  test.describe(`field work on a ${device}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });
    test.skip(({ app }) => app.kind === 'desktop', 'The web app on phones and tablets');

    test.beforeEach(async ({ app }) => {
      await app.open('plan.pdf');
    });

    test('the screen does not scroll sideways, and the controls around the drawing are finger-sized', async ({ app }) => {
      const { page } = app;
      const sizes = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, body: document.body.scrollWidth, width: innerWidth }));
      expect(sizes.scroll).toBeLessThanOrEqual(sizes.width);
      expect(sizes.body).toBeLessThanOrEqual(sizes.width);
      const selectors = ['.field-bar button', '.doc-tab .close', '.doc-tab-add', '.pagenav button:visible', '.toolbar.tools .btn.tool:visible'];
      for (const selector of selectors) {
        const boxes = await page.locator(selector).evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).filter((b) => b.width > 0).map((b) => [b.width, b.height, b.left, b.right]));
        expect(boxes.length, selector).toBeGreaterThan(0);
        for (const [w, h] of boxes) {
          expect(w, `${selector} width`).toBeGreaterThanOrEqual(44);
          expect(h, `${selector} height`).toBeGreaterThanOrEqual(44);
        }
      }
      // The field bar is inside the screen, every button of it.
      for (const [, , left, right] of await page.locator('.field-bar button').evaluateAll((els) => els.map((el) => { const b = el.getBoundingClientRect(); return [b.width, b.height, b.left, b.right]; }))) {
        expect(left).toBeGreaterThanOrEqual(0);
        expect(right).toBeLessThanOrEqual(width);
      }
    });

    test('two fingers pinch to zoom and drag to pan', async ({ app }) => {
      const stage = (await app.page.locator('.stage').first().boundingBox())!;
      const c = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
      const before = (await app.view()).zoom;
      // Fingers 40 px either side of the middle, spread to 120 px: about three times as far apart.
      const spread = path({ x: 0, y: 0 }, { x: 1, y: 0 }).map((p) => [{ x: c.x - 40 - 80 * p.x, y: c.y }, { x: c.x + 40 + 80 * p.x, y: c.y }]);
      await touch(app.page, spread);
      await expect.poll(async () => (await app.view()).zoom).toBeGreaterThan(before * 1.5);

      const corner = await app.at([0, 0]);
      const move = path({ x: 0, y: 0 }, { x: 60, y: 80 }).map((d) => [{ x: c.x - 40 + d.x, y: c.y + d.y }, { x: c.x + 40 + d.x, y: c.y + d.y }]);
      await touch(app.page, move);
      // The page moved with the fingers, down and to the right.
      await expect.poll(async () => (await app.at([0, 0])).y - corner.y).toBeGreaterThan(40);
      expect((await app.at([0, 0])).x - corner.x).toBeGreaterThan(30);
    });

    test('a punch item placed with a finger, a photo attached, and its status moved on', async ({ app }) => {
      await app.fit();
      const item = await placePunch(app, 'Outlet cover missing');
      expect(item).toMatchObject({ subject: 'Punch Item', text: 'P-001', status: 'open' });
      await attachPhoto(app, item.id);
      await app.page.evaluate((id) => window.__nb.tools.select([id]), item.id);
      await fieldButton(app, 'punch.nextStatus').tap();
      await expect.poll(() => statusOf(app, item.id)).toBe('inProgress');
      await fieldButton(app, 'punch.nextStatus').tap();
      await expect.poll(() => statusOf(app, item.id)).toBe('readyForReview');
    });

    test('offline, the drawing reopens from this device and takes punch items, still there once back online', async ({ app, context }) => {
      await app.cmd('file.close');
      await expect.poll(async () => (await app.documents()).length).toBe(0);
      await context.setOffline(true);
      // Reopened from File Access with no network: the drawing was kept on this device.
      await app.cmd('window.files');
      await app.page.locator('.recents li[data-id] button.file', { hasText: 'plan.pdf' }).first().tap();
      await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name === 'plan.pdf' && d.pageCount > 0)).toBe(true);
      await app.fit();
      // Below 1000 px the side panels open over the drawing: if it is still open, close it before working on the page.
      const panel = app.page.locator('.panel.side.left');
      if (await panel.count()) await panel.getByRole('button', { name: 'Close the panel' }).tap();
      await expect(panel).toHaveCount(0);
      const item = await placePunch(app, 'Cracked tile');
      await app.page.evaluate((id) => window.__nb.tools.select([id]), item.id);
      await fieldButton(app, 'punch.nextStatus').tap();
      await expect.poll(() => statusOf(app, item.id)).toBe('inProgress');

      // Closed and opened again, the work is kept; back online, nothing is lost.
      await app.cmd('file.close');
      await context.setOffline(false);
      await app.open('plan.pdf');
      await expect.poll(async () => ((await app.raw()) as Raw[]).find((m) => m.comment === 'Cracked tile')?.status).toBe('inProgress');
    });
  });
}
