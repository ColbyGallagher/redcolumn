import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopExcel, ExcelFill, ExcelLiveOptions } from '../desktop/host.ts';
import { fillRegister } from './fillCopy.ts';
import { writeLocal } from './targets.ts';
import { buildWorkbook } from './xlsx.ts';
import { WorkbookPatch } from './xlsxPatch.ts';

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
