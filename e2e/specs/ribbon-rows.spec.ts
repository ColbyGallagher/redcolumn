import { expect, IMPERIAL, test, type App } from '../support/app.ts';

// Every ribbon group keeps to three rows of buttons, and no row starts behind the group's label
// (the Modify tab's Align group once wrapped to four rows and its last row sat behind the label,
// unclickable). Buttons' padding may reach a few pixels into the label strip; a row may not start there.

// The accented pseudo-locale is 40% longer than English, more than German (about 30%): if the
// ribbon holds its shape in it, it holds in any language we translate to.
for (const uiLanguage of ['en', 'en-XA']) test.describe(`ribbon layout (${uiLanguage})`, () => {
  test.use({ toolbar: 'ribbon', settings: { ...IMPERIAL, uiLanguage } });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('no group runs past three rows or under its label, on any tab', async ({ app }) => {
    const ribbon = app.page.locator('.ribbon, .rb-tabs');
    const tabs = await ribbon.getByRole('tab').allTextContents();
    expect(tabs.length).toBeGreaterThan(5);

    for (const name of tabs) {
      await ribbon.getByRole('tab', { name, exact: true }).click();
      await expect(ribbon.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');

      const problems = await app.page.evaluate(() => {
        const out: string[] = [];
        const groups = document.querySelectorAll<HTMLElement>('.ribbon .rb-group');
        for (const group of groups) {
          const label = group.querySelector<HTMLElement>('.rb-group-label')!;
          const items = group.querySelector<HTMLElement>('.rb-items')!;
          const name = label.textContent ?? '?';
          const labelTop = label.getBoundingClientRect().top;
          for (const el of items.querySelectorAll<HTMLElement>('*')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.top >= labelTop - 0.5) out.push(`${name}: <${el.tagName.toLowerCase()} class="${el.className}"> starts at ${r.top}, behind the label (top ${labelTop})`);
          }
          // Rows are the distinct tops among a stack's or grid's visible buttons.
          for (const box of items.querySelectorAll<HTMLElement>('.rb-stack, .rb-icon-grid')) {
            const tops = new Set<number>();
            for (const child of Array.from(box.children) as HTMLElement[]) {
              const r = child.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) tops.add(Math.round(r.top));
            }
            if (tops.size > 3) out.push(`${name}: ${box.className} has ${tops.size} rows`);
          }
        }
        return out;
      });
      expect(problems, `tab ${name}`).toEqual([]);
    }
  });
});

// Touch-screen computers (pointer: coarse) get larger buttons, but the ribbon keeps its height, so
// three rows of small buttons still have to end above the group's label.
test.describe('ribbon layout on a touch screen', () => {
  test.use({ toolbar: 'ribbon', hasTouch: true });

  test.beforeEach(async ({ app }) => {
    test.skip(app.kind === 'desktop', 'touch emulation is a browser context option');
    await app.open('plan.pdf');
    expect(await app.page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
  });

  /** Buttons that run into their group's label, or small ones under the 24px minimum touch target. */
  const badButtons = (app: App, root: string) =>
    app.page.evaluate((root) => {
      const out: string[] = [];
      for (const group of document.querySelectorAll<HTMLElement>(`${root} .rb-group`)) {
        const label = group.querySelector<HTMLElement>(':scope > .rb-group-label');
        if (!label) continue;
        const labelTop = label.getBoundingClientRect().top;
        for (const el of group.querySelectorAll<HTMLElement>(':scope > .rb-items .rb-btn')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const name = `${label.textContent}: ${el.dataset.ribbonCommand ?? el.textContent}`;
          if (r.bottom > labelTop + 0.5) out.push(`${name} ends at ${r.bottom}, below the label's top ${labelTop}`);
          if (el.classList.contains('small') && r.height < 24) out.push(`${name} is only ${r.height}px tall`);
        }
      }
      return out;
    }, root);

  for (const width of [1440, 900]) {
    test(`every button ends above its group label, on every tab and flyout (${width}px wide)`, async ({ app }) => {
      test.slow(); // every tab, and every collapsed group's flyout
      await app.cmd('tool.rect');
      await app.drag([300, 420], [420, 500]);
      await app.tool('select');
      const [rect] = await app.markups();
      // A selected markup shows the contextual tabs; Escape (closing a flyout) clears it, so reselect.
      const reselect = () => app.page.evaluate((id) => window.__nb.tools.select([id]), rect!.id);
      await reselect();
      await app.page.setViewportSize({ width, height: 900 });

      const ribbon = app.page.locator('.ribbon, .rb-tabs');
      await expect(ribbon.getByRole('tab', { name: 'Markup Modify', exact: true })).toBeVisible();
      for (const name of await ribbon.getByRole('tab').allTextContents()) {
        await reselect();
        // Dispatched: at 900px the crowded tab strip can cover the last tab, and this is about the body.
        await ribbon.getByRole('tab', { name, exact: true }).dispatchEvent('click');
        await expect(ribbon.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
        await expect.poll(() => badButtons(app, '.rb-body'), { message: `tab ${name}` }).toEqual([]);

        const toggles = app.page.locator('.rb-body .rb-group-toggle');
        for (let i = 0; i < (await toggles.count()); i++) {
          await toggles.nth(i).click();
          await expect(app.page.locator('.rb-group-flyout')).toBeVisible();
          expect(await badButtons(app, '.rb-group-flyout'), `tab ${name}, flyout ${i}`).toEqual([]);
          await app.page.keyboard.press('Escape');
          await expect(app.page.locator('.rb-group-flyout')).toHaveCount(0);
        }
      }
    });
  }
});
