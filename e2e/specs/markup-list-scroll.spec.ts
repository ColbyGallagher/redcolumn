import { expect, test } from '../support/app.ts';

// Selecting a markup on the page scrolls it to the top of the Markups list, right below the
// sticky header, so it is never hidden behind the sticky "Total" footer bar (#573).
test.describe('markups list scroll to selected', () => {
  test('selecting a markup below the view places it at the top of the list, above the Total footer', async ({ app }) => {
    await app.open('plan.pdf');
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as {
        columnSet(): { columns: unknown[]; statuses: unknown[] };
        setColumnSet(set: { columns: unknown[]; statuses: unknown[] }): void;
        add(m: Record<string, unknown>): { id: string };
      };
      const set = store.columnSet();
      store.setColumnSet({
        ...set,
        columns: [...set.columns, { id: 'qty', name: 'Qty', type: 'number' }],
      });
      for (let i = 0; i < 20; i++) {
        const x = 100 + (i % 5) * 80;
        const y = 100 + Math.floor(i / 5) * 80;
        store.add({
          id: `e2e-item-${i}`,
          type: 'rect',
          pageIndex: 0,
          points: [[x, y], [x + 40, y + 40]],
          style: { stroke: '#e11d48', strokeWidth: 2, opacity: 1 },
          author: 'Reviewer',
          createdAt: i + 1,
          modifiedAt: i + 1,
          status: 'none',
          subject: `Item ${String(i + 1).padStart(2, '0')}`,
          fields: { qty: String(i + 1) },
        });
      }
    });

    if (!(await app.page.locator('.markups-scroll').isVisible())) {
      await app.cmd('window.markups');
    }
    const scroller = app.page.locator('.markups-scroll');
    await expect(scroller).toBeVisible();
    await expect(app.page.locator('.markups tfoot')).toBeVisible();

    // Drag the bottom dock splitter up so several rows fit between the sticky header and Total footer.
    const split = (await app.page.locator('.dock-split').boundingBox())!;
    await app.page.mouse.move(split.x + split.width / 2, split.y + split.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(split.x + split.width / 2, split.y - 140, { steps: 6 });
    await app.page.mouse.up();

    const ids = (await app.markups()).map((m) => m.id);
    expect(ids.length).toBe(20);

    // Ensure the list actually overflows vertically so scrolling is required.
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight > el.clientHeight))
      .toBe(true);

    const measureRow = (id: string) =>
      scroller.evaluate((el, rowId) => {
        // `th` and `tfoot td` are the sticky elements, not `thead`/`tfoot`.
        const head = el.querySelector('thead th')!.getBoundingClientRect();
        const foot = el.querySelector('tfoot td')!.getBoundingClientRect();
        const tr = el.querySelector(`tbody tr[data-id="${CSS.escape(rowId)}"]`)!.getBoundingClientRect();
        return { headBottom: head.bottom, footTop: foot.top, rowTop: tr.top, rowBottom: tr.bottom };
      }, id);

    // Start at the top of the list and select a markup that is below the current view.
    await scroller.evaluate((el) => void (el.scrollTop = 0));
    const targetId = ids[10]!;
    await app.page.evaluate((id) => window.__nb.tools.select([id]), targetId);

    const row = app.page.locator(`.markups tbody tr[data-id="${targetId}"]`);
    await expect(row).toHaveClass(/\bselected\b/);

    // The selected row should appear at the top of the visible list body (flush below thead)
    // and completely above the sticky tfoot ("Total") bar.
    const pos = await measureRow(targetId);
    expect(Math.abs(pos.rowTop - pos.headBottom)).toBeLessThanOrEqual(2);
    expect(pos.rowBottom).toBeLessThanOrEqual(pos.footTop + 1);

    // Selecting a markup that is already visible mid-list from the page also brings it to the top.
    const midId = ids[12]!;
    await app.page.evaluate((id) => window.__nb.tools.select([id]), midId);
    await expect(app.page.locator(`.markups tbody tr[data-id="${midId}"]`)).toHaveClass(/\bselected\b/);

    const midPos = await measureRow(midId);
    expect(Math.abs(midPos.rowTop - midPos.headBottom)).toBeLessThanOrEqual(2);
    expect(midPos.rowBottom).toBeLessThanOrEqual(midPos.footTop + 1);

    // Clicking a row that is already fully visible inside the list does not jump the scroll position.
    const scrollBeforeClick = await scroller.evaluate((el) => el.scrollTop);
    const visibleId = ids[13]!;
    const visBefore = await measureRow(visibleId);
    expect(visBefore.rowTop).toBeGreaterThanOrEqual(visBefore.headBottom - 1);
    expect(visBefore.rowBottom).toBeLessThanOrEqual(visBefore.footTop + 1);
    await app.page.locator(`.markups tbody tr[data-id="${visibleId}"]`).click();
    await expect(app.page.locator(`.markups tbody tr[data-id="${visibleId}"]`)).toHaveClass(/\bselected\b/);
    const scrollAfterClick = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollAfterClick).toBe(scrollBeforeClick);
  });
});
