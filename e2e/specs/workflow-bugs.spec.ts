// Estimating workflow: Markups list group subtotals and the Total setting; Symbol Search counts.
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

type Store = {
  columnSet(): { columns: unknown[]; statuses: unknown[] };
  setColumnSet(set: { columns: unknown[]; statuses: unknown[] }): void;
  add(m: Record<string, unknown>): { id: string };
};

/** Three markups with a Unit Cost and a Cost column: Doors 2/4 and 3/6, a Window 5/7. */
async function addDoorsAndWindow(app: App) {
    await app.open('plan.pdf');
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as Store;
      const set = store.columnSet();
      store.setColumnSet({
        ...set,
        columns: [...set.columns, { id: 'rate', name: 'Unit Cost', type: 'number', decimals: 2 }, { id: 'cost', name: 'Cost', type: 'number', decimals: 2 }],
      });
      const add = (i: number, subject: string, rate: string, cost: string) =>
        store.add({ id: `e2e-${i}`, type: 'rect', pageIndex: 0, points: [[100 + i * 60, 100], [140 + i * 60, 140]], style: { stroke: '#e11d48', strokeWidth: 2, opacity: 1 }, author: 'Estimator', createdAt: i, modifiedAt: i, status: 'none', subject, fields: { rate, cost } });
      // Doors: 4 + 6 = 10 in Cost; their unit costs 2 and 3 must not be added.
      add(1, 'Door', '2', '4');
      add(2, 'Door', '3', '6');
      add(3, 'Window', '5', '7');
    });
}

test.describe('estimating workflow', () => {
  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('grouped Markups list headings show subtotals of costs, not of rates', async ({ app }) => {
    await addDoorsAndWindow(app);
    if (!(await app.page.locator('.markups-scroll').isVisible())) await app.cmd('window.markups');
    await app.page.locator('label.group-by select').filter({ has: app.page.locator('option[value="subject"]') }).selectOption({ label: 'Subject' });
    const heading = app.page.locator('.markups tr.group-row', { hasText: 'Door' });
    await expect(heading).toBeVisible();
    const columnIndex = async (name: string) => (await app.page.locator('.markups thead th').allInnerTexts()).findIndex((t) => t.trim().startsWith(name));
    const cellUnder = async (row: typeof heading, name: string) => {
      // The heading's first cell spans the columns before the first subtotal.
      const index = await columnIndex(name);
      return row.evaluate((tr, at) => {
        let col = 0;
        for (const td of Array.from((tr as HTMLTableRowElement).cells)) {
          if (at >= col && at < col + td.colSpan) return td.textContent?.trim() ?? '';
          col += td.colSpan;
        }
        return null;
      }, index);
    };
    expect(await cellUnder(heading, 'Cost')).toBe('10.00');
    // Unit costs 2.00 + 3.00 are not added anywhere in the heading.
    await expect(heading).not.toContainText('5.00');
    expect(await cellUnder(app.page.locator('.markups tr.group-row', { hasText: 'Window' }), 'Cost')).toBe('7.00');
    // The Total row adds Cost (17.00) and leaves the rate blank.
    const foot = app.page.locator('.markups tfoot tr');
    expect(await cellUnder(foot, 'Cost')).toBe('17.00');
    expect(await cellUnder(foot, 'Unit Cost')).toBe('');

    // That came from the column's name, and the column editor says so; setting Total to Average shows the average.
    await app.cmd('tools.columns');
    const dialog = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Markup Columns & Statuses' }) });
    await dialog.locator('button.col-row', { hasText: 'Unit Cost' }).click();
    const total = dialog.getByTestId('column-total');
    await expect(total).toHaveValue('none');
    await expect(dialog).toContainText('Chosen from the column’s name');
    await total.selectOption('average');
    await expect(dialog).not.toContainText('Chosen from the column’s name');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();
    // (2 + 3 + 5) / 3 = 3.33 to the column's two decimals; Cost still sums.
    await expect.poll(() => cellUnder(foot, 'Unit Cost')).toBe('Avg 3.33');
    expect(await cellUnder(foot, 'Cost')).toBe('17.00');
    // Doors: (2 + 3) / 2 = 2.50.
    expect(await cellUnder(heading, 'Unit Cost')).toBe('Avg 2.50');
    const saved = await app.page.evaluate(() => (window.__nb.tools.store as unknown as Store).columnSet().columns as { name: string; total?: string }[]);
    expect(saved.map((c) => [c.name, c.total])).toEqual([['Unit Cost', 'average'], ['Cost', undefined]]);
  });

  test('the Markup Summary totals follow each column’s Total setting, rates left out', async ({ app }) => {
    await addDoorsAndWindow(app);
    // Unit Cost totals as an average; Cost keeps its starting setting (a sum).
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as Store;
      const set = store.columnSet();
      store.setColumnSet({ ...set, columns: set.columns.map((c) => ((c as { id: string }).id === 'rate' ? { ...(c as object), total: 'average' } : c)) });
    });
    if (!(await app.page.locator('.markups-scroll').isVisible())) await app.cmd('window.markups');
    await app.cmd('file.exportSummary');
    const summary = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Markup Summary' }) });
    for (const name of ['Unit Cost', 'Cost']) await summary.getByRole('checkbox', { name, exact: true }).check();
    await summary.getByRole('tab', { name: 'Output' }).click();
    await summary.getByLabel('Export as').selectOption({ label: 'CSV' });
    await summary.getByRole('radio', { name: 'Totals', exact: true }).check();
    const before = (await app.saved()).length;
    await summary.getByRole('button', { name: 'OK' }).click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
    const text = (await app.saved()).at(-1)!.bytes.toString('utf8');
    const lines = (text.startsWith(String.fromCharCode(0xfeff)) ? text.slice(1) : text).split(/\r?\n/).filter(Boolean);
    const header = lines[0]!.split(',');
    const at = (name: string) => header.indexOf(name);
    expect(at('Unit Cost')).toBeGreaterThan(-1);
    const row = (subject: string) => lines.find((l) => l.split(',')[at('Subject')] === subject)?.split(',');
    // Doors: Cost 4 + 6 = 10, Unit Cost averaged (2 + 3) / 2 = 2.5, both to the columns two decimals; the Window alone.
    expect(row('Door')![at('Cost')]).toBe('10.00');
    expect(row('Door')![at('Unit Cost')]).toBe('Avg 2.50');
    expect(row('Window')![at('Cost')]).toBe('7.00');
  });

  test('Symbol Search counts take the armed count tool’s subject, and its box stays on screen with the side panel open', async ({ app }) => {
    await app.open('plan.pdf');
    if (!(await app.page.locator('.props-panel').first().isVisible())) await app.cmd('window.properties');
    // A Tool Library count armed: Duplex outlet, green.
    await app.page.evaluate(() => (window.__nb.tools as unknown as { setTool(t: string, preset: object): void }).setTool('count', { id: 'outlet', subject: 'Duplex outlet', style: { stroke: '#16a34a', fill: null, width: 1, opacity: 1 } }));
    await app.tool('visualSearch');
    const [x, y] = PLAN.symbols[0]!;
    const k = PLAN.symbolRadius + 4;
    await app.drag([x - k, y - k], [x + k, y + k]);
    const panel = app.page.locator('.visual-search').filter({ hasText: 'Symbol Search' });
    await expect(panel.locator('.vs-result')).toHaveText(/^5 found/, { timeout: 30_000 });
    // Every button, Next and Hyperlinks… included, is inside the window and inside the box.
    const width = await app.page.evaluate(() => window.innerWidth);
    const box = (await panel.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    for (const name of [/^Next/, /^Hyperlinks/]) {
      const b = (await panel.getByRole('button', { name }).boundingBox())!;
      expect(b.x + b.width, String(name)).toBeLessThanOrEqual(Math.min(width, box.x + box.width));
    }
    await panel.getByRole('button', { name: 'Count' }).click();
    await expect.poll(async () => (await app.markups()).map((m) => [m.type, m.subject, m.measurement])).toEqual([['count', 'Duplex outlet', '5 ea']]);
  });
});
