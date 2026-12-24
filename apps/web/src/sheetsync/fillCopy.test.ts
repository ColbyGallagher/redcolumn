import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ExcelFill } from '../desktop/host.ts';
import { fillCopy, fillRegister, NO_EXCEL } from './fillCopy.ts';
import { zipStore } from './xlsx.ts';
import { findSheet, readWorkbook, workbookParts } from './xlsxRead.ts';
import { WorkbookPatch } from './xlsxPatch.ts';

const enc = new TextEncoder();
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

/** A client's file of one sheet, Register, with the given rows. Cell style 1 is a date. */
function client(sheetData: string, workbookPr = ''): Uint8Array {
  const part = (name: string, text: string) => ({ name, data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${text}`) });
  return zipStore([
    part('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'),
    part('xl/workbook.xml', `<workbook ${NS}>${workbookPr}<sheets><sheet name="Register" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    part('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    part('xl/styles.xml', `<styleSheet ${NS}><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
    part('xl/worksheets/sheet1.xml', `<worksheet ${NS}><sheetData>${sheetData}</sheetData></worksheet>`),
  ]);
}

const HEADING = '<row r="1"><c r="A1" t="inlineStr"><is><t>Due</t></is></c></row>';

const fill = (over: Partial<ExcelFill> = {}): ExcelFill => ({
  sheet: 'Register',
  headerRow: 1,
  firstRow: 2,
  count: 2,
  columns: [{ col: 1, cells: ['a', 'b'] }],
  key: { col: 3, label: 'key', cells: ['k1', 'k2'] },
  firstCol: 1,
  below: 0,
  cells: [],
  hidden: { name: '_redcolumn', table: [['key']] },
  validations: [],
  dates: [],
  ...over,
});

// 46,023 is 1 January 2026 counted from 1900; a workbook that counts from 1904 holds 1,462 fewer.
const dated = fill({ columns: [{ col: 1, cells: [46023, 46023] }], dates: [1] });
const styled = `${HEADING}<row r="2"><c r="A2" s="1"/></row><row r="3"><c r="A3"/></row>`;

test('a date is a number where the client formats its cell as a date, and text where it does not', async () => {
  const rows = findSheet(await readWorkbook(await fillCopy(client(styled), dated)), 'Register')!.rows;
  assert.deepEqual([rows[1]![0], rows[2]![0]], [46023, '2026-01-01']);
});

test('a date in a workbook that counts from 1904 is written in its count', async () => {
  const rows = findSheet(await readWorkbook(await fillCopy(client(styled, '<workbookPr date1904="1"/>'), dated)), 'Register')!.rows;
  assert.deepEqual([rows[1]![0], rows[2]![0]], [44561, '2026-01-01']);
});

test('a sign-off block far down the sheet is looked past in one reading of the sheet', async () => {
  // A formatted first row and 20,000 unlike it: reading the sheet again for each would take hours.
  const blank = Array.from({ length: 20_000 }, (_, i) => `<row r="${i + 3}"><c r="A${i + 3}"/></row>`).join('');
  const source = client(`${HEADING}<row r="2"><c r="A2" s="1"/></row>${blank}<row r="20003"><c r="A20003" t="inlineStr"><is><t>Signed</t></is></c></row>`);
  const started = performance.now();
  const rows = findSheet(await readWorkbook(await fillCopy(source, fill({ below: 20003 }))), 'Register')!.rows;
  assert.ok(performance.now() - started < 20_000, `took ${performance.now() - started} ms`);
  // The table has one row of its own, so one goes in and the sign-off moves down by one.
  assert.equal(rows[20003]![0], 'Signed');
});

test('a large sheet can be looked at many times: it is unpacked once, so the total limit is not used up', async () => {
  // 5 MB of XML, looked at 60 times: 300 MB if each look unpacked it, past the 200 MB the reader allows.
  const patch = await WorkbookPatch.open(client(`${HEADING}<!--${'x'.repeat(5_000_000)}-->`));
  for (let row = 1; row <= 60; row++) await patch.mergedOrigin('Register', row, 1);
});

test('without Excel on the computer the page fills the copy itself; other failures and a cancel stay as they are', async () => {
  const source = client(HEADING);
  const excel = (fail?: string) => ({
    fill: async () => {
      if (fail) throw new Error(fail);
      return null;
    },
  });
  assert.equal(await fillRegister(excel(), 'xl-0', 'Register', source, fill()), null);
  await assert.rejects(fillRegister(excel('Client.xlsx is protected, so rows cannot be written into it.'), 'xl-0', 'Register', source, fill()), /is protected/);
  const made = await fillRegister(excel('Filling in the client’s file needs Excel, and Excel was not found on this computer.'), 'xl-0', 'Tower Register', source, fill());
  assert.equal(made!.name, 'Tower Register.xlsx');
  assert.deepEqual(findSheet(await readWorkbook(made!.bytes!), 'Register')!.rows.map((r) => r[0]), ['Due', 'a', 'b']);
  assert.ok((await workbookParts(made!.bytes!).text('xl/workbook.xml'))!.includes('_redcolumn'));
});

test('the message looked for is the one the desktop app gives', () => {
  const desktop = readFileSync(new URL('../../../desktop/src/excel.ts', import.meta.url), 'utf8');
  assert.match(desktop.split("answer === 'no-excel'")[1]!.split('\n')[0]!, NO_EXCEL);
});
