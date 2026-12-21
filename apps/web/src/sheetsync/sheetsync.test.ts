import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWorkbook, buildXlsx, columnName, sheetName, zipStore } from './xlsx.ts';
import { toTable } from './table.ts';

test('columnName counts like a spreadsheet', () => {
  assert.equal(columnName(0), 'A');
  assert.equal(columnName(25), 'Z');
  assert.equal(columnName(26), 'AA');
  assert.equal(columnName(701), 'ZZ');
  assert.equal(columnName(702), 'AAA');
});

test('sheetName drops characters Excel forbids and caps the length', () => {
  assert.equal(sheetName('A/B:C?'), 'A B C');
  assert.equal(sheetName('x'.repeat(40)).length, 31);
  assert.equal(sheetName('///'), 'Markups');
});

/** Reads the stored entries back out of a zip, checking the CRCs on the way. */
function unzip(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const out = new Map<string, string>();
  let eocd = zip.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(p, true), 0x02014b50);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    const dataStart = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    out.set(name, new TextDecoder().decode(zip.subarray(dataStart, dataStart + size)));
    p += 46 + nameLen;
  }
  return out;
}

test('zipStore round-trips files', () => {
  const enc = new TextEncoder();
  const parts = unzip(zipStore([{ name: 'a.txt', data: enc.encode('hello') }, { name: 'dir/b.txt', data: enc.encode('') }]));
  assert.equal(parts.get('a.txt'), 'hello');
  assert.equal(parts.get('dir/b.txt'), '');
});

test('buildXlsx writes numbers as numbers and escapes text', () => {
  const parts = unzip(buildXlsx([['Subject', 'Length'], ['a <b> & "c"\u0001', 12.5], ['', 3]], 'Plan: 1'));
  const sheet = parts.get('xl/worksheets/sheet1.xml')!;
  assert.match(sheet, /<c r="B2"><v>12.5<\/v><\/c>/);
  assert.match(sheet, /a &lt;b&gt; &amp; &quot;c&quot;</);
  assert.ok(!sheet.includes('\u0001'));
  assert.ok(!sheet.includes('r="A3"'), 'blank cells are omitted');
  assert.match(sheet, /<autoFilter ref="A1:B3"\/>/);
  assert.match(parts.get('xl/workbook.xml')!, /name="Plan  1"/);
  for (const name of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/styles.xml', 'xl/_rels/workbook.xml.rels']) assert.ok(parts.has(name), name);
});

test('toTable puts numbers in as numbers and keeps measurement text', () => {
  const cols = [
    { key: 'subject', label: 'Subject', defaultWidth: 1 },
    { key: 'length', label: 'Length', defaultWidth: 1 },
    { key: 'measurement', label: 'Measurement', defaultWidth: 1 },
    { key: 'date', label: 'Date', defaultWidth: 1 },
  ];
  const rows = [
    {
      markup: { modifiedAt: Date.UTC(2026, 0, 2, 3, 4, 5) } as never,
      cells: { subject: { text: 'Wall', num: null }, length: { text: '12.5 m', num: 12.5 }, measurement: { text: '12.5 m', num: 12.5 } },
    },
  ];
  assert.deepEqual(toTable(rows, cols), [['Subject', 'Length', 'Measurement', 'Date'], ['Wall', 12.5, '12.5 m', '2026-01-02 03:04:05']]);
});

import { LocalExcelTarget, SyncStoppedError } from './targets.ts';
import { escapeRegExp } from '@nb/i18n';
test('LocalExcelTarget sends the .xlsx and the table to the desktop app', async () => {
  const sent: { id: string; size: number; table: unknown }[] = [];
  const excel = {
    pick: async (name: string) => ({ id: 'xl-1', name: `${name}.xlsx` }),
    write: async (id: string, xlsx: Uint8Array, table: (string | number)[][]) => {
      sent.push({ id, size: xlsx.byteLength, table });
      return 'live' as const;
    },
    open: async () => undefined,
    show: async () => undefined,
  };
  const made = await LocalExcelTarget.create('Plan markups', [['A'], ['x']], excel);
  assert.deepEqual(made?.link, { provider: 'excel-local', id: 'xl-1', url: '', title: 'Plan markups.xlsx' });
  await made!.target.push([['A'], ['=1']]);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => s.id === 'xl-1' && s.size > 0));
  assert.deepEqual(sent[1]!.table, [['A'], ['=1']], 'the desktop app makes formula-like text safe itself');
});

test('LocalExcelTarget.create is null when the Save dialog is cancelled', async () => {
  const excel = { pick: async () => null, write: async () => assert.fail('nothing to write'), open: async () => undefined, show: async () => undefined };
  assert.equal(await LocalExcelTarget.create('x', [['A']], excel), null);
});

test('LocalExcelTarget stops retrying a workbook the desktop app no longer knows', async () => {
  const excel = {
    pick: async () => null,
    write: async () => {
      throw new Error('That workbook is no longer linked. Choose it again.');
    },
    open: async () => undefined,
    show: async () => undefined,
  };
  await assert.rejects(new LocalExcelTarget('xl-1', excel).push([['A']]), (err: Error) => err instanceof SyncStoppedError);
});

test('LocalExcelTarget sends further sheets in the workbook and beside the table', async () => {
  const sent: { size: number; extra: unknown }[] = [];
  const excel = {
    pick: async () => null,
    write: async (_id: string, xlsx: Uint8Array, _table: (string | number)[][], extra?: { name: string; table: (string | number)[][] }[]) => {
      sent.push({ size: xlsx.byteLength, extra });
      return 'file' as const;
    },
    open: async () => undefined,
    show: async () => undefined,
  };
  const target = new LocalExcelTarget('xl-1', excel);
  await target.push([['A']]);
  await target.push([['A']], [{ name: 'Quantities', table: [['Item'], ['Stud']] }]);
  assert.equal(sent[0]!.extra, undefined);
  assert.deepEqual(sent[1]!.extra, [{ name: 'Quantities', table: [['Item'], ['Stud']] }]);
  assert.ok(sent[1]!.size > sent[0]!.size);
});

test('shaded cells and checks that refuse or explain: their fills, and checks on runs of rows', () => {
  const spec = {
    name: 'Markups',
    table: [['key', 'ID', 'Label'], ['m1', 1, 'A'], ['m2', 2, ''], ['m3', 3, 'C']],
    shading: [
      { kind: 'lockedHead' as const, rows: [0, 0] as const, cols: [1, 1] as const },
      { kind: 'openHead' as const, rows: [0, 0] as const, cols: [2, 2] as const },
      { kind: 'locked' as const, rows: [1, 3] as const, cols: [1, 1] as const },
      { kind: 'locked' as const, rows: [2, 2] as const, cols: [2, 2] as const },
    ],
    validations: [
      { column: 1, kind: 'refuse' as const, message: 'ID comes from redcolumn.' },
      { column: 2, kind: 'refuse' as const, rows: [[2, 2]] as const, message: 'Someone else\u2019s.' },
      { column: 2, kind: 'prompt' as const, rows: [[0, 0]] as const, title: 'Goes to redcolumn', message: 'You can change Label here.' },
    ],
  };
  const parts = unzip(buildWorkbook([spec]));
  const styles = parts.get('xl/styles.xml')!;
  // Fills 2, 3 and 4 are the locked cell, the locked header and the open header.
  assert.match(styles, /<fills count="5">.*<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"\/>.*<fgColor rgb="FFD9D9D9"\/>.*<fgColor rgb="FFE2EFDA"\/>/);
  // A cell's s="" counts the cell styles (cellXfs), not the base style before them.
  const cellXfs = /<cellXfs[^>]*>(.*)<\/cellXfs>/.exec(styles)![1]!;
  const xfs = [...cellXfs.matchAll(/<xf numFmtId="\d+" fontId="\d+" fillId="(\d+)"/g)].map((m) => Number(m[1]));
  const sheet = parts.get('xl/worksheets/sheet1.xml')!;
  const fillOf = (ref: string) => {
    const s = new RegExp('<c r="' + escapeRegExp(ref) + '"(?: s="(\\d+)")?').exec(sheet);
    assert.ok(s, ref);
    return xfs[Number(s[1] ?? 0)];
  };
  assert.deepEqual(['B1', 'C1', 'B2', 'B4', 'C2', 'C3', 'C4'].map(fillOf), [3, 4, 2, 2, 0, 2, 0]);
  // A blank shaded cell is written, so its shade shows.
  assert.match(sheet, /<c r="C3" s="\d+"\/>/);
  assert.match(sheet, /<dataValidation type="custom" allowBlank="1" showErrorMessage="1" errorTitle="Not changed here" error="ID comes from redcolumn." sqref="B2:B4"><formula1>FALSE<\/formula1><\/dataValidation>/);
  assert.match(sheet, /error="Someone else’s." sqref="C3:C3">/);
  assert.match(sheet, /<dataValidation type="none" allowBlank="1" showInputMessage="1" promptTitle="Goes to redcolumn" prompt="You can change Label here." sqref="C1:C1"\/>/);
  assert.match(sheet, /<dataValidations count="3">/);
});
