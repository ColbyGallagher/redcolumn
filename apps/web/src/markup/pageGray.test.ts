import assert from 'node:assert/strict';
import test from 'node:test';
import { removeSmallMarks } from '@nb/measure';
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
