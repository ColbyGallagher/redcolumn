import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopExcel, ExcelFill, ExcelLiveOptions } from '../desktop/host.ts';
import { fillRegister } from './fillCopy.ts';
import { writeLocal } from './targets.ts';
import { buildWorkbook } from './xlsx.ts';
import { WorkbookPatch } from './xlsxPatch.ts';
import { findSheet, readWorkbook, workbookParts } from './xlsxRead.ts';

/** A desktop app that answers `write` with each of `answers` in turn, holding `file` on disk. */
function fakeExcel(answers: ('file' | 'merge')[], file: Uint8Array) {
  const writes: { xlsx: Uint8Array; live: ExcelLiveOptions | undefined }[] = [];
  const excel = {
    write: async (_id: string, xlsx: Uint8Array, _table: unknown, _extra: unknown, live?: ExcelLiveOptions) => {
      writes.push({ xlsx, live });
      return answers.shift()!;
    },
    read: async () => ({ kind: 'file' as const, bytes: file }),
  } as unknown as DesktopExcel;
  return { excel, writes };
}

test('a `merge` answer: the sheet is merged into the file on disk and written again, the person’s sheet kept', async () => {
  const file = buildWorkbook([{ name: 'Markups', table: [['Subject'], ['Old']] }, { name: 'Mine', table: [['Note']] }]);
  const { excel, writes } = fakeExcel(['merge', 'file'], file);
  assert.equal(await writeLocal(excel, 'xl-1', [{ name: 'Markups', table: [['Subject'], ['New']] }]), 'file');
  assert.equal(writes.length, 2);
  assert.equal(writes[1]!.live?.merged, true);
  assert.deepEqual((await WorkbookPatch.open(writes[1]!.xlsx)).sheetNames(), ['Markups', 'Mine']);
});

test('a `merge` answer twice is an error, not a success', async () => {
  const file = buildWorkbook([{ name: 'Markups', table: [['Subject']] }, { name: 'Mine', table: [['Note']] }]);
  const { excel } = fakeExcel(['merge', 'merge'], file);
  await assert.rejects(writeLocal(excel, 'xl-1', [{ name: 'Markups', table: [['Subject']] }]), /changed while it was being updated/);
});

test('without `fill` (a Mac or Linux) the page fills the client’s file itself', async () => {
  const source = buildWorkbook([{ name: 'Register', table: [['Item']] }]);
  const fill: ExcelFill = { sheet: 'Register', headerRow: 1, firstRow: 2, count: 1, columns: [{ col: 1, cells: ['First'] }], key: { col: 2, label: 'key', cells: ['k1'] }, firstCol: 1, below: 0, cells: [], hidden: { name: '_redcolumn', table: [['k']] }, validations: [], dates: [] };
  const done = await fillRegister({}, 'xl-1', 'Out', source, fill);
  assert.equal(done?.name, 'Out.xlsx');
  assert.ok(done?.bytes);
});

test('a `merge` answer with a very hidden sheet: it stays very hidden, and the person’s sheet is kept', async () => {
  const file = buildWorkbook([{ name: 'Markups', table: [['Subject']] }, { name: '_redcolumn', table: [['old']], state: 'veryHidden' }, { name: 'Mine', table: [['Note']] }]);
  const { excel, writes } = fakeExcel(['merge', 'file'], file);
  await writeLocal(excel, 'xl-1', [{ name: 'Markups', table: [['Subject'], ['New']] }, { name: '_redcolumn', table: [['new']], state: 'veryHidden' }]);
  const book = await readWorkbook(writes[1]!.xlsx);
  assert.deepEqual(book.sheets.map((s) => [s.name, s.state]), [['Markups', 'visible'], ['_redcolumn', 'veryHidden'], ['Mine', 'visible']]);
  assert.deepEqual(findSheet(book, '_redcolumn')!.rows, [['new']]);
});

test('a `merge` answer with rows reordered: links, checks and filter follow the rows', async () => {
  const sheet = (rows: string[]) => ({
    name: 'Markups',
    table: [['Item', 'Status'], ...rows.map((r) => [r, 'Open'])],
    links: rows.map((r, i) => ({ row: i + 1, col: 0, url: `redcolumn://markup?id=${r}` })),
    validations: [{ column: 1, kind: 'list' as const, source: '$A$1:$A$3', rows: [[rows.indexOf('b') + 1, rows.indexOf('b') + 1]] as const }],
  });
  const file = buildWorkbook([sheet(['a', 'b', 'c']), { name: 'Mine', table: [['Note']] }]);
  const { excel, writes } = fakeExcel(['merge', 'file'], file);
  await writeLocal(excel, 'xl-1', [sheet(['b', 'a'])]);
  const parts = workbookParts(writes[1]!.xlsx);
  const xml = (await parts.text('xl/worksheets/sheet1.xml'))!;
  const rels = (await parts.text('xl/worksheets/_rels/sheet1.xml.rels'))!;
  const targets = new Map([...rels.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(
    [...xml.matchAll(/<hyperlink ref="([^"]+)" r:id="([^"]+)"/g)].map((m) => [m[1], targets.get(m[2]!)]),
    [['A2', 'redcolumn://markup?id=b'], ['A3', 'redcolumn://markup?id=a']],
  );
  assert.equal(targets.size, 2);
  assert.deepEqual([...xml.matchAll(/sqref="([^"]+)"/g)].map((m) => m[1]), ['B2:B2']);
  assert.deepEqual([...xml.matchAll(/<autoFilter ref="([^"]+)"/g)].map((m) => m[1]), ['A1:B3']);
  // The order the file format fixes.
  const at = ['</sheetData>', '<autoFilter', '<dataValidations', '<hyperlinks'].map((t) => xml.indexOf(t));
  assert.ok(at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]!)), String(at));
});

test('a sheet replaced without its spec keeps no links, checks or filter by row', async () => {
  const file = buildWorkbook([{ name: 'Markups', table: [['Item'], ['a']], links: [{ row: 1, col: 0, url: 'https://example.com/a' }], validations: [{ column: 0, kind: 'date' }] }]);
  const patch = await WorkbookPatch.open(file);
  await patch.replaceSheet('Markups', [['Item'], ['b']]);
  const parts = workbookParts(patch.bytes());
  assert.doesNotMatch((await parts.text('xl/worksheets/sheet1.xml'))!, /hyperlink|dataValidation|autoFilter/);
  assert.doesNotMatch((await parts.text('xl/worksheets/_rels/sheet1.xml.rels'))!, /TargetMode="External"/);
});

test('a sheet with Excel tables keeps its table filter instead of adding a second sheet autoFilter', async () => {
  const file = buildWorkbook([{ name: 'Markups', table: [['Item'], ['a']] }]);
  const patch = await WorkbookPatch.open(file);
  const raw = (patch as unknown as { changed: Map<string, string> }).changed;
  const parts0 = workbookParts(file);
  const sheetXml = (await parts0.text('xl/worksheets/sheet1.xml'))!;
  raw.set('xl/worksheets/sheet1.xml', sheetXml.replace('</worksheet>', '<tableParts count="1"><tablePart r:id="rId9"/></tableParts></worksheet>'));
  await patch.replaceSheet('Markups', [['Item'], ['b']], undefined, { name: 'Markups', table: [['Item'], ['b']] });
  const xml = (await workbookParts(patch.bytes()).text('xl/worksheets/sheet1.xml'))!;
  assert.doesNotMatch(xml, /<(?:\w+:)?autoFilter\b/);
  assert.match(xml, /<tableParts\b/);
});
