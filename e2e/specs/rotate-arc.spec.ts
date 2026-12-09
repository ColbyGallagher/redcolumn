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
  await app.page.waitForTimeout(150);

  // The grip: 18 screen pixels above the top of the arc (P), straight above its middle.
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
