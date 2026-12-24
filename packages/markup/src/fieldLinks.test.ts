import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { planRemove } from './editing.ts';
import { exportWithAnnotations } from './export.ts';
import { sameFieldValue, sanitizeFieldLinks } from './fieldLinks.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { DEFAULT_STYLES, type FieldLink, type Markup } from './model.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { MarkupStore } from './store.ts';
import type { CustomColumn } from './columns.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const markup = (id: string, type: Markup['type'], points: Markup['points'], extra: Partial<Markup> = {}): Markup => ({
  id,
  type,
  pageIndex: 0,
  points,
  style: { ...DEFAULT_STYLES[type] },
  status: 'none',
  author: 'Tester',
  createdAt: 1,
  modifiedAt: 1,
  ...extra,
});

const wall = (id: string, x: number) => markup(id, 'length', [[x, 50], [x, 150]]);
const roomWith = (link: FieldLink, fields: Record<string, string> = { wl: link.value }) =>
  markup('room', 'area', [[100, 100], [300, 100], [300, 300], [100, 300]], { fields, fieldLinks: { wl: link } });

test('field values compare as numbers when both are numbers', () => {
  assert.equal(sameFieldValue('12.5', '12.50'), true);
  assert.equal(sameFieldValue('1,250', '1250'), true);
  assert.equal(sameFieldValue('12.5', '12.6'), false);
  assert.equal(sameFieldValue('', '0'), false);
  assert.equal(sameFieldValue('abc', 'abc'), true);
  assert.equal(sameFieldValue(undefined, ''), true);
});

test('removing a linked markup drops it from the links, in the same edit', () => {
  const room = roomWith({ sources: [{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }], value: '7.5' });
  const other = roomWith({ sources: [{ id: 'w2', key: 'measurement' }], value: '4.5' });
  const markups = new Map([room, { ...other, id: 'other' }, wall('w1', 10), wall('w2', 20), wall('w3', 30)].map((m) => [m.id, m]));
  const plan = planRemove(markups, ['w2']);
  assert.deepEqual(plan.remove, ['w2']);
  const byId = new Map(plan.put.map((m) => [m.id, m]));
  // The room keeps its link to w1; its field keeps its value until the app works it out again.
  assert.deepEqual(byId.get('room')!.fieldLinks, { wl: { sources: [{ id: 'w1', key: 'measurement' }], value: '7.5' } });
  // The other markup's only linked markup is gone: no link left, and the value stays.
  assert.equal(byId.get('other')!.fieldLinks, undefined);
  assert.equal(byId.get('other')!.fields?.wl, '4.5');
  // A markup no link names changes nothing else.
  assert.deepEqual(planRemove(markups, ['w3']).put, []);
});

test('undoing the removal brings the markup and its links back', async () => {
  const store = await MarkupStore.open('links', { persist: false });
  const room = roomWith({ sources: [{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }], value: '7.5' });
  store.batch(() => [room, wall('w1', 10), wall('w2', 20)].forEach((m) => store.add(m)));
  store.checkpoint();
  store.remove(['w1']);
  assert.equal(store.get('w1'), undefined);
  assert.deepEqual(store.get('room')!.fieldLinks?.wl?.sources, [{ id: 'w2', key: 'measurement' }]);
  store.undo();
  assert.ok(store.get('w1'));
  assert.deepEqual(store.get('room')!.fieldLinks?.wl?.sources.map((s) => s.id), ['w1', 'w2']);
});

test('a field following a deletion joins its undo step, so Undo restores the field too', async () => {
  const store = await MarkupStore.open('links-follow', { persist: false });
  const room = roomWith({ sources: [{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'measurement' }], value: '7.5' });
  store.batch(() => [room, wall('w1', 10), wall('w2', 20)].forEach((m) => store.add(m)));
  store.checkpoint();
  store.remove(['w1']);
  store.checkpoint();
  // What the app does next: the field becomes w2's value alone (4.5).
  store.followLatest(() => store.update('room', { fields: { wl: '4.5' }, fieldLinks: { wl: { sources: [{ id: 'w2', key: 'measurement' }], value: '4.5' } } }));
  assert.equal(store.get('room')!.fields?.wl, '4.5');
  store.undo();
  assert.ok(store.get('w1'));
  assert.equal(store.get('room')!.fields?.wl, '7.5');
  assert.deepEqual(store.get('room')!.fieldLinks?.wl?.sources.map((s) => s.id), ['w1', 'w2']);
  // After an undo a following write is not an undo step: Redo still has the deletion.
  store.followLatest(() => store.update('room', { label: 'checked' }));
  store.redo();
  assert.equal(store.get('w1'), undefined);
});

// ---- Saved in a PDF and read back --------------------------------------------------------------

const COLUMNS: CustomColumn[] = [
  { id: 'wl', name: 'Wall Length', type: 'number' },
  { id: 'h', name: 'Height', type: 'number' },
];
const LINK: FieldLink = { column: 'Wall Length', sources: [{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'custom:h', column: 'Height' }], value: '7.5' };

async function written() {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const markups = [roomWith(LINK), wall('w1', 10), { ...wall('w2', 20), fields: { h: '2.5' } }];
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, markups, { columns: COLUMNS });
  assertValidPdf(bytes, 'linked field');
  return bytes;
}

const decode = (v: unknown) => (v as PDFString | PDFHexString).decodeText();

/** The annotations as PDFium reports them to the importer (only what it reads here). */
function annotations(doc: PDFDocument): ImportableAnnotation[] {
  const refs = doc.getPage(0).node.Annots()!.asArray();
  return refs.map((ref, index) => {
    const d = doc.context.lookup(ref, PDFDict);
    const nb = d.lookupMaybe(PDFName.of('NBData'), PDFString, PDFHexString);
    return {
      index,
      objectNumber: (ref as unknown as { objectNumber: number }).objectNumber,
      subtype: d.lookup(PDFName.of('Subtype'), PDFName).decodeText(),
      rect: { x: 0, y: 0, w: 0, h: 0 },
      color: '#ff0000',
      interior: null,
      opacity: 1,
      borderWidth: 1,
      contents: '',
      author: 'Tester',
      intent: '',
      cloudy: false,
      da: '',
      appData: nb ? nb.decodeText() : '',
      flags: 4,
      vertices: [],
      ink: [],
      line: null,
      link: null,
    };
  });
}

async function readBack(bytes: Uint8Array) {
  const extras = (await readPdfExtras(bytes))!;
  const doc = await PDFDocument.load(bytes);
  return importAnnotations(0, annotations(doc), () => null, extras);
}

test('a linked field is saved as a plain value, with the link in our own data', async () => {
  const doc = await PDFDocument.load(await written());
  const dicts = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r, PDFDict));
  const room = dicts.find((d) => (JSON.parse(decode(d.get(PDFName.of('NBData')))) as Markup).id === 'room')!;
  // Bluebeam reads the value from /BSIColumnData, in /BSIAnnotColumns order: Wall Length, Height.
  assert.deepEqual(room.lookup(PDFName.of('BSIColumnData'), PDFArray).asArray().map(decode), ['7.5', '']);
  assert.deepEqual((JSON.parse(decode(room.get(PDFName.of('NBData')))) as Markup).fieldLinks, { wl: LINK });
});

test('read back, the link is keyed by the file’s columns and is not broken', async () => {
  const { markups } = await readBack(await written());
  const room = markups.find((m) => m.id === 'room')!;
  // The file names its columns by name: `bluebeam:Wall Length`, `bluebeam:Height`.
  assert.equal(room.fields?.['bluebeam:Wall Length'], '7.5');
  assert.deepEqual(room.fieldLinks, {
    'bluebeam:Wall Length': { column: 'Wall Length', sources: [{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'custom:bluebeam:Height', column: 'Height' }], value: '7.5' },
  });
  // The linked markups keep their ids, so the link still finds them.
  assert.deepEqual(markups.map((m) => m.id).sort(), ['room', 'w1', 'w2']);
});

test('a value changed in another program breaks the link and is kept', async () => {
  const doc = await PDFDocument.load(await written());
  for (const ref of doc.getPage(0).node.Annots()!.asArray()) {
    const d = doc.context.lookup(ref, PDFDict);
    if ((JSON.parse(decode(d.get(PDFName.of('NBData')))) as Markup).id !== 'room') continue;
    // What another program does: it writes the column value and leaves our data alone.
    d.set(PDFName.of('BSIColumnData'), doc.context.obj([PDFHexString.fromText('9'), PDFHexString.fromText('')]));
  }
  const edited = await doc.save();
  assertValidPdf(edited, 'value edited elsewhere');
  const room = (await readBack(edited)).markups.find((m) => m.id === 'room')!;
  assert.equal(room.fields?.['bluebeam:Wall Length'], '9');
  assert.equal(room.fieldLinks?.['bluebeam:Wall Length']?.broken, true);
});

test('an unchanged markup with a link is written back exactly as it was read', async () => {
  const bytes = await written();
  const { markups, imported } = await readBack(bytes);
  const again = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, markups, { imported: { 0: imported }, columns: COLUMNS.map((c) => ({ ...c, id: `bluebeam:${c.name}` })) });
  assertValidPdf(again, 'written back');
  const dictsOf = async (b: Uint8Array) => {
    const d = await PDFDocument.load(b);
    return d.getPage(0).node.Annots()!.asArray().map((r) => d.context.lookup(r, PDFDict).toString());
  };
  assert.deepEqual(await dictsOf(again), await dictsOf(bytes));
});

test('a comma is a thousands separator only, so 1,5 is not 15', () => {
  assert.equal(sameFieldValue('1,5', '15'), false);
  assert.equal(sameFieldValue('1,5', '1.5'), false);
  assert.equal(sameFieldValue('1,250.5', '1250.5'), true);
  assert.equal(sameFieldValue('$ 1,250', '1250'), true);
  assert.equal(sameFieldValue('12,34', '1234'), false);
});

test('a cell cleared in another program breaks the link, and the field reads empty', async () => {
  const doc = await PDFDocument.load(await written());
  for (const ref of doc.getPage(0).node.Annots()!.asArray()) {
    const d = doc.context.lookup(ref, PDFDict);
    if ((JSON.parse(decode(d.get(PDFName.of('NBData')))) as Markup).id !== 'room') continue;
    // The user empties the Wall Length cell: the file holds an empty value for it.
    d.set(PDFName.of('BSIColumnData'), doc.context.obj([PDFHexString.fromText(''), PDFHexString.fromText('')]));
  }
  const edited = await doc.save();
  assertValidPdf(edited, 'value cleared elsewhere');
  const room = (await readBack(edited)).markups.find((m) => m.id === 'room')!;
  assert.equal(room.fieldLinks?.['bluebeam:Wall Length']?.broken, true);
  assert.equal(room.fields?.['bluebeam:Wall Length'] ?? '', '');
});

test('links read from a file keep only well-formed entries', () => {
  assert.equal(sanitizeFieldLinks(undefined), undefined);
  assert.equal(sanitizeFieldLinks('x'), undefined);
  assert.equal(sanitizeFieldLinks([{ sources: [{ id: 'a', key: 'measurement' }] }]), undefined);
  // Sources that are not a list, an empty list, or entries without an id or key.
  assert.equal(sanitizeFieldLinks({ a: { sources: 'w1', value: '1' }, b: { sources: [] }, c: { sources: [{ id: '', key: 'measurement' }, { id: 'w1', key: '' }, { key: 'measurement' }, null, 5] }, d: null, e: 3 }), undefined);
  const kept = sanitizeFieldLinks({
    // A non-string value becomes empty; broken only counts as exactly true; bad names are dropped.
    a: { column: 7, sources: [{ id: 'w1', key: 'measurement', column: 9 }, { id: '' , key: 'length' }], value: 12, broken: 'yes' },
    b: { column: 'Wall Length', sources: [{ id: 'w2', key: 'custom:h', column: 'Height' }], value: '2', broken: true },
  });
  assert.deepEqual(kept, {
    a: { sources: [{ id: 'w1', key: 'measurement' }], value: '' },
    b: { column: 'Wall Length', sources: [{ id: 'w2', key: 'custom:h', column: 'Height' }], value: '2', broken: true },
  });
  // A markup linked to itself is read as it is: the app breaks such a loop (`planLinkUpdates`).
  assert.deepEqual(sanitizeFieldLinks({ wl: { sources: [{ id: 'room', key: 'custom:wl' }], value: '1' } }), { wl: { sources: [{ id: 'room', key: 'custom:wl' }], value: '1' } });
});

test('a linked field cannot be typed over through the store, other fields can', async () => {
  const store = await MarkupStore.open('links-set', { persist: false });
  const room = roomWith({ sources: [{ id: 'w1', key: 'measurement' }], value: '3' }, { wl: '3', h: '2' });
  store.batch(() => [room, wall('w1', 10), { ...wall('w2', 20), fields: { wl: '1' } }].forEach((m) => store.add(m)));
  store.setField(['room', 'w2'], 'wl', '99');
  // The linked field keeps the total; the same column on an unlinked markup is set.
  assert.equal(store.get('room')!.fields?.wl, '3');
  assert.equal(store.get('w2')!.fields?.wl, '99');
  // Clearing is refused the same way, and another column of the linked markup is still editable.
  store.setField(['room'], 'wl', '');
  assert.equal(store.get('room')!.fields?.wl, '3');
  store.setField(['room'], 'h', '5');
  assert.equal(store.get('room')!.fields?.h, '5');
  // Once the link is removed the field can be set.
  store.update('room', { fieldLinks: undefined });
  store.setField(['room'], 'wl', '4');
  assert.equal(store.get('room')!.fields?.wl, '4');
});
