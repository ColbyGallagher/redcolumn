import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import type { Image } from './compare.ts';
import { blankEdge, byType, checkShown, fewerColours, matchImports, measurePlacement, onePage, pageDiff, reportHtml, timeoutFor } from './compatPages.ts';

/** A white picture with solid rectangles [x0, y0, x1, y1, r, g, b] painted on it. */
function picture(...rects: number[][]): Image {
  const [width, height] = [40, 40];
  const data = new Uint8Array(width * height * 4).fill(255);
  for (const [x0, y0, x1, y1, r, g, b] of rects)
    for (let y = y0!; y < y1!; y++) for (let x = x0!; x < x1!; x++) data.set([r!, g!, b!], (y * width + x) * 4);
  return { width, height, data };
}
const pixel = (i: Image, x: number, y: number) => [...i.data.slice((y * i.width + x) * 4, (y * i.width + x) * 4 + 3)];

test('the same picture twice has no difference', () => {
  const a = picture([5, 5, 25, 25, 255, 0, 0]);
  assert.deepEqual(pageDiff(a, a).stats, { differing: 0, missing: 0, extra: 0, colour: 0 });
});

test('a shape only Chrome drew is missing, and painted magenta', () => {
  const d = pageDiff(picture([5, 5, 25, 25, 255, 0, 0]), picture());
  // 400 of 1600 pixels differ, all of Chrome's ink.
  assert.equal(d.stats.differing, 0.25);
  assert.equal(d.stats.missing, 1);
  assert.equal(d.stats.extra, 0);
  assert.equal(d.stats.colour, 0);
  assert.deepEqual(pixel(d.image, 10, 10), [220, 0, 200]);
});

test('a fill of another shade is counted as colour and painted orange', () => {
  const d = pageDiff(picture([5, 5, 25, 25, 0, 255, 0]), picture([5, 5, 25, 25, 90, 255, 90]));
  assert.equal(d.stats.missing, 0);
  assert.equal(d.stats.colour, 0.25);
  assert.deepEqual(pixel(d.image, 10, 10), [255, 140, 0]);
});

test('an edge one pixel off differs, but is neither missing nor another colour', () => {
  const d = pageDiff(picture([5, 5, 25, 25, 255, 0, 0]), picture([6, 5, 26, 25, 255, 0, 0]));
  // One column gained and one lost, 20 pixels each.
  assert.equal(d.stats.differing, 40 / 1600);
  assert.equal(d.stats.missing, 0);
  assert.equal(d.stats.colour, 0);
});

test('pictures of different sizes are refused', () => {
  assert.throws(() => pageDiff(picture(), { width: 1, height: 1, data: new Uint8Array(4) }));
});

test('a page is placed by its calibration squares, to a fraction of a pixel', () => {
  // A 200 x 200 pt page at 2 px/pt from (10, 6): squares 20 pt wide centred on (50, 50), (150, 50), (50, 150).
  const [width, height] = [440, 440];
  const data = new Uint8Array(width * height * 4).fill(255);
  for (const [cx, cy] of [[50, 50], [150, 50], [50, 150]])
    for (let y = 6 + (cy! - 10) * 2; y < 6 + (cy! + 10) * 2; y++) for (let x = 10 + (cx! - 10) * 2; x < 10 + (cx! + 10) * 2; x++) data.set([0, 0, 0], (y * width + x) * 4);
  // The guess is two pixels out.
  const found = measurePlacement({ width, height, data }, 200, 200, { origin: [12, 4], scale: [2.01, 1.99] });
  assert.deepEqual(found, { origin: [10, 6], scale: [2, 2] });
});

test('the outer pixels are blanked, and nothing inside them', () => {
  const out = blankEdge(picture([0, 0, 40, 40, 0, 0, 0]));
  assert.deepEqual(pixel(out, 1, 20), [255, 255, 255]);
  assert.deepEqual(pixel(out, 39, 39), [255, 255, 255]);
  assert.deepEqual(pixel(out, 2, 2), [0, 0, 0]);
});

test('colours are rounded to multiples of 5, alpha untouched', () => {
  // 101 is nearest 100, 8 nearest 10, 253 nearest 255; the fourth byte is alpha.
  assert.deepEqual([...fewerColours({ width: 1, height: 1, data: new Uint8Array([101, 8, 253, 254]) }).data], [100, 10, 255, 254]);
});

const annot = (pageIndex: number, index: number, type: string) => ({ pageIndex, index, type, subject: '' });

test('an annotation is imported as a markup, a count item or a reply; the same position on another page is not', () => {
  const listed = matchImports(
    [annot(0, 0, 'Polygon / PolygonCount'), annot(0, 1, 'Polygon / PolygonCount'), annot(0, 2, 'Text'), annot(1, 0, 'Stamp')],
    [{ pageIndex: 0, type: 'count', pdfAnnot: { index: 0, members: [0, 1], owned: [2] } }],
  );
  assert.deepEqual(listed.map((a) => a.imported), ['count', 'count', 'count', null]);
  assert.deepEqual(byType(listed), [
    { type: 'Polygon / PolygonCount', total: 2, imported: 2 },
    { type: 'Stamp', total: 1, imported: 0 },
    { type: 'Text', total: 1, imported: 1 },
  ]);
});

test('without a test PDF the report says the visual comparison was not run', () => {
  const out = reportHtml({ pages: [], markups: [], chromeVersion: null, matrix: '<table></table>' });
  assert.match(out, /visual comparison was NOT RUN/);
  assert.match(out, /<table><\/table>/);
});

test('subjects from the file are escaped', () => {
  const out = reportHtml({
    pages: [{ page: 1, rotate: 0, chrome: 'data:,', redcolumn: 'data:,', difference: 'data:,', stats: { differing: 0, missing: 0, extra: 0, colour: 0 } }],
    markups: [{ pageIndex: 0, index: 0, type: 'Square', subject: '<img onerror=x>', imported: 'rect' }],
    chromeVersion: '1',
    matrix: null,
  });
  assert.doesNotMatch(out, /<img onerror/);
  assert.match(out, /&lt;img onerror=x&gt;/);
});

test('a Space stands for no annotation: its index is its place in /BSISpaces', () => {
  const listed = matchImports([annot(0, 0, 'Caret')], [{ pageIndex: 0, type: 'space', pdfAnnot: { index: 0, space: true } }]);
  assert.deepEqual(listed.map((a) => a.imported), [null]);
});

test('a pale fill only one viewer drew is counted and painted orange', () => {
  // Each is within 40 levels of white, and too light for compare.ts to ask a partner of.
  for (const [r, g, b] of [[215, 235, 255], [255, 255, 216], [230, 230, 230]]) {
    const d = pageDiff(picture([5, 5, 25, 25, r!, g!, b!]), picture());
    // The square's 400 pixels less its outline, whose neighbourhood is not flat (76), of 1600.
    assert.equal(d.stats.colour, 324 / 1600);
    assert.equal(d.stats.differing, 324 / 1600);
    assert.deepEqual(pixel(d.image, 10, 10), [255, 140, 0]);
  }
});

test('a flat area a few levels off is the same colour', () => {
  const d = pageDiff(picture([5, 5, 25, 25, 200, 200, 200]), picture([5, 5, 25, 25, 203, 203, 203]));
  assert.equal(d.stats.differing, 0);
});

test('a small page is calibrated: its squares stay apart', () => {
  // A 100 x 100 pt page at 2 px/pt from (30, 30): side 10 pt, centred on (25, 25), (75, 25), (25, 75).
  const [width, height] = [260, 260];
  const data = new Uint8Array(width * height * 4).fill(255);
  for (const [cx, cy] of [[25, 25], [75, 25], [25, 75]])
    for (let y = 30 + (cy! - 5) * 2; y < 30 + (cy! + 5) * 2; y++) for (let x = 30 + (cx! - 5) * 2; x < 30 + (cx! + 5) * 2; x++) data.set([0, 0, 0], (y * width + x) * 4);
  assert.deepEqual(measurePlacement({ width, height, data }, 100, 100, { origin: [30, 30], scale: [2, 2] }), { origin: [30, 30], scale: [2, 2] });
});

test('a placement far from where the viewer shows the page is refused', () => {
  const [width, height] = [440, 440];
  const data = new Uint8Array(width * height * 4).fill(255);
  for (const [cx, cy] of [[50, 50], [150, 50], [50, 150]])
    for (let y = 6 + (cy! - 10) * 2; y < 6 + (cy! + 10) * 2; y++) for (let x = 10 + (cx! - 10) * 2; x < 10 + (cx! + 10) * 2; x++) data.set([0, 0, 0], (y * width + x) * 4);
  assert.throws(() => measurePlacement({ width, height, data }, 200, 200, { origin: [20, 6], scale: [2, 2] }), /from where Chrome/);
});

test('a screenshot that is not of the page is refused, a page of any other colour is not', () => {
  // A viewer: grey (80) around a 20 x 20 page at (10, 10).
  const viewer = (...inside: number[]) => picture([0, 0, 40, 40, 80, 80, 80], [10, 10, 30, 30, ...inside]);
  const place = { origin: [10, 10] as [number, number], scale: [1, 1] as [number, number] };
  checkShown(viewer(20, 20, 20), viewer(255, 255, 255), place, 20, 20, 1);
  assert.throws(() => checkShown(viewer(80, 80, 80), viewer(255, 255, 255), place, 20, 20, 1), /did not show page 1/);
  assert.throws(() => checkShown(picture(), viewer(255, 255, 255), place, 20, 20, 1), /did not show page 1/);
});

test('one page is kept with the catalog, so a layer that is off stays off', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([100, 100]);
  doc.addPage([200, 200]);
  const layer = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Hidden') }));
  doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [layer], D: { OFF: [layer] } }));
  const kept = await PDFDocument.load(await onePage(await doc.save(), 1));
  assert.deepEqual(kept.getPages().map((p) => p.getSize().width), [200]);
  assert.ok(kept.catalog.get(PDFName.of('OCProperties')));
});

test('the time limit grows with the page count', () => {
  // 200 pages wait at least 5.3 s each, more than the 600 s a run had before.
  assert.ok(timeoutFor(200) > 600_000 + 200 * 5_300);
});

test('form fields and links are listed apart, not as markups that were not imported', () => {
  const markups = matchImports([annot(0, 0, 'Widget'), annot(0, 1, 'Link')], []);
  assert.deepEqual(byType(markups), []);
  const out = reportHtml({
    pages: [{ page: 1, rotate: 0, chrome: 'data:,', redcolumn: 'data:,', difference: 'data:,', stats: { differing: 0, missing: 0, extra: 0, colour: 0 } }],
    markups,
    chromeVersion: '1',
    matrix: null,
  });
  assert.match(out, /Not markups: 1 Widget, 1 Link\./);
  assert.doesNotMatch(out, /<td>NO<\/td>|<tr class="no">/);
});

test('the report states what its figures do not see, and has no viewport units', () => {
  const out = reportHtml({
    pages: [{ page: 1, rotate: 0, chrome: 'data:,', redcolumn: 'data:,', difference: 'data:,', stats: { differing: 0, missing: 0, extra: 0, colour: 0 } }],
    markups: [],
    chromeVersion: '1',
    matrix: null,
  });
  assert.match(out, /outer 2 pixels/);
  assert.match(out, /within 3 pixels/);
  assert.match(out, /more than 8 of 255/);
  assert.doesNotMatch(out, /\d(vh|vw|vmin|vmax)\b/);
});
