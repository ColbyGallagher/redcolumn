import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// Takeoff › Define Portal: outline an area that is the same on several pages, link
// the pages, and markups drawn inside it on one page are mirrored to the others and kept in step.

const room = PLAN.room;
const margin = 20;
const outline = [
  [room.x - margin, room.y - margin],
  [room.x + room.w + margin, room.y - margin],
  [room.x + room.w + margin, room.y + room.h + margin],
  [room.x - margin, room.y + room.h + margin],
] as const;

type Raw = { id: string; pageIndex: number; type: string; points: [number, number][]; portalLink?: { portalId: string; linkId: string; clipped?: boolean }; comment?: string };
type RawPortal = { id: string; name: string; pages: number[]; points: [number, number][]; align?: Record<string, number[]>; doc?: string; peers?: { doc: string; name: string }[]; home?: string };
const raw = async (app: App) => (await app.raw()) as unknown as Raw[];

const portalsOf = (app: App) => app.page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.portals())) as RawPortal[]);
const currentPage = (app: App) => app.page.evaluate(() => window.__nb.viewer.currentPageIndex);
/** Shows a page, zoomed to the room and the portal around it. */
async function showPage(app: App, pageIndex: number) {
  await app.page.evaluate(([r, i]) => window.__nb.viewer.zoomToRect({ x: r.x - 100, y: r.y - 60, w: r.w + 200, h: r.h + 120 }, 1.2, i), [room, pageIndex] as const);
  await expect.poll(() => currentPage(app)).toBe(pageIndex);
}
const shiftedBy = (pts: readonly (readonly number[])[], dx: number, dy: number): [number, number][] => pts.map(([x, y]) => [x! + dx, y! + dy]);
const closeTo = (a: readonly (readonly number[])[], b: readonly (readonly number[])[], tol = 0.6) => a.length === b.length && a.every((p, i) => Math.abs(p[0]! - b[i]![0]!) <= tol && Math.abs(p[1]! - b[i]![1]!) <= tol);

async function definePortal(app: App) {
  await app.cmd('takeoff.definePortal');
  expect((await app.toolState()).tool).toBe('portalPolygon');
  await app.clicks(outline, 'enter');
  const dialog = app.page.getByRole('dialog', { name: 'Define Portal' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Name').fill('Typical floor');
  // Page 1 (where it was outlined) is ticked already; link pages 2 and 3.
  const boxes = dialog.getByRole('checkbox');
  await expect(boxes).toHaveCount(PLAN.pageCount);
  await expect(boxes.nth(0)).toBeChecked();
  await boxes.nth(1).check();
  await boxes.nth(2).check();
  await dialog.getByRole('button', { name: 'Create Portal' }).click();
  await expect(dialog).toBeHidden();
  expect((await app.toolState()).tool).toBe('select');
  return app.page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.portals())) as { name: string; pages: number[]; points: [number, number][] }[]);
}

test.describe('portals', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('takeoff.definePortal: a rectangle drawn inside the portal appears on every linked page', async ({ app }) => {
    const portals = await definePortal(app);
    expect(portals).toHaveLength(1);
    expect(portals[0]).toMatchObject({ name: 'Typical floor', pages: [0, 1, 2] });

    await app.tool('rect');
    await app.drag([room.x + 20, room.y + 20], [room.x + 60, room.y + 50]);
    const all = await raw(app);
    expect(all.map((m) => m.pageIndex).sort()).toEqual([0, 1, 2]);
    expect(new Set(all.map((m) => m.portalLink?.linkId)).size).toBe(1);
    expect(all.every((m) => !!m.portalLink)).toBe(true);
    // Same page coordinates on each page.
    expect(new Set(all.map((m) => JSON.stringify(m.points))).size).toBe(1);

    // An edit to one copy reaches the others; one undo takes it back on every page.
    const copy = all.find((m) => m.pageIndex === 2)!;
    await app.page.evaluate(() => window.__nb.tools.store.checkpoint());
    await app.page.evaluate((id) => window.__nb.tools.store.update(id, { comment: 'Typical unit' }), copy.id);
    await expect.poll(async () => (await raw(app)).filter((m) => m.comment === 'Typical unit').length).toBe(3);
    await app.page.evaluate(() => window.__nb.tools.store.checkpoint());
    await app.cmd('edit.undo');
    await expect.poll(async () => (await raw(app)).filter((m) => m.comment === 'Typical unit').length).toBe(0);
    expect(await raw(app)).toHaveLength(3);

    // One crossing the portal's edge stays on its own page.
    await app.tool('rect');
    await app.drag([room.x + room.w, room.y + 20], [room.x + room.w + 60, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(4);
  });

  test('takeoff.breakPortalLink: the selected copy becomes a local markup', async ({ app }) => {
    await definePortal(app);
    await app.tool('rect');
    await app.drag([room.x + 20, room.y + 20], [room.x + 60, room.y + 50]);
    const first = (await raw(app)).find((m) => m.pageIndex === 0)!;
    expect((await app.command('takeoff.breakPortalLink')).enabled).toBe(false);
    await app.page.evaluate((id) => window.__nb.tools.select([id]), first.id);
    await app.cmd('takeoff.breakPortalLink');
    const after = await raw(app);
    expect(after.find((m) => m.id === first.id)!.portalLink).toBeUndefined();
    expect(after.filter((m) => m.portalLink).length).toBe(2);
    // Deleting the local one leaves the mirrored copies.
    await app.page.evaluate((id) => window.__nb.tools.store.remove([id]), first.id);
    await expect.poll(async () => (await raw(app)).length).toBe(2);
  });

  test('takeoff.portals: lists the portal, warns on a differing scale, and removes it', async ({ app }) => {
    await definePortal(app);
    // Only page 1 is calibrated: pages 2 and 3 differ.
    await app.page.evaluate(() => window.__nb.tools.store.setScale([0], { metersPerPoint: 0.01, unit: 'm', label: '1:100' } as never));
    await app.cmd('takeoff.portals');
    const dialog = app.page.getByRole('dialog', { name: 'Portals' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Name')).toHaveValue('Typical floor');
    await expect(dialog.getByRole('alert')).toContainText('different scale');
    await dialog.getByRole('button', { name: 'Remove Portal' }).click();
    await expect(dialog).toBeHidden();
    expect(await app.page.evaluate(() => window.__nb.tools.store.portals().length)).toBe(0);
  });

  test('takeoff.definePortal: counts and lengths measured inside the portal read the same on every page, and follow an edit', async ({ app }) => {
    await definePortal(app);
    // 100 pt = 10 ft on all three pages.
    await app.page.evaluate(() => window.__nb.tools.store.setScale([0, 1, 2], { metersPerPoint: 3.048 / 100, unit: 'ft', feetInches: true, precision: 2, label: 'Calibrated' } as never));
    await app.tool('count');
    await app.clicks([[room.x + 20, room.y + 20], [room.x + 60, room.y + 20], [room.x + 100, room.y + 20]], 'enter');
    await app.tool('length');
    // 160 pt along the room: 16 ft.
    await app.clicks([[room.x + 20, room.y + 60], [room.x + 180, room.y + 60]]);
    for (const page of [1, 2, 3]) {
      const ms = await app.markups(page);
      expect(ms.map((m) => [m.type, m.measurement]).sort(), `page ${page}`).toEqual([['count', '3 ea'], ['length', `16'-0"`]]);
    }

    // Lengthen the length on page 1 to 180 pt (18 ft): every copy follows.
    const src = (await raw(app)).find((m) => m.pageIndex === 0 && m.points.length === 2)!;
    await app.page.evaluate((id) => window.__nb.tools.store.update(id, { points: [[320, 260], [500, 260]] } as never), src.id);
    for (const page of [1, 2, 3]) await expect.poll(async () => (await app.markups(page)).find((m) => m.type === 'length')?.measurement).toBe(`18'-0"`);
    // Add a fourth count point on page 3: every page counts four.
    const count3 = (await raw(app)).find((m) => m.pageIndex === 2 && m.points.length === 3)!;
    await app.page.evaluate(([id, pts]) => window.__nb.tools.store.update(id, { points: pts } as never), [count3.id, [...count3.points, [room.x + 140, room.y + 20]]] as const);
    for (const page of [1, 2, 3]) await expect.poll(async () => (await app.markups(page)).find((m) => m.type === 'count')?.measurement).toBe('4 ea');
    expect(app.errors).toEqual([]);
  });

  test('portals and their links survive Save and reopening, and keep mirroring', async ({ app }) => {
    await definePortal(app);
    await app.tool('rect');
    await app.drag([room.x + 20, room.y + 20], [room.x + 60, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(3);

    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const saved = (await app.saved()).at(-1)!;
    await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'portal-reopened.pdf', mimeType: 'application/pdf', buffer: saved.bytes });
    await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith('portal-reopened')), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await raw(app)).length, { timeout: 30_000 }).toBe(3);

    const portals = await app.page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.portals())) as { name: string; pages: number[] }[]);
    expect(portals).toMatchObject([{ name: 'Typical floor', pages: [0, 1, 2] }]);
    const back = await raw(app);
    expect(back.map((m) => m.pageIndex).sort()).toEqual([0, 1, 2]);
    expect(new Set(back.map((m) => m.portalLink?.linkId)).size).toBe(1);
    expect(back.every((m) => !!m.portalLink)).toBe(true);

    // Still mirrored: a comment on page 2's copy reaches the others; a new rectangle is copied.
    const copy = back.find((m) => m.pageIndex === 1)!;
    await app.page.evaluate((id) => window.__nb.tools.store.update(id, { comment: 'After reopening' }), copy.id);
    await expect.poll(async () => (await raw(app)).filter((m) => m.comment === 'After reopening').length).toBe(3);
    await app.tool('rect');
    await app.drag([room.x + 100, room.y + 20], [room.x + 140, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(6);
    expect(app.errors).toEqual([]);
  });
});

test.describe('portals: aligning, clipping, revisions and other documents', () => {
  test('takeoff.alignPortalPage: two points on each sheet align an offset page, and its copies move there', async ({ app }) => {
    await app.open('plan.pdf');
    await definePortal(app);
    await app.tool('rect');
    await app.drag([room.x + 20, room.y + 20], [room.x + 60, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(3);
    const src = (await raw(app)).find((m) => m.pageIndex === 0)!;

    await showPage(app, 1);
    await app.cmd('takeoff.alignPortalPage');
    expect((await app.toolState()).tool).toBe('portalAlign');
    // Step 1 shows the portal's page: the room's two top corners there.
    await expect.poll(() => currentPage(app)).toBe(0);
    await app.clicks([[room.x, room.y], [room.x + room.w, room.y]]);
    // Step 2 shows page 2: the same corners where its drawing sits, 30 right and 20 down.
    await expect.poll(() => currentPage(app)).toBe(1);
    await app.clicks([[room.x + 30, room.y + 20], [room.x + room.w + 30, room.y + 20]]);
    await expect.poll(async () => (await app.toolState()).tool).toBe('select');

    const [portal] = await portalsOf(app);
    const t = portal!.align!['1']!;
    // Clicks land within a fraction of a point, so the turn is near zero, not exactly zero.
    expect(t.map((v) => Math.round(v * 10) / 10 + 0)).toEqual([1, 0, 0, 1, 30, 20]);
    const after = await raw(app);
    expect(closeTo(after.find((m) => m.pageIndex === 1)!.points, shiftedBy(src.points, 30, 20))).toBe(true);
    expect(after.find((m) => m.pageIndex === 2)!.points).toEqual(src.points);

    // Drawn afterwards on page 1, a markup lands 30 right and 20 down on page 2 only.
    await showPage(app, 0);
    await app.tool('rect');
    await app.drag([room.x + 100, room.y + 20], [room.x + 140, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(6);
    const second = (await raw(app)).filter((m) => m.portalLink?.linkId !== src.portalLink!.linkId);
    const at = (page: number) => second.find((m) => m.pageIndex === page)!.points;
    expect(closeTo(at(1), shiftedBy(at(0), 30, 20))).toBe(true);
    expect(at(2)).toEqual(at(0));
    expect(app.errors).toEqual([]);
  });

  test('takeoff.definePortal: a length and an area crossing the edge are copied cut at it, measuring the part inside', async ({ app }) => {
    await app.open('plan.pdf');
    await definePortal(app);
    // 100 pt = 10 ft on all three pages.
    await app.page.evaluate(() => window.__nb.tools.store.setScale([0, 1, 2], { metersPerPoint: 3.048 / 100, unit: 'ft', feetInches: true, precision: 2, label: 'Calibrated' } as never));
    await showPage(app, 0);
    // The portal's left edge is at x = room.x − 20. A length from 60 pt left of the room to 100 pt
    // into it is 160 pt (16 ft); inside the portal, from the edge, 120 pt (12 ft).
    await app.tool('length');
    await app.clicks([[room.x - 60, room.y + 20], [room.x + 100, room.y + 20]]);
    // An area 100 pt wide (from 60 pt left of the room) and 40 pt high: 10 ft × 4 ft = 40 sf.
    // Inside the portal, 60 pt wide: 6 ft × 4 ft = 24 sf.
    await app.tool('area');
    await app.clicks([[room.x - 60, room.y + 45], [room.x + 40, room.y + 45], [room.x + 40, room.y + 85], [room.x - 60, room.y + 85]], 'enter');
    await expect.poll(async () => (await raw(app)).length).toBe(6);
    const measured = async (page: number) => (await app.markups(page)).map((m) => [m.type, m.measurement]).sort();
    expect(await measured(1)).toEqual([['area', '40.00 sf'], ['length', `16'-0"`]]);
    for (const page of [2, 3]) expect(await measured(page), `page ${page}`).toEqual([['area', '24.00 sf'], ['length', `12'-0"`]]);
    const all = await raw(app);
    expect(all.filter((m) => m.pageIndex === 0).every((m) => !m.portalLink?.clipped)).toBe(true);
    expect(all.filter((m) => m.pageIndex > 0).every((m) => m.portalLink?.clipped)).toBe(true);

    // Moving the drawn length 40 pt right leaves 160 pt inside: the copies follow, 16 ft.
    const length = all.find((m) => m.pageIndex === 0 && m.type === 'length')!;
    await app.page.evaluate(([id, pts]) => window.__nb.tools.store.update(id, { points: pts } as never), [length.id, shiftedBy(length.points, 40, 0)] as const);
    for (const page of [2, 3]) await expect.poll(async () => (await app.markups(page)).find((m) => m.type === 'length')?.measurement).toBe(`16'-0"`);
    expect(app.errors).toEqual([]);
  });

  test('document.slipSheet: a linked page replaced by a revision plotted elsewhere keeps the portal, re-aligned', async ({ app }) => {
    await app.open('plan.pdf');
    await definePortal(app);
    await app.tool('rect');
    await app.drag([room.x + 20, room.y + 20], [room.x + 60, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(3);
    const before = await raw(app);
    const [dx, dy] = PLAN.shifted;

    // Sheet 1 comes back as plan-shifted.pdf: the same drawing, 24 pt right and 16 pt down. Other
    // markups are not moved, but the portal's page is lined up anyway.
    await app.cmd('document.slipSheet');
    const dialog = app.page.locator('form.slip-sheet');
    await dialog.locator('input[type=file]').setInputFiles(app.fixture('plan-shifted.pdf'));
    await dialog.getByLabel('By page order').check();
    await dialog.getByLabel('Move markups to line up with the new sheets').uncheck();
    await dialog.getByRole('button', { name: 'Slip Sheet' }).click();
    await expect(app.page.locator('.notice')).toContainText('replaced 1 sheet', { timeout: 60_000 });

    const [portal] = await portalsOf(app);
    expect(portal!.pages).toEqual([0, 1, 2]);
    const t = portal!.align!['0']!;
    expect(Math.abs(t[4]! - dx)).toBeLessThan(1);
    expect(Math.abs(t[5]! - dy)).toBeLessThan(1);
    expect(Math.abs(t[0]! - 1)).toBeLessThan(0.002);
    const after = await raw(app);
    const was = before.find((m) => m.pageIndex === 0)!;
    expect(closeTo(after.find((m) => m.id === was.id)!.points, shiftedBy(was.points, dx, dy), 1)).toBe(true);
    expect(new Set(after.map((m) => m.portalLink?.linkId)).size).toBe(1);
    // Drawn on page 2 now, a markup lands on the moved drawing of sheet 1.
    await showPage(app, 1);
    await app.tool('rect');
    await app.drag([room.x + 100, room.y + 20], [room.x + 140, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(6);
    const fresh = (await raw(app)).filter((m) => m.portalLink?.linkId !== was.portalLink!.linkId);
    const at = (page: number) => fresh.find((m) => m.pageIndex === page)!.points;
    expect(closeTo(at(0), shiftedBy(at(1), dx, dy), 1)).toBe(true);
    expect(app.errors).toEqual([]);
  });

  test('takeoff.definePortal: a portal links pages of two open documents, auto-aligns, and both files reopen linked', async ({ app }) => {
    const [dx, dy] = PLAN.shifted;
    await app.open('plan.pdf');
    await app.open('plan-shifted.pdf');
    const tabOf = (shifted: boolean) => (shifted ? app.page.locator('.doc-tab', { hasText: 'shifted' }) : app.page.locator('.doc-tab', { hasText: 'plan' }).filter({ hasNotText: 'shifted' }));
    const activate = async (shifted: boolean) => {
      await tabOf(shifted).first().click();
      await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name.includes('shifted')).toBe(shifted);
    };
    await activate(false);
    await app.cmd('takeoff.definePortal');
    await app.clicks(outline, 'enter');
    const dialog = app.page.getByRole('dialog', { name: 'Define Portal' });
    await dialog.getByLabel('Name').fill('Typical floor');
    // Level 2 is plan.pdf's first page; Level 3 is plan-shifted.pdf's only page.
    const elsewhere = dialog.locator('fieldset.portal-other-document');
    await expect(elsewhere).toContainText('plan-shifted');
    await elsewhere.getByRole('checkbox').first().check();
    await dialog.getByRole('button', { name: 'Create Portal' }).click();
    await expect(dialog).toBeHidden();
    const [home] = await portalsOf(app);
    expect(home).toMatchObject({ name: 'Typical floor', pages: [0] });
    expect(home!.peers).toHaveLength(1);

    await app.tool('rect');
    await app.drag([room.x + 20, room.y + 20], [room.x + 60, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(1);
    const drawn = (await raw(app))[0]!;
    await activate(true);
    await expect.poll(async () => (await raw(app)).length).toBe(1);
    const [there] = await portalsOf(app);
    expect(there!.id).toBe(home!.id);
    expect(there!.home).toBe(home!.doc);
    expect((await raw(app))[0]!.points).toEqual(drawn.points);

    // Auto-align finds the drawing 24 right and 16 down on this sheet; the copy moves there.
    await app.cmd('takeoff.portals');
    const portals = app.page.getByRole('dialog', { name: 'Portals' });
    await portals.getByRole('button', { name: /^Auto-align/ }).click();
    await expect.poll(async () => (await portalsOf(app))[0]!.align?.['0']?.[4] ?? 0, { timeout: 30_000 }).toBeGreaterThan(dx - 1);
    const t = (await portalsOf(app))[0]!.align!['0']!;
    expect(Math.abs(t[4]! - dx)).toBeLessThan(1);
    expect(Math.abs(t[5]! - dy)).toBeLessThan(1);
    expect(closeTo((await raw(app))[0]!.points, shiftedBy(drawn.points, dx, dy), 1)).toBe(true);

    // An edit here reaches the first document.
    const copy = (await raw(app))[0]!;
    await app.page.evaluate((id) => window.__nb.tools.store.update(id, { comment: 'Typical unit' }), copy.id);
    await activate(false);
    await expect.poll(async () => (await raw(app))[0]!.comment).toBe('Typical unit');

    // Saved, each file opens linked again: drawing in one reaches the other.
    const saveActive = async (name: string) => {
      const count = (await app.saved()).length;
      await app.cmd('file.saveAs');
      await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBeGreaterThan(count);
      return { name, mimeType: 'application/pdf', buffer: (await app.saved()).at(-1)!.bytes };
    };
    const level2 = await saveActive('level-2-reopened.pdf');
    await activate(true);
    const level3 = await saveActive('level-3-reopened.pdf');
    for (const f of [level2, level3]) {
      await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles(f);
      await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith(f.name.replace('.pdf', ''))), { timeout: 30_000 }).toBe(true);
    }
    const show = async (name: string) => {
      await app.page.locator('.doc-tab', { hasText: name }).first().click();
      await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name.startsWith(name)).toBe(true);
    };
    await show('level-3-reopened');
    await expect.poll(async () => (await portalsOf(app))[0]?.home).toBe(home!.doc);
    await show('level-2-reopened');
    await expect.poll(async () => (await portalsOf(app))[0]?.peers?.length).toBe(1);
    await showPage(app, 0);
    await app.tool('rect');
    await app.drag([room.x + 100, room.y + 20], [room.x + 140, room.y + 50]);
    await expect.poll(async () => (await raw(app)).length).toBe(2);
    const l2 = (await raw(app)).find((m) => m.comment !== 'Typical unit')!;
    await show('level-3-reopened');
    await expect.poll(async () => (await raw(app)).length).toBe(2);
    const l3 = (await raw(app)).find((m) => m.comment !== 'Typical unit')!;
    expect(closeTo(l3.points, shiftedBy(l2.points, dx, dy), 1)).toBe(true);
    expect(app.errors).toEqual([]);
  });
});
