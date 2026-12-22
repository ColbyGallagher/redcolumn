import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { buildWorkbook, crc32 } from './xlsx.ts';
import { findSheet, readWorkbook, scanXml, workbookParts } from './xlsxRead.ts';
import { colLetters, colNumber, MAX_FORMULA, shiftFormula, splitRef, tagsPaired, WorkbookPatch, XlsxPatchError } from './xlsxPatch.ts';

const enc = new TextEncoder();

/** A zip whose parts are deflated, as Excel writes them, with the central directory in the given order. */
function deflatedZip(files: { name: string; data: Uint8Array; store?: boolean }[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const packed = f.store ? f.data : new Uint8Array(deflateRawSync(f.data));
    const method = f.store ? 0 : 8;
    const crc = crc32(f.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const c = new Uint8Array(46 + name.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, packed.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    c.set(name, 46);
    chunks.push(local, packed);
    central.push(c);
    offset += local.length + packed.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let p = 0;
  for (const part of [...chunks, ...central, end]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const PICTURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0]);

/**
 * An estimate workbook as Excel would save it: a Takeoff sheet with a formatted quantity cell (B4),
 * a formula using it (C4 = B4*2, cached 20), a shared formula (D4:D5), a name pointing at B4, a Notes
 * sheet, a calculation chain and a picture.
 */
function estimate(relPrefix = 'r'): Uint8Array {
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook ${NS.replace('xmlns:r=', `xmlns:${relPrefix}=`)}><bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="Takeoff" sheetId="1" ${relPrefix}:id="rId1"/><sheet name="Notes" sheetId="2" ${relPrefix}:id="rId2"/></sheets><definedNames><definedName name="GWB_Total">Takeoff!$B$4</definedName><definedName name="Range_Name">Takeoff!$B$4:$B$6</definedName><definedName name="Local_Only" localSheetId="1">'Notes'!$A$1</definedName></definedNames><calcPr calcId="191029"/></workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/></Relationships>`;
  const takeoff = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet ${NS}><dimension ref="A1:D5"/><sheetData><row r="1" spans="1:4"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row><row r="4" spans="1:4"><c r="A4" t="inlineStr"><is><t>5/8 GWB</t></is></c><c r="B4" s="2"><v>10</v></c><c r="C4"><f>B4*2</f><v>20</v></c><c r="D4"><f t="shared" ref="D4:D5" si="0">B4+1</f><v>11</v></c></row><row r="5" spans="1:4"><c r="D5"><f t="shared" si="0"/><v>1</v></c></row></sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
  const notes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Keep me</t></is></c></row></sheetData></worksheet>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>`;
  return deflatedZip([
    { name: '[Content_Types].xml', data: enc.encode(types) },
    { name: 'xl/workbook.xml', data: enc.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(rels) },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(takeoff) },
    { name: 'xl/worksheets/sheet2.xml', data: enc.encode(notes) },
    { name: 'xl/calcChain.xml', data: enc.encode('<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="C4" i="1"/></calcChain>') },
    { name: 'xl/media/image1.png', data: PICTURE, store: true },
  ]);
}

/** The packed bytes of one part, straight from the zip. */
function rawPart(zip: Uint8Array, name: string): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.length - 22;
  let p = view.getUint32(eocd + 16, true);
  for (let i = 0; i < view.getUint16(eocd + 10, true); i++) {
    const nameLen = view.getUint16(p + 28, true);
    if (new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen)) === name) {
      const local = view.getUint32(p + 42, true);
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      return zip.subarray(start, start + view.getUint32(p + 20, true));
    }
    p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  throw new Error(`no ${name}`);
}

test('column letters', () => {
  assert.deepEqual([1, 26, 27, 52, 703, 16384].map(colLetters), ['A', 'Z', 'AA', 'AZ', 'AAA', 'XFD']);
  assert.equal(colNumber('XFD'), 16384);
});

test('a cell is written into an Excel workbook; its format, other sheets and the picture are kept', async () => {
  const before = estimate();
  const patch = await WorkbookPatch.open(before);
  assert.deepEqual(patch.sheetNames(), ['Takeoff', 'Notes']);
  await patch.setCells('Takeoff', [{ cell: 'B4', value: 400.5 }]);
  const after = patch.bytes();

  const book = await readWorkbook(after);
  const takeoff = findSheet(book, 'Takeoff')!;
  assert.equal(takeoff.rows[3]![1], 400.5);
  // The other cells of the row are as they were, the formula's saved value included (Excel works it out again on opening).
  assert.equal(takeoff.rows[3]![0], '5/8 GWB');
  assert.equal(takeoff.rows[3]![2], 20);
  assert.equal(findSheet(book, 'Notes')!.rows[0]![0], 'Keep me');

  const parts = workbookParts(after);
  const sheet = (await parts.text('xl/worksheets/sheet1.xml'))!;
  assert.match(sheet, /<c r="B4" s="2"><v>400\.5<\/v><\/c>/);
  assert.match(sheet, /<c r="C4"><f>B4\*2<\/f><v>20<\/v><\/c>/);
  assert.match(sheet, /<pageMargins left="0.7"/);
  // Formulas are worked out again on opening, and the calculation chain is gone everywhere it was listed.
  assert.match((await parts.text('xl/workbook.xml'))!, /<calcPr calcId="191029" fullCalcOnLoad="1"\/>/);
  assert.equal(parts.names.includes('xl/calcChain.xml'), false);
  assert.doesNotMatch((await parts.text('xl/_rels/workbook.xml.rels'))!, /calcChain/);
  assert.doesNotMatch((await parts.text('[Content_Types].xml'))!, /calcChain/);
  // Parts that did not change are copied as they were, still packed the same way.
  assert.deepEqual(rawPart(after, 'xl/media/image1.png'), PICTURE);
  assert.deepEqual(rawPart(after, 'xl/worksheets/sheet2.xml'), rawPart(before, 'xl/worksheets/sheet2.xml'));
});

test('a new cell goes in its row in column order, and a new row in row order', async () => {
  const patch = await WorkbookPatch.open(estimate());
  await patch.setCells('Takeoff', [{ cell: 'B1', value: 'Total' }, { cell: 'A3', value: 3 }, { cell: 'E9', value: 7 }]);
  const after = patch.bytes();
  const sheet = (await workbookParts(after).text('xl/worksheets/sheet1.xml'))!;
  assert.match(sheet, /<row r="1"><c r="A1" t="inlineStr"><is><t>Item<\/t><\/is><\/c><c r="B1" t="inlineStr"><is><t>Total<\/t><\/is><\/c><\/row><row r="3"><c r="A3"><v>3<\/v><\/c><\/row><row r="4" spans="1:4">/);
  assert.match(sheet, /<row r="9"><c r="E9"><v>7<\/v><\/c><\/row><\/sheetData>/);
  assert.match(sheet, /<dimension ref="A1:E9"\/>/);
  const rows = findSheet(await readWorkbook(after), 'Takeoff')!.rows;
  assert.equal(rows[8]![4], 7);
});

test('a formula is never written over; a shared formula’s first cell neither', async () => {
  const patch = await WorkbookPatch.open(estimate());
  await assert.rejects(patch.setCells('Takeoff', [{ cell: 'C4', value: 1 }]), (e: unknown) => e instanceof XlsxPatchError && /C4 holds a formula/.test(e.message));
  await assert.rejects(patch.setCells('Takeoff', [{ cell: 'D4', value: 1 }], { replaceFormulas: true }), /D4 holds a formula that other cells share/);
  await assert.rejects(patch.setCells('Nope', [{ cell: 'A1', value: 1 }]), /no sheet named “Nope”/);
});

test('defined names resolve to their cell', async () => {
  const patch = await WorkbookPatch.open(estimate());
  assert.deepEqual(await patch.resolveName('gwb_total'), { sheet: 'Takeoff', cell: 'B4' });
  assert.deepEqual(await patch.resolveName('Local_Only'), { sheet: 'Notes', cell: 'A1' });
  assert.equal(await patch.resolveName('Missing'), null);
  await assert.rejects(patch.resolveName('Range_Name'), /does not refer to a single cell/);
});

test('a whole sheet is replaced and a new, very hidden one added, beside the person’s own sheet', async () => {
  const mine = buildWorkbook([{ name: 'Markups', table: [['Subject', 'Area'], ['Old', 1], ['Gone', 2]] }, { name: 'Summary', table: [['My notes']] }]);
  const patch = await WorkbookPatch.open(mine);
  await patch.replaceSheet('Markups', [['Subject', 'Area'], ['Wall', 12.5]]);
  await patch.replaceSheet('_redcolumn', [['key', 'value'], ['a', 1]], 'veryHidden');
  const book = await readWorkbook(patch.bytes());
  assert.deepEqual(book.sheets.map((s) => [s.name, s.state]), [['Markups', 'visible'], ['Summary', 'visible'], ['_redcolumn', 'veryHidden']]);
  assert.deepEqual(findSheet(book, 'Markups')!.rows, [['Subject', 'Area'], ['Wall', 12.5]]);
  assert.deepEqual(findSheet(book, 'Summary')!.rows, [['My notes']]);
  assert.deepEqual(findSheet(book, '_redcolumn')!.rows, [['key', 'value'], ['a', 1]]);
});

test('a new sheet uses the prefix the workbook gives the relationships namespace', async () => {
  const patch = await WorkbookPatch.open(estimate('rel'));
  await patch.replaceSheet('New', [['a']]);
  const workbook = (await workbookParts(patch.bytes()).text('xl/workbook.xml'))!;
  // Two sheets and three relationships before it: the next ones are sheetId 3 and rId4.
  assert.match(workbook, /<sheet name="New" sheetId="3" rel:id="rId4"\/><\/sheets>/);
  assert.equal(workbook.match(/xmlns:/g)!.length, 1);
});

test('text is escaped and keeps its spaces; a blank value clears the cell but keeps its format', async () => {
  const patch = await WorkbookPatch.open(estimate());
  await patch.setCells('Takeoff', [{ cell: 'A4', value: ' <a & "b"> ' }, { cell: 'B4', value: null }]);
  const after = patch.bytes();
  const sheet = (await workbookParts(after).text('xl/worksheets/sheet1.xml'))!;
  assert.match(sheet, /<c r="B4" s="2"\/>/);
  assert.equal(findSheet(await readWorkbook(after), 'Takeoff')!.rows[3]![0], ' <a & "b"> ');
});

test('formula references move with inserted rows; quoted text and longer names do not', () => {
  const shift = (r: number) => (r >= 5 ? r + 2 : r);
  const here = (prefix: string | undefined) => !prefix || prefix === 'Register!';
  assert.equal(shiftFormula('SUM(B4:B6)+$C$5+A1', here, shift), 'SUM(B4:B8)+$C$7+A1');
  assert.equal(shiftFormula('"B5"&Other!B5&Register!B5&LOG10(B9)&Total_B5', here, shift), '"B5"&Other!B5&Register!B7&LOG10(B11)&Total_B5');
});

test('a client’s register file is filled in without Excel (the patch steps a register fill takes): rows are added above its total, which grows', async () => {
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet ${NS}><dimension ref="A1:D8"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Project:</t></is></c><c r="B1" s="3"/></row><row r="3"><c r="A3" t="inlineStr"><is><t>No</t></is></c><c r="B3" t="inlineStr"><is><t>Comment</t></is></c><c r="C3" t="inlineStr"><is><t>Status</t></is></c></row><row r="4"><c r="A4" s="1"/><c r="B4" s="1"/></row><row r="5"><c r="A5" s="1"/><c r="B5" s="1"/></row><row r="6"><c r="A6" t="inlineStr"><is><t>Total</t></is></c><c r="B6"><f>COUNTA(B4:B5)</f><v>0</v></c></row><row r="8"><c r="A8" t="inlineStr"><is><t>Signed</t></is></c></row></sheetData><mergeCells count="1"><mergeCell ref="B1:D1"/></mergeCells><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
  const summary = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet ${NS}><sheetData><row r="1"><c r="A1"><f>Register!B6</f><v>0</v></c></row></sheetData></worksheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook ${NS}><sheets><sheet name="Register" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">Register!$A$1:$C$8</definedName></definedNames></workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
  const client = deflatedZip([
    { name: '[Content_Types].xml', data: enc.encode(types) },
    { name: 'xl/workbook.xml', data: enc.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(rels) },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheet) },
    { name: 'xl/worksheets/sheet2.xml', data: enc.encode(summary) },
  ]);
  // Three comments, two blank table rows (4 and 5) above the total in row 6: one row goes in at row 5.
  // What a register fill does, step by step: rows go in above the table's last blank row, so the total grows.
  const patch = await WorkbookPatch.open(client);
  await patch.insertRows('Register', 5, 1, 4);
  await patch.setCells('Register', [
    { cell: 'B3', value: 'Comment' }, { cell: 'C3', value: 'Status' }, { cell: 'E3', value: 'redcolumn key' },
    { cell: 'B4', value: 'Kerb clash' }, { cell: 'B5', value: 'Pit lid' }, { cell: 'B6', value: 'Batter' },
    { cell: 'C4', value: 'Open' }, { cell: 'C5', value: 'Open' }, { cell: 'C6', value: 'Closed' },
    { cell: 'E4', value: 'k1' }, { cell: 'E5', value: 'k2' }, { cell: 'E6', value: 'k3' },
    { cell: 'B1', value: 'Tower A' },
  ], { replaceFormulas: true });
  await patch.hideColumn('Register', 5);
  await patch.replaceSheet('_redcolumn', [['key', 'status'], ['k1', 'Open']], 'veryHidden');
  await patch.addValidation('Register', 3, 4, 6, 'list', "='_redcolumn'!$B$2:$B$2");
  const out = patch.bytes();
  const book = await readWorkbook(out);
  const rows = findSheet(book, 'Register')!.rows;
  assert.deepEqual(rows.slice(2, 6).map((r) => [r[1], r[2], r[4]]), [['Comment', 'Status', 'redcolumn key'], ['Kerb clash', 'Open', 'k1'], ['Pit lid', 'Open', 'k2'], ['Batter', 'Closed', 'k3']]);
  // The project name goes in the merged heading's first cell; the total and the sign-off move down one.
  assert.equal(rows[0]![1], 'Tower A');
  assert.equal(rows[6]![0], 'Total');
  assert.equal(rows[8]![0], 'Signed');
  assert.deepEqual(book.sheets.map((s) => [s.name, s.state]), [['Register', 'visible'], ['Summary', 'visible'], ['_redcolumn', 'veryHidden']]);
  const parts = workbookParts(out);
  const xml = (await parts.text('xl/worksheets/sheet1.xml'))!;
  assert.match(xml, /<c r="B7"><f>COUNTA\(B4:B6\)<\/f>/);
  // The new row is formatted like the table's rows.
  assert.match(xml, /<row r="5"><c r="A5" s="1"\/><c r="B5" s="1" t="inlineStr">/);
  assert.match(xml, /<mergeCell ref="B1:D1"\/>/);
  assert.match(xml, /<col min="5" max="5" width="9.140625" hidden="1" customWidth="1"\/>/);
  assert.match(xml, /<dataValidations count="1"><dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="C4:C6"><formula1>'_redcolumn'!\$B\$2:\$B\$2<\/formula1>/);
  assert.ok(xml.indexOf('<dataValidations') < xml.indexOf('<pageMargins'));
  assert.match((await parts.text('xl/worksheets/sheet2.xml'))!, /<f>Register!B7<\/f>/);
  assert.match((await parts.text('xl/workbook.xml'))!, /Register!\$A\$1:\$C\$9<\/definedName>/);
});

test('bytes that are not a workbook are refused in words', async () => {
  await assert.rejects(WorkbookPatch.open(enc.encode('not a zip at all, just some text that is long enough')), (e: unknown) => e instanceof XlsxPatchError);
});

// Long enough that the patterns run on damaged XML or formulas before (quadratic) would take minutes.
const LONG = 200_000;

test('a part is changed only when its tags pair up; one that does not is refused before any pattern reads it', async () => {
  assert.ok(tagsPaired('<?xml version="1.0"?><!-- note --><a x="1 > 0"><b/><c r="A1"><v>1</v></c></a>'));
  assert.ok(tagsPaired('<x:row r="1"><x:c r="A1"/></x:row >'));
  for (const bad of ['<a><b></a>', '<a>', '<a x="1></a>', '<a <b></b></a>', '<a></b>', '<!-- < --><a/>', '<![CDATA[x]]><a/>', '<a/><']) assert.equal(tagsPaired(bad), false, bad);
  // Cells that never end, and a quote that never closes, read in one pass.
  assert.equal(tagsPaired('<sheetData><row r="1">' + '<c r="A1">'.repeat(LONG / 10)), false);
  assert.equal(tagsPaired('<c ' + '<c a="'.repeat(LONG / 6)), false);

  const parts = workbookParts(estimate());
  for (const name of parts.names.filter((n) => n.endsWith('.xml') || n.endsWith('.rels'))) assert.ok(tagsPaired((await parts.text(name))!), name);

  // The estimate with its Takeoff sheet's cells left open, as a damaged or crafted file could have them.
  const zip = estimate();
  const sheet = (await workbookParts(zip).text('xl/worksheets/sheet1.xml'))!.replace('</sheetData>', '<row r="9">' + '<c r="A9">'.repeat(LONG / 10) + '</row></sheetData>');
  const all = workbookParts(zip);
  const damaged = deflatedZip(await Promise.all(all.names.map(async (name) => ({ name, data: name === 'xl/worksheets/sheet1.xml' ? enc.encode(sheet) : enc.encode((await all.text(name)) ?? '') }))));
  const patch = await WorkbookPatch.open(damaged);
  await assert.rejects(patch.setCells('Takeoff', [{ cell: 'B4', value: 1 }]), (e: unknown) => e instanceof XlsxPatchError && /damaged part/.test(e.message));
  // The other sheet is whole and can still be written.
  await patch.setCells('Notes', [{ cell: 'B1', value: 2 }]);
});

test('formulas longer than Excel allows are refused rather than read by a pattern that is quadratic on them', () => {
  const same = (r: number) => r + 1;
  const here = () => true;
  const long = 'A1+'.repeat(Math.floor((MAX_FORMULA - 2) / 3)) + 'A1';
  assert.ok(long.length <= MAX_FORMULA);
  assert.equal(shiftFormula(long, here, same), 'A2+'.repeat(Math.floor((MAX_FORMULA - 2) / 3)) + 'A2');
  assert.throws(() => shiftFormula('a'.repeat(LONG), here, same), (e: unknown) => e instanceof XlsxPatchError && /longer than Excel allows/.test(e.message));
  assert.throws(() => shiftFormula("'" + "''".repeat(LONG / 2), here, same), XlsxPatchError);
});

/** The estimate with its Takeoff sheet's XML swapped for `sheet`. */
async function withTakeoff(sheet: string): Promise<Uint8Array> {
  const zip = estimate();
  const all = workbookParts(zip);
  return deflatedZip(await Promise.all(all.names.map(async (name) => ({ name, data: name === 'xl/worksheets/sheet1.xml' ? enc.encode(sheet) : enc.encode((await all.text(name)) ?? '') }))));
}

const sheetXml = (inner: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet ${NS}>${inner}</worksheet>`;

test('sheet names, formulas and sheet-name references holding $ patterns are written as they are', async () => {
  const patch = await WorkbookPatch.open(estimate());
  const names = ['Cost $& Tax', "Q1 $'26", 'Budget $$', 'A $` B'];
  for (const name of names) await patch.replaceSheet(name, [['X']]);
  const book = await readWorkbook(patch.bytes());
  assert.deepEqual(book.sheets.map((s) => s.name), ['Takeoff', 'Notes', ...names]);

  // A second check appended to a sheet that already has one: the list's sheet name keeps its $ patterns.
  const open = await WorkbookPatch.open(await withTakeoff(sheetXml('<sheetData/><dataValidations count="1"><dataValidation type="list" sqref="A1"><formula1>"a,b"</formula1></dataValidation></dataValidations>')));
  await open.addValidation('Takeoff', 2, 1, 5, 'list', "'Cost $& Tax'!$A$1:$A$2");
  const xml = (await workbookParts(open.bytes()).text('xl/worksheets/sheet1.xml'))!;
  assert.match(xml, /<formula1>'Cost \$&amp; Tax'!\$A\$1:\$A\$2<\/formula1>/);
  assert.equal(xml.match(/<dataValidation\b/g)!.length, 2);
  assert.match(xml, /<dataValidations count="2">/);
});

test('an unchanged part whose zip header points outside the file is refused, not copied short', async () => {
  const zip = estimate();
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.length - 22;
  const find = (name: string) => {
    let p = view.getUint32(eocd + 16, true);
    for (let i = 0; i < view.getUint16(eocd + 10, true); i++) {
      const len = view.getUint16(p + 28, true);
      if (new TextDecoder().decode(zip.subarray(p + 46, p + 46 + len)) === name) return p;
      p += 46 + len + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
    }
    throw new Error(name);
  };
  const long = new Uint8Array(zip);
  new DataView(long.buffer).setUint32(find('xl/media/image1.png') + 20, 0x00ffffff, true);
  const a = await WorkbookPatch.open(long);
  await a.setCells('Takeoff', [{ cell: 'B4', value: 1 }]);
  assert.throws(() => a.bytes(), (e: unknown) => e instanceof XlsxPatchError);
  const off = new Uint8Array(zip);
  new DataView(off.buffer).setUint32(find('xl/media/image1.png') + 42, zip.length - 4, true);
  const b = await WorkbookPatch.open(off);
  await b.setCells('Takeoff', [{ cell: 'B4', value: 1 }]);
  assert.throws(() => b.bytes(), (e: unknown) => e instanceof XlsxPatchError);
});

test('hasValidation reads whole-column and whole-row ranges', async () => {
  const dv = (sqref: string) => `<dataValidation type="list" sqref="${sqref}"><formula1>"a,b"</formula1></dataValidation>`;
  const patch = await WorkbookPatch.open(await withTakeoff(sheetXml(`<sheetData/><dataValidations count="3">${dv('C:C')}${dv('7:8')}${dv('E2:F3 $H$1')}</dataValidations>`)));
  assert.equal(await patch.hasValidation('Takeoff', 40, 3), true);
  assert.equal(await patch.hasValidation('Takeoff', 40, 4), false);
  assert.equal(await patch.hasValidation('Takeoff', 8, 20), true);
  assert.equal(await patch.hasValidation('Takeoff', 9, 20), false);
  assert.equal(await patch.hasValidation('Takeoff', 3, 6), true);
  assert.equal(await patch.hasValidation('Takeoff', 1, 8), true);
  assert.equal(await patch.hasValidation('Takeoff', 4, 6), false);
});

test('a cell address needs a row of 1 or more', async () => {
  assert.deepEqual(splitRef('$B$4'), { col: 2, row: 4 });
  assert.throws(() => splitRef('A0'), XlsxPatchError);
  const patch = await WorkbookPatch.open(estimate());
  await assert.rejects(patch.setCells('Takeoff', [{ cell: 'A0', value: 1 }]), XlsxPatchError);
});

test('attributes are read in one pass: a start tag of junk takes no longer than its length', async () => {
  const junk = '<sheet ' + 'a'.repeat(40_000) + '/>';
  assert.ok(tagsPaired(junk));
  const started = performance.now();
  const names: string[] = [];
  scanXml(junk, { open: (n) => names.push(n) });
  const patch = await WorkbookPatch.open(await withTakeoff(sheetXml(`<sheetData><row r="1" ${'a'.repeat(40_000)}/></sheetData>`)));
  await patch.setCells('Takeoff', [{ cell: 'A1', value: 1 }]);
  assert.deepEqual(names, ['sheet']);
  assert.ok(performance.now() - started < 500, `took ${performance.now() - started} ms`);
});

test('merged areas, cell formats, checks, tables and column runs', async () => {
  const patch = await WorkbookPatch.open(
    await withTakeoff(sheetXml('<cols><col min="2" max="6" width="12" customWidth="1"/></cols><sheetData><row r="2"><c r="B2" s="7"><v>1</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="B2:C3"/></mergeCells>')),
  );
  assert.deepEqual(await patch.mergedOrigin('Takeoff', 3, 3), { row: 2, col: 2 });
  assert.deepEqual(await patch.mergedOrigin('Takeoff', 4, 3), { row: 4, col: 3 });
  assert.equal(await patch.cellStyle('Takeoff', 2, 2), '7');
  assert.equal(await patch.cellStyle('Takeoff', 2, 3), null);

  // Hiding column D (4) splits the run B:F into B:C, D and E:F, in order, the width kept.
  await patch.hideColumn('Takeoff', 4);
  const xml = (await workbookParts(patch.bytes()).text('xl/worksheets/sheet1.xml'))!;
  const cols = [...xml.matchAll(/<col\b[^>]*\/>/g)].map((m) => m[0]);
  assert.equal(cols.length, 3);
  assert.deepEqual(cols.map((c) => [/min="(\d+)"/.exec(c)![1], /max="(\d+)"/.exec(c)![1], /hidden="1"/.test(c)]), [['2', '3', false], ['4', '4', true], ['5', '6', false]]);
  assert.ok(cols.every((c) => /width="12"/.test(c)));

  const table = await WorkbookPatch.open(await withTakeoff(sheetXml('<sheetData/><tableParts count="1"><tablePart r:id="rId1"/></tableParts>')));
  await assert.rejects(table.insertRows('Takeoff', 2, 1, 1), (e: unknown) => e instanceof XlsxPatchError && /Excel table/.test(e.message));
});
