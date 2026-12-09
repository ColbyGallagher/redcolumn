import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_STYLES, rotationCentre, turnedPoints, type Markup, type Point } from './model.ts';
import { rotateHandle } from './render.ts';

const arc = (points: Point[]): Markup => ({ id: 'a', type: 'arc', pageIndex: 0, points, style: { ...DEFAULT_STYLES.arc }, status: 'none', author: '', createdAt: 0, modifiedAt: 0 });

const near = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) < 1e-6);

test('a three-point arc has a rotate grip, straight above the middle it turns about', () => {
  // From the top of a circle about (10, 10), radius 10, round its left side to the bottom: it reaches
  // x = 0, past its points, which span x 10 - 10/√2 to 10.
  const s = 10 / Math.SQRT2;
  const m = arc([[10, 0], [10 - s, 10 + s], [10, 20]]);
  const knob = rotateHandle(m, 1);
  assert.ok(knob);
  const [cx] = rotationCentre(m);
  assert.ok(Math.abs(cx - (10 - s / 2)) < 1e-9);
  // Above the middle (the drawn arc's box is centred on x = 5, left of it), and above the arc.
  assert.ok(near([knob.at[0], knob.stem[0]], [cx, cx]), `${knob.at}`);
  assert.ok(knob.at[1] < knob.stem[1] && knob.stem[1] <= 0, `${knob.stem}`);
});

test('a locked arc has no rotate grip', () => {
  assert.equal(rotateHandle({ ...arc([[0, 10], [10, 0], [20, 10]]), locked: true }, 1), null);
});

test('the grip turns a three-point arc by turning its points about their middle, leaving it unturned', () => {
  // Points about (10, 5); a quarter turn clockwise on the page sends an offset (dx, dy) to (-dy, dx).
  const turned = turnedPoints(arc([[0, 10], [10, 0], [20, 10]]), 90);
  assert.deepEqual(turned.points, [[5, -5], [15, 5], [5, 15]]);
  assert.equal(turned.rotation, undefined);
});
