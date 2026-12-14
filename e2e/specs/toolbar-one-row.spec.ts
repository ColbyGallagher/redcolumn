import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// The one-row toolbar (Toolbar Display › simplified, the default for these specs) never wraps: when a
// selection adds its style controls, what does not fit folds into More, and the bar keeps its height.

const select = (app: App, ids: string[]) => app.page.evaluate((ids) => window.__nb.tools.select(ids), ids);
const barHeight = (app: App) => app.page.locator('.menubar').evaluate((el) => el.getBoundingClientRect().height);
const pageTop = (app: App) => app.page.locator('.stage').first().evaluate((el) => el.getBoundingClientRect().top);

test.describe('one-row toolbar', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('selecting a markup adds its style controls without the bar growing; More shows the rest over the page', async ({ app }) => {
    await app.open('plan.pdf');
    await app.tool('rect');
    await app.drag([PLAN.room.x, PLAN.room.y], [PLAN.room.x + PLAN.room.w, PLAN.room.y + PLAN.room.h]);
    await app.tool('select');
    await select(app, []);
    const height = await barHeight(app);
    const top = await pageTop(app);

    const [rect] = await app.markups();
    await select(app, [rect!.id]);
    // The style controls arrive (Line width is one of them) ...
    const width = app.page.locator('.toolbar.tools').getByTitle(/width/i).first();
    await expect(width).toBeAttached();
    // ... and the bar and the page under it stay exactly where they were.
    await expect.poll(() => barHeight(app)).toBe(height);
    expect(await pageTop(app)).toBe(top);

    // Nothing wrapped: every control left showing on the row lies inside the bar.
    const outside = await app.page.locator('.toolbar.tools .tools-row').evaluate((row) => {
      const bar = row.closest('.menubar')!.getBoundingClientRect();
      return [...row.querySelectorAll('button, select, input, .tool-group')]
        .filter((el) => !el.closest('[data-folded]') && el.getBoundingClientRect().height > 0)
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.top < bar.top || r.bottom > bar.bottom;
        }).length;
    });
    expect(outside).toBe(0);

    // What did not fit is behind More, which opens over the page without moving it.
    const more = app.page.getByRole('button', { name: 'More tools' });
    await expect(more).toBeVisible();
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(app.page.locator('.toolbar.tools .tools-row [data-folded]').first()).toBeVisible();
    expect(await barHeight(app)).toBe(height);
    expect(await pageTop(app)).toBe(top);
    // Escape closes the panel (and, as on the page, drops the selection, so More may go with it).
    await app.page.keyboard.press('Escape');
    await expect(app.page.locator('.toolbar.tools .tools-row.expanded')).toHaveCount(0);
    expect(await barHeight(app)).toBe(height);
  });
});
