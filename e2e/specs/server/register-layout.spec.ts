// The comment register's layout, against a real redcolumn server: the whole width of the window,
// short cells on one line, long comments cut to three lines until asked for, and the headings kept
// in view. Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

const LONG = Array.from({ length: 12 }, (_, i) => `Item ${i + 1}: check the fixing of the handrail bracket against the detail.`).join(' ');

test('the register uses the window, cuts long comments and keeps its headings', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: { width: 1920, height: 800 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const project = `Ferry Depot ${randomUUID().slice(0, 6)}`;
  const panel = page.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(project);
  await panel.getByRole('button', { name: 'Create project' }).click();

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([842, 595]).drawText('STAIR DETAILS  S-201', { x: 60, y: 520, size: 18, font });
  await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-201 stairs.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  await page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => !!window.__nb.tools.store);
  await page.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);
  await page.evaluate((text) => {
    const store = window.__nb.tools.store as typeof window.__nb.tools.store & { add(markup: unknown): void };
    const [first] = store.all();
    store.update(first!.id, { comment: text });
    // Enough rows to scroll, the others short.
    for (let i = 0; i < 29; i++) store.add({ ...store.all()[0]!, id: crypto.randomUUID(), comment: `Short comment ${i + 1}` });
  }, LONG);
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  await page.locator('.server-project-row', { hasText: project }).click();
  const view = page.locator('.server-view');
  await view.getByRole('tab', { name: 'Register' }).click();
  const table = view.getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(31, { timeout: 30_000 });

  // The whole width of the area, less its own padding and border.
  const width = async (locator: typeof view) => (await locator.boundingBox())!.width;
  expect(await width(view.locator('.server-register'))).toBeGreaterThan((await width(view)) - 100);
  // Neither the page nor the view scrolls sideways; the table does, inside its box.
  const sideways = () => view.evaluate((el) => [el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth]);
  expect(await sideways()).toEqual([0, 0]);

  const row = table.getByRole('row').filter({ hasText: 'Item 1: check' });
  const comment = row.locator('.server-register-comment .server-register-text');
  const lines = () => comment.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  expect(await lines()).toBe(3);
  // The comment is the widest column.
  const widths = await table.getByRole('columnheader').evaluateAll((cells) => cells.map((c) => [c.textContent, c.getBoundingClientRect().width] as const));
  expect([...widths].sort((a, b) => b[1] - a[1])[0]![0]).toBe('Comment');
  // Short things on one line.
  // (the height of what is written, not of the cell, which is as tall as its row)
  for (const cell of await row.locator('.server-register-num, .server-register-date, .server-register-status-cell .connect-pill').all())
    expect(
      await cell.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().height;
      }),
    ).toBeLessThan(30);

  // The full text on demand, by keyboard, without opening the drawing.
  const more = row.getByRole('button', { name: 'Show more' });
  await expect(more).toHaveAccessibleDescription(/^Item 1: check/);
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.press('Enter');
  await expect(row.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  expect(await lines()).toBeGreaterThan(3);
  await expect(table).toBeVisible();
  await row.getByRole('button', { name: 'Show less' }).press('Enter');
  expect(await lines()).toBe(3);
  await expect(table.getByRole('row').filter({ hasText: 'Short comment 7' }).getByRole('button', { name: 'Show more' })).toHaveCount(0);

  // The headings stay at the top of the box as its rows scroll under them.
  const wrap = view.locator('.server-register-table-wrap');
  await wrap.scrollIntoViewIfNeeded();
  await wrap.evaluate((el) => (el.scrollTop = el.scrollHeight));
  expect(await wrap.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const heading = (await table.getByRole('columnheader', { name: 'Comment' }).boundingBox())!;
  expect(Math.abs(heading.y - (await wrap.boundingBox())!.y)).toBeLessThan(3);
  await page.screenshot({ path: info.outputPath('register.png') });
  await expect(view.getByRole('region', { name: 'Register table' })).toHaveClass('server-register-table-wrap');

  // Going back up by keyboard, no control is left under the headings.
  const headingBottom = async () => {
    const at = (await table.getByRole('columnheader', { name: 'Comment' }).boundingBox())!;
    return at.y + at.height;
  };
  await table.locator('tbody tr').last().locator('.server-register-open').focus();
  const hidden: string[] = [];
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Shift+Tab');
    const top = await page.evaluate(() => (document.activeElement?.closest('tbody') ? document.activeElement.getBoundingClientRect().top : null));
    if (top !== null && top < (await headingBottom()) - 1) hidden.push(`press ${i + 1}: ${Math.round(top)}`);
  }
  expect(hidden).toEqual([]);

  // A narrow window: the view still does not scroll sideways, only the table in its box.
  await page.setViewportSize({ width: 900, height: 700 });
  expect((await sideways())[0]).toBe(0);
  expect(await wrap.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
});
