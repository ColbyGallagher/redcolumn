import assert from 'node:assert/strict';
import test from 'node:test';
import { markupDigest, type Bookmark, type Markup, type StoredLink, type Viewport } from '@nb/markup';
import { exportWithAnnotations } from '@nb/markup/export';
import type { Scale } from '@nb/measure';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { createSelfSignedId, unlockId } from '../documents/digitalIds.ts';
import { checkSignatures, signPdf } from '../documents/pdfSign.ts';
import { reduceFileSize } from '../documents/process.ts';
import { derivedFileBytes, SignedDraftError, type DraftContents } from './derivedFile.ts';

const buffer = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;

/** One page with two note-bearing square annotations, and the data Unflatten would read. */
async function sourcePdf(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  for (const [text, y] of [['Kept note', 100], ['Removed note', 300]] as const) {
    page.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [100, y, 200, y + 50], Contents: PDFString.of(text) })));
  }
  doc.catalog.set(PDFName.of('NBFlattened'), PDFHexString.fromText('[{"comment":"Hidden copy"}]'));
  return buffer(await doc.save());
}

/** Every annotation-like note anywhere in the file, referenced or not. */
async function notes(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    const contents = object.get(PDFName.of('Contents'));
    if (contents instanceof PDFString || contents instanceof PDFHexString) out.push(contents.decodeText());
  }
  return out.sort();
}

const annotCount = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size() ?? 0;

const contents = (markups: Markup[], imported: Record<number, number[]>, more: Partial<DraftContents> = {}): DraftContents => ({
  all: () => markups,
  importedAnnotations: () => imported,
  importedSpaces: () => ({}),
  scaleFor: () => metres(0.001),
  allViewports: () => [],
  columnSet: () => ({ columns: [], statuses: [] }),
  allLinks: () => [],
  allScales: () => ({}),
  editedGeo: () => ({}),
  places: () => [],
  allSheets: () => ({}),
  outlineImported: () => false,
  bookmarks: () => [],
  ...more,
});

function metres(metersPerPoint: number): Scale {
  return { metersPerPoint, unit: 'm', label: 'Calibrated', feetInches: false, precision: 2 };
}

const markup = (id: string, extra: Partial<Markup> = {}): Markup =>
  ({
    id,
    type: 'rect',
    pageIndex: 0,
    points: [[100, 642], [200, 692]],
    style: { stroke: '#dc2626', fill: null, width: 1, opacity: 1 },
    author: 'Ada',
    createdAt: 1,
    status: 'none',
    comment: '',
    subject: '',
    ...extra,
  }) as Markup;

test('markups added on this device are not written into the issued file', async () => {
  const out = await derivedFileBytes(await sourcePdf(), contents([markup('mine', { comment: 'Only on this device' })], {}));
  assert.equal(await annotCount(out), 2);
  assert.deepEqual(await notes(out), ['Kept note', 'Removed note']);
});

test('an annotation of the file deleted in the working copy is gone from the issued file, object and all', async () => {
  const kept = markup('pdf-0-0', { comment: 'Kept note', pdfAnnot: { index: 0 } as Markup['pdfAnnot'] });
  const out = await derivedFileBytes(await sourcePdf(), contents([kept, markup('mine', { comment: 'Only on this device' })], { 0: [0, 1] }));
  assert.equal(await annotCount(out), 1);
  assert.deepEqual(await notes(out), ['Kept note']);
});

test('the copy of flattened markups kept for Unflatten does not go with the issued file', async () => {
  const out = await derivedFileBytes(await sourcePdf(), contents([], {}));
  const doc = await PDFDocument.load(out);
  assert.equal(doc.catalog.has(PDFName.of('NBFlattened')), false);
  assert.equal(doc.getPageCount(), 1);
});

// --- The document's structure goes with the issued file ----------------------------------------

/** Two pages, the first with a link to the second, which the app reads in as a stored link. */
async function linkedPdf(rotate: number): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const first = doc.addPage([612, 792]);
  const second = doc.addPage([612, 792]);
  first.setRotation(degrees(rotate));
  first.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [100, 100, 200, 130], Border: [0, 0, 0], Dest: [second.ref, 'Fit'] })));
  return buffer(await doc.save());
}

const fileLink: StoredLink = { id: 'pdf-0-0', pageIndex: 0, rect: { x: 100, y: 662, w: 100, h: 30 }, label: 'PDF link', kind: 'sheet', detail: null, targetPage: 1, targetRect: null, confidence: 1, status: 'accepted' };

/** For each link on the first page, the page it goes to. */
async function linkTargets(bytes: Uint8Array): Promise<number[]> {
  const doc = await PDFDocument.load(bytes);
  const pages = doc.getPages();
  const annots = pages[0]!.node.Annots();
  return (annots?.asArray() ?? []).flatMap((entry) => {
    const annot = doc.context.lookup(entry, PDFDict);
    if (annot.get(PDFName.of('Subtype')) !== PDFName.of('Link')) return [];
    const [target] = annot.lookup(PDFName.of('Dest'), PDFArray).asArray();
    return [pages.findIndex((p) => p.ref === target)];
  });
}

for (const rotate of [0, 90]) {
  test(`a link between pages survives issuing${rotate ? ' a rotated page' : ''}`, async () => {
    const out = await derivedFileBytes(await linkedPdf(rotate), contents([], { 0: [0] }, { allLinks: () => [fileLink] }));
    assert.deepEqual(await linkTargets(out), [1]);
  });
}

const detail: Viewport = { id: 'v1', pageIndex: 0, name: 'Detail A', rect: { x: 100, y: 100, w: 200, h: 150 }, scale: metres(0.005) };

/** Two calibrated pages, the first with a viewport too. */
async function scaledPdf(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  return buffer(await exportWithAnnotations(buffer(await doc.save()), [], { pageScales: { 0: metres(0.01), 1: metres(0.02) }, viewports: [detail] }));
}

/** Each page's /VP entries, as the metres one point stands for. */
async function pageViewports(bytes: Uint8Array): Promise<number[][]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) =>
    (page.node.lookupMaybe(PDFName.of('VP'), PDFArray)?.asArray() ?? []).map((entry) => {
      const measure = doc.context.lookup(entry, PDFDict).lookup(PDFName.of('Measure'), PDFDict);
      const x = measure.lookup(PDFName.of('X'), PDFArray).lookup(0, PDFDict);
      return Number(x.lookup(PDFName.of('C'), PDFNumber).asNumber().toPrecision(3));
    }),
  );
}

test('both pages keep their scales, and the viewport its own', async () => {
  const stored = await scaledPdf();
  const before = await pageViewports(new Uint8Array(stored));
  assert.deepEqual(before.map((v) => v.length), [2, 1]);
  const out = await derivedFileBytes(stored, contents([], {}, { allScales: () => ({ 0: metres(0.01), 1: metres(0.02) }), allViewports: () => [detail] }));
  assert.deepEqual(await pageViewports(out), before);
});

const bookmarks: Bookmark[] = [
  { id: 'b1', title: 'Ground floor', pageIndex: 0, rect: null, children: [{ id: 'b2', title: 'Stair', pageIndex: 1, rect: null, children: [] }] },
];
const structure = {
  outlineImported: () => true,
  bookmarks: () => bookmarks,
  allSheets: () => ({ 0: { number: 'A-101' }, 1: { number: 'A-102' } }),
  places: () => [{ id: 'p1', name: 'Plant room', pageIndex: 1, rect: null }],
};

async function twoPages(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  return buffer(await doc.save());
}

async function structureOf(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const text = (d: PDFDict, key: string) => d.lookup(PDFName.of(key), PDFString, PDFHexString).decodeText();
  const root = doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
  const top = root?.lookup(PDFName.of('First'), PDFDict);
  const nums = doc.catalog.lookupMaybe(PDFName.of('PageLabels'), PDFDict)?.lookup(PDFName.of('Nums'), PDFArray);
  return {
    bookmarks: top ? [text(top, 'Title'), text(top.lookup(PDFName.of('First'), PDFDict), 'Title')] : [],
    labels: nums ? [1, 3].map((i) => text(nums.lookup(i, PDFDict), 'P')) : [],
    destinations: doc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict)?.keys().map((k) => k.decodeText()) ?? [],
  };
}

const expected = { bookmarks: ['Ground floor', 'Stair'], labels: ['A-101', 'A-102'], destinations: ['Plant room'] };

test('bookmarks, page labels and named destinations go with the issued file', async () => {
  assert.deepEqual(await structureOf(await derivedFileBytes(await twoPages(), contents([], {}, structure))), expected);
});

test('they come back after a file tool that rebuilds the file from its pages', async () => {
  const saved = await derivedFileBytes(await twoPages(), contents([], {}, structure));
  const { bytes } = await reduceFileSize(saved);
  // Reduce File Size leaves them out, for the save to write again.
  assert.deepEqual(await structureOf(bytes), { bookmarks: [], labels: [], destinations: [] });
  assert.deepEqual(await structureOf(await derivedFileBytes(buffer(bytes), contents([], {}, structure))), expected);
});

// --- A signed working copy ---------------------------------------------------------------------

// Key generation is the slow part: one ID for the whole file.
const signerId = createSelfSignedId({ name: 'Ada Example', email: 'ada@northbridge.example', org: 'Northbridge', password: 'pw' });
const sign = async (bytes: ArrayBuffer) => buffer(await signPdf(new Uint8Array(bytes), unlockId(await signerId, 'pw'), {}));

const squares = [
  markup('pdf-0-0', { comment: 'Kept note', pdfAnnot: { index: 0 } as Markup['pdfAnnot'] }),
  markup('pdf-0-1', { comment: 'Removed note', pdfAnnot: { index: 1 } as Markup['pdfAnnot'] }),
];

/** The square annotations as the app would have read them: unchanged since import. */
const asImported = squares.map((m) => ({ ...m, pdfAnnot: { ...m.pdfAnnot!, digest: markupDigest(m) } }));

async function plainSourcePdf(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.load(await sourcePdf());
  doc.catalog.delete(PDFName.of('NBFlattened'));
  return buffer(await doc.save());
}

test('a signed file with nothing to write is issued byte for byte', async () => {
  const signed = await sign(await plainSourcePdf());
  const out = await derivedFileBytes(signed, contents([...asImported, markup('mine')], { 0: [0, 1] }));
  assert.deepEqual(out, new Uint8Array(signed));
  const [check] = await checkSignatures(out);
  assert.equal(check!.intact, true);
  assert.equal(check!.coversWholeFile, true);
});

test('a signed file with a link between pages and nothing changed is issued byte for byte', async () => {
  const signed = await sign(await linkedPdf(0));
  const out = await derivedFileBytes(signed, contents([], { 0: [0] }, { allLinks: () => [fileLink] }));
  assert.deepEqual(out, new Uint8Array(signed));
});

test('a signed file that would have to be changed is not issued', async () => {
  const signed = await sign(await plainSourcePdf());
  const refuses = (bytes: ArrayBuffer, of: DraftContents) => assert.rejects(derivedFileBytes(bytes, of), SignedDraftError);
  // One of the file's own annotations deleted, a scale set, and a bookmark added.
  await refuses(signed, contents([asImported[0]!], { 0: [0, 1] }));
  await refuses(signed, contents(asImported, { 0: [0, 1] }, { allScales: () => ({ 0: metres(0.01) }) }));
  await refuses(signed, contents(asImported, { 0: [0, 1] }, { outlineImported: () => true, bookmarks: () => bookmarks.slice(0, 1) }));
  // A link the person turned down.
  await refuses(await sign(await linkedPdf(0)), contents([], { 0: [0] }, { allLinks: () => [{ ...fileLink, status: 'rejected' }] }));
});

test('a signed file holding the copy kept for Unflatten is not issued', async () => {
  await assert.rejects(derivedFileBytes(await sign(await sourcePdf()), contents([], {})), SignedDraftError);
});

/**
 * Two labelled pages of 612 × 792, with a bookmark to an area of the first, one to a point of the
 * second (turned a quarter) by a named destination, and one nested under it by a GoTo action.
 */
async function outlinedPdf(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  const first = doc.addPage([612, 792]);
  const second = doc.addPage([612, 792]);
  second.setRotation(degrees(90));
  const [root, area, point, nested] = [doc.context.nextRef(), doc.context.nextRef(), doc.context.nextRef(), doc.context.nextRef()];
  doc.context.assign(root, doc.context.obj({ Type: 'Outlines', First: area, Last: point, Count: 2 }));
  doc.context.assign(area, doc.context.obj({ Title: PDFString.of('Stair'), Parent: root, Next: point, Dest: [first.ref, 'FitR', 100, 592, 300, 692] }));
  doc.context.assign(point, doc.context.obj({ Title: PDFString.of('Plant room'), Parent: root, Prev: area, First: nested, Last: nested, Count: -1, Dest: 'plant' }));
  doc.context.assign(nested, doc.context.obj({ Title: PDFString.of('Door'), Parent: point, A: { S: 'GoTo', D: [first.ref, 'Fit'] } }));
  doc.catalog.set(PDFName.of('Outlines'), root);
  doc.catalog.set(PDFName.of('Dests'), doc.context.obj({ plant: [second.ref, 'XYZ', 100, 200, 2] }));
  doc.catalog.set(PDFName.of('PageLabels'), doc.context.obj({ Nums: [0, { P: PDFString.of('A-101') }, 1, { P: PDFString.of('A-102') }] }));
  return buffer(await doc.save());
}

// As the app reads them in: page space has its origin at the top left of the page as shown, so
// (100, 692) of the upright page is (100, 100), and (100, 200) of the turned one is (200, 100).
const stair: Bookmark = { id: 's', title: 'Stair', pageIndex: 0, rect: { x: 100, y: 100, w: 200, h: 100 }, children: [] };
const door: Bookmark = { id: 'd', title: 'Door', pageIndex: 0, rect: null, children: [] };
const plant: Bookmark = { id: 'p', title: 'Plant room', pageIndex: 1, rect: { x: 200, y: 100, w: 0, h: 0 }, zoom: 2, children: [door] };

const sheetsNumbered = (first: string | null, second: string | null) => () => ({ 0: { number: first, source: 'manual' }, 1: { number: second, source: 'manual' } });
const withOutline = (tree: Bookmark[], more: Partial<DraftContents> = {}) => contents([], {}, { outlineImported: () => true, bookmarks: () => tree, ...more });

test('a signed file whose bookmarks and typed page numbers say what it already says is issued byte for byte', async () => {
  const signed = await sign(await outlinedPdf());
  const out = await derivedFileBytes(signed, withOutline([stair, plant], { allSheets: sheetsNumbered('A-101', 'A-102') }));
  assert.deepEqual(out, new Uint8Array(signed));
});

test('a signed file with a bookmark that now goes elsewhere is not issued', async () => {
  const signed = await sign(await outlinedPdf());
  const changed: Bookmark[][] = [
    [{ ...stair, pageIndex: 1 }, plant],
    [{ ...stair, rect: { x: 100, y: 300, w: 200, h: 100 } }, plant],
    [stair, { ...plant, zoom: 4 }],
    [stair, { ...plant, children: [{ ...door, pageIndex: 1 }] }],
    [{ ...stair, action: { kind: 'url', url: 'https://northbridge.example/stair' } }, plant],
  ];
  for (const tree of changed) await assert.rejects(derivedFileBytes(signed, withOutline(tree)), SignedDraftError, JSON.stringify(tree));
});

test('a signed file with a page number cleared or retyped is not issued', async () => {
  const signed = await sign(await outlinedPdf());
  for (const sheets of [sheetsNumbered(null, null), sheetsNumbered('A-101', ''), sheetsNumbered('A-101', 'A-201')]) {
    await assert.rejects(derivedFileBytes(signed, contents([], {}, { allSheets: sheets })), SignedDraftError);
  }
});

test('a cleared page number is nothing to write in a signed file without page labels', async () => {
  const signed = await sign(await twoPages());
  assert.deepEqual(await derivedFileBytes(signed, contents([], {}, { allSheets: sheetsNumbered(null, '') })), new Uint8Array(signed));
});
