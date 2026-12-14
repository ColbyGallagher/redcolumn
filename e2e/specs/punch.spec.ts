import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// Punch lists and RFIs: numbered items placed on the plan, in a Space drawn over its room, moved
// through the punch statuses, filtered by trade and reported as a PDF and a CSV.

type Raw = { id: string; type: string; subject?: string; text?: string; status: string; comment?: string; fields?: Record<string, string> };
type Store = { columnSet(): { columns: { id: string; name: string }[]; statuses: { id: string; name: string }[] }; add(m: unknown): void; setField(ids: string[], column: string, value: string): void };

const r = PLAN.room;
const inRoom = (fx: number, fy: number): Pt => [r.x + r.w * fx, r.y + r.h * fy];

/** A Space named Kitchen over the plan's room. */
async function kitchen(app: App) {
  await app.page.evaluate((room) => {
    const store = window.__nb.tools.store as unknown as Store;
    const pts = [[room.x, room.y], [room.x + room.w, room.y], [room.x + room.w, room.y + room.h], [room.x, room.y + room.h]];
    store.add({ id: 'kitchen', type: 'space', pageIndex: 0, points: pts, subject: 'Kitchen', style: { stroke: '#0ea5e9', fill: '#0ea5e9', width: 1, opacity: 1, fillOpacity: 0.1 }, status: 'none', author: 'E2E Tester', createdAt: 1, modifiedAt: 1 });
  }, r);
}

/** Runs a punch tool, places an item by dragging inside the room, and answers its comment window. */
async function place(app: App, command: string, from: Pt, to: Pt, comment: string): Promise<Raw> {
  const before = new Set((await app.raw()).map((m) => m.id));
  await app.cmd(command);
  await app.drag(from, to);
  const ask = app.page.getByRole('dialog', { name: /what needs doing\?$/ });
  await expect(ask).toBeVisible();
  await ask.getByRole('textbox').fill(comment);
  await ask.getByRole('button', { name: 'OK' }).click();
  await expect(ask).toBeHidden();
  await expect.poll(async () => ((await app.raw()) as Raw[]).find((m) => !before.has(m.id) && m.comment === comment)).toBeTruthy();
  return ((await app.raw()) as Raw[]).find((m) => !before.has(m.id) && m.comment === comment)!;
}

const columnId = (app: App, name: string) => app.page.evaluate((n) => (window.__nb.tools.store as unknown as Store).columnSet().columns.find((c) => c.name === n)!.id, name);
const statusOf = async (app: App, id: string) => ((await app.raw()) as Raw[]).find((m) => m.id === id)!.status;

test.describe('punch', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await kitchen(app);
  });

  test('punch.item, punch.callout and punch.rfi number their items, open them and locate them in their Space', async ({ app }) => {
    const p1 = await place(app, 'punch.item', inRoom(0.2, 0.3), inRoom(0.4, 0.45), 'Outlet cover missing');
    expect(p1).toMatchObject({ type: 'flagLabel', subject: 'Punch Item', text: 'P-001', status: 'open' });
    // The punch columns came with the first item: its Location is the Space it was placed in.
    expect(p1.fields?.[await columnId(app, 'Location')]).toBe('Kitchen');

    const p2 = await place(app, 'punch.callout', inRoom(0.6, 0.6), inRoom(0.8, 0.2), 'Paint touch-up');
    expect(p2).toMatchObject({ type: 'callout', subject: 'Punch Item', text: 'P-002', status: 'open' });

    const q1 = await place(app, 'punch.rfi', inRoom(0.5, 0.7), inRoom(0.7, 0.85), 'Which tile in the kitchen?');
    expect(q1).toMatchObject({ type: 'flagLabel', subject: 'RFI', text: 'RFI-001', status: 'open' });
    // Outside every Space: no location.
    const p3 = await place(app, 'punch.item', [r.x + r.w + 60, r.y], [r.x + r.w + 120, r.y + 30], 'Door closer');
    expect(p3.text).toBe('P-003');
    expect(p3.fields?.[await columnId(app, 'Location')] ?? '').toBe('');

    // The columns and statuses are there once only.
    await app.cmd('punch.columns');
    await expect(app.page.getByText('The document has the punch columns and statuses already.')).toBeVisible();
    const set = await app.page.evaluate(() => (window.__nb.tools.store as unknown as Store).columnSet());
    expect(set.columns.map((c) => c.name)).toEqual(['Location', 'Trade', 'Assigned To', 'Due']);
    expect(set.statuses.map((s) => s.name).slice(-4)).toEqual(['Open', 'In Progress', 'Ready for Review', 'Closed']);
  });

  test('punch.nextStatus and punch.previousStatus step through the statuses, also by keyboard', async ({ app }) => {
    const p1 = await place(app, 'punch.item', inRoom(0.2, 0.3), inRoom(0.4, 0.45), 'Outlet cover missing');
    await app.page.evaluate((id) => window.__nb.tools.select([id]), p1.id);
    await app.cmd('punch.nextStatus');
    await expect.poll(() => statusOf(app, p1.id)).toBe('inProgress');
    // Alt+] is Next Status.
    await app.page.locator('.viewer, canvas').first().focus().catch(() => {});
    await app.page.keyboard.press('Alt+BracketRight');
    await expect.poll(() => statusOf(app, p1.id)).toBe('readyForReview');
    await app.cmd('punch.nextStatus');
    await expect.poll(() => statusOf(app, p1.id)).toBe('closed');
    // Closed is the last: Next Status leaves it there.
    await app.cmd('punch.nextStatus');
    await expect.poll(() => statusOf(app, p1.id)).toBe('closed');
    await app.cmd('punch.previousStatus');
    await expect.poll(() => statusOf(app, p1.id)).toBe('readyForReview');
  });

  test('punch.showOpen keeps the open items of one trade in the Markups list; punch.report exports them', async ({ app }) => {
    const p1 = await place(app, 'punch.item', inRoom(0.2, 0.3), inRoom(0.4, 0.45), 'Outlet cover missing');
    const p2 = await place(app, 'punch.item', inRoom(0.6, 0.3), inRoom(0.8, 0.45), 'Leaking trap');
    const p3 = await place(app, 'punch.item', inRoom(0.2, 0.7), inRoom(0.4, 0.85), 'Switch plate loose');
    const trade = await columnId(app, 'Trade');
    await app.page.evaluate(
      ([t, a, b, c]) => {
        const store = window.__nb.tools.store as unknown as Store & { update(id: string, p: unknown): void };
        store.setField([a!, c!], t!, 'Electrical');
        store.setField([b!], t!, 'Plumbing');
        // The third is done.
        store.update(c!, { status: 'closed' });
      },
      [trade, p1.id, p2.id, p3.id],
    );

    await app.cmd('punch.showOpen');
    const ask = app.page.getByRole('dialog', { name: 'Show Open Punch Items' });
    await ask.getByRole('radio', { name: 'Electrical' }).check();
    await ask.getByRole('button', { name: 'Show' }).click();
    // P-003 is Electrical but Closed; P-002 is open but Plumbing; the Space is not a punch item.
    await expect.poll(() => app.page.locator('.markups tr[data-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id')))).toEqual([p1.id]);

    await app.cmd('punch.report');
    const d = app.page.getByRole('dialog', { name: 'Punch Report' });
    await d.getByRole('checkbox', { name: /^Open items only/ }).check();
    await d.getByRole('radio', { name: /^CSV/ }).check();
    await d.getByRole('button', { name: 'Export' }).click();
    await expect(d).toBeHidden();
    await expect.poll(async () => (await app.saved()).length).toBe(1);
    const csv = (await app.saved())[0]!;
    expect(csv.name).toBe('plan punch report.csv');
    const lines = csv.bytes.toString('utf8').replace(/^﻿/, '').split('\r\n');
    expect(lines).toEqual([
      // Sheet (the page's label, none here) and Replies (none) are columns too.
      'Number,Type,Status,Trade,Assigned To,Due,Location,Sheet,Page,Comment,Replies,Photos',
      'P-001,Punch Item,Open,Electrical,,,Kitchen,,1,Outlet cover missing,,0',
      'P-002,Punch Item,Open,Plumbing,,,Kitchen,,1,Leaking trap,,0',
    ]);

    // The PDF: a card per item with a snapshot of the drawing around it, all three on one page.
    await app.cmd('punch.report');
    await d.getByRole('button', { name: 'Export' }).click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(2);
    const pdf = (await app.saved())[1]!;
    expect(pdf.name).toBe('plan punch report.pdf');
    const doc = await PDFDocument.load(pdf.bytes);
    expect(doc.getPageCount()).toBe(1);
    // Three snapshots, one per card (P-001, P-002 and the closed P-003: this report is every item).
    expect(doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).keys().length).toBe(3);
  });

  test('a punch walk: the comment shows in the list, Due is kept when another item is picked, statuses are the punch set, the report has sheet, local date and replies', async ({ app }) => {
    const p1 = await place(app, 'punch.item', inRoom(0.2, 0.3), inRoom(0.4, 0.45), 'Outlet cover missing');
    const p2 = await place(app, 'punch.item', inRoom(0.6, 0.3), inRoom(0.8, 0.45), 'Leaking trap');
    await app.page.evaluate((id) => {
      const store = window.__nb.tools.store as unknown as { editSheet(i: number, p: object): void; update(id: string, p: unknown): void };
      store.editSheet(0, { number: 'A-101' });
      store.update(id, { replies: [{ id: 'r1', author: 'Super', text: 'Fixed Monday', createdAt: 2 }] });
    }, p1.id);
    if (!(await app.page.locator('.markups-scroll').isVisible())) await app.cmd('window.markups');
    // The Comments column shows what needs doing, not the item's number.
    const row = app.page.locator(`.markups tr[data-id="${p1.id}"]`);
    const commentAt = (await app.page.locator('.markups thead th').allInnerTexts()).findIndex((t) => t.trim().startsWith('Comments'));
    expect(commentAt).toBeGreaterThanOrEqual(0);
    await expect(row.locator('td').nth(commentAt)).toContainText('Outlet cover missing');
    await expect(row.locator('td').nth(commentAt)).not.toContainText('P-001');
    // The Status column offers the punch statuses only.
    const statusSelect = row.locator('.status-cell select');
    expect(await statusSelect.locator('option').allInnerTexts()).toEqual(['—', 'Open', 'In Progress', 'Ready for Review', 'Closed']);

    // Due typed in Properties, then another item picked straight away: the date is kept.
    await app.page.evaluate((id) => window.__nb.tools.select([id]), p1.id);
    if (!(await app.page.locator('.props-panel').first().isVisible())) await app.cmd('window.properties');
    const due = app.page.locator('.props-panel input[type="date"]').first();
    await due.fill('2026-12-18');
    await app.page.evaluate((id) => window.__nb.tools.select([id]), p2.id);
    const dueId = await columnId(app, 'Due');
    await expect.poll(async () => ((await app.raw()) as Raw[]).find((m) => m.id === p1.id)!.fields?.[dueId]).toBe('2026-12-18');

    await app.cmd('punch.report');
    const d = app.page.getByRole('dialog', { name: 'Punch Report' });
    await d.getByRole('radio', { name: /^CSV/ }).check();
    await d.getByRole('button', { name: 'Export' }).click();
    await expect.poll(async () => (await app.saved()).length).toBe(1);
    const lines = (await app.saved())[0]!.bytes.toString('utf8').replace(/^\uFEFF/, '').split('\r\n');
    const local = await app.page.evaluate(() => new Date(Date.UTC(2026, 11, 18)).toLocaleDateString(undefined, { timeZone: 'UTC' }));
    expect(lines[1]).toBe(`P-001,Punch Item,Open,,,${local.includes(',') ? `"${local}"` : local},Kitchen,A-101,1,Outlet cover missing,Super: Fixed Monday,0`);
  });
});
