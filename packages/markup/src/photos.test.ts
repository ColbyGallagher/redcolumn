import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { DEFAULT_STYLES, type Markup, type MarkupPhoto, type PhotoMark } from './model.ts';
import { arrowHead, drawPhotoMarks, fitPhotoSize, movePhoto, photoName, sanitizePhotos, withoutPhoto, withPhotoMarks, withPhotos, type MarkCanvas } from './photos.ts';
import { MAX_MARK_SIZE, MAX_PEN_POINTS, MAX_PHOTO_DATA, MAX_PHOTO_ID, MAX_TOTAL_PHOTO_DATA, MAX_PHOTO_MARKS, MAX_PHOTO_SIDE, MAX_PHOTO_TEXT, MAX_PHOTOS } from './photos.ts';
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
  // A picture over the size cap is dropped; one just under it is kept. Base64 comes in fours, so the
  // payloads are the longest and the shortest multiples of 4 either side of the cap.
  const prefix = 'data:image/png;base64,'.length;
  const big = (n: number) => `data:image/png;base64,${'A'.repeat(n)}`;
  const fits = Math.floor((MAX_PHOTO_DATA - prefix) / 4) * 4;
  const over = fits + 4;
  assert.ok(big(fits).length <= MAX_PHOTO_DATA && big(over).length > MAX_PHOTO_DATA);
  assert.equal(sanitizePhotos([{ ...photo('huge'), data: big(over) }]), undefined);
  assert.equal(sanitizePhotos([{ ...photo('fits'), data: big(fits) }])?.length, 1);
  // Only the first MAX_PHOTOS photos are kept.
  const many = Array.from({ length: MAX_PHOTOS + 5 }, (_, i) => photo(`p${i}`));
  assert.equal(sanitizePhotos(many)?.length, MAX_PHOTOS);
  // Absurd pixel sizes, marks, stroke points and text are refused or trimmed.
  assert.equal(sanitizePhotos([photo('wide', { width: MAX_PHOTO_SIDE + 1 })]), undefined);
  assert.equal(sanitizePhotos([photo('edge', { width: MAX_PHOTO_SIDE, height: MAX_PHOTO_SIDE })])?.length, 1);
  const marks = Array.from({ length: MAX_PHOTO_MARKS + 3 }, () => ({ kind: 'text', at: [0.5, 0.5], text: 'x', color: '#000', size: 10 }));
  assert.equal(sanitizePhotos([{ ...photo('m'), marks }])![0]!.marks!.length, MAX_PHOTO_MARKS);
  const stroke = { kind: 'pen', points: Array.from({ length: MAX_PEN_POINTS + 1 }, () => [0.1, 0.1]), color: '#000', width: 2 };
  assert.equal(sanitizePhotos([{ ...photo('s'), marks: [stroke] }])![0]!.marks, undefined, 'an over-long stroke is dropped');
  const text = sanitizePhotos([{ ...photo('t'), name: 'n'.repeat(5000), marks: [{ kind: 'text', at: [0, 0], text: 'w'.repeat(5000), color: '#000', size: 10 }] }])![0]!;
  assert.equal(text.name.length, MAX_PHOTO_TEXT);
  assert.equal((text.marks![0] as { text: string }).text.length, MAX_PHOTO_TEXT);
});

test('base64 must be well formed: length a multiple of 4, padding only at the end and at most two', () => {
  const ok = (payload: string) => sanitizePhotos([{ ...photo('x'), data: `data:image/png;base64,${payload}` }])?.length === 1;
  assert.equal(ok('AAAA'), true);
  assert.equal(ok('AAA='), true);
  assert.equal(ok('AA=='), true);
  assert.equal(ok('A'), false, '1 mod 4');
  assert.equal(ok('AA'), false, '2 mod 4');
  assert.equal(ok('AAAAA'), false, '1 mod 4');
  assert.equal(ok('A==='), false, 'three padding characters');
  assert.equal(ok('A======='), false, 'seven');
  assert.equal(ok('AA=A'), false, 'padding in the middle');
  assert.equal(ok('===='), false, 'only padding');
});

test('a photo id is capped, and the length caps apply before trimming', () => {
  assert.equal(sanitizePhotos([photo('i'.repeat(MAX_PHOTO_ID))])?.length, 1);
  assert.equal(sanitizePhotos([photo('i'.repeat(MAX_PHOTO_ID + 1))]), undefined);
  // 1500 spaces then a letter: cut to 1000 spaces, which is blank.
  const padded = ' '.repeat(1500) + 'x';
  assert.equal(sanitizePhotos([photo('n', { name: padded })])![0]!.name, 'Photo');
  const mark = { kind: 'text', at: [0, 0], text: padded, color: '#000', size: 10 };
  assert.equal(sanitizePhotos([{ ...photo('t'), marks: [mark] }])![0]!.marks, undefined, 'a blank text mark is dropped');
});

test('a duplicate id is skipped before its picture is looked at', () => {
  let reads = 0;
  const dup = { id: 'a', get data() { reads++; return PNG; }, name: 'x', width: 1, height: 1, author: '', addedAt: 0 };
  assert.equal(sanitizePhotos([photo('a'), dup, photo('b')])?.length, 2);
  assert.equal(reads, 0);
});

test('mark widths and sizes have an upper bound', () => {
  const marks = (v: number): unknown[] => [
    { kind: 'pen', points: [[0, 0], [1, 1]], color: '#000', width: v },
    { kind: 'arrow', from: [0, 0], to: [1, 1], color: '#000', width: v },
    { kind: 'text', at: [0, 0], text: 'x', color: '#000', size: v },
  ];
  const count = (v: number) => sanitizePhotos([{ ...photo('m'), marks: marks(v) }])?.[0]?.marks?.length ?? 0;
  assert.equal(count(MAX_MARK_SIZE), 3);
  assert.equal(count(MAX_MARK_SIZE + 1), 0);
  assert.equal(count(1e308), 0);
});

test('NaN, infinity, zero and negative numbers are refused', () => {
  for (const bad of [Number.NaN, Infinity, -Infinity, 0, -1]) {
    assert.equal(sanitizePhotos([photo('w', { width: bad })]), undefined, `width ${bad}`);
    assert.equal(sanitizePhotos([photo('h', { height: bad })]), undefined, `height ${bad}`);
    const marks = [
      { kind: 'pen', points: [[0, 0]], color: '#000', width: bad },
      { kind: 'arrow', from: [0, 0], to: [1, 1], color: '#000', width: bad },
      { kind: 'text', at: [0, 0], text: 'x', color: '#000', size: bad },
    ];
    assert.equal(sanitizePhotos([{ ...photo('m'), marks }])![0]!.marks, undefined, `mark size ${bad}`);
  }
  for (const bad of [Number.NaN, Infinity, -Infinity]) {
    const marks = [
      { kind: 'pen', points: [[0, bad]], color: '#000', width: 2 },
      { kind: 'arrow', from: [bad, 0], to: [1, 1], color: '#000', width: 2 },
      { kind: 'text', at: [0, bad], text: 'x', color: '#000', size: 10 },
    ];
    assert.equal(sanitizePhotos([{ ...photo('p'), marks }])![0]!.marks, undefined, `point ${bad}`);
  }
  // A time that is not a number becomes 0.
  assert.equal(sanitizePhotos([photo('t', { addedAt: Number.NaN })])![0]!.addedAt, 0);
});

test('colours are 3, 4, 6 or 8 hex digits', () => {
  const ok = (color: string) => !!sanitizePhotos([{ ...photo('c'), marks: [{ kind: 'pen', points: [[0, 0]], color, width: 2 }] }])![0]!.marks;
  for (const c of ['#abc', '#abcd', '#aabbcc', '#aabbccdd']) assert.equal(ok(c), true, c);
  for (const c of ['#ab', '#abcde', '#aabbccd', '#aabbccddee', 'red', '#ggg']) assert.equal(ok(c), false, c);
});

test('one markup holds a bounded total of photo data', () => {
  const payload = Math.floor((MAX_PHOTO_DATA - 'data:image/png;base64,'.length) / 4) * 4 - 20;
  const data = `data:image/png;base64,${'A'.repeat(payload)}`;
  const small = 'data:image/png;base64,AAAA';
  // Each is 11 999 978 characters: two (23 999 956) fit under the total, a third would not; 44 are left.
  assert.ok(data.length * 2 <= MAX_TOTAL_PHOTO_DATA && data.length * 3 > MAX_TOTAL_PHOTO_DATA);
  assert.ok(data.length * 2 + small.length <= MAX_TOTAL_PHOTO_DATA);
  const kept = sanitizePhotos([photo('a', { data }), photo('b', { data }), photo('c', { data }), photo('d', { data: small })]);
  // The one that would go over is dropped; a small one after it still fits.
  assert.deepEqual(kept?.map((p) => p.id), ['a', 'b', 'd']);
});

test('entries after the total is reached are refused without their picture being scanned', () => {
  const payload = Math.floor((MAX_PHOTO_DATA - 'data:image/png;base64,'.length) / 4) * 4 - 20;
  const data = `data:image/png;base64,${'A'.repeat(payload)}`;
  const reads = new Map<string, number>();
  const spy = (id: string) => ({
    ...photo(id),
    get data() {
      reads.set(id, (reads.get(id) ?? 0) + 1);
      return data;
    },
  });
  // a and b fill the total; the next ten each have a picture that is too big for what is left.
  const rest = Array.from({ length: 10 }, (_, i) => spy(`x${i}`));
  const kept = sanitizePhotos([photo('a', { data }), photo('b', { data }), ...rest]);
  assert.deepEqual(kept?.map((p) => p.id), ['a', 'b']);
  // Each is read once, for its length; none is scanned.
  for (const [id, n] of reads) assert.equal(n, 1, id);
  assert.equal(reads.size, 10);
});

test('a data URL that is not a real picture is refused', () => {
  assert.equal(sanitizePhotos([{ ...photo('svg'), data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }]), undefined);
  assert.equal(sanitizePhotos([{ ...photo('amp'), data: `${PNG}"onload="x` }]), undefined);
});
