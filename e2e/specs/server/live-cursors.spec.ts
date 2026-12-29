// Live cursors, with two browser contexts against a real redcolumn server.
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
/** A folder to keep screenshots in, for looking at. */
const SHOTS = process.env.E2E_SCREENSHOTS;

/** The pages' size, which the expected places are worked out from. */
const HEIGHT = 595;

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const title of ['ROOF FRAMING PLAN  S-101', 'SECTIONS  S-102']) {
    const page = pdf.addPage([842, HEIGHT]);
    page.drawRectangle({ x: 30, y: 30, width: 782, height: 535, borderWidth: 1, opacity: 0 });
    page.drawText(title, { x: 60, y: 520, size: 18, font });
  }
  return Buffer.from(await pdf.save());
}

async function newPerson(browser: Browser, errors: string[], who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  return page;
}

async function openDrawing(page: Page, project: string): Promise<void> {
  await page.locator('.server-project-row', { hasText: project }).click();
  await page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

const canvas = (page: Page) => page.locator('.pane canvas').first();
const cursors = (page: Page) => page.locator('.live-cursor');

/** Where a point of a page (by default the first), in its own coordinates, is on this person's screen. */
const onScreen = (page: Page, point: [number, number], pageIndex = 0) =>
  page.evaluate(([p, i]) => window.__nb.viewer.pageToClient(p, i), [point, pageIndex] as const);

/** Moves the mouse to a page point, coming from a little way off so that it is a move. */
async function pointAt(page: Page, point: [number, number], pageIndex = 0): Promise<void> {
  const [x, y] = await onScreen(page, point, pageIndex);
  await page.mouse.move(x - 20, y - 20);
  await page.mouse.move(x, y, { steps: 3 });
}

/** Changes settings on Preferences › Interface › Display, and saves. */
async function displayPreferences(page: Page, change: (dialog: Locator) => Promise<unknown>): Promise<void> {
  await page.evaluate(() => (window.__nb.commands().get('file.preferences') as unknown as { run(): void }).run());
  const dialog = page.getByRole('dialog', { name: 'Preferences' });
  await dialog.getByRole('button', { name: 'Interface' }).or(dialog.getByRole('tab', { name: 'Interface' })).first().click();
  await dialog.getByRole('tab', { name: 'Display' }).click();
  await change(dialog);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
}

const setPreference = (page: Page, label: string, on: boolean) =>
  displayPreferences(page, (dialog) => dialog.getByRole('checkbox', { name: label }).setChecked(on));

/** How far the drawn arrow's tip is, in CSS pixels, from where `point` is on the viewer's screen. */
async function distance(viewer: Page, point: [number, number], pageIndex = 0): Promise<number> {
  const box = await cursors(viewer).boundingBox();
  if (!box) return Infinity;
  const [x, y] = await onScreen(viewer, point, pageIndex);
  return Math.hypot(box.x - x, box.y - y);
}

test('each sees the other’s pointer on the drawing, however their own view is turned and zoomed', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(150_000);
  const errors: string[] = [];
  const project = `Harbour Footbridge ${randomUUID().slice(0, 6)}`;

  const ada = await newPerson(browser, errors, 'Ada');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  await ada.getByRole('button', { name: 'Create project' }).click();
  await ada.locator('.server-project-row', { hasText: project }).click();
  await ada.getByRole('button', { name: 'Members', exact: true }).click();
  await ada.locator('.review-invite-form').getByRole('button', { name: /invite/i }).click();
  const link = ada.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const invite = await link.inputValue();
  await ada.getByRole('dialog', { name: 'Members' }).getByRole('button', { name: 'Close' }).click();
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-101 roof.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(ada.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await openDrawing(ada, project);

  const ben = await newPerson(browser, errors, 'Ben');
  await ben.goto(`${SERVER}/#/invite/${invite.split('/').pop()}`);
  await ben.getByLabel('Email').fill(`ben.${randomUUID().slice(0, 8)}@example.test`);
  await ben.getByLabel('Display name').fill('Ben Example');
  await ben.getByLabel('Password', { exact: true }).fill('fictional-pass-135790');
  await ben.getByLabel('Confirm password').fill('fictional-pass-135790');
  await ben.getByRole('button', { name: 'Create account & accept' }).click();
  await openDrawing(ben, project);
  await expect(ada.locator('.sync-presence li')).toHaveCount(1);

  // Ada turns the view a quarter turn and zooms; Ben's stays as it opened.
  await ada.evaluate(() => {
    window.__nb.viewer.rotateView(1);
    window.__nb.viewer.zoomBy(1.5);
  });
  await pointAt(ben, [200, 150]);
  await expect(cursors(ada)).toHaveCount(1);
  await expect(ada.locator('.live-cursor-name')).toHaveText('Ben Example');
  // Turned a quarter clockwise, the point is (595 - 150, 200) from the shown page's corner, which
  // is where the page's own bottom left corner went.
  const zoom = await ada.evaluate(() => window.__nb.viewer.currentZoom);
  const corner = await onScreen(ada, [0, HEIGHT]);
  const expected = [corner[0] + (HEIGHT - 150) * zoom, corner[1] + 200 * zoom];
  await expect
    .poll(async () => {
      const box = await cursors(ada).boundingBox();
      return box ? Math.hypot(box.x - expected[0]!, box.y - expected[1]!) : Infinity;
    })
    .toBeLessThan(1.5);

  // The arrow stays on its place on the drawing as Ada's view moves, and catches no clicks.
  await ada.evaluate(() => window.__nb.viewer.zoomBy(0.7));
  await expect.poll(() => distance(ada, [200, 150])).toBeLessThan(1.5);
  expect(await ada.locator('.live-cursors').evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
  await expect(ada.locator('.live-cursors')).toHaveAttribute('aria-hidden', 'true');
  // Ben is not shown Ada until Ada points, and never himself.
  await expect(cursors(ben)).toHaveCount(0);
  await pointAt(ada, [220, 250]);
  await expect(ben.locator('.live-cursor-name')).toHaveCount(1);
  await expect.poll(() => distance(ben, [220, 250])).toBeLessThan(1.5);

  if (SHOTS) {
    await pointAt(ben, [200, 150]);
    await pointAt(ada, [220, 250]);
    await expect.poll(() => distance(ada, [200, 150])).toBeLessThan(1.5);
    for (const [theme, filter] of [['Light', 'As printed'], ['Graphite', 'As printed'], ['Graphite', 'Dark Mode (inverted)']] as const) {
      await displayPreferences(ada, async (dialog) => {
        await dialog.getByRole('combobox', { name: 'Theme' }).selectOption({ label: theme });
        await dialog.getByRole('combobox', { name: 'Page Colours' }).selectOption({ label: filter });
      });
      await pointAt(ben, [240, 170]);
      await pointAt(ben, [200, 150]);
      await expect.poll(() => distance(ada, [200, 150])).toBeLessThan(1.5);
      await ada.screenshot({ path: `${SHOTS}/cursor-${theme}-${filter.split(' ')[0]}.png` });
    }
  }

  // "Show my cursor" off: Ada loses the arrow at once, and moving brings none back.
  await pointAt(ben, [200, 150]);
  await expect(cursors(ada)).toHaveCount(1);
  await setPreference(ben, 'Show My Cursor to Others', false);
  await expect(cursors(ada)).toHaveCount(0);
  await pointAt(ben, [230, 200]);
  await ben.waitForTimeout(300);
  await expect(cursors(ada)).toHaveCount(0);
  await setPreference(ben, 'Show My Cursor to Others', true);
  await pointAt(ben, [230, 200]);
  await expect(cursors(ada)).toHaveCount(1);

  // "Show other people's cursors" off hides theirs, and on shows it again.
  await setPreference(ada, 'Show Other People’s Cursors', false);
  await pointAt(ben, [240, 220]);
  await expect(cursors(ada)).toHaveCount(0);
  await setPreference(ada, 'Show Other People’s Cursors', true);
  await pointAt(ben, [250, 240]);
  await expect(cursors(ada)).toHaveCount(1);

  // Off the drawing, on another page, and gone. Ada reads one page at a time from here.
  await ada.evaluate(() => window.__nb.viewer.setPageMode('single'));
  const box = (await canvas(ben).boundingBox())!;
  await ben.mouse.move(box.x + box.width / 2, box.y - 30);
  await expect(cursors(ada)).toHaveCount(0);
  await pointAt(ben, [200, 150]);
  await expect(cursors(ada)).toHaveCount(1);
  await ben.evaluate(() => window.__nb.viewer.goToPage(1));
  await pointAt(ben, [200, 150], 1);
  await expect(ada.locator('.sync-presence li')).toContainText('page 2');
  await ada.waitForTimeout(300);
  await expect(cursors(ada)).toHaveCount(0);
  // Turning to that page, Ada finds the arrow there, on its place.
  await pointAt(ben, [210, 160], 1);
  await ada.evaluate(() => window.__nb.viewer.goToPage(1));
  await expect.poll(() => distance(ada, [210, 160], 1)).toBeLessThan(1.5);
  await ada.evaluate(() => window.__nb.viewer.goToPage(0));
  await expect(cursors(ada)).toHaveCount(0);
  await ben.evaluate(() => window.__nb.viewer.goToPage(0));
  await pointAt(ben, [200, 150]);
  await expect(cursors(ada)).toHaveCount(1);
  await ben.context().close();
  await expect(cursors(ada)).toHaveCount(0);

  expect(errors).toEqual([]);
});
