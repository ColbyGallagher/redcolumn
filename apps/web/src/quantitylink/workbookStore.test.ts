import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { QuantityLinkDef, QuantityRecord } from '@nb/markup/quantityLink';
import { buildWorkbook } from '../sheetsync/xlsx.ts';
import { findSheet, readWorkbook, workbookParts } from '../sheetsync/xlsxRead.ts';
import { planLinks, storedLinksIn } from './apply.ts';
import { findStoredLinks, LINKS_SHEET, readStoredLinks, storedLinksTable } from './workbookStore.ts';

const estimate = () => buildWorkbook([{ name: 'Estimate', table: [['Item', 'Qty', 'Rate'], ['5/8 GWB', 0, 2.5]] }, { name: 'Notes', table: [['Prices valid 30 days']] }]);
const records: QuantityRecord[] = [{ subject: '5/8 GWB', label: '', layer: '', color: '', author: '', status: '', spaces: [], page: 1, values: { area: 120 }, units: { area: 'ft²' } }];
const gwb: QuantityLinkDef = { id: 'ql-1', title: 'Board', target: { sheet: 'Estimate', cell: 'B2' }, filter: { subjects: ['5/8 GWB'], pages: '1-3' }, total: 'area' };
const plans: QuantityLinkDef = { id: 'ql-2', title: '', target: { name: 'Door_Count' }, filter: { layers: ['Doors'] }, total: 'count' };
const tower = { id: 'a1b2c3', name: 'Tower A.pdf' };

test('the links written into a workbook come back when it is opened again; its other sheets are untouched', async () => {
  const before = estimate();
  const plan = await planLinks(before, [gwb, plans], records, tower);
  const book = await readWorkbook(plan.bytes);
  assert.deepEqual(book.sheets.map((s) => [s.name, s.state]), [['Estimate', 'visible'], ['Notes', 'visible'], [LINKS_SHEET, 'veryHidden']]);
  // The linked cell got its total (120 sf); every other cell is as it was.
  assert.deepEqual(findSheet(book, 'Estimate')!.rows, [['Item', 'Qty', 'Rate'], ['5/8 GWB', 120, 2.5]]);
  assert.deepEqual(findSheet(book, 'Notes')!.rows, [['Prices valid 30 days']]);
  const parts = workbookParts(plan.bytes);
  assert.equal(await parts.text('xl/worksheets/sheet2.xml'), await workbookParts(before).text('xl/worksheets/sheet2.xml'));
  // Another computer: same drawings, nothing stored locally. The links come back whole.
  assert.deepEqual(await storedLinksIn(plan.bytes, tower), [gwb, plans]);
  // The same drawings added after they were saved have another id: found by their file name.
  assert.deepEqual(await storedLinksIn(plan.bytes, { id: 'other', name: 'tower a.pdf' }), [gwb, plans]);
  assert.equal(await storedLinksIn(plan.bytes, { id: 'other', name: 'Podium.pdf' }), null);
  // The same cells for the live (Excel open) path, on the very hidden sheet.
  assert.ok(plan.cells.some((c) => c.sheet === LINKS_SHEET && c.cell === 'A2' && c.value === 'id:a1b2c3' && c.hidden));
});

test('unchanged definitions are not written again; another document’s row is kept beside this one', async () => {
  const first = await planLinks(estimate(), [gwb], records, tower);
  const again = await planLinks(first.bytes, [gwb], records, tower);
  // The total is the same too, so nothing at all is written.
  assert.deepEqual(again.cells.filter((c) => c.sheet === LINKS_SHEET), []);
  const podium = { id: 'ffee', name: 'Podium.pdf' };
  const both = await planLinks(first.bytes, [plans], records, podium);
  assert.deepEqual(await storedLinksIn(both.bytes, tower), [gwb]);
  assert.deepEqual(await storedLinksIn(both.bytes, podium), [plans]);
  // Removing every link empties the row rather than leaving the old list to come back.
  const none = await planLinks(both.bytes, [], records, tower);
  assert.deepEqual(await storedLinksIn(none.bytes, tower), []);
});

test("a document's row is found by the PDF's /ID first, then its hash, then its file name (which is reported)", () => {
  const towerWithId = { ...tower, pdfId: 'beef01' };
  const table = storedLinksTable(undefined, towerWithId, [gwb])!;
  // Row: id, file name, the /ID, then the JSON.
  assert.deepEqual(table[1]!.slice(0, 3), ['id:a1b2c3', 'Tower A.pdf', 'pdf:beef01']);
  // Saved since with markups: another hash, and renamed, but the same /ID.
  assert.deepEqual(findStoredLinks(table, { id: 'saved-since', name: 'Tower A rev 2.pdf', pdfId: 'beef01' }), { links: [gwb], by: 'pdfId' });
  // The same bytes on a computer that could not read the /ID: the hash.
  assert.deepEqual(findStoredLinks(table, tower), { links: [gwb], by: 'hash' });
  // Another /ID and other bytes: only the file name is left, and the caller is told.
  assert.deepEqual(findStoredLinks(table, { id: 'other', name: 'tower a.pdf', pdfId: 'cafe02' }), { links: [gwb], by: 'name' });
  assert.equal(findStoredLinks(table, { id: 'other', name: 'Podium.pdf', pdfId: 'cafe02' }), null);
  // The /ID wins over the hash: the hash's row was first added from the same bytes, but this drawing's /ID is on another row.
  const podium = { id: 'ffee', name: 'Podium.pdf', pdfId: 'cafe02' };
  const both = storedLinksTable(table, podium, [plans])!;
  assert.deepEqual(findStoredLinks(both, { id: 'a1b2c3', name: 'Tower A.pdf', pdfId: 'cafe02' }), { links: [plans], by: 'pdfId' });
  // Two rows with one /ID (a file copied from another keeps its /ID): not told apart by it, so the hash decides.
  const copied = [...table, ['id:twin', 'Tower B.pdf', 'pdf:beef01', JSON.stringify([plans])]];
  assert.deepEqual(findStoredLinks(copied, { id: 'twin', name: 'Tower B.pdf', pdfId: 'beef01' }), { links: [plans], by: 'hash' });
});

test('rows written before the /ID was kept still read, and gain it when written again', () => {
  const old = [['redcolumn Quantity Link definitions', '1'], ['id:a1b2c3', 'Tower A.pdf', JSON.stringify([gwb])]];
  assert.deepEqual(findStoredLinks(old, { ...tower, pdfId: 'beef01' }), { links: [gwb], by: 'hash' });
  const again = storedLinksTable(old, { ...tower, pdfId: 'beef01' }, [gwb])!;
  assert.deepEqual(again[1], ['id:a1b2c3', 'Tower A.pdf', 'pdf:beef01', JSON.stringify([gwb])]);
});

test('long definitions are split across cells and joined again', () => {
  const many: QuantityLinkDef[] = Array.from({ length: 200 }, (_, i) => ({ ...gwb, id: `ql-${i}`, title: 'x'.repeat(250) }));
  const table = storedLinksTable(undefined, tower, many)!;
  // About 200 × 400 characters of JSON: more than two 30,000-character cells.
  assert.ok(table[1]!.length >= 5 && table[1]!.slice(2).every((c) => c.length <= 30_000));
  assert.deepEqual(readStoredLinks(table, tower), many);
  // A workbook with no links for the document gets no sheet for an empty list.
  assert.equal(storedLinksTable(undefined, tower, []), null);
  // A sheet of that name that is not ours is not read.
  assert.equal(readStoredLinks([['Something else'], ['id:a1b2c3', 'Tower A.pdf', '[]']], tower), null);
});

/** openpyxl, when Python and the package are on this computer (not required: the check is extra). */
function openpyxl(): string | null {
  for (const cmd of [['python3', ['-c', 'import openpyxl']], ['uvx', ['--with', 'openpyxl', 'python', '-c', 'import openpyxl']]] as const) {
    try {
      execFileSync(cmd[0], [...cmd[1]], { stdio: 'ignore', timeout: 120_000 });
      return cmd[0];
    } catch {
      // Not here.
    }
  }
  return null;
}

test('openpyxl opens the workbook with the definitions in it', { skip: !openpyxl() && 'openpyxl is not installed' }, async () => {
  const plan = await planLinks(estimate(), [gwb, plans], records, tower);
  const dir = mkdtempSync(join(tmpdir(), 'qlinks-'));
  try {
    const file = join(dir, 'Estimate.xlsx');
    writeFileSync(file, plan.bytes);
    const script = `import openpyxl,sys\nwb=openpyxl.load_workbook(sys.argv[1])\nprint([(ws.title, ws.sheet_state) for ws in wb])\nprint(wb['Estimate']['B2'].value, wb['${LINKS_SHEET}']['A2'].value)`;
    const py = openpyxl()!;
    const out = execFileSync(py, py === 'uvx' ? ['--with', 'openpyxl', 'python', '-c', script, file] : ['-c', script, file], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(out.trim(), `[('Estimate', 'visible'), ('Notes', 'visible'), ('${LINKS_SHEET}', 'veryHidden')]\n120 id:a1b2c3`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
