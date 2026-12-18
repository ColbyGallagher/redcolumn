import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { DEFAULT_STYLES, type Markup, type MarkupPhoto, type PhotoMark } from './model.ts';
import { arrowHead, drawPhotoMarks, fitPhotoSize, movePhoto, photoName, sanitizePhotos, withoutPhoto, withPhotoMarks, withPhotos, type MarkCanvas } from './photos.ts';
import { MAX_PEN_POINTS, MAX_PHOTO_DATA, MAX_PHOTO_MARKS, MAX_PHOTO_SIDE, MAX_PHOTO_TEXT, MAX_PHOTOS } from './photos.ts';
import { assertValidPdf } from '../test/qpdf.ts';

/** A 1 x 1 PNG. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const photo = (id: string, over: Partial<MarkupPhoto> = {}): MarkupPhoto => ({ id, data: PNG, name: `${id}.png`, width: 1, height: 1, author: 'T', addedAt: 5, ...over });
const base = (m: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'points'>): Markup => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'T', createdAt: 1, modifiedAt: 1, ...m });
const annotation = (over: Partial<ImportableAnnotation>): ImportableAnnotation => ({
  index: 0, subtype: '', rect: { x: 0, y: 0, w: 10, h: 10 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: 'Other', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null, ...over,
});

test('photos and their marks are saved with the markup and come back on reopen', async () => {
  const marks: PhotoMark[] = [
    { kind: 'pen', points: [[0.1, 0.1], [0.2, 0.3]], color: '#ff0000', width: 4 },
    { kind: 'arrow', from: [0.5, 0.5], to: [0.9, 0.1], color: '#00ff00', width: 3 },
    { kind: 'text', at: [0.2, 0.8], text: 'Crack', color: '#0000ff', size: 40 },
  ];
  const m = base({ id: 'c1', type: 'cloud', points: [[20, 20], [80, 60]], photos: [photo('p1', { marks }), photo('p2')] });
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [m]);
  await assertValidPdf(bytes);
  const out = await PDFDocument.load(bytes);
  const annot = out.context.lookup(out.getPage(0).node.Annots()!.get(0), PDFDict);
  // No new PDF keys: the photos ride in the markup's own data.
  const appData = annot.lookup(PDFName.of('NBData'), PDFString, PDFHexString).decodeText();
  const { markups } = importAnnotations(0, [annotation({ subtype: 'Square', appData })]);
  const { pdfAnnot: _link, ...back } = markups[0]!;
  assert.deepEqual(back.photos, m.photos);
});

test('a damaged photo in a file is dropped, its good marks kept and bad ones dropped', () => {
  const good = photo('ok', { marks: [{ kind: 'arrow', from: [-1, 0.5], to: [2, 0.5], color: '#123456', width: 2 }, { kind: 'pen', points: [], color: '#123456', width: 2 } as PhotoMark] });
  const got = sanitizePhotos([good, { ...photo('bad'), data: 'javascript:alert(1)' }, { ...photo('ok') }, null, 'x']);
  assert.equal(got?.length, 1, 'only the first good photo, once');
  // Points off the photo are pulled onto its edges; an empty pen stroke is dropped.
  assert.deepEqual(got![0]!.marks, [{ kind: 'arrow', from: [0, 0.5], to: [1, 0.5], color: '#123456', width: 2 }]);
  assert.equal(sanitizePhotos([]), undefined);
  assert.equal(sanitizePhotos('nope'), undefined);
});

test('adding, removing, reordering and marking photos', () => {
  const m = { photos: [photo('a'), photo('b')] };
  assert.deepEqual(withPhotos(m, [photo('b'), photo('c')]).map((p) => p.id), ['a', 'b', 'c'], 'b is there already');
  assert.deepEqual(withoutPhoto(m, 'a')?.map((p) => p.id), ['b']);
  assert.equal(withoutPhoto({ photos: [photo('a')] }, 'a'), undefined, 'the last one gone leaves no field');
  assert.deepEqual(movePhoto(m, 'b', -1)?.map((p) => p.id), ['b', 'a']);
  assert.deepEqual(movePhoto(m, 'a', -5)?.map((p) => p.id), ['a', 'b'], 'clamped at the start');
  const mark: PhotoMark = { kind: 'text', at: [0, 0], text: 'x', color: '#000', size: 10 };
  assert.deepEqual(withPhotoMarks(m, 'b', [mark])?.[1]?.marks, [mark]);
  assert.equal('marks' in withPhotoMarks({ photos: [photo('a', { marks: [mark] })] }, 'a', [])![0]!, false, 'no marks, no field');
});

test('photo sizes and names', () => {
  // 4000 x 3000 to a longest side of 1600: 1600 x 1200.
  assert.deepEqual(fitPhotoSize(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(fitPhotoSize(800, 600, 1600), { width: 800, height: 600 }, 'never enlarged');
  assert.equal(photoName([{ name: 'site.jpg' }], 'jpg'), 'Photo 2.jpg');
  assert.equal(photoName([{ name: 'Photo 2.jpg' }], 'jpg'), 'Photo 3.jpg');
});

test('marks are drawn at the photo size, an arrow with its head at the tip', () => {
  const calls: string[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (t, k: string) => (k in t ? t[k] : (...a: unknown[]) => calls.push(`${k}(${a.map((n) => (typeof n === 'number' ? Math.round(n * 100) / 100 : n)).join(',')})`)),
    set: (t, k: string, v) => ((t[k] = v), true),
  }) as unknown as MarkCanvas & Record<string, unknown>;
  // A 2000 x 1000 photo: one unit is 2000 / 1000 = 2 px.
  drawPhotoMarks(ctx, [{ kind: 'arrow', from: [0, 0.5], to: [0.5, 0.5], color: '#ff0000', width: 5 }], 2000, 1000);
  assert.equal(ctx.lineWidth, 10);
  // The shaft from (0, 500) to (1000, 500); the head 4 widths (40 px) back, 30 degrees either side.
  assert.deepEqual(calls.slice(0, 4), ['beginPath()', 'moveTo(0,500)', 'lineTo(1000,500)', 'stroke()']);
  const [l, r] = arrowHead([0, 500], [1000, 500], 40);
  assert.ok(Math.abs(l[0] - (1000 - 40 * Math.cos(Math.PI / 6))) < 1e-9 && Math.abs(l[1] - (500 + 20)) < 1e-9, JSON.stringify(l));
  assert.ok(Math.abs(r[1] - (500 - 20)) < 1e-9, JSON.stringify(r));
  assert.ok(calls.includes('fill()'));
});

test('a file cannot make a markup carry unbounded photo data', () => {
  // A picture over the size cap is dropped; one just under it is kept.
  const big = (n: number) => `data:image/png;base64,${'A'.repeat(n)}`;
  assert.equal(sanitizePhotos([{ ...photo('huge'), data: big(MAX_PHOTO_DATA + 1) }]), undefined);
  assert.equal(sanitizePhotos([{ ...photo('fits'), data: big(MAX_PHOTO_DATA - 'data:image/png;base64,'.length) }])?.length, 1);
  // Only the first MAX_PHOTOS photos are kept.
  const many = Array.from({ length: MAX_PHOTOS + 5 }, (_, i) => photo(`p${i}`));
  assert.equal(sanitizePhotos(many)?.length, MAX_PHOTOS);
  // Absurd pixel sizes, marks, stroke points and text are refused or trimmed.
  assert.equal(sanitizePhotos([photo('wide', { width: MAX_PHOTO_SIDE + 1 })]), undefined);
  const marks = Array.from({ length: MAX_PHOTO_MARKS + 3 }, () => ({ kind: 'text', at: [0.5, 0.5], text: 'x', color: '#000', size: 10 }));
  assert.equal(sanitizePhotos([{ ...photo('m'), marks }])![0]!.marks!.length, MAX_PHOTO_MARKS);
  const stroke = { kind: 'pen', points: Array.from({ length: MAX_PEN_POINTS + 1 }, () => [0.1, 0.1]), color: '#000', width: 2 };
  assert.equal(sanitizePhotos([{ ...photo('s'), marks: [stroke] }])![0]!.marks, undefined, 'an over-long stroke is dropped');
  const text = sanitizePhotos([{ ...photo('t'), name: 'n'.repeat(5000), marks: [{ kind: 'text', at: [0, 0], text: 'w'.repeat(5000), color: '#000', size: 10 }] }])![0]!;
  assert.equal(text.name.length, MAX_PHOTO_TEXT);
  assert.equal((text.marks![0] as { text: string }).text.length, MAX_PHOTO_TEXT);
});

test('a data URL that is not a real picture is refused', () => {
  assert.equal(sanitizePhotos([{ ...photo('svg'), data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }]), undefined);
  assert.equal(sanitizePhotos([{ ...photo('amp'), data: `${PNG}"onload="x` }]), undefined);
});
