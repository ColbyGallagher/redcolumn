import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rotationAffine } from './affine';
import { axisAligned, backingSize, snapOffset } from './pixelGrid';

test('backing size uses the device pixels the browser reports', () => {
  // 150 % scaling, a canvas 829.33 x 512.66 CSS px: 1244 x 769 device px. Rounding the CSS height
  // first (513 x 1.5 = 769.5 -> 770) would be a pixel too tall, and the browser would stretch it.
  assert.deepEqual(backingSize({ width: 829.328125, height: 512.65625 }, 1.5, { width: 1244, height: 769 }), { width: 1244, height: 769 });
});

test('backing size rounds the unrounded CSS size when no device size is reported', () => {
  // 829.59375 x 1.25 = 1036.99 -> 1037; 512 x 1.25 = 640.
  assert.deepEqual(backingSize({ width: 829.59375, height: 512 }, 1.25), { width: 1037, height: 640 });
  assert.deepEqual(backingSize({ width: 800, height: 600 }, 1, null), { width: 800, height: 600 });
});

test('backing size ignores a reported device size that does not match the scaling', () => {
  // Emulated scaling can report the CSS size as the device size: 828 is far from 828 x 1.25 = 1035.
  assert.deepEqual(backingSize({ width: 828, height: 512 }, 1.25, { width: 828, height: 512 }), { width: 1035, height: 640 });
});

test('snap offset moves an origin onto the nearest whole device pixel', () => {
  // 100.3 CSS px at 1x: 0.3 past pixel 100, so back by 0.3.
  assert.ok(Math.abs(snapOffset(100.3, 1) - -0.3) < 1e-9);
  // 100.3 CSS px at 1.5x is device 150.45: forward to 150 is -0.45 device px = -0.3 CSS px.
  assert.ok(Math.abs(snapOffset(100.3, 1.5) - -0.3) < 1e-9);
  // 10.7 CSS px at 1.25x is device 13.375: to 13 is -0.375 device px = -0.3 CSS px.
  assert.ok(Math.abs(snapOffset(10.7, 1.25) - -0.3) < 1e-9);
  // -4.8 at 1x: to -5, back by 0.2.
  assert.ok(Math.abs(snapOffset(-4.8, 1) - -0.2) < 1e-9);
  // Already on a pixel: no change.
  assert.equal(snapOffset(12, 1.25), 0);
});

test('snapped origins land on whole device pixels', () => {
  for (const dpr of [1, 1.25, 1.5, 1.75, 2]) {
    for (const origin of [0.1, 33.33, -77.7, 1234.5678]) {
      const device = (origin + snapOffset(origin, dpr)) * dpr;
      assert.ok(Math.abs(device - Math.round(device)) < 1e-6, `${origin} at ${dpr}x`);
      assert.ok(Math.abs(snapOffset(origin, dpr) * dpr) <= 0.5 + 1e-9);
    }
  }
});

test('axis-aligned: unturned and quarter-turned pages, not pages at an angle', () => {
  assert.equal(axisAligned([1, 0, 0, 1, 0, 0]), true);
  assert.equal(axisAligned([0.5, 0, 0, 0.5, 30, 40]), true);
  for (const turns of [1, 2, 3]) assert.equal(axisAligned(rotationAffine(turns, 800, 600)), true);
  const a = Math.PI / 6;
  assert.equal(axisAligned([Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]), false);
});
