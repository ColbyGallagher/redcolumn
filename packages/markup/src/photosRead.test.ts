import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import { exportWithAnnotations, pageMatrix, type Matrix } from './export.ts';
import { fdfFromPdf, markupsFromFdf } from './fdf.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { importSpaces, type PdfPageExtras } from './bluebeam.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { sanitizeAiReview } from './aiReview.ts';
import { mirrorCopy, sharedPatch } from './portals.ts';
import { DEFAULT_STYLES, type Markup, type MarkupPhoto, type PhotoMark } from './model.ts';
import { invertMatrix, markupsFromXfdf, markupsToXfdf } from './xfdf.ts';
import { assertValidPdf } from '../test/qpdf.ts';


/** A 1 x 1 PNG. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SVG = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';

const photo = (id: string, over: Partial<MarkupPhoto> = {}): MarkupPhoto => ({ id, data: PNG, name: `${id}.png`, width: 1, height: 1, author: 'T', addedAt: 5, ...over });
const base = (m: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'points'>): Markup => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'T', createdAt: 1, modifiedAt: 1, ...m });

const goodMark: PhotoMark = { kind: 'pen', points: [[0.1, 0.1], [0.2, 0.3]], color: '#ff0000', width: 4 };
/** What a hand-edited file might carry: one usable photo with a good and an absurd mark, and three that are not usable. */
const hostile = (): unknown[] => [
  { ...photo('p1'), marks: [goodMark, { kind: 'pen', points: [[0, 0]], color: '#000000', width: 1e308 }] },
  { ...photo('svg'), data: SVG },
  { ...photo('nan'), width: Number.NaN },
  'not a photo',
];
/** What the hostile list must come out as: p1 and its good mark only. */
const cleaned = (): MarkupPhoto[] => [photo('p1', { marks: [goodMark] })];

test('XFDF: photos in a file are checked as they are read', () => {
  const matrix: Matrix = [1, 0, 0, -1, 0, 300];
  const m = base({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]], photos: hostile() as MarkupPhoto[] });
  const back = markupsFromXfdf(markupsToXfdf([m], () => matrix, 'plan.pdf'), () => invertMatrix(matrix));
  assert.equal(back.length, 1);
  assert.deepEqual(back[0]!.photos, cleaned());
  // Only bad photos: the field is gone.
  const none = markupsFromXfdf(markupsToXfdf([{ ...m, photos: [hostile()[1]] as MarkupPhoto[] }], () => matrix), () => invertMatrix(matrix));
  assert.equal('photos' in none[0]!, false);
});

test('Bluebeam Spaces: photos in the Space data are checked as they are read', () => {
  const space = base({ id: 's1', type: 'space', points: [[10, 10], [90, 10], [90, 90], [10, 90]], photos: hostile() as MarkupPhoto[] });
  const page: PdfPageExtras = {
    matrix: [1, 0, 0, -1, 0, 100], width: 100, height: 100, annots: [], objectNumbers: [], viewports: [],
    spaces: [{ Path: [[10, 90], [90, 90], [90, 10], [10, 10]], Title: 'Kitchen', NBData: JSON.stringify(space) }],
  };
  const [got] = importSpaces(0, page, 1);
  assert.equal(got!.type, 'space');
  assert.deepEqual(got!.photos, cleaned());
});

test('AI review: photos on a rejected draft are checked as they are read', () => {
  const draft = base({ id: 'r1', type: 'length', points: [[10, 10], [110, 10]], photos: hostile() as MarkupPhoto[] });
  const out = sanitizeAiReview({ rejected: [{ markup: draft, by: 'Hana', at: 5 }] }, 2);
  assert.deepEqual(out.rejected[0]!.markup.photos, cleaned());
  const none = sanitizeAiReview({ rejected: [{ markup: { ...draft, photos: [hostile()[1]] }, by: 'Hana', at: 5 }] }, 2);
  assert.equal('photos' in none.rejected[0]!.markup, false);
});

test('a PDF annotation: photos in NBData are checked as they are read', () => {
  const m = base({ id: 'c1', type: 'cloud', points: [[20, 20], [80, 60]], photos: hostile() as MarkupPhoto[] });
  const a: ImportableAnnotation = { index: 0, subtype: 'Square', rect: { x: 0, y: 0, w: 10, h: 10 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: 'Other', intent: '', cloudy: false, da: '', appData: JSON.stringify(m), flags: 4, vertices: [], ink: [], line: null, link: null };
  assert.deepEqual(importAnnotations(0, [a]).markups[0]!.photos, cleaned());
});

test('FDF: photos in a file are checked as they are read', async () => {
  const blank = await PDFDocument.create();
  blank.addPage([400, 300]);
  const bytes = await blank.save();
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const m = base({ id: 'c1', type: 'cloud', points: [[10, 20], [110, 80]], photos: hostile() as MarkupPhoto[] });
  const pdf = await exportWithAnnotations(copy, [m]);
  const matrix = pageMatrix((await PDFDocument.load(pdf)).getPages()[0]!);
  const back = await markupsFromFdf(await fdfFromPdf(pdf, 'plan.pdf'), () => matrix);
  assert.equal(back.markups.length, 1);
  assert.deepEqual(back.markups[0]!.photos, cleaned());
});

// ---- Round trips through a saved PDF -------------------------------------------------------------

const key = (s: string) => PDFName.of(s);
const annotations = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  return (doc.getPage(0).node.Annots()?.asArray() ?? []).map((entry) => ({ ref: entry as PDFRef, d: doc.context.lookup(entry, PDFDict) }));
};
const numbersOf = (d: PDFDict, k: string) => (d.lookup(key(k)) as unknown as { asArray(): PDFNumber[] }).asArray().map((n) => n.asNumber());

async function blank() {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  return (await doc.save()).buffer as ArrayBuffer;
}

/** Opens a file as the app does: its annotations, imported with the extras read from the file. */
async function open(bytes: Uint8Array) {
  const list = (await annotations(bytes)).map(({ ref, d }, index): ImportableAnnotation => {
    const [x0, y0, x1, y1] = numbersOf(d, 'Rect') as [number, number, number, number];
    return {
      index, objectNumber: ref.objectNumber, subtype: d.lookup(key('Subtype'), PDFName).decodeText(), intent: '',
      appData: d.lookupMaybe(key('NBData'), PDFString, PDFHexString)?.decodeText() ?? '',
      rect: { x: x0, y: 400 - y1, w: x1 - x0, h: y1 - y0 }, opacity: 1, color: '#ff0000', interior: null, borderWidth: 1, contents: '', author: 'Pat', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null,
    };
  });
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  return importAnnotations(0, list, () => null, extras);
}

const withPics = base({ id: 'c1', type: 'cloud', points: [[20, 20], [120, 80]], photos: [photo('p1', { marks: [goodMark] }), photo('p2')] });
const without = base({ id: 'c2', type: 'cloud', points: [[200, 200], [300, 260]] });

test('saved and reopened unchanged, a markup with photos is written back exactly; moved, it keeps its photos', async () => {
  const first = await exportWithAnnotations(await blank(), [withPics, without]);
  await assertValidPdf(first, 'photos first save');
  const opened = await open(first);
  assert.equal(opened.markups.length, 2);
  const pics = opened.markups.find((m) => m.id === 'c1')!;
  assert.deepEqual(pics.photos, withPics.photos);

  // Unchanged: every annotation dictionary is as it was.
  const same = await exportWithAnnotations(first.slice().buffer as ArrayBuffer, opened.markups, { imported: { 0: opened.imported } });
  await assertValidPdf(same, 'photos unchanged');
  assert.deepEqual((await annotations(same)).map((a) => a.d.toString()), (await annotations(first)).map((a) => a.d.toString()));

  // Edited: moved 10 to the right; the photos and their marks are still there when reopened.
  const edited = opened.markups.map((m) => (m.id === 'c1' ? { ...m, points: m.points.map(([x, y]): [number, number] => [x + 10, y]) } : m));
  const moved = await exportWithAnnotations(first.slice().buffer as ArrayBuffer, edited, { imported: { 0: opened.imported } });
  await assertValidPdf(moved, 'photos moved');
  const again = await open(moved);
  const back = again.markups.find((m) => m.id === 'c1')!;
  assert.deepEqual(back.points, [[30, 20], [130, 80]]);
  assert.deepEqual(back.photos, withPics.photos);
});

test('a markup without photos is saved with no photos field, and the same as one that says photos: undefined', async () => {
  const bytes = await exportWithAnnotations(await blank(), [without]);
  const [a] = await annotations(bytes);
  const data = a!.d.lookup(key('NBData'), PDFString, PDFHexString).decodeText();
  assert.equal('photos' in JSON.parse(data), false);
  const explicit = await exportWithAnnotations(await blank(), [{ ...without, photos: undefined }]);
  const [b] = await annotations(explicit);
  assert.equal(b!.d.lookup(key('NBData'), PDFString, PDFHexString).decodeText(), data);
  // Reading it back leaves no field either.
  const back = (await open(bytes)).markups[0]!;
  assert.equal('photos' in back, false);
});

test('photos stay with their own copy: a portal copy has none, an edit to photos is not shared', () => {
  const copy = mirrorCopy(withPics, 1, 'copy', { portalId: 'po', linkId: 'link' }, 9);
  assert.equal('photos' in copy, false);
  const edited = { ...withPics, photos: [photo('p3')] };
  assert.equal(sharedPatch(withPics, edited), null, 'only photos changed: nothing to share');
  const patch = sharedPatch(withPics, { ...edited, comment: 'x' });
  assert.deepEqual(patch, { comment: 'x' });
});
