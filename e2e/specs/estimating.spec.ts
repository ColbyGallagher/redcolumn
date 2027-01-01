import { expect, openRibbonGroup, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// Estimating: a catalog item, an assembly that prices from it with a variable and a Yes/No switch,
// per-takeoff inputs, the totals with waste and rounding, then a takeoff template that measures
// the next area the same way.

// The ribbon's commands, and its tabs, which sit in the menu bar's row.
const ribbon = (app: App) => app.page.locator('.ribbon, .rb-tabs');
const button = (app: App, id: string) => ribbon(app).locator(`[data-ribbon-command="${id}"]`);
const openTab = (app: App) => ribbon(app).getByRole('tab', { name: 'Takeoff' }).click();

const r = PLAN.room;
/** The 20 ft x 10 ft room: 200 sf. */
const room: Pt[] = [
  [r.x, r.y],
  [r.x + r.w, r.y],
  [r.x + r.w, r.y + r.h],
  [r.x, r.y + r.h],
  [r.x, r.y],
];
/** A 5 ft x 5 ft square well clear of the room: 25 sf. */
const square: Pt[] = [
  [r.x, r.y + r.h + 60],
  [r.x + 50, r.y + r.h + 60],
  [r.x + 50, r.y + r.h + 110],
  [r.x, r.y + r.h + 110],
  [r.x, r.y + r.h + 60],
];

test.describe('estimating', () => {
  test.use({ toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
  });

  test('an item, an assembly with inputs, the quantities, then a template', async ({ app }) => {
    const { page } = app;

    // takeoff.items: one catalog item, with its cost, waste and rounding.
    await openTab(app);
    await openRibbonGroup(app, 'Estimating');
    for (const id of ['takeoff.items', 'takeoff.productLists', 'takeoff.templates', 'takeoff.saveTemplate']) await expect(button(app, id)).toBeVisible();
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    await items.getByRole('button', { name: '+ Item' }).click();
    const row = items.locator('tbody tr').first();
    await row.getByLabel('Item name').fill('Drywall sheet');
    await row.getByLabel('Item unit', { exact: true }).fill('sheets');
    await row.getByLabel('Item unit cost').fill('15');
    await row.getByLabel('Item waste percent').fill('10');
    await row.getByLabel('Item round up', { exact: true }).check();
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(items).toBeHidden();

    // An assembly that uses it: board layers (a variable) and both sides (a Yes/No switch).
    await app.cmd('tools.assemblies');
    const asm = page.getByRole('dialog', { name: 'Assemblies' });
    await asm.getByRole('button', { name: '+ New' }).click();
    await asm.getByRole('textbox', { name: 'Name', exact: true }).fill('Lined wall');
    await asm.getByRole('button', { name: '+ Variable' }).click();
    await asm.getByLabel('Variable name').nth(0).fill('Layers');
    await asm.getByLabel('Variable value').nth(0).fill('2');
    await asm.getByRole('button', { name: '+ Yes/No' }).click();
    await asm.getByLabel('Variable name').nth(1).fill('Both Sides');
    await expect(asm.getByLabel('Variable value').nth(1)).toHaveValue('1');
    await asm.getByLabel('Catalog item for New item').selectOption({ label: 'Drywall sheet' });
    // The Formula Builder: properties, functions and live checking.
    await asm.getByRole('button', { name: /^Formula Builder:/ }).click();
    const fb = page.getByRole('dialog', { name: 'Formula Builder' });
    await expect(fb.getByRole('group', { name: 'Yes/No switches' })).toContainText('[Both Sides]');
    await expect(fb.getByRole('list', { name: 'Functions' })).toContainText('CONVERT(value, "from", "to")');
    const box = fb.getByRole('textbox');
    await box.fill('[Area] * [Layers] * if([Both Sides], 2, 1) / [Nope]');
    await expect(fb.locator('.col-error')).toContainText('[Nope]');
    await box.fill('[Area] * [Layers] * if([Both Sides], 2, 1) / 32');
    await expect(fb.locator('.col-error')).toHaveCount(0);
    await fb.getByRole('button', { name: 'Done' }).click();
    await asm.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(asm).toBeHidden();

    // Draw the room, then apply the assembly: it asks for this takeoff's inputs.
    await app.tool('area');
    await app.clicks(room);
    const [area] = await app.markups();
    expect(area).toMatchObject({ type: 'area', measurement: '200.00 sf' });
    await page.keyboard.press('Escape');
    await page.evaluate((id) => window.__nb.tools.select([id]), area!.id);
    await app.panel('Measurements');
    // The Measurements panel's picker (the Markup properties group has one too).
    await page.getByRole('complementary').filter({ hasText: 'Measurement Properties' }).getByLabel('Assembly', { exact: true }).selectOption({ label: 'Lined wall' });
    const inputs = page.getByRole('dialog', { name: 'Assembly inputs' });
    await expect(inputs.getByLabel('Input Layers')).toHaveValue('2');
    await expect(inputs.getByLabel('Input Both Sides')).toHaveValue('1');
    await inputs.getByLabel('Input Layers').fill('3');
    await inputs.getByLabel('Input Both Sides').selectOption({ label: 'No' });
    await inputs.getByRole('button', { name: 'OK' }).click();
    await expect.poll(async () => (await app.raw())[0]!.assemblyInputs).toEqual({ Layers: 3, 'Both Sides': 0 });

    // 200 sf x 3 layers x 1 side / 32 = 18.75 sheets, +10% = 20.625: 21 sheets at 15.
    await app.cmd('tools.quantities');
    const totals = page.getByRole('dialog', { name: 'Takeoff quantities' });
    const sheets = totals.locator('tbody tr', { has: page.locator('td', { hasText: /^Drywall sheet/ }) });
    await expect(sheets.locator('td').nth(5)).toHaveText('21');
    await expect(sheets).toContainText('315.00');
    await totals.getByRole('button', { name: 'Close', exact: true }).click();

    // The inputs can be changed in the Measurements panel afterwards.
    await page.getByRole('group', { name: 'Assembly inputs' }).getByLabel('Input Both Sides').selectOption({ label: 'Yes' });
    await expect.poll(async () => (await app.raw())[0]!.assemblyInputs).toEqual({ Layers: 3 });

    // Right-click › Save as Template…
    await app.tool('select');
    const edge = await app.at([r.x + r.w / 2, r.y]);
    await page.mouse.click(edge.x, edge.y, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Save as Template…' }).click();
    const ask = page.getByRole('dialog', { name: 'Save as Template' });
    await ask.getByRole('textbox').fill('Lined wall, 3 layers');
    await ask.getByRole('button', { name: 'Save' }).click();
    await expect(app.notice()).toContainText('Lined wall, 3 layers');

    // Takeoff › Templates arms the area tool with it; the next area gets the assembly and inputs.
    await openTab(app);
    await openRibbonGroup(app, 'Estimating');
    await button(app, 'takeoff.templates').click();
    await page.getByRole('menuitem', { name: 'Lined wall, 3 layers' }).click();
    expect((await app.toolState()).tool).toBe('area');
    await app.clicks(square);
    const placed = (await app.raw()).filter((m) => m.type === 'area');
    expect(placed).toHaveLength(2);
    expect(placed[1]).toMatchObject({ assemblyId: placed[0]!.assemblyId, assemblyInputs: { Layers: 3 } });

    // 25 sf x 3 x 2 / 32 = 4.6875, +10% = 5.15625: 6 sheets; with the room's 200 x 3 x 2 / 32 x 1.1 = 41.25, 46.40625 in all: 47.
    await app.cmd('tools.quantities');
    await expect(sheets.locator('td').nth(5)).toHaveText('47');
    await totals.getByRole('button', { name: 'Close', exact: true }).click();

    // Rounding each measurement up first, as for offcuts that cannot be used elsewhere: 42 + 6 = 48.
    await app.cmd('takeoff.items');
    await row.getByLabel('Item round up each measurement').check();
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(items).toBeHidden();
    await app.cmd('tools.quantities');
    await expect(sheets.locator('td').nth(5)).toHaveText('48');
    await expect(sheets).toContainText('720.00');
    await totals.getByRole('button', { name: 'Close', exact: true }).click();

    // takeoff.templates: Manage Templates lists it.
    await app.cmd('takeoff.templates');
    const manage = page.getByRole('dialog', { name: 'Takeoff Templates' });
    await expect(manage.getByLabel('Template name')).toHaveValue('Lined wall, 3 layers');
    await manage.getByRole('button', { name: 'Cancel' }).click();
  });

  test('takeoff.productLists and takeoff.saveTemplate: a CSV price list sets an item’s cost', async ({ app }) => {
    const { page } = app;
    await app.cmd('takeoff.productLists');
    const lists = page.getByRole('dialog', { name: 'Product Lists' });
    await lists.getByLabel('Import CSV file').setInputFiles({ name: 'Supplier.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Unit Cost\nStud 2x4,4.25\nTrack,3.10\n') });
    await expect(lists.getByRole('table', { name: 'Records' }).locator('tbody tr')).toHaveCount(2);
    await lists.getByRole('button', { name: 'Save', exact: true }).click();

    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    await items.getByRole('button', { name: '+ Item' }).click();
    const row = items.locator('tbody tr').first();
    await row.getByLabel('Item name').fill('Studs');
    await row.getByLabel('Item product list').selectOption({ label: 'Supplier' });
    await expect(row.getByLabel('Item product record')).toHaveValue(/./);
    await expect(row).toContainText('4.25 (list)');
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    const raw = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { name: string; listRef?: unknown }[] } } }).store.estimating().items);
    expect(raw[0]).toMatchObject({ name: 'Studs', listRef: { listId: expect.any(String), recordId: expect.any(String) } });

    // takeoff.saveTemplate needs one measurement selected.
    expect((await app.command('takeoff.saveTemplate')).enabled).toBe(false);
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    await page.keyboard.press('Escape');
    const [run] = await app.markups();
    await page.evaluate((id) => window.__nb.tools.select([id]), run!.id);
    await app.cmd('takeoff.saveTemplate');
    const ask = page.getByRole('dialog', { name: 'Save as Template' });
    await ask.getByRole('button', { name: 'Save' }).click();
    const templates = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { templates: { tool: string }[] } } }).store.estimating().templates);
    expect(templates.map((t) => t.tool)).toEqual(['length']);
  });

  test('an item keeps the product list picked for it, even a new list with no records yet', async ({ app }) => {
    const { page } = app;
    await app.cmd('takeoff.productLists');
    const lists = page.getByRole('dialog', { name: 'Product Lists' });
    await lists.getByRole('button', { name: '+ New', exact: true }).click();
    await lists.getByRole('button', { name: 'Save', exact: true }).click();
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    await items.getByRole('button', { name: '+ Item' }).click();
    const row = items.locator('tbody tr').first();
    await row.getByLabel('Item name').fill('Bolts');
    await row.getByLabel('Item product list').selectOption({ label: 'New list' });
    await expect(row.getByLabel('Item product list')).not.toHaveValue('');
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    const saved = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { listRef?: { listId: string } }[]; productLists: { id: string; name: string; records: unknown[] }[] } } }).store.estimating());
    expect(saved.items[0]!.listRef?.listId).toBe(saved.productLists[0]!.id);
    await app.cmd('takeoff.items');
    await expect(page.getByRole('dialog', { name: 'Items' }).locator('tbody tr').first().getByLabel('Item product list')).not.toHaveValue('');
  });

  test('the Items list filters, suggests units, resizes its columns and wraps descriptions', async ({ app }) => {
    const { page } = app;
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    await items.getByRole('button', { name: '+ Item' }).click();
    const first = items.locator('tbody tr').first();
    await first.getByLabel('Item name').fill('Plasterboard');
    await first.getByLabel('Item number').fill('P-1');
    // The unit offers common units, and takes any other text.
    expect(await page.locator('#items-units option').count()).toBeGreaterThan(30);
    await first.getByLabel('Item unit', { exact: true }).fill('m²');
    await items.getByRole('button', { name: '+ Item' }).click();
    const second = items.locator('tbody tr').nth(1);
    await second.getByLabel('Item name').fill('Site labour');
    await second.getByLabel('Item category').selectOption({ label: 'Labour' });
    await second.getByLabel('Item unit', { exact: true }).fill('crew-shift');
    await expect(second.getByLabel('Item unit', { exact: true })).toHaveValue('crew-shift');

    // Filters: the button shows how many apply, and Clear brings everything back.
    await items.getByRole('button', { name: 'Filter', exact: true }).click();
    await items.getByLabel('Category filter').selectOption({ label: 'Labour' });
    await expect(items.locator('tbody tr')).toHaveCount(1);
    await expect(items.getByRole('button', { name: 'Filter (1)' })).toBeVisible();
    await items.getByLabel('Category filter').selectOption({ label: 'All' });
    await items.getByLabel('Unit filter').selectOption({ label: 'm²' });
    await expect(items.locator('tbody tr')).toHaveCount(1);
    await items.getByLabel('Unit filter').selectOption({ label: 'All' });
    await items.getByLabel('Item number filter').selectOption({ label: 'Missing a number' });
    await expect(items.locator('tbody tr').first().getByLabel('Item name')).toHaveValue('Site labour');
    await items.getByRole('button', { name: 'Clear filters' }).first().click();
    await expect(items.locator('tbody tr')).toHaveCount(2);
    await expect(items.getByRole('button', { name: 'Filter', exact: true })).toBeVisible();

    // A column resizes from its heading (arrow keys here), and never below its minimum.
    const col = items.locator('colgroup col').nth(10);
    const before = (await col.boundingBox())!.width;
    await items.getByRole('separator', { name: 'Resize the Description column' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await col.boundingBox())!.width).toBeGreaterThan(before + 5);
    for (let n = 0; n < 40; n++) await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => Math.round((await col.boundingBox())!.width)).toBe(100);

    // A long description wraps and the row grows to show it.
    const box = first.getByLabel('Item description');
    const short = (await box.boundingBox())!.height;
    await box.fill('Fire-rated plasterboard, 13 mm, tapered edge, for walls and ceilings in corridors and stairwells\nSecond line');
    await expect.poll(async () => (await box.boundingBox())!.height).toBeGreaterThan(short + 20);
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    const saved = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { name: string; unit: string; description?: string }[] } } }).store.estimating().items);
    expect(saved.map((i) => i.unit)).toEqual(['m²', 'crew-shift']);
    expect(saved[0]!.description).toContain('Second line');
  });

  test('typing in a filtered row keeps it listed, and a new item is not hidden by the filter', async ({ app }) => {
    const { page } = app;
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    for (const name of ['Bolts', 'Nuts']) {
      await items.getByRole('button', { name: '+ Item' }).click();
      await items.locator('tbody tr').last().getByLabel('Item name').fill(name);
    }
    await items.getByRole('button', { name: 'Filter', exact: true }).click();
    await items.getByLabel('Item number filter').selectOption({ label: 'Missing a number' });
    await expect(items.locator('tbody tr')).toHaveCount(2);
    // One character at a time: the row must stay while it no longer matches.
    const number = items.locator('tbody tr').first().getByLabel('Item number');
    await number.click();
    await page.keyboard.type('B-12');
    await expect(items.locator('tbody tr').first().getByLabel('Item number')).toHaveValue('B-12');
    await expect(items.locator('tbody tr')).toHaveCount(2);
    // Changing the filter lists only what matches.
    await items.getByLabel('Item number filter').selectOption({ label: 'Any' });
    await items.getByLabel('Item number filter').selectOption({ label: 'Missing a number' });
    await expect(items.locator('tbody tr')).toHaveCount(1);
    // A new item shows even though a filter would hide it.
    await items.getByLabel('Item number filter').selectOption({ label: 'Has a number' });
    await items.getByRole('button', { name: '+ Item' }).click();
    await expect(items.locator('tbody tr').last().getByLabel('Item name')).toHaveValue('New item');
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    const saved = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { name: string; itemNo?: string }[] } } }).store.estimating().items.map((i) => `${i.name}=${i.itemNo ?? ''}`));
    expect(saved).toEqual(['Bolts=B-12', 'Nuts=', 'New item=']);
  });

  test('a product list tried and then abandoned leaves no blank record behind', async ({ app }) => {
    const { page } = app;
    await app.cmd('takeoff.productLists');
    const lists = page.getByRole('dialog', { name: 'Product Lists' });
    await lists.getByRole('button', { name: '+ New', exact: true }).click();
    await lists.getByRole('button', { name: 'Save', exact: true }).click();
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    await items.getByRole('button', { name: '+ Item' }).click();
    const row = items.locator('tbody tr').first();
    await row.getByLabel('Item name').fill('Bolts');
    await row.getByLabel('Item product list').selectOption({ label: 'New list' });
    await row.getByLabel('Item product list').selectOption({ label: 'None' });
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    const saved = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { listRef?: unknown }[]; productLists: { records: unknown[] }[] } } }).store.estimating());
    expect(saved.items[0]!.listRef).toBeUndefined();
    expect(saved.productLists[0]!.records).toEqual([]);
  });

  test('sync item numbers: unticking a fill, conflicts left alone until picked, and undo', async ({ app }) => {
    const { page } = app;
    const est = () => page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { name: string; itemNo?: string }[] } } }).store.estimating().items.map((i) => `${i.name}=${i.itemNo ?? ''}`));
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    for (const [name, no] of [['Stud', 'S-1'], ['Plate', 'P-1']] as const) {
      await items.getByRole('button', { name: '+ Item' }).click();
      const row = items.locator('tbody tr').last();
      await row.getByLabel('Item name').fill(name);
      await row.getByLabel('Item number').fill(no);
    }
    await items.getByRole('button', { name: 'Save to Library' }).click();
    // In the document, Stud has another number and Plate has none.
    await items.locator('tbody tr').nth(0).getByLabel('Item number').fill('S-2');
    await items.locator('tbody tr').nth(1).getByLabel('Item number').fill('');
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    expect(await est()).toEqual(['Stud=S-2', 'Plate=']);

    await app.cmd('takeoff.syncItemNumbers');
    const sync = page.getByRole('dialog', { name: 'Sync Item Numbers' });
    await expect(sync.getByRole('table', { name: 'Item numbers to fill' }).locator('tbody tr')).toHaveCount(1);
    await expect(sync.getByRole('table', { name: 'Item number conflicts' }).locator('tbody tr')).toHaveCount(1);
    await expect(sync.getByRole('button', { name: 'Apply 1 change' })).toBeVisible();
    // Untick the fill: nothing is left to apply while the conflict is left as it is.
    await sync.getByRole('checkbox', { name: /^Fill Plate/ }).uncheck();
    await expect(sync.getByRole('button', { name: 'Apply 0 changes' })).toBeDisabled();
    // Pick the library's number for the conflict.
    await sync.getByLabel('Item number for Stud').selectOption({ label: 'S-1' });
    await expect(sync.getByRole('button', { name: 'Apply 1 change' })).toBeEnabled();
    await sync.getByRole('button', { name: 'Apply 1 change' }).click();
    await expect(sync).toBeHidden();
    expect(await est()).toEqual(['Stud=S-1', 'Plate=']);

    // One undo step brings the document back.
    await page.evaluate(() => (window.__nb.tools as unknown as { store: { undo(): unknown } }).store.undo());
    expect(await est()).toEqual(['Stud=S-2', 'Plate=']);
  });

  test('takeoff.syncItemNumbers fills a blank item number from the library, and sorting and exporting use the item number', async ({ app }) => {
    const { page } = app;
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    for (const [name, no] of [['Zinc flashing', 'B-10'], ['Anchor bolt', 'B-2'], ['Mortar', '']] as const) {
      await items.getByRole('button', { name: '+ Item' }).click();
      const row = items.locator('tbody tr').last();
      await row.getByLabel('Item name').fill(name);
      if (no) await row.getByLabel('Item number').fill(no);
    }
    // Sort by item number: B-2 before B-10, the blank last.
    await items.getByRole('button', { name: 'Sort by item no.' }).click();
    await expect(items.locator('tbody tr').nth(0).getByLabel('Item name')).toHaveValue('Anchor bolt');
    await expect(items.locator('tbody tr').nth(1).getByLabel('Item name')).toHaveValue('Zinc flashing');
    await expect(items.locator('tbody tr').nth(2).getByLabel('Item name')).toHaveValue('Mortar');
    // Export CSV: item number first, one row per item.
    await items.getByRole('button', { name: 'Export CSV…' }).click();
    await expect.poll(async () => (await app.saved()).length).toBeGreaterThan(0);
    const csv = Buffer.from((await app.saved()).at(-1)!.bytes).toString('utf8').replace(/^\uFEFF/, '').split('\r\n');
    expect(csv[0]!.split(',').slice(0, 2)).toEqual(['Item No', 'Name']);
    expect(csv.slice(1).map((l) => l.split(',').slice(0, 2).join('|'))).toEqual(['B-2|Anchor bolt', 'B-10|Zinc flashing', '|Mortar']);
    // Keep them in the library, then blank Anchor bolt's number in the document.
    await items.getByRole('button', { name: 'Save to Library' }).click();
    await items.locator('tbody tr').nth(0).getByLabel('Item number').fill('');
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(items).toBeHidden();

    await app.cmd('takeoff.syncItemNumbers');
    const sync = page.getByRole('dialog', { name: 'Sync Item Numbers' });
    await expect(sync.getByRole('table', { name: 'Item numbers to fill' }).locator('tbody tr')).toHaveCount(1);
    await expect(sync.getByRole('table', { name: 'Item numbers to fill' })).toContainText('B-2');
    await sync.getByRole('button', { name: 'Apply 1 change' }).click();
    await expect(sync).toBeHidden();
    const nos = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { name: string; itemNo?: string }[] } } }).store.estimating().items.map((i) => `${i.name}=${i.itemNo ?? ''}`));
    expect(nos).toEqual(['Anchor bolt=B-2', 'Zinc flashing=B-10', 'Mortar=']);
  });

  test('sort alphabetically and drag-and-drop reorder items, assemblies, assembly items, and product lists', async ({ app }) => {
    const { page } = app;

    // Seed items in unsorted order, sort A-Z, then drag to reorder manually, and verify persistence.
    await app.cmd('takeoff.items');
    const items = page.getByRole('dialog', { name: 'Items' });
    for (const name of ['Zinc flashing', 'Anchor bolt', 'Mortar']) {
      await items.getByRole('button', { name: '+ Item' }).click();
      await items.locator('tbody tr').last().getByLabel('Item name').fill(name);
    }
    await items.getByRole('button', { name: 'Sort items A–Z' }).click();
    await expect(items.locator('tbody tr').nth(0).getByLabel('Item name')).toHaveValue('Anchor bolt');
    await expect(items.locator('tbody tr').nth(1).getByLabel('Item name')).toHaveValue('Mortar');
    await expect(items.locator('tbody tr').nth(2).getByLabel('Item name')).toHaveValue('Zinc flashing');
    // Drag Zinc flashing to the top (before Anchor bolt).
    await items.getByRole('img', { name: 'Drag to reorder Zinc flashing' }).dragTo(items.locator('tbody tr').nth(0));
    await expect(items.locator('tbody tr').nth(0).getByLabel('Item name')).toHaveValue('Zinc flashing');
    await expect(items.locator('tbody tr').nth(1).getByLabel('Item name')).toHaveValue('Anchor bolt');
    await items.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(items).toBeHidden();

    const savedItems = await page.evaluate(() => (window.__nb.tools as unknown as { store: { estimating(): { items: { name: string }[] } } }).store.estimating().items.map((i) => i.name));
    expect(savedItems).toEqual(['Zinc flashing', 'Anchor bolt', 'Mortar']);

    // Assemblies and items within an assembly: sort A-Z / Z-A and drag-and-drop reorder.
    await app.cmd('tools.assemblies');
    const asm = page.getByRole('dialog', { name: 'Assemblies' });
    for (const name of ['Stud wall', 'Ceiling grid', 'Roof deck']) {
      await asm.getByRole('button', { name: '+ New' }).click();
      await asm.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
    }
    await asm.getByRole('button', { name: 'Sort assemblies A–Z' }).click();
    const asmRows = asm.getByRole('list', { name: 'Assemblies in this document' }).locator('li');
    await expect(asmRows.nth(0)).toContainText('Ceiling grid');
    await expect(asmRows.nth(1)).toContainText('Roof deck');
    await expect(asmRows.nth(2)).toContainText('Stud wall');
    // Drag Stud wall before Ceiling grid.
    await asmRows.nth(2).dragTo(asmRows.nth(0));
    await expect(asmRows.nth(0)).toContainText('Stud wall');
    await expect(asmRows.nth(1)).toContainText('Ceiling grid');

    // Add items inside the selected assembly (Roof deck), sort A-Z, then drag-and-drop reorder.
    await asm.locator('.asm-items tbody tr').nth(0).getByLabel('Item name').fill('Tape');
    await asm.getByRole('button', { name: '+ Item' }).click();
    await asm.locator('.asm-items tbody tr').nth(1).getByLabel('Item name').fill('Board');
    await asm.getByRole('button', { name: '+ Item' }).click();
    await asm.locator('.asm-items tbody tr').nth(2).getByLabel('Item name').fill('Screws');
    await asm.getByRole('button', { name: 'Sort assembly items A–Z' }).click();
    await expect(asm.locator('.asm-items tbody tr').nth(0).getByLabel('Item name')).toHaveValue('Board');
    await expect(asm.locator('.asm-items tbody tr').nth(1).getByLabel('Item name')).toHaveValue('Screws');
    await expect(asm.locator('.asm-items tbody tr').nth(2).getByLabel('Item name')).toHaveValue('Tape');
    await asm.getByRole('img', { name: 'Drag to reorder Tape' }).dragTo(asm.locator('.asm-items tbody tr').nth(0));
    await expect(asm.locator('.asm-items tbody tr').nth(0).getByLabel('Item name')).toHaveValue('Tape');
    await asm.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(asm).toBeHidden();

    const savedAssemblies = await page.evaluate(() =>
      (window.__nb.tools as unknown as { store: { assemblies(): { name: string; items: { name: string }[] }[] } }).store
        .assemblies()
        .map((a) => ({ name: a.name, items: a.items.map((i) => i.name) })),
    );
    expect(savedAssemblies.map((a) => a.name)).toEqual(['Stud wall', 'Ceiling grid', 'Roof deck']);
    expect(savedAssemblies.find((a) => a.name === 'Roof deck')?.items).toEqual(['Tape', 'Board', 'Screws']);

    // Product lists and records within a list: sort A-Z and drag-and-drop.
    await app.cmd('takeoff.productLists');
    const lists = page.getByRole('dialog', { name: 'Product Lists' });
    await lists.getByLabel('Import CSV file').setInputFiles({ name: 'Plumbing.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Unit Cost\nValve,12\nElbow,3\nPipe,8\n') });
    await lists.getByLabel('Import CSV file').setInputFiles({ name: 'Electrical.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Unit Cost\nWire,5\n') });
    await lists.getByRole('button', { name: 'Sort product lists A–Z' }).click();
    const listRows = lists.getByRole('list', { name: 'Product lists in this document' }).locator('li');
    await expect(listRows.nth(0)).toContainText('Electrical');
    await expect(listRows.nth(1)).toContainText('Plumbing');
    await listRows.nth(1).click();
    await lists.getByRole('button', { name: 'Sort records A–Z' }).click();
    const recRows = lists.getByRole('table', { name: 'Records' }).locator('tbody tr');
    await expect(recRows.nth(0).getByLabel('Name')).toHaveValue('Elbow');
    await expect(recRows.nth(1).getByLabel('Name')).toHaveValue('Pipe');
    await expect(recRows.nth(2).getByLabel('Name')).toHaveValue('Valve');
    await lists.getByRole('img', { name: 'Drag to reorder Valve' }).dragTo(recRows.nth(0));
    await expect(recRows.nth(0).getByLabel('Name')).toHaveValue('Valve');
    await lists.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(lists).toBeHidden();
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
