import { expect, test } from '../support/app.ts';

// The selected row in the Markups list keeps its teal when the pointer is over it, so it still
// stands out from the unselected rows; hover only deepens the teal a little (#574).
const SELECTED = 'rgba(20, 163, 154, 0.22)';
const SELECTED_HOVER = 'rgba(20, 163, 154, 0.28)';

test.describe('markups list selected row hover', () => {
  test('hovering the selected row keeps it teal, slightly deeper', async ({ app }) => {
    await app.open('plan.pdf');
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { add(m: Record<string, unknown>): { id: string } };
      for (let i = 0; i < 3; i++) {
        const x = 100 + i * 80;
        store.add({
          id: `e2e-hover-${i}`,
          type: 'rect',
          pageIndex: 0,
          points: [[x, 100], [x + 40, 140]],
          style: { stroke: '#e11d48', strokeWidth: 2, opacity: 1 },
          author: 'Reviewer',
          createdAt: i + 1,
          modifiedAt: i + 1,
          status: 'none',
          subject: `Item ${i + 1}`,
        });
      }
    });

    if (!(await app.page.locator('.markups-scroll').isVisible())) {
      await app.cmd('window.markups');
    }
    const selected = app.page.locator('.markups tbody tr[data-id="e2e-hover-1"]');
    const other = app.page.locator('.markups tbody tr[data-id="e2e-hover-2"]');
    await expect(selected).toBeVisible();

    await app.page.evaluate(() => window.__nb.tools.select(['e2e-hover-1']));
    await expect(selected).toHaveClass(/\bselected\b/);

    const background = (row: typeof selected) => row.evaluate((el) => getComputedStyle(el).backgroundColor);

    // Pointer elsewhere: the plain selected teal.
    await other.hover();
    await expect.poll(() => background(selected)).toBe(SELECTED);
    const otherHover = await background(other);
    expect(otherHover).not.toBe(SELECTED);
    expect(otherHover).not.toBe(SELECTED_HOVER);

    // Pointer on the selected row: still teal, not the unselected hover tint.
    await selected.hover();
    await expect.poll(() => background(selected)).toBe(SELECTED_HOVER);
  });
});
