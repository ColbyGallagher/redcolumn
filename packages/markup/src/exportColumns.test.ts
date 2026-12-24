import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { importColumns } from './bluebeam.ts';
import { exportWithAnnotations } from './export.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { columnsToXml, type CustomColumn } from './columns.ts';

test('custom columns are an indirect array in the catalog, which is the only form Bluebeam reads', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const m: Markup = {
    id: 'c1',
    type: 'rect',
    pageIndex: 0,
    points: [[10, 10], [50, 50]],
    style: { ...DEFAULT_STYLES.rect },
    status: 'none',
    author: 'Tester',
    createdAt: 1,
    modifiedAt: 1,
    fields: { a: 'x' },
  };
  const columns: CustomColumn[] = [{ id: 'a', name: 'Ref', type: 'text' }];
  const out = await PDFDocument.load(await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [m], { columns }));
  const entry = out.catalog.get(PDFName.of('BSIAnnotColumns'));
  assert.ok(entry instanceof PDFRef, 'a reference, not the array written into the catalog');
  assert.equal(out.context.lookup(entry, PDFArray).size(), 1);
});

test("a number column's Total setting is saved under a private key and read back; unset writes nothing", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const m: Markup = { id: 'c1', type: 'rect', pageIndex: 0, points: [[10, 10], [50, 50]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1, fields: { rate: '2.5', qty: '4' } };
  const columns: CustomColumn[] = [
    { id: 'rate', name: 'Rate', type: 'number', total: 'average' },
    { id: 'qty', name: 'Qty', type: 'number' },
  ];
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [m], { columns });
  const out = await PDFDocument.load(bytes);
  const dicts = out.context.lookup(out.catalog.get(PDFName.of('BSIAnnotColumns')), PDFArray).asArray().map((r) => out.context.lookup(r, PDFDict));
  assert.equal(dicts[0]!.lookup(PDFName.of('NBTotal'), PDFName).decodeText(), 'average');
  assert.equal(dicts[1]!.has(PDFName.of('NBTotal')), false);
  const read = importColumns((await readPdfExtras(bytes))!.columns);
  assert.deepEqual(read.map((c) => [c.name, c.total]), [['Rate', 'average'], ['Qty', undefined]]);
});

test('the columns XML writes no Total for a column that is not a number or calculation', () => {
  const xml = columnsToXml({ columns: [{ id: 'a', name: 'Note', type: 'text', total: 'sum' }, { id: 'b', name: 'Pick', type: 'choice', options: ['x'], total: 'average' }, { id: 'c', name: 'Calc', type: 'formula', formula: '1', total: 'average' }], statuses: [] });
  assert.match(xml, /<Column Id="a" Name="Note" Type="text" Required="false" \/>/);
  assert.doesNotMatch(xml, /Id="b"[^>]*Total=/);
  assert.match(xml, /Id="c"[^>]*Total="average"/);
});

test('the columns XML carries the Total setting only when it is set', () => {
  const xml = columnsToXml({ columns: [{ id: 'a', name: 'Waste', type: 'number', total: 'none' }, { id: 'b', name: 'Cost', type: 'number' }], statuses: [] });
  assert.match(xml, /<Column Id="a" Name="Waste" Type="number" Required="false" Total="none" \/>/);
  assert.match(xml, /<Column Id="b" Name="Cost" Type="number" Required="false" \/>/);
});

const sample: Markup = { id: 's1', type: 'rect', pageIndex: 0, points: [[10, 10], [50, 50]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1, fields: { a: '1', b: 'x', q: '3' } };

test('an unknown Total value in a file is ignored, in a PDF, and a text column ignores it', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const columns = [
    { id: 'a', name: 'Rate', type: 'number', total: 'median' },
    { id: 'b', name: 'Note', type: 'text', total: 'sum' },
  ] as unknown as CustomColumn[];
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [sample], { columns });
  const read = importColumns((await readPdfExtras(bytes))!.columns);
  assert.deepEqual(read.map((c) => [c.name, c.total]), [['Rate', undefined], ['Note', undefined]]);
});

test('a file with a Total setting still reads for a reader that does not know it: everything else about the column is kept', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const columns: CustomColumn[] = [{ id: 'q', name: 'Cost', type: 'number', decimals: 2, defaultValue: '1', total: 'sum' }];
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [sample], { columns });
  const out = await PDFDocument.load(bytes);
  const d = out.context.lookup(out.catalog.get(PDFName.of('BSIAnnotColumns')), PDFArray).asArray().map((r) => out.context.lookup(r, PDFDict))[0]!;
  // A private key beside the standard ones: Bluebeam's own keys are untouched.
  assert.equal(d.lookup(PDFName.of('Subtype'), PDFName).decodeText(), 'Number');
  assert.equal(d.lookup(PDFName.of('Precision'), PDFNumber).asNumber(), 2);
  assert.equal(d.lookup(PDFName.of('NBTotal'), PDFName).decodeText(), 'sum');
  // A file without the key (one written before the setting existed) reads with no setting.
  const older = await PDFDocument.create();
  older.addPage([300, 300]);
  const bare = columns.map(({ total: _total, ...c }) => c);
  const oldBytes = await exportWithAnnotations((await older.save()).buffer as ArrayBuffer, [sample], { columns: bare });
  assert.deepEqual(importColumns((await readPdfExtras(oldBytes))!.columns).map((c) => [c.name, c.decimals, c.total]), [['Cost', 2, undefined]]);
});
