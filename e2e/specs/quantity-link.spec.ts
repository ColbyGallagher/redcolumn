import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, PDFHexString } from 'pdf-lib';
import { buildWorkbook } from '../../apps/web/src/sheetsync/xlsx.ts';
import { findSheet, readWorkbook } from '../../apps/web/src/sheetsync/xlsxRead.ts';
import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';

// Quantity Link: Excel cells holding filtered takeoff totals. The workbook is the estimator's own:
// its other cells and sheets must come through untouched. In the browser the file is reached through
// the File System Access API (stubbed here as a file held by the page) or, without it, uploaded and
// downloaded again; in the desktop app it is a file on disk, written while Excel does not have it open.

const r = PLAN.room;
const room: Pt[] = [
  [r.x, r.y],
  [r.x + r.w, r.y],
  [r.x + r.w, r.y + r.h],
  [r.x, r.y + r.h],
  [r.x, r.y],
];

/** The estimate: quantities to fill in column B, and a sheet of notes nobody links. */
const estimate = () =>
  buildWorkbook([
    { name: 'Estimate', table: [['Item', 'Qty', 'Rate'], ['5/8 GWB (sf)', 0, 2.5], ['Doors (ea)', 0, 400]] },
    { name: 'Notes', table: [['Prices valid 30 days']] },
  ]);

type Store = { add(m: object): void; update(id: string, patch: object): void; all(): { id: string; type: string }[] };

/** A count markup with `n` points on a page. */
const addDoors = (app: App, id: string, n: number, pageIndex = 0) =>
  app.page.evaluate(
    ([id, n, pageIndex]) =>
      (window.__nb.tools.store as unknown as Store).add({ id, type: 'count', subject: 'Door', pageIndex, points: Array.from({ length: n as number }, (_, i) => [300 + i * 20, 400]), style: { stroke: '#2563eb', strokeWidth: 1 }, author: 'E2E Tester', createdAt: 1, modifiedAt: 1, status: 'none' }),
    [id, n, pageIndex] as const,
  );

/** In the browser: a workbook the File System Access picker hands over, written back in the page. */
async function stubWorkbookPicker(app: App, bytes: Uint8Array) {
  await app.page.evaluate((b64) => {
    const w = window as unknown as { __qlFile: Uint8Array; __qlWrites: number; showOpenFilePicker: unknown };
    w.__qlFile = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    w.__qlWrites = 0;
    w.showOpenFilePicker = async () => [
      {
        kind: 'file',
        name: 'Estimate.xlsx',
        getFile: async () => new File([w.__qlFile as BlobPart], 'Estimate.xlsx'),
        queryPermission: async () => 'granted',
        requestPermission: async () => 'granted',
        createWritable: async () => {
          const parts: BlobPart[] = [];
          return {
            write: async (d: BlobPart) => void parts.push(d),
            close: async () => {
              w.__qlFile = new Uint8Array(await new Blob(parts).arrayBuffer());
              w.__qlWrites++;
            },
          };
        },
      },
    ];
  }, Buffer.from(bytes).toString('base64'));
}

/** Estimate!B2 and B3 as the workbook holds them now, and its sheet names. */
async function cells(read: () => Promise<Uint8Array>) {
  const book = await readWorkbook(await read());
  const rows = findSheet(book, 'Estimate')!.rows;
  return { gwb: rows[1]![1], doors: rows[2]![1], rate: rows[1]![2], sheets: book.sheets.map((s) => s.name) };
}

async function addLink(app: App, cell: string, total: string, subject: string, pages = '') {
  const dialog = app.page.getByRole('dialog', { name: 'Quantity Link' });
  await dialog.getByRole('button', { name: 'Add Link…' }).click();
  await dialog.getByLabel('Cell or name').fill(cell);
  await dialog.getByRole('combobox', { name: 'Total', exact: true }).selectOption(total);
  await dialog.getByRole('listbox', { name: 'Subject', exact: true }).selectOption([subject]);
  if (pages) await dialog.getByLabel('Pages').fill(pages);
  await dialog.getByRole('button', { name: 'Save Link' }).click();
}

test.describe('Quantity Link', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
    // A 20 ft x 10 ft room of 5/8 GWB, and five doors on page 1 in two count markups.
    await app.tool('area');
    await app.clicks(room);
    const [area] = await app.markups();
    expect(area).toMatchObject({ type: 'area', measurement: '200.00 sf' });
    await app.page.evaluate((id) => (window.__nb.tools.store as unknown as Store).update(id, { subject: '5/8 GWB' }), area!.id);
    await addDoors(app, 'door-a', 3);
    await addDoors(app, 'door-b', 2);
  });

  test('takeoff.quantityLink: cells follow the filtered totals as markups change; the rest of the workbook is kept', async ({ app }) => {
    let read: () => Promise<Uint8Array>;
    let dir: string | null = null;
    if (app.kind === 'desktop') {
      dir = makeTempDir('ql-');
      const file = join(dir, 'Estimate.xlsx');
      writeFileSync(file, estimate());
      await app.answerOpenDialog(file);
      read = async () => new Uint8Array(readFileSync(file));
    } else {
      await stubWorkbookPicker(app, estimate());
      read = async () => Uint8Array.from(Buffer.from(await app.page.evaluate(() => {
        const f = (window as unknown as { __qlFile: Uint8Array }).__qlFile;
        let bin = '';
        for (let i = 0; i < f.length; i += 0x8000) bin += String.fromCharCode(...f.subarray(i, i + 0x8000));
        return btoa(bin);
      }), 'base64'));
    }
    try {
      await app.cmd('takeoff.quantityLink');
      const dialog = app.page.getByRole('dialog', { name: 'Quantity Link' });
      await dialog.getByRole('button', { name: 'Choose Workbook…' }).click();
      await expect(dialog.getByTestId('ql-workbook-name')).toHaveText('Estimate.xlsx');

      // The preview shows what the cell will get while the filter is made.
      await dialog.getByRole('button', { name: 'Add Link…' }).click();
      await dialog.getByLabel('Cell or name').fill('Estimate!B3');
      await dialog.getByRole('combobox', { name: 'Total', exact: true }).selectOption('count');
      await dialog.getByRole('listbox', { name: 'Subject', exact: true }).selectOption(['Door']);
      // 3 + 2 doors.
      await expect(dialog.getByTestId('ql-preview')).toContainText('5 from 2 markups');
      await dialog.getByRole('button', { name: 'Save Link' }).click();
      await addLink(app, "'Estimate'!$B$2", 'area', '5/8 GWB', '1');
      await expect(dialog.getByTestId('ql-link')).toHaveCount(2);

      // Written without a click: the area of the room, and the doors.
      await expect.poll(async () => { const c = await cells(read); return [c.gwb, c.doors]; }, { timeout: 15_000 }).toEqual([200, 5]);
      const after = await cells(read);
      expect(after.rate).toBe(2.5);
      // The person's sheets, then the very hidden one that keeps the link definitions.
      expect(after.sheets).toEqual(['Estimate', 'Notes', '_redcolumn_qlinks']);

      // Another door on page 1 goes in; one on page 2 is counted too (the door link has no page range).
      await addDoors(app, 'door-c', 1);
      await addDoors(app, 'door-d', 4, 1);
      await expect.poll(async () => (await cells(read)).doors, { timeout: 15_000 }).toBe(10);
      await expect(dialog.getByTestId('ql-value').first()).toHaveText('10');

      // The links travel in the workbook: on a computer that has none of them, linking it brings them back.
      expect((await readWorkbook(await read())).sheets.find((s) => s.name === '_redcolumn_qlinks')?.state).toBe('veryHidden');
      await dialog.getByRole('button', { name: 'Unlink' }).click();
      await dialog.getByRole('button', { name: 'Remove link Estimate!B3' }).click();
      await dialog.getByRole('button', { name: 'Remove link Estimate!B2' }).click();
      await expect(dialog.getByTestId('ql-link')).toHaveCount(0);
      if (app.kind === 'desktop') await app.answerOpenDialog(join(dir!, 'Estimate.xlsx'));
      await dialog.getByRole('button', { name: 'Choose Workbook…' }).click();
      await expect(dialog.getByTestId('ql-link')).toHaveCount(2);
      // Area in the list's unit label (sf), not ft².
      await expect(dialog.getByTestId('ql-value')).toHaveText(['10', '200 sf']);
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('takeoff.updateQuantityLinks: without file writing, the updated workbook is downloaded', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'The desktop app writes the file itself');
    await app.page.evaluate(() => void delete (window as unknown as { showOpenFilePicker?: unknown }).showOpenFilePicker);
    await app.cmd('takeoff.quantityLink');
    const dialog = app.page.getByRole('dialog', { name: 'Quantity Link' });
    const chooser = app.page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: 'Choose Workbook…' }).click();
    await (await chooser).setFiles({ name: 'Estimate.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(estimate()) });
    await expect(dialog.getByTestId('ql-workbook-name')).toHaveText('Estimate.xlsx');
    await addLink(app, 'Estimate!B3', 'markups', 'Door');

    let download = app.page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download Updated Workbook' }).click();
    let file = await download;
    expect(file.suggestedFilename()).toBe('Estimate.xlsx');
    // Two door markups.
    expect((await cells(async () => new Uint8Array(readFileSync((await file.path())!)))).doors).toBe(2);

    // The command updates without the window: one more door markup.
    await dialog.getByRole('button', { name: 'Close' }).click();
    await addDoors(app, 'door-c', 1);
    download = app.page.waitForEvent('download');
    await app.cmd('takeoff.updateQuantityLinks');
    file = await download;
    const c = await cells(async () => new Uint8Array(readFileSync((await file.path())!)));
    expect([c.doors, c.rate, c.sheets]).toEqual([3, 2.5, ['Estimate', 'Notes', '_redcolumn_qlinks']]);
  });

  test('at 1440 x 900 the link form is readable: units as the list names them, one name per total, inputs full height', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'Layout and labels are the same in the desktop app; the browser picker is quicker to stub');
    await app.page.setViewportSize({ width: 1440, height: 900 });
    // A custom number column called Cost, like the built-in total.
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { columnSet(): { columns: unknown[]; statuses: unknown[] }; setColumnSet(s: object): void };
      const set = store.columnSet();
      store.setColumnSet({ ...set, columns: [...set.columns, { id: 'cost', name: 'Cost', type: 'number' }] });
    });
    await stubWorkbookPicker(app, estimate());
    await app.cmd('takeoff.quantityLink');
    const dialog = app.page.getByRole('dialog', { name: 'Quantity Link' });
    await dialog.getByRole('button', { name: 'Choose Workbook…' }).click();
    await dialog.getByRole('button', { name: 'Add Link…' }).click();
    const total = dialog.getByRole('combobox', { name: 'Total', exact: true });
    const names = await total.locator('option').allInnerTexts();
    expect(names.filter((n) => n === 'Cost')).toHaveLength(1);
    expect(names).toContain('Cost (custom column)');
    await total.selectOption('area');
    await dialog.getByRole('listbox', { name: 'Subject', exact: true }).selectOption(['5/8 GWB']);
    // The room's area (about 200; the clicks land a hair off the corners) in sf, as the list shows it.
    await expect(dialog.getByTestId('ql-preview')).toContainText(/^200(\.\d+)? sf from 1 markup/);
    // Every text box and drop-down is at least as tall as the text it holds.
    for (const field of [dialog.getByLabel('Cell or name'), total, dialog.getByLabel('Pages')]) {
      const box = (await field.boundingBox())!;
      const font = await field.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(box.height).toBeGreaterThanOrEqual(font * 1.5);
    }
  });

  test('a page range that cannot be read is refused, and a link to a sheet the workbook lacks says so', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'The same check runs in the desktop app; the browser picker is quicker to stub');
    await stubWorkbookPicker(app, estimate());
    await app.cmd('takeoff.quantityLink');
    const dialog = app.page.getByRole('dialog', { name: 'Quantity Link' });
    await dialog.getByRole('button', { name: 'Choose Workbook…' }).click();
    await dialog.getByRole('button', { name: 'Add Link…' }).click();
    await dialog.getByLabel('Cell or name').fill('Missing!A1');
    await dialog.getByLabel('Pages').fill('three');
    await expect(dialog.getByRole('button', { name: 'Save Link' })).toBeDisabled();
    await dialog.getByLabel('Pages').fill('1-3');
    await dialog.getByRole('button', { name: 'Save Link' }).click();
    await expect(dialog.getByText('The workbook has no sheet named “Missing”.')).toBeVisible({ timeout: 15_000 });
  });
});

test.describe('Quantity Link finds its links by the PDF’s own /ID', () => {
  /** A one-page PDF whose trailer /ID starts with `permanent` (hex). */
  async function pdfWithId(permanent: string) {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.context.trailerInfo.ID = doc.context.obj([PDFHexString.of(permanent), PDFHexString.of('0011')]);
    return Buffer.from(await doc.save({ useObjectStreams: false }));
  }
  /** The estimate with a links sheet holding one row (`id`, `name`, `pdf`) that links Estimate!B3. */
  const withRow = (id: string, name: string, pdf: string) =>
    buildWorkbook([
      { name: 'Estimate', table: [['Item', 'Qty', 'Rate'], ['5/8 GWB (sf)', 0, 2.5], ['Doors (ea)', 0, 400]] },
      { name: '_redcolumn_qlinks', table: [['redcolumn Quantity Link definitions', '2'], [`id:${id}`, name, `pdf:${pdf}`, JSON.stringify([{ id: 'ql-1', title: '', target: { sheet: 'Estimate', cell: 'B3' }, filter: { subjects: ['Door'] }, total: 'count' }])]] },
    ]);

  for (const c of [
    // Saved since with markups, and renamed: another hash and name, the same /ID. Found for certain.
    { name: 'by /ID', row: ['some-other-hash', 'Old name.pdf', 'a1b2c3d4'], byName: false },
    // Another /ID and other bytes, the same file name: found, and the dialog says it was by name only.
    { name: 'by file name only, which the dialog says', row: ['some-other-hash', 'Sheet A101.pdf', 'ffee0099'], byName: true },
  ] as const) {
    test(`a workbook's links are found ${c.name}`, async ({ app }) => {
      test.skip(app.kind === 'desktop', 'The matching is the same in the desktop app; the browser picker is quicker to stub');
      await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'Sheet A101.pdf', mimeType: 'application/pdf', buffer: await pdfWithId('a1b2c3d4') });
      await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith('Sheet A101'))).toBe(true);
      await stubWorkbookPicker(app, withRow(c.row[0], c.row[1], c.row[2]));
      await app.cmd('takeoff.quantityLink');
      const dialog = app.page.getByRole('dialog', { name: 'Quantity Link' });
      await dialog.getByRole('button', { name: 'Choose Workbook…' }).click();
      await expect(dialog.getByRole('button', { name: 'Remove link Estimate!B3' })).toBeVisible();
      await expect(dialog.getByTestId('ql-matched-by-name')).toHaveCount(c.byName ? 1 : 0);
    });
  }
});
