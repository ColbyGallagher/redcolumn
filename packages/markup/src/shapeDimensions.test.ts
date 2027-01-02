import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Scale } from '@nb/measure';
import { shapeDimensionAt, shapeDimensions, withShapeDimension } from './shapeDimensions.ts';
import type { Markup, MarkupType, Point } from './model.ts';

// 1 page point is 0.01 m, so 100 points read 1 m.
const scale: Scale = { metersPerPoint: 0.01, unit: 'm', precision: 2, feetInches: false, label: '1 pt = 10 mm' };

const shape = (type: MarkupType, points: Point[], extra: Partial<Markup> = {}): Markup => ({
  id: 'x',
  type,
  pageIndex: 0,
  points,
  style: { stroke: '#000000', fill: null, width: 1, opacity: 1 } as Markup['style'],
  status: 'none',
  author: 'Ben',
  createdAt: 1,
  modifiedAt: 1,
  ...extra,
});

const close = (a: readonly Point[] | undefined, b: readonly Point[]) => {
  assert.equal(a?.length, b.length);
  a!.forEach((p, i) => {
    assert.ok(Math.abs(p[0] - b[i]![0]) < 1e-6 && Math.abs(p[1] - b[i]![1]) < 1e-6, `point ${i}: ${p} vs ${b[i]}`);
  });
};

const edit = (m: Markup, key: string, value: number) => {
  const dim = shapeDimensions(m, scale, 1).find((d) => d.key === key);
  assert.ok(dim, key);
  return withShapeDimension(m, dim, value, scale);
};

test('a line shows a dimension above it and an angle measured from a dashed line', () => {
  const dims = shapeDimensions(shape('line', [[100, 100], [300, 100]]), scale, 1);
  assert.deepEqual(dims.map((d) => [d.key, d.value]), [['length:0', '2.00 m'], ['angle:0', '0']]);
  const [length, angle] = dims;
  // Extension lines up from both ends, and the dimension line 28 px off with the text in it.
  close(length!.lines[0], [[100, 96], [100, 67]]);
  close(length!.lines[1], [[300, 96], [300, 67]]);
  close(length!.lines[2], [[100, 72], [300, 72]]);
  close([length!.at], [[200, 72]]);
  assert.deepEqual(length!.arrows.map((a) => a.tip), [[100, 72], [300, 72]]);
  close(angle!.reference, [[100, 100], [148, 100]]);
  assert.ok(angle!.at[1] > 100);
  assert.equal(shapeDimensionAt(dims, angle!.at)?.key, 'angle:0');
  assert.equal(shapeDimensionAt(dims, [200, 100]), null);
});

test('text runs along its dimension line and is picked turned, and an arc takes arrowheads', () => {
  const m = shape('line', [[100, 300], [100, 100]]);
  const [length, angle] = shapeDimensions(m, scale, 1);
  assert.ok(Math.abs(Math.abs(length!.rotate) - Math.PI / 2) < 1e-9);
  // Half the text's width along the upright line is still on it; the same distance across is not.
  const [x, y] = length!.at;
  assert.equal(shapeDimensionAt([length!], [x, y + 20])?.key, 'length:0');
  assert.equal(shapeDimensionAt([length!], [x + 20, y]), null);
  assert.equal(angle!.arc?.degrees, 90);
  assert.equal(angle!.arrows.length, 2);
  close([angle!.arrows[1]!.tip], [[100, 274]]);
});

test('a line takes a new length and angle about its start', () => {
  const m = shape('arrow', [[100, 100], [300, 100]]);
  close(edit(m, 'length:0', 5)?.points, [[100, 100], [600, 100]]);
  close(edit(m, 'angle:0', 90)?.points, [[100, 100], [100, -100]]);
  assert.equal(edit(m, 'length:0', 0), null);
});

test('a polyline carries its later points; a polygon moves only the side end corner', () => {
  const points: Point[] = [[0, 0], [100, 0], [100, 100]];
  close(edit(shape('polyline', points), 'length:0', 2)?.points, [[0, 0], [200, 0], [200, 100]]);
  close(edit(shape('polygon', points), 'length:0', 2)?.points, [[0, 0], [200, 0], [100, 100]]);
  // The closing side runs from the last corner to the first, which moves.
  const dims = shapeDimensions(shape('polygon', points), scale, 1);
  assert.deepEqual(dims.filter((d) => d.kind === 'length').map((d) => d.segment), [0, 1, 2]);
});

test('a polygon stands each length off the outside, with an angle at the start of each side', () => {
  const dims = shapeDimensions(shape('polygon', [[0, 0], [100, 0], [100, 100], [0, 100]]), scale, 1);
  assert.equal(dims.length, 8);
  assert.ok(dims.filter((d) => d.kind === 'length').every((d) => d.at[0] < 0 || d.at[0] > 100 || d.at[1] < 0 || d.at[1] > 100));
  // No angle's text lands on another text's middle.
  for (const angle of dims.filter((d) => d.kind === 'angle')) assert.equal(shapeDimensionAt(dims.filter((d) => d !== angle), angle.at), null);
  assert.deepEqual(
    dims.filter((d) => d.kind === 'angle').map((d) => [d.arc?.centre, d.value]),
    [[[0, 0], '0'], [[100, 0], '270'], [[100, 100], '180'], [[0, 100], '90']],
  );
});

test('curved sides show nothing, and a neighbour\'s curve handle follows the moved corner', () => {
  const m = shape('polyline', [[0, 0], [100, 0], [100, 100]], { curves: [null, [[120, 20], [120, 80]]] });
  assert.deepEqual(shapeDimensions(m, scale, 1).map((d) => d.segment), [0, 0]);
  assert.deepEqual(edit(m, 'length:0', 2)?.curves, [null, [[220, 20], [220, 80]]]);
});

test('a rectangle takes a width and height from its first corner', () => {
  const m = shape('rect', [[0, 0], [200, 100]]);
  assert.deepEqual(shapeDimensions(m, scale, 1).map((d) => [d.key, d.value]), [['width:0', '2.00 m'], ['height:0', '1.00 m']]);
  close(edit(m, 'width:0', 3)?.points, [[0, 0], [300, 100]]);
  close(edit(m, 'height:0', 4)?.points, [[0, 0], [200, 400]]);
});

test('a circle shows a radius about its centre; an ellipse shows width and height', () => {
  const circle = shape('ellipse', [[0, 0], [200, 200]]);
  assert.deepEqual(shapeDimensions(circle, scale, 1).map((d) => d.text), ['R 1.00 m']);
  close(edit(circle, 'radius:0', 2)?.points, [[-100, -100], [300, 300]]);
  assert.deepEqual(shapeDimensions(shape('ellipse', [[0, 0], [200, 100]]), scale, 1).map((d) => d.kind), ['width', 'height']);
});

test('short sides and other markup types show nothing', () => {
  assert.deepEqual(shapeDimensions(shape('line', [[0, 0], [30, 0]]), scale, 1), []);
  assert.equal(shapeDimensions(shape('line', [[0, 0], [30, 0]]), scale, 2).length, 2);
  assert.deepEqual(shapeDimensions(shape('cloud', [[0, 0], [200, 200]]), scale, 1), []);
});
