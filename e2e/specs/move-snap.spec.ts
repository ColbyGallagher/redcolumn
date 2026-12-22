import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// Dragging markups snaps them to the drawing as drawing them does. plan.pdf's room is drawn as
// four lines, x 300-500, y 200-300 (PLAN.room); Snap to Content is on by default.
const { x, y, w, h } = PLAN.room;
const ROOM: Pt[] = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

/** Drags with the button held through each point in turn, as a hand would. */
async function dragThrough(app: App, points: Pt[], key?: 'Control' | 'Alt') {
  const first = await app.at(points[0]!);
  await app.page.mouse.move(first.x, first.y);
  if (key) await app.page.keyboard.down(key);
  await app.page.mouse.down();
  for (const p of points.slice(1)) {
    const c = await app.at(p);
    await app.page.mouse.move(c.x, c.y, { steps: 3 });
  }
  await app.page.mouse.up();
  if (key) await app.page.keyboard.up(key);
}

const pointsOf = async (app: App, type: string) =>
  ((await app.raw()).filter((m) => m.type === type) as { points: Pt[] }[]).map((m) => m.points);

/**
 * Points equal to `digits` decimals. A snapped point is exact (6: moving away and back adds only
 * rounding); one placed by the pointer alone is as near as a screen pixel maps to the page (2).
 */
function expectPoints(actual: readonly Pt[], expected: readonly Pt[], digits = 6) {
  expect(actual.length).toBe(expected.length);
  actual.forEach((p, i) => {
    expect(p[0]).toBeCloseTo(expected[i]![0], digits);
    expect(p[1]).toBeCloseTo(expected[i]![1], digits);
  });
}

/** Waits for the markups of `type` to reach `expected` (the drop is applied asynchronously), then checks them for a readable failure. */
async function expectMarkups(app: App, type: string, check: (all: Pt[][]) => void) {
  await expect
    .poll(async () => {
      try {
        check(await pointsOf(app, type));
        return true;
      } catch {
        return false;
      }
    })
    .toBe(true);
  check(await pointsOf(app, type));
}

test.describe('moving markups snaps them to the drawing', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
  });

  test('an area dragged off the room snaps back onto it exactly', async ({ app }) => {
    await app.tool('area');
    await app.clicks([...ROOM, ROOM[0]!]);
    await app.tool('select');
    await app.page.keyboard.press('Escape');
    // Grabbed by its top edge's middle (400, 200) and dropped 37 right, 63 down: clear of the room's lines.
    await dragThrough(app, [[400, 200], [420, 230], [437, 263]]);
    await expectMarkups(app, 'area', (all) => expectPoints(all[0]!, ROOM.map(([px, py]) => [px + 37, py + 63] as Pt), 2));
    await app.page.keyboard.press('Escape');
    // Back by the same point, let go 2 right and 3 down of where it was: it lands on the room again.
    await dragThrough(app, [[437, 263], [420, 240], [402, 203]]);
    await expectMarkups(app, 'area', (all) => expectPoints(all[0]!, ROOM));
  });

  test('a Ctrl-dragged copy of a line snaps its end onto a corner of the room', async ({ app }) => {
    await app.tool('line');
    await app.drag([560, 450], [660, 450]);
    await app.tool('select');
    await app.page.keyboard.press('Escape');
    // Grabbed beside its right end (660, 450), let go 3 left and 2 below the room's corner (500, 300):
    // the copy moves 160 left and 150 up, its end on the corner.
    await dragThrough(app, [[658, 450], [560, 360], [497, 302]], 'Control');
    await expectMarkups(app, 'line', (lines) => {
      expect(lines.length).toBe(2);
      expectPoints(lines[0]!, [[560, 450], [660, 450]], 2);
      // The snapped end is exact; the other end is as far from it as the line was drawn long.
      expectPoints(lines[1]!.slice(1), [[500, 300]]);
      expectPoints(lines[1]!.slice(0, 1), [[400, 300]], 2);
    });
  });

  test('with Alt held a moved markup does not snap', async ({ app }) => {
    await app.tool('line');
    await app.drag([560, 450], [660, 450]);
    await app.tool('select');
    await app.page.keyboard.press('Escape');
    // As above but moved: the end goes exactly where it is let go, 2 below the corner and 3 left of it.
    await dragThrough(app, [[660, 450], [560, 360], [497, 302]], 'Alt');
    await expectMarkups(app, 'line', (all) => expectPoints(all[0]!, [[397, 302], [497, 302]], 2));
  });
});
