import assert from 'node:assert/strict';
import { test } from 'node:test';
import { escapeRegExp } from '@nb/i18n';
import type { ExcelFill } from '../desktop/host.ts';
import { fillCopy, refuseBlankFile } from './fillCopy.ts';
import { zipStore } from './xlsx.ts';
import { findSheet, readWorkbook, workbookParts } from './xlsxRead.ts';

const enc = new TextEncoder();
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

interface Client {
  sheetData?: string;
  /** Before sheetData: columns, protection. */
  head?: string;
  /** After sheetData. */
  tail?: string;
  name?: string;
  workbookExtra?: string;
  definedNames?: string;
  other?: string;
  xfs?: string;
  sheetRels?: [type: string, target: string][];
  parts?: Record<string, string>;
}

function client(c: Client = {}): Uint8Array {
  const part = (name: string, text: string) => ({ name, data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${text}`) });
  const rels = (list: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list}</Relationships>`;
  const second = c.other === undefined ? '' : '<sheet name="Totals" sheetId="2" r:id="rId2"/>';
  return zipStore([
    part('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'),
    part('xl/workbook.xml', `<workbook ${NS}>${c.workbookExtra ?? ''}<sheets><sheet name="${c.name ?? 'Register'}" sheetId="1" r:id="rId1"/>${second}</sheets>${c.definedNames ?? ''}</workbook>`),
    part('xl/_rels/workbook.xml.rels', rels(`<Relationship Id="rId1" Type="${RELS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${RELS}/worksheet" Target="worksheets/sheet2.xml"/>`)),
    part('xl/styles.xml', `<styleSheet ${NS}><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="0" borderId="1"/></cellXfs></styleSheet>`),
    part('xl/worksheets/sheet1.xml', `<worksheet ${NS}>${c.head ?? ''}<sheetData>${c.sheetData ?? HEADING}</sheetData>${c.tail ?? ''}</worksheet>`),
    ...(c.other === undefined ? [] : [part('xl/worksheets/sheet2.xml', `<worksheet ${NS}><sheetData>${c.other}</sheetData></worksheet>`)]),
    ...(c.sheetRels ? [part('xl/worksheets/_rels/sheet1.xml.rels', rels(c.sheetRels.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${RELS}/${type}" Target="${target}"/>`).join('')))] : []),
    ...Object.entries(c.parts ?? {}).map(([name, text]) => part(name, text)),
  ]);
}

const HEADING = '<row r="1"><c r="A1" t="inlineStr"><is><t>No.</t></is></c><c r="B1" t="inlineStr"><is><t>Comment</t></is></c></row>';
const text = (ref: string, t: string) => `<c r="${ref}" t="inlineStr"><is><t>${t}</t></is></c>`;
/** A table of two blank rows (2 and 3) over a sign-off on row 4: three comments push the sign-off to row 5. */
const SIGNED = `${HEADING}<row r="2" ht="30" customHeight="1"><c r="A2" s="2"/></row><row r="3" ht="30" customHeight="1"><c r="A3" s="2"/></row><row r="4">${text('A4', 'Signed')}</row>`;

const fill = (over: Partial<ExcelFill> = {}): ExcelFill => ({
  sheet: 'Register',
  headerRow: 1,
  firstRow: 2,
  count: 3,
  columns: [{ col: 2, cells: ['a', 'b', 'c'] }],
  key: { col: 4, label: 'key', cells: ['k1', 'k2', 'k3'] },
  firstCol: 1,
  below: 0,
  cells: [],
  hidden: { name: '_redcolumn', table: [['key']] },
  validations: [],
  dates: [],
  ...over,
});
const inserted = (over: Partial<ExcelFill> = {}) => fill({ below: 4, ...over });

const filled = async (c: Client, f = fill()) => {
  const bytes = await fillCopy(client(c), f);
  const parts = workbookParts(bytes);
  return { bytes, part: async (name: string) => (await parts.text(name))! };
};
const sheetOf = async (c: Client, f = fill()) => (await filled(c, f)).part('xl/worksheets/sheet1.xml');

const X14 = (sqref: string) =>
  `<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:dataValidations count="1" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><x14:dataValidation type="list"><x14:formula1><xm:f>Lists!$A$1:$A$3</xm:f></x14:formula1><xm:sqref>${sqref}</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst>`;
const listOn = (col: number) => ({ col, type: 'list' as const, formula: '="Open,Closed"' });

test('a dropdown listed from another sheet (x14) stays as it is, and counts as the client’s own', async () => {
  const xml = await sheetOf({ tail: X14('B2:B4') }, fill({ validations: [listOn(2)] }));
  assert.ok(xml.includes(X14('B2:B4')));
  assert.equal(xml.includes('<dataValidation type'), false);
});

test('a check for another column goes outside the x14 block, which is not touched', async () => {
  const xml = await sheetOf({ tail: `<conditionalFormatting sqref="A2"><cfRule type="expression" priority="1"><formula>1</formula><extLst><ext uri="x"/></extLst></cfRule></conditionalFormatting>${X14('A2:A4')}` }, fill({ validations: [listOn(2)] }));
  assert.ok(xml.includes(X14('A2:A4')));
  assert.match(xml, /<\/conditionalFormatting><dataValidations count="1"><dataValidation type="list"[^>]*sqref="B2:B4">/);
});

test('inserted rows move the range and the list of an x14 dropdown', async () => {
  const xml = await sheetOf({ sheetData: SIGNED, tail: X14('C4:C6').replace('Lists!$A$1:$A$3', '$E$4:$E$6') }, inserted());
  assert.match(xml, /<xm:sqref>C5:C7<\/xm:sqref>/);
  assert.match(xml, /<xm:f>\$E\$5:\$E\$7<\/xm:f>/);
});

const cellF = (xml: string, ref: string) => new RegExp(`<c r="${escapeRegExp(ref)}"[^>]*?>(<f[^>]*?(?:/>|>[^<]*</f>))`).exec(xml)?.[1];

test('a numbering formula filled down past the comments keeps working in the rows left', async () => {
  const rows = `<row r="2"><c r="A2"><f t="shared" ref="A2:A6" si="0">IF(B2="","",ROW()-1)&amp;$B$1</f></c></row>` + [3, 4, 5, 6].map((r) => `<row r="${r}"><c r="A${r}"><f t="shared" si="0"/></c></row>`).join('');
  const xml = await sheetOf({ sheetData: HEADING + rows }, fill({ columns: [{ col: 1, cells: ['1', '2', '3'] }] }));
  assert.equal(cellF(xml, 'A5'), '<f>IF(B5="","",ROW()-1)&amp;$B$1</f>');
  assert.equal(cellF(xml, 'A6'), '<f>IF(B6="","",ROW()-1)&amp;$B$1</f>');
  assert.equal(xml.includes('t="shared"'), false);
});

test('a shared formula that rows are inserted into keeps pointing where it did', async () => {
  // C6 is =A5 (the row above it): the row inserted at 5 goes between them, so C7 must be =A6, and C3 must stay =A2.
  // =A2 and =A3 (the rows above the sign-off's own): a row goes in at 3, so the second must follow A3 to A4.
  const data = SIGNED.replace(text('A4', 'Signed'), `${text('A4', 'Signed')}<c r="C4"><f t="shared" ref="C4:C5" si="2">A2</f></c></row><row r="5"><c r="C5"><f t="shared" si="2"/></c>`);
  const xml = await sheetOf({ sheetData: data }, inserted());
  assert.equal(cellF(xml, 'C5'), '<f>A2</f>');
  assert.equal(cellF(xml, 'C6'), '<f>A4</f>');
});

test('rows cannot be inserted inside an array formula', async () => {
  const data = SIGNED.replace('<c r="A2" s="2"/>', '<c r="A2" s="2"/><c r="E2"><f t="array" ref="E2:E4">A2:A4</f></c>');
  await assert.rejects(fillCopy(client({ sheetData: data }), inserted()), /array formula/);
});

test('references to a sheet with & in its name move with inserted rows', async () => {
  const name = 'Defects &amp; Comments';
  const made = await filled(
    { name, sheetData: SIGNED, definedNames: `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">'${name}'!$A$1:$C$4</definedName></definedNames>`, other: `<row r="1"><c r="A1"><f>COUNTA('${name}'!A4:A4)</f></c></row>` },
    inserted({ sheet: 'Defects & Comments' }),
  );
  assert.ok((await made.part('xl/worksheets/sheet2.xml')).includes(`COUNTA('${name}'!A5:A5)`));
  assert.ok((await made.part('xl/workbook.xml')).includes(`'${name}'!$A$1:$C$5`));
});

const ANCHOR = (from: number, to: number) => `<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${to}</xdr:row><xdr:rowOff>5</xdr:rowOff></xdr:to><xdr:clientData/></xdr:twoCellAnchor>`;
const DRAWING = (anchors: string) => `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">${anchors}</xdr:wsDr>`;

test('pictures and page breaks under the table move with it; the logo over it stays', async () => {
  const made = await filled({ sheetData: SIGNED, tail: '<rowBreaks count="1" manualBreakCount="1"><brk id="4" max="16383" man="1"/></rowBreaks>', sheetRels: [['drawing', '../drawings/drawing1.xml']], parts: { 'xl/drawings/drawing1.xml': DRAWING(ANCHOR(0, 0) + ANCHOR(3, 4)) } }, inserted());
  assert.equal((await made.part('xl/drawings/drawing1.xml')).split('\n')[1], DRAWING(ANCHOR(0, 0) + ANCHOR(4, 5)));
  assert.match(await made.part('xl/worksheets/sheet1.xml'), /<brk id="5"/);
});

test('notes under the table refuse the insert; a note above it does not', async () => {
  const notes = (ref: string) => ({ sheetData: SIGNED, sheetRels: [['comments', '../comments1.xml']] as [string, string][], parts: { 'xl/comments1.xml': `<comments ${NS}><commentList><comment ref="${ref}" authorId="0"><text><t>x</t></text></comment></commentList></comments>` } });
  await assert.rejects(fillCopy(client(notes('A4')), inserted()), /notes or form controls/);
  await fillCopy(client(notes('A1')), inserted());
});

test('a chart’s ranges move with the rows', async () => {
  const made = await filled({ sheetData: SIGNED, parts: { 'xl/charts/chart1.xml': '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:f>Register!$A$4:$A$6</c:f></c:chartSpace>' } }, inserted());
  assert.match(await made.part('xl/charts/chart1.xml'), /Register!\$A\$5:\$A\$7/);
});

test('cells take the row’s or the column’s formatting where the client’s file has no cell of its own', async () => {
  const xml = await sheetOf({ head: '<cols><col min="1" max="1" width="12" style="1"/><col min="2" max="2" width="30" style="2"/></cols>', sheetData: `${HEADING}<row r="3" s="1" customFormat="1"/>` }, fill({ columns: [{ col: 1, cells: [46023, 46023, 46023] }, { col: 2, cells: ['a', 'b', 'c'] }], dates: [1] }));
  assert.match(xml, /<c r="A2" s="1"><v>46023<\/v>/);
  assert.match(xml, /<c r="B2" s="2" t="inlineStr">/);
  // Row 3 has a format of its own, which comes before the column's.
  assert.match(xml, /<c r="B3" s="1" t="inlineStr">/);
});

test('inserted rows are as tall as the row they copy', async () => {
  const xml = await sheetOf({ sheetData: SIGNED }, inserted());
  assert.equal(xml.match(/ht="30"/g)!.length, 3);
});

test('a protected sheet or workbook is refused', async () => {
  await assert.rejects(fillCopy(client({ tail: '<sheetProtection sheet="1" objects="1"/>' }), fill()), /is protected/);
  await assert.rejects(fillCopy(client({ workbookExtra: '<workbookProtection lockStructure="1"/>' }), fill()), /is protected/);
  await fillCopy(client({ tail: '<sheetProtection sheet="0"/>' }), fill());
});

test('text that looks like a formula is marked as text', async () => {
  const made = await filled({ sheetData: `${HEADING}<row r="2"><c r="B2" s="2"/></row>` }, fill({ columns: [{ col: 2, cells: ['=HYPERLINK("x")', '+1', 'plain'] }] }));
  const xml = await made.part('xl/worksheets/sheet1.xml');
  const styles = await made.part('xl/styles.xml');
  const xfs = [...styles.matchAll(/<xf [^>]*\/>/g)].map((m) => m[0]);
  const style = (ref: string) => xfs[Number(new RegExp(`<c r="${escapeRegExp(ref)}"(?: s="(\\d+)")?`).exec(xml)![1] ?? 0)]!;
  assert.match(style('B2'), /borderId="1".*quotePrefix="1"/);
  assert.match(style('B3'), /quotePrefix="1"/);
  assert.equal(style('B4').includes('quotePrefix'), false);
  assert.match(styles, new RegExp(`<cellXfs count="${xfs.length}">`));
});

test('text that looks like one of Excel’s escapes reads back as it was', async () => {
  const made = await filled({}, fill({ columns: [{ col: 2, cells: ['a_x0041_b', 'b', 'c'] }] }));
  assert.equal(findSheet(await readWorkbook(made.bytes), 'Register')!.rows[1]![1], 'a_x0041_b');
});

test('the client’s blank file cannot be picked as the place to save the filled register', async () => {
  const source = client();
  const picked = (bytes: Uint8Array | null) => ({
    name: 'x.xlsx',
    getFile: async () => {
      if (!bytes) throw new Error('not there');
      return new Blob([bytes as BlobPart]);
    },
  });
  const allow = refuseBlankFile(source, async () => true);
  await assert.rejects(allow(picked(source.slice()) as unknown as FileSystemFileHandle), /blank file/);
  assert.equal(await allow(picked(null) as unknown as FileSystemFileHandle), true);
  assert.equal(await allow(picked(new Uint8Array([1])) as unknown as FileSystemFileHandle), true);
});
