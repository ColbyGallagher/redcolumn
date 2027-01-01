import { expect, test, type App } from '../support/app.ts';

// Selecting a markup on the page unfolds whatever hides its row in the Markups list, its group or the
// row of a group of markups, and brings the row into view (#1017). Folding it again is respected.

/** Four rectangles: "Fence" twice, "Kerb" twice, the Kerb ones grouped together on the page. */
async function setUp(app: App) {
  await app.open('plan.pdf');
  await app.page.evaluate(() => {
    const store = window.__nb.tools.store as unknown as {
      columnSet(): { columns: unknown[]; statuses: unknown[] };
      setColumnSet(set: { columns: unknown[]; statuses: unknown[] }): void;
      add(m: Record<string, unknown>): { id: string };
    };
    const set = store.columnSet();
    store.setColumnSet({ ...set, columns: [...set.columns, { id: 'item', name: 'Bid Item', type: 'text' }] });
    ['Fence', 'Fence', 'Kerb', 'Kerb'].forEach((item, i) => {
      const x = 100 + i * 80;
      store.add({
        id: `e2e-bid-${i}`,
        type: 'rect',
        pageIndex: 0,
        points: [[x, 100], [x + 40, 140]],
        style: { stroke: '#e11d48', strokeWidth: 2, opacity: 1 },
        author: 'Reviewer',
        createdAt: i + 1,
        modifiedAt: i + 1,
        status: 'none',
        subject: `Box ${i + 1}`,
        fields: { item },
        ...(item === 'Kerb' ? { groupId: 'e2e-kerbs' } : {}),
      });
    });
  });
  if (!(await app.page.locator('.markups-scroll').isVisible())) await app.cmd('window.markups');
  await app.page.locator('label.group-by select').filter({ has: app.page.locator('option[value="subject"]') }).selectOption({ label: 'Bid Item' });
}

const row = (app: App, i: number) => app.page.locator(`.markups tbody tr[data-id="e2e-bid-${i}"]`);
const heading = (app: App, label: string) => app.page.locator('.markups tr.group-row', { hasText: label });
const select = (app: App, ...items: number[]) => app.page.evaluate((ids) => window.__nb.tools.selectOnly(ids), items.map((i) => `e2e-bid-${i}`));

test.describe('markups list unfolds to the selection', () => {
  test('selecting a markup on the page unfolds its group, which can then be folded again', async ({ app }) => {
    await setUp(app);
    await heading(app, 'Fence').click();
    await expect(row(app, 1)).toHaveCount(0);

    await select(app, 1);
    await expect(row(app, 1)).toHaveClass(/\bselected\b/);
    await expect(row(app, 1)).toBeInViewport();

    // Still selected, folded by hand: it stays folded, also after the list changes under it.
    await heading(app, 'Fence').click();
    await expect(row(app, 1)).toHaveCount(0);
    await app.page.evaluate(() => window.__nb.tools.store!.update('e2e-bid-1', { subject: 'Renamed' }));
    await expect(heading(app, 'Fence')).toContainText('▸');
    await expect(row(app, 1)).toHaveCount(0);

    // And after the list is closed and opened again.
    await app.cmd('window.links');
    await expect(app.page.locator('.markups-scroll')).toHaveCount(0);
    await app.cmd('window.markups');
    await expect(heading(app, 'Fence')).toContainText('▸');
    await expect(row(app, 1)).toHaveCount(0);
  });

  test('a member of a group of markups unfolds both its rows', async ({ app }) => {
    await setUp(app);
    await app.page.locator('.markups tr.cluster-row button.thread-fold').click();
    await heading(app, 'Kerb').click();

    await select(app, 3);
    await expect(row(app, 3)).toHaveClass(/\bselected\b/);
    await expect(row(app, 3)).toBeInViewport();
  });

  test('a list opened with a markup already selected unfolds its group', async ({ app }) => {
    await setUp(app);
    await heading(app, 'Fence').click();
    await app.cmd('window.links');
    await expect(app.page.locator('.markups-scroll')).toHaveCount(0);

    await select(app, 0);
    await app.cmd('window.markups');
    await expect(row(app, 0)).toHaveClass(/\bselected\b/);
    await expect(row(app, 0)).toBeInViewport();
  });

  test('the popped-out list unfolds too', async ({ app }) => {
    await setUp(app);
    // The windows left open: development builds open, close and reopen a pop-out as it mounts.
    const windows = () => app.page.context().pages().filter((p) => p !== app.page && !p.isClosed());
    await app.page.getByRole('button', { name: 'Open the Markups list in its own window' }).click();
    await expect.poll(() => windows().length).toBe(1);
    const popup = windows()[0]!;
    const group = popup.locator('.markups tr.group-row', { hasText: 'Fence' });
    await group.click();
    await expect(popup.locator('.markups tbody tr[data-id="e2e-bid-1"]')).toHaveCount(0);

    await select(app, 1);
    await expect(popup.locator('.markups tbody tr[data-id="e2e-bid-1"]')).toHaveClass(/\bselected\b/);
  });

  test('narrowing the selection inside the list leaves folded groups alone', async ({ app }) => {
    await setUp(app);
    await select(app, 0, 2);
    await heading(app, 'Fence').click();
    // Ctrl-click takes the visible one out, leaving only the markup in the folded group.
    await row(app, 2).locator('td').first().click({ modifiers: ['ControlOrMeta'] });
    await expect(row(app, 2)).not.toHaveClass(/\bselected\b/);
    await expect(heading(app, 'Fence')).toContainText('▸');
    await expect(row(app, 0)).toHaveCount(0);
  });
});
