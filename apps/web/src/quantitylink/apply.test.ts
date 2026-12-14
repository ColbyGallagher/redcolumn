import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { QuantityLinkDef, QuantityRecord } from '@nb/markup/quantityLink';
import { zipStore } from '../sheetsync/xlsx.ts';
import { findSheet, readWorkbook } from '../sheetsync/xlsxRead.ts';
import { planLinks } from './apply.ts';

const enc = new TextEncoder();
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

/** An estimate with a Takeoff sheet (C2 holds a formula), and a name Doors_Total for B3. */
function estimate(): Uint8Array {
  const parts: [string, string][] = [
    ['[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
    ['xl/workbook.xml', `<workbook ${NS}><sheets><sheet name="Takeoff" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="Doors_Total">Takeoff!$B$3</definedName></definedNames></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ['xl/worksheets/sheet1.xml', `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row><row r="2"><c r="C2"><f>B2*2</f><v>0</v></c></row></sheetData></worksheet>`],
  ];
  return zipStore(parts.map(([name, text]) => ({ name, data: enc.encode(text) })));
}

const rec = (subject: string, values: Record<string, number>, area = 'ft²'): QuantityRecord => ({ subject, label: '', layer: '', color: '', author: '', status: '', spaces: [], page: 1, values, units: { length: 'ft', area, volume: 'ft³' } });
const records = [rec('GWB', { area: 120 }), rec('GWB', { area: 80 }), rec('Door', { count: 3 }), rec('Door', { count: 4 }), rec('Slab', { area: 10 }), rec('Slab', { area: 5 }, 'm²')];
const link = (id: string, target: QuantityLinkDef['target'], subject: string, total: QuantityLinkDef['total']): QuantityLinkDef => ({ id, title: '', target, filter: { subjects: [subject] }, total });

test('each link’s total goes into its cell or name; links that cannot be written say why and write nothing', async () => {
  const plan = await planLinks(estimate(), [
    link('gwb', { sheet: 'takeoff', cell: 'B2' }, 'GWB', 'area'),
    link('doors', { name: 'Doors_Total' }, 'Door', 'count'),
    link('formula', { sheet: 'Takeoff', cell: 'C2' }, 'GWB', 'area'),
    link('again', { sheet: 'Takeoff', cell: 'B2' }, 'Door', 'count'),
    link('nosheet', { sheet: 'Summary', cell: 'A1' }, 'GWB', 'area'),
    link('noname', { name: 'Nope' }, 'GWB', 'area'),
    link('units', { sheet: 'Takeoff', cell: 'B9' }, 'Slab', 'area'),
  ], records);
  // 120 + 80 sf of GWB; 3 + 4 doors. The sheet is written with Excel's own spelling of its name.
  assert.deepEqual(plan.cells, [{ sheet: 'Takeoff', cell: 'B2', value: 200 }, { sheet: 'Takeoff', cell: 'B3', value: 7 }]);
  assert.deepEqual(plan.outcomes.get('gwb'), { ok: true, value: 200, unit: 'ft²', matched: 2, where: 'Takeoff!B2' });
  assert.deepEqual(plan.outcomes.get('doors'), { ok: true, value: 7, unit: '', matched: 2, where: 'Takeoff!B3' });
  const problem = (id: string) => {
    const o = plan.outcomes.get(id);
    return o && !o.ok ? o.problem : null;
  };
  assert.match(problem('formula')!, /C2 holds a formula/);
  assert.match(problem('again')!, /Another link already writes Takeoff!B2/);
  assert.match(problem('nosheet')!, /no sheet named “Summary”/);
  assert.match(problem('noname')!, /no name “Nope”/);
  assert.match(problem('units')!, /different units \(ft², m²\)/);
  const rows = findSheet(await readWorkbook(plan.bytes), 'Takeoff')!.rows;
  assert.deepEqual([rows[1]![1], rows[2]![1], rows[1]![2], rows[8]], [200, 7, 0, undefined]);
});

test('nothing to write leaves the bytes as they were', async () => {
  const bytes = estimate();
  const plan = await planLinks(bytes, [link('x', { sheet: 'Nope', cell: 'A1' }, 'GWB', 'area')], records);
  assert.equal(plan.bytes, bytes);
  assert.deepEqual(plan.cells, []);
});
