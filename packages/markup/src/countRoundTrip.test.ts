import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const text = (s: string) => PDFHexString.fromText(s);
const buffer = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

/** Where the fixture's ticks are, in user space (the page is 400 × 400). */
const AT: Point[] = [[100, 200], [160, 200], [220, 260]];
/** The same places in page space (y down). */
const PAGE_AT: Point[] = AT.map(([x, y]) => [x, 400 - y]);

/** A Bluebeam count: one Polygon per item, the first leading the group. */
async function bluebeamCount(items: number) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const refs: PDFRef[] = [];
  for (let i = 0; i < items; i++) {
    const [x, y] = AT[i]!;
    refs.push(
      ctx.register(
        ctx.obj({
          Type: 'Annot', Subtype: 'Polygon', IT: 'PolygonCount', CountStyle: 'Checkmark', Subj: text('Sockets'), IC: [1, 0, 0], C: [1, 0, 0], NM: text(`ITEM${i}`), NumCounts: items, Contents: text(String(items)),
          Vertices: [x - 9, y, x - 7, y + 2, x - 3, y - 3, x + 7, y + 7, x + 9, y + 5, x - 3, y - 7],
          Rect: [x - 10, y - 10, x + 10, y + 10],
          ...(i === 0 && items > 1 ? { GroupNesting: [PDFString.of('Count Measurement'), ...Array.from({ length: items }, (_, k) => PDFName.of(`ITEM${k}`))] } : {}),
          ...(i > 0 ? { IRT: refs[0]!, RT: 'Group' } : {}),
        }),
      ),
    );
  }
  page.node.set(PDFName.of('Annots'), ctx.obj(refs));
  return doc.save();
}

async function annotations(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const list = doc.getPage(0).node.Annots()?.asArray() ?? [];
  return list.map((entry) => ({ ref: entry as PDFRef, d: doc.context.lookup(entry, PDFDict) }));
}

const str = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFString, PDFHexString)?.decodeText();

/** Opens a saved file as the app does: PDFium's list of annotations plus the raw dictionaries. */
async function open(bytes: Uint8Array) {
  const list = (await annotations(bytes)).map(({ ref, d }, index): ImportableAnnotation => ({
    index,
    objectNumber: ref.objectNumber,
    subtype: d.lookup(PDFName.of('Subtype'), PDFName).decodeText(),
    intent: d.lookupMaybe(PDFName.of('IT'), PDFName)?.decodeText() ?? '',
    appData: str(d, 'NBData') ?? '',
    rect: { x: 0, y: 0, w: 0, h: 0 }, color: '#ff0000', interior: '#ff0000', opacity: 1, borderWidth: 1, contents: '', author: 'Pat', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null,
  }));
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  return importAnnotations(0, list, () => null, extras);
}

const save = async (bytes: Uint8Array, opened: { markups: Markup[]; imported: number[] }, markups = opened.markups) => {
  const out = await exportWithAnnotations(buffer(bytes), markups, { imported: { 0: opened.imported } });
  assertValidPdf(out, 'count round trip');
  return out;
};

/** The markups as a document keeps them: one per ID. */
const counts = (opened: { markups: Markup[] }) => [...new Map(opened.markups.map((m) => [m.id, m])).values()].filter((m) => m.type === 'count');

/** The centre of each count annotation's drawn marker, back in page space. */
async function drawn(bytes: Uint8Array): Promise<Point[]> {
  return (await annotations(bytes))
    .filter(({ d }) => d.lookupMaybe(PDFName.of('IT'), PDFName)?.decodeText() === 'PolygonCount')
    .map(({ d }) => {
      const r = d.lookup(PDFName.of('Rect')) as unknown as { asArray(): PDFNumber[] };
      const [x0, y0, x1, y1] = r.asArray().map((n) => n.asNumber()) as [number, number, number, number];
      return [(x0 + x1) / 2, 400 - (y0 + y1) / 2];
    });
}

function near(actual: readonly Point[], expected: readonly Point[]) {
  assert.equal(actual.length, expected.length, `${actual.length} items, expected ${expected.length}`);
  actual.forEach((p, i) => assert.ok(Math.hypot(p[0] - expected[i]![0], p[1] - expected[i]![1]) < 1.5, `item ${i} at ${p}, expected ${expected[i]}`));
}

/** Saves `points` over the opened count, reopens, and checks both our reading and what other viewers draw. */
async function editAndReopen(bytes: Uint8Array, points: Point[]) {
  const opened = await open(bytes);
  const [count] = counts(opened);
  const edited: Markup = { ...count!, points, markerRotation: 90 };
  const out = await save(bytes, opened, [edited]);
  const again = await open(out);
  assert.equal(again.markups.length, 1, 'one markup, not one per item');
  const [back] = counts(again);
  near(back!.points, points);
  assert.equal(back!.markerRotation, 90);
  assert.equal(back!.subject, 'Sockets');
  const style = ({ showLabel: _label, ...rest }: Markup['style']) => JSON.parse(JSON.stringify(rest)) as unknown;
  assert.deepEqual(style(back!.style), style(edited.style));
  near(await drawn(out), points);
  const items = await annotations(out);
  assert.ok(items.every(({ d }) => d.lookup(PDFName.of('NumCounts'), PDFNumber).asNumber() === points.length));
  return { bytes: out, opened: again };
}

const moved = (pts: readonly Point[]): Point[] => pts.map(([x, y]) => [x + 15, y + 5]);

test('a moved Bluebeam count reopens with every item', async () => {
  const bytes = await bluebeamCount(3);
  near(counts(await open(bytes))[0]!.points, PAGE_AT);
  const first = await editAndReopen(bytes, moved(PAGE_AT));
  // And survives another edit of the file we saved.
  await editAndReopen(first.bytes, moved(moved(PAGE_AT)));
});

test('an item deleted from or added to a Bluebeam count is saved, then reopens', async () => {
  const bytes = await bluebeamCount(3);
  const fewer = await editAndReopen(bytes, [PAGE_AT[0]!, PAGE_AT[2]!]);
  await editAndReopen(fewer.bytes, [PAGE_AT[0]!, PAGE_AT[2]!, [300, 300]]);
  await editAndReopen(bytes, [...PAGE_AT, [300, 300]]);
});

test('a Bluebeam count of one given a second item writes both', async () => {
  const bytes = await bluebeamCount(1);
  const two = await editAndReopen(bytes, [PAGE_AT[0]!, [300, 300]]);
  const [lead, other] = await annotations(two.bytes);
  assert.equal(lead!.d.get(PDFName.of('GroupNesting'))?.toString(), `[ (Count Measurement) /ITEM0 ${PDFName.of(str(other!.d, 'NM')!)} ]`);
  assert.equal(other!.d.get(PDFName.of('IRT')), lead!.ref);
});

test('a count made here is still every item after reopening and editing', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const made: Markup = { id: 'cnt', type: 'count', pageIndex: 0, points: PAGE_AT, style: { ...DEFAULT_STYLES.count }, subject: 'Sockets', status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 };
  const bytes = await exportWithAnnotations(buffer(await doc.save()), [made]);
  const opened = await open(bytes);
  near(counts(opened)[0]!.points, PAGE_AT);
  await editAndReopen(bytes, moved(PAGE_AT));
});

test('deleting a reopened count removes all its items', async () => {
  const saved = await editAndReopen(await bluebeamCount(3), moved(PAGE_AT));
  assert.equal((await annotations(await save(saved.bytes, saved.opened, []))).length, 0);
});

test('reopened counts that are not changed are written back exactly', async () => {
  const saved = await editAndReopen(await bluebeamCount(3), moved(PAGE_AT));
  const dicts = async (b: Uint8Array) => (await annotations(b)).map(({ d }) => d.toString());
  assert.deepEqual(await dicts(await save(saved.bytes, saved.opened)), await dicts(saved.bytes));
});

/** What earlier versions saved: every item's annotation carrying the whole count's data with only its own point. */
async function savedByEarlierVersion() {
  const bytes = await bluebeamCount(3);
  const [count] = counts(await open(bytes));
  const { pdfAnnot: _link, ...data } = { ...count!, markerRotation: 90 };
  const doc = await PDFDocument.load(bytes);
  doc.getPage(0).node.Annots()!.asArray().forEach((entry, i) => {
    doc.context.lookup(entry, PDFDict).set(PDFName.of('NBData'), text(JSON.stringify({ ...data, points: [PAGE_AT[i]] })));
  });
  return doc.save();
}

test('a file saved by an earlier version, each item with its own copy of the data, opens with every item', async () => {
  const bytes = await savedByEarlierVersion();
  const opened = await open(bytes);
  assert.equal(opened.markups.length, 1);
  near(opened.markups[0]!.points, PAGE_AT);
  assert.deepEqual(opened.imported, [0, 1, 2]);
  // Untouched it stays as it is; edited, it is saved properly.
  const dicts = async (b: Uint8Array) => (await annotations(b)).map(({ d }) => d.toString());
  assert.deepEqual(await dicts(await save(bytes, opened)), await dicts(bytes));
  await editAndReopen(bytes, moved(PAGE_AT));
});
