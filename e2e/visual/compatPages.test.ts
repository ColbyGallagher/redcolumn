import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Image } from './compare.ts';
import { blankEdge, byType, fewerColours, matchImports, measurePlacement, pageDiff, reportHtml } from './compatPages.ts';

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
