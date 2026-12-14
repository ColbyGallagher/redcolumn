import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { buildWorkbook, crc32 } from './xlsx.ts';
import { findSheet, readWorkbook, workbookParts } from './xlsxRead.ts';
import { colLetters, colNumber, WorkbookPatch, XlsxPatchError } from './xlsxPatch.ts';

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
function estimate(): Uint8Array {
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook ${NS}><bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="Takeoff" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets><definedNames><definedName name="GWB_Total">Takeoff!$B$4</definedName><definedName name="Range_Name">Takeoff!$B$4:$B$6</definedName><definedName name="Local_Only" localSheetId="1">'Notes'!$A$1</definedName></definedNames><calcPr calcId="191029"/></workbook>`;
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

test('text is escaped and keeps its spaces; a blank value clears the cell but keeps its format', async () => {
  const patch = await WorkbookPatch.open(estimate());
  await patch.setCells('Takeoff', [{ cell: 'A4', value: ' <a & "b"> ' }, { cell: 'B4', value: null }]);
  const after = patch.bytes();
  const sheet = (await workbookParts(after).text('xl/worksheets/sheet1.xml'))!;
  assert.match(sheet, /<c r="B4" s="2"\/>/);
  assert.equal(findSheet(await readWorkbook(after), 'Takeoff')!.rows[3]![0], ' <a & "b"> ');
});

test('bytes that are not a workbook are refused in words', async () => {
  await assert.rejects(WorkbookPatch.open(enc.encode('not a zip at all, just some text that is long enough')), (e: unknown) => e instanceof XlsxPatchError);
});
