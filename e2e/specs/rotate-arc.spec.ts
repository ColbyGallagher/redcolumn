import { expect, test } from '../support/app.ts';
import type { Pt } from '../support/driver.ts';

// A three-point arc: up from A over P (the top of a circle about (400, 525), radius 125) down to B.
const A: Pt = [300, 450];
const P: Pt = [400, 400];
const B: Pt = [500, 450];
// The middle it turns about: the middle of its three points' box.
const C: Pt = [400, 425];

test('the rotate grip turns a three-point arc by turning its points', async ({ app }) => {
  await app.open('plan.pdf');
  await app.tool('arc');
  await app.clicks([A, P, B]);
  const [arc] = (await app.raw()) as unknown as { id: string; type: string; points: Pt[] }[];
  expect(arc!.type).toBe('arc');
  await app.tool('select');
  await app.page.evaluate((i) => (window.__nb.tools as unknown as { select(ids: string[]): void }).select([i]), arc!.id);
  await expect.poll(async () => (await app.toolState()).selected).toEqual([arc!.id]);

  // The grip: 18 screen pixels above the top of the arc (P), straight above its middle. The arc's drawn box
  // reaches half its line (1.5 wide by default) past P, so the grip is really 0.75 pt higher still: well
  // inside the grab tolerance, which is several pixels.
  const { zoom } = await app.view();
  const grip: Pt = [C[0], P[1] - 18 / zoom];
  // Dragged round to due east of the middle: a quarter turn clockwise.
  await app.drag(grip, [C[0] + 100, C[1]]);

  const [turned] = (await app.raw()) as unknown as { type: string; points: Pt[]; rotation?: number }[];
  expect(turned!.type).toBe('arc');
  expect(turned!.rotation ?? 0).toBe(0);
  // A quarter turn clockwise on the page (y down) sends an offset (dx, dy) from the middle to (-dy, dx).
  const want: Pt[] = [[375, 325], [425, 425], [375, 525]];
  turned!.points.forEach((p, i) => {
    expect(p[0]).toBeCloseTo(want[i]![0], 3);
    expect(p[1]).toBeCloseTo(want[i]![1], 3);
  });
});

test('after a turn the rotate grip stays where it was let go, and turns the arc on from there', async ({ app }) => {
  await app.open('plan.pdf');
  await app.tool('arc');
  await app.clicks([A, P, B]);
  const [arc] = (await app.raw()) as unknown as { id: string }[];
  await app.tool('select');
  await app.page.evaluate((i) => (window.__nb.tools as unknown as { select(ids: string[]): void }).select([i]), arc!.id);
  await expect.poll(async () => (await app.toolState()).selected).toEqual([arc!.id]);
  const { zoom } = await app.view();
  // A quarter turn clockwise, as above.
  await app.drag([C[0], P[1] - 18 / zoom], [C[0] + 100, C[1]]);
  await expect.poll(async () => ((await app.raw()) as unknown as { pointsTurn?: number }[])[0]!.pointsTurn).toBe(90);

  // The grip turned with the arc: from 18 pixels above its top, (0, -25 - 18/zoom) from the middle, to
  // (25 + 18/zoom, 0), due east of it. Dragged from there round to due south: half a turn in all.
  await app.drag([C[0] + 25 + 18 / zoom, C[1]], [C[0], C[1] + 100]);

  const [turned] = (await app.raw()) as unknown as { type: string; points: Pt[]; rotation?: number }[];
  expect(turned!.rotation ?? 0).toBe(0);
  // Half a turn about the middle (400, 425) sends (x, y) to (800 - x, 850 - y).
  const want: Pt[] = [[500, 400], [400, 450], [300, 400]];
  turned!.points.forEach((p, i) => {
    expect(p[0]).toBeCloseTo(want[i]![0], 3);
    expect(p[1]).toBeCloseTo(want[i]![1], 3);
  });
});
