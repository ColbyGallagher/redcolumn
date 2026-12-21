import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SCAN_PIXELS, removeSmallMarks } from '@nb/measure';
import { scanFillPrefs, scanScale } from './pageGray';

test('scanScale: the Scan Resolution and Largest Scan preferences set the pixels per point', () => {
  // A letter page, 612 × 792 points.
  assert.equal(scanScale(612, 792), 150 / 72, '150 dpi fits under 2400 pixels');
  assert.equal(scanScale(612, 792, 72), 1);
  assert.equal(scanScale(612, 792, 300), 2400 / 792, '300 dpi would be 3300 pixels: held to 2400');
  assert.equal(scanScale(612, 792, 300, 4000), 300 / 72);
});

test('scanFillPrefs: the Speck Size preference, in points, becomes pixels at the page scale', () => {
  const prefs = { fillSpeckSize: 9, fillInkContrast: 15, fillInkLevels: 16 };
  assert.deepEqual(scanFillPrefs(prefs, 2), { minFeature: 18, ink: { contrast: 0.15, levels: 16 } });
  assert.equal(scanFillPrefs({ ...prefs, fillSpeckSize: 3 }, 2).minFeature, 6);
  // A 10-pixel mark: dropped as a speck at 9 points (18 px), kept as a wall at 3 points (6 px).
  const mark = () => {
    const g = new Uint8Array(40 * 40);
    for (let x = 5; x < 15; x++) g[20 * 40 + x] = 1;
    return g;
  };
  const at9 = mark();
  removeSmallMarks(at9, 40, 40, scanFillPrefs(prefs, 2).minFeature!);
  assert.equal(at9.reduce((a, b) => a + b, 0), 0);
  const at3 = mark();
  removeSmallMarks(at3, 40, 40, scanFillPrefs({ ...prefs, fillSpeckSize: 3 }, 2).minFeature!);
  assert.equal(at3.reduce((a, b) => a + b, 0), 10);
});

test('scanScale: a huge sheet is read at a scale that keeps the image under the pixel cap', () => {
  // 100 × 100 inches (7200 pt) at 600 dpi and 10 000 px across would be 83 333² pixels.
  const k = scanScale(7200, 7200, 600, 10_000);
  const w = Math.ceil(7200 * k);
  assert.ok(w * w <= MAX_SCAN_PIXELS, `${w}² pixels is over the cap`);
  assert.ok(w > 3000, 'but not needlessly small');
  // A long thin sheet is held by its pixel count too, not only its longer side.
  const long = scanScale(100_000, 400, 150, 10_000);
  assert.ok(Math.ceil(100_000 * long) * Math.ceil(400 * long) <= MAX_SCAN_PIXELS);
  // Degenerate page sizes give a finite scale.
  for (const [w0, h0] of [[0, 0], [1, 1], [-5, 10]] as const) assert.ok(Number.isFinite(scanScale(w0, h0)) && scanScale(w0, h0) > 0);
});

test('scanScale: the page image never has more than MAX_SCAN_PIXELS pixels, after rounding each side up', () => {
  const pixels = (w: number, h: number, dpi: number, side: number) => {
    const k = scanScale(w, h, dpi, side);
    return { k, n: Math.ceil(w * k) * Math.ceil(h * k) };
  };
  // 12 000 × 12 000 pt at 600 dpi, 10 000 px: the area cap binds, and rounding up used to push it to 3163² > 10 M.
  assert.ok(pixels(12_000, 12_000, 600, 10_000).n <= MAX_SCAN_PIXELS);
  assert.ok(pixels(50_000, 50_000, 600, 10_000).n <= MAX_SCAN_PIXELS);
  // Extreme aspect ratios, and a sheet so small the other limits bind instead.
  for (const [w, h] of [[100_000, 10], [10, 100_000], [1e6, 1], [3, 3_000_000], [0.5, 40_000], [7919, 7919]] as const) {
    const { k, n } = pixels(w, h, 600, 100_000);
    assert.ok(k > 0 && n <= MAX_SCAN_PIXELS, `${w} × ${h}: ${n} pixels at ${k}`);
  }
  assert.equal(scanScale(612, 792, 150, 2400), 150 / 72, 'a letter page is untouched by the cap');
  // A zero-size or negative page does not give NaN.
  assert.ok(scanScale(0, 0) > 0);
  assert.ok(scanScale(-5, 100) > 0);
});
