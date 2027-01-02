// Drawing with every markup tool as a user would: pick the tool, press, drag or click on the page,
// and check the markup that lands in the store. Then the editing features on drawn markups: select,
// move, delete, copy and paste, group, lock, restyle and undo. The page is a fake viewer at zoom 1,
// so page points and screen pixels are the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { METERS_PER_UNIT, SnapIndex, measureValue, pathLengthArcs, polygonAreaArcs } from '@nb/measure';
import { DEFAULT_STAMPS, DEFAULT_STYLES, MARKUP_TYPES, MarkupStore, TYPE_INFO, threadReplies, boundsOf, labelMoveKnob, rotatePoint, rotationCentre, rotateHandle, turnedPoints, type Assembly, type Markup, type MarkupType, type Point, type WordBox } from '@nb/markup';
import type { TileViewer } from '../viewer/TileViewer';
import { gridSpacingPoints, settings } from '../settings/settings';
import { frameRect, groupFrame, groupHandles } from './groupBox';
import type { MarkupTools as Tools, MarkupToolsOptions, TableDraft } from './MarkupTools';
import { parseRotationInput } from './rotationInput';

// MarkupTools listens on `window` for modifier keys when it loads.
type WinListener = (e: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean; key?: string; repeat?: boolean }) => void;
const windowListeners = new Map<string, Set<WinListener>>();
(globalThis as { window?: unknown }).window ??= {
  addEventListener(type: string, fn: WinListener) {
    let set = windowListeners.get(type);
    if (!set) windowListeners.set(type, (set = new Set()));
    set.add(fn);
  },
  removeEventListener(type: string, fn: WinListener) {
    windowListeners.get(type)?.delete(fn);
  },
};
const { MarkupTools, PICKBOX_CURSOR, curveFlagsWith, templateAt } = await import('./MarkupTools');

/** Presses or releases Ctrl the way the page tracks modifier keys (hover has no event of its own). */
function holdCtrl(down: boolean) {
  const e = { shiftKey: false, altKey: false, ctrlKey: down, metaKey: false, key: 'Control', repeat: false };
  for (const fn of windowListeners.get(down ? 'keydown' : 'keyup') ?? []) fn(e);
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const viewer = {
  zoomFor: () => 1,
  isPlaced: () => true,
  invalidate() {},
  setNavTool() {},
  mapPoint: (_from: number, _to: number, p: Point) => p,
  pageUnder: () => null,
  pageSize: () => ({ width: 612, height: 792 }),
  pageNearClient: () => 0,
  clientToPage: (x: number, y: number) => [x, y],
  refreshPointerCursor() {},
} as unknown as TileViewer;

/** A line of PDF text across the top of the page, for the text markup tools. */
const WORDS: WordBox[] = ['GENERAL', 'NOTES', 'APPLY', 'TO', 'ALL', 'SHEETS'].map((text, i) => ({ text, x0: 50 + i * 60, y0: 100, x1: 100 + i * 60, y1: 112 }));

function pointer(extra: Partial<PointerEvent> = {}): PointerEvent {
  return { button: 0, buttons: 1, pointerType: 'mouse', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, detail: 1, preventDefault() {}, stopPropagation() {}, ...extra } as PointerEvent;
}

async function setup(extra: Partial<MarkupToolsOptions> = {}) {
  const store = await MarkupStore.open(`tools-ui-${Math.random()}`, { persist: false });
  const created: Markup[] = [];
  const tools = new MarkupTools(viewer, {
    author: () => 'Tester',
    onEditText() {},
    onCalibrate() {},
    onFollowLink() {},
    onCreated: (m) => created.push(m),
    defaultStamp: () => DEFAULT_STAMPS[0]!,
    manualQuantity: () => ({ manual: { kind: 'area', value: 24 } }),
    stampValues: () => ({ file: 'A-101.pdf', page: '1' }),
    ...extra,
  });
  tools.setStore(store);
  tools.setSnap(false);
  tools.setTextSource(async () => WORDS);
  return { store, tools, created };
}

type Harness = Awaited<ReturnType<typeof setup>>;

const press = (t: Tools, p: Point, e?: Partial<PointerEvent>) => t.pointerDown(pointer(e), p, 0);
const move = (t: Tools, p: Point, e?: Partial<PointerEvent>) => t.pointerMove(pointer(e), p, 0);
const release = (t: Tools, p: Point, e?: Partial<PointerEvent>) => t.pointerUp(pointer({ buttons: 0, ...e }), p, 0);

function drag(t: Tools, from: Point, to: Point, e?: Partial<PointerEvent>) {
  press(t, from, e);
  for (let i = 1; i <= 5; i++) move(t, [from[0] + ((to[0] - from[0]) * i) / 5, from[1] + ((to[1] - from[1]) * i) / 5], e);
  release(t, to, e);
}

function click(t: Tools, p: Point) {
  press(t, p);
  release(t, p);
}

/** Text markups wait for the page's words to load once. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Arms a tool the way the toolbar does, with what it needs first (a picture, a file, an elevation datum). */
function arm(h: Harness, type: MarkupType) {
  if (type === 'image' || type === 'signature') h.tools.setTool(type, { image: PNG, aspect: 2 });
  else if (type === 'attachment') h.tools.setTool(type, { attachment: { name: 'spec.txt', mime: 'text/plain', size: 2, data: 'aGk=' } });
  else {
    if (type === 'elevation' && !h.store.elevationDatum(0)) {
      h.store.setElevationDatum(0, { origin: [0, 300], up: [0, -1], elevation: 0, line: [[0, 300], [500, 300]] });
    }
    h.tools.setTool(type);
  }
}

/** Draws one markup of `type` the way its tool works; returns the points the user put down. */
async function drawWith(h: Harness, type: MarkupType): Promise<Point[]> {
  const info = TYPE_INFO[type];
  arm(h, type);
  switch (info.draw) {
    case 'drag':
      drag(h.tools, [100, 200], [260, 300]);
      return [[100, 200], [260, 300]];
    case 'freehand': {
      const path: Point[] = [[100, 200], [130, 220], [160, 210], [190, 240], [220, 230]];
      press(h.tools, path[0]!);
      for (const p of path.slice(1)) move(h.tools, p);
      release(h.tools, path.at(-1)!);
      return path;
    }
    case 'place':
      click(h.tools, [150, 250]);
      return [[150, 250]];
    case 'text':
      press(h.tools, [50, 105]);
      await settle();
      move(h.tools, [160, 106]);
      release(h.tools, [160, 106]);
      return [];
    case 'click': {
      const spec = info.click!;
      const n = spec.fixed ?? Math.max(spec.min, 4);
      const pts = ([[100, 200], [260, 210], [240, 330], [110, 320]] as Point[]).slice(0, n);
      for (const p of pts) click(h.tools, p);
      if (!spec.fixed) h.tools.finish();
      return pts;
    }
  }
}

for (const type of MARKUP_TYPES) {
  test(`the ${TYPE_INFO[type].label} tool draws a ${type}`, async () => {
    const h = await setup();
    const placed = await drawWith(h, type);
    const all = h.store.all();
    assert.equal(all.length, 1, `one markup drawn, got ${all.map((m) => m.type).join(', ') || 'none'}`);
    const m = all[0]!;
    assert.equal(m.type, type);
    assert.equal(m.author, 'Tester');
    assert.equal(m.pageIndex, 0);
    assert.equal(m.status, 'none');
    assert.ok(m.points.length > 0 && m.points.flat().every(Number.isFinite), 'has points');
    assert.deepEqual(h.created.map((c) => c.id), [m.id], 'reported as created');
    // Its look starts from the tool's style.
    assert.equal(m.style.stroke, DEFAULT_STYLES[type].stroke);

    const info = TYPE_INFO[type];
    if (info.draw === 'click') assert.deepEqual(m.points, placed, 'a point per click');
    if (info.draw === 'freehand') assert.ok(m.points.length >= 2, 'follows the stroke');
    if (info.draw === 'drag' && type !== 'callout') {
      const b = boundsOf(m.points);
      // Pictures keep their aspect ratio inside the dragged box.
      if (info.content !== 'image' && type !== 'stamp') assert.deepEqual([b.x, b.y, b.x + b.w, b.y + b.h], [100, 200, 260, 300], 'fills the dragged box');
      else assert.ok(b.w > 0 && b.h > 0 && b.x >= 99 && b.y >= 199, 'placed in the dragged box');
    }
    if (info.draw === 'text') {
      assert.ok(m.points.length >= 2, 'covers the words');
      const b = boundsOf(m.points);
      assert.ok(b.x <= 50.5 && b.x + b.w >= 159.5 && b.y <= 101 && b.y + b.h >= 111, `over GENERAL NOTES: ${JSON.stringify(b)}`);
    }
    if (info.content === 'image') assert.equal(m.image, PNG);
    if (type === 'stamp') assert.ok(m.stamp?.lines.length, 'carries its wording');
    if (type === 'attachment') assert.equal(m.attachment?.name, 'spec.txt');

    // One undo step takes it away, and redo brings it back.
    h.store.undo();
    assert.equal(h.store.all().length, 0, 'undone in one step');
    h.store.redo();
    assert.equal(h.store.get(m.id)?.type, type, 'redone');
    await h.store.destroy();
  });
}

test('measurements get the same arrow and text size at any zoom', async (t) => {
  const original = viewer.zoomFor;
  t.after(() => void (viewer.zoomFor = original));
  for (const type of ['length', 'polylength', 'area'] as const) {
    for (const zoom of [0.25, 1, 4]) {
      viewer.zoomFor = () => zoom;
      const h = await setup();
      await drawWith(h, type);
      const { style } = h.store.all()[0]!;
      assert.deepEqual([style.arcRadius, style.fontSize], [5, 11], `${type} at zoom ${zoom}`);
      await h.store.destroy();
    }
  }
});

/** A stamp with a fixed picture shape, so its width / height is exactly `aspect` whatever the locale or date. */
const fixedStamp = (aspect: number) => ({ id: 'fixed', name: 'Seal', lines: ['Seal'], color: '#000000', frame: 'none' as const, art: { image: PNG, aspect, texts: [] } });

/** Draws a stamp of the given shape from `from` to `to` and returns its box as [x, y, w, h]. */
async function dragStamp(aspect: number, from: Point, to: Point): Promise<number[]> {
  const h = await setup({ defaultStamp: () => fixedStamp(aspect) });
  h.tools.setTool('stamp');
  drag(h.tools, from, to);
  const b = boundsOf(h.store.all()[0]!.points);
  await h.store.destroy();
  return [b.x, b.y, b.w, b.h];
}

function near(actual: number[], expected: number[], label: string) {
  assert.ok(actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]!) < 1e-6), `${label}: got ${actual}, expected ${expected}`);
}

test('a dragged stamp fits inside the dragged box, keeping its shape', async () => {
  // A stamp twice as wide as it is tall. Expected boxes are worked out by hand: the largest 2:1 box inside the dragged one, from where the drag began.
  // (A drag along one axis only gives a zero-size box, so it is treated as a click, as in the drawing tools generally.)
  near(await dragStamp(2, [100, 200], [260, 300]), [100, 200, 160, 80], 'width-limited: 160 × 100 box holds 160 × 80');
  near(await dragStamp(2, [100, 200], [260, 250]), [100, 200, 100, 50], 'height-limited: 160 × 50 box holds 100 × 50');
  near(await dragStamp(2, [300, 400], [240, 300]), [240, 370, 60, 30], 'up and left, width-limited: 60 × 100 box holds 60 × 30');
  near(await dragStamp(2, [300, 400], [140, 350]), [200, 350, 100, 50], 'up and left, height-limited: 160 × 50 box holds 100 × 50');
  near(await dragStamp(2, [300, 200], [140, 250]), [200, 200, 100, 50], 'left and down, height-limited');
  // A stamp twice as tall as it is wide.
  near(await dragStamp(0.5, [100, 200], [260, 300]), [100, 200, 50, 100], 'tall stamp, height-limited: 160 × 100 box holds 50 × 100');
  near(await dragStamp(0.5, [100, 200], [140, 400]), [100, 200, 40, 80], 'tall stamp, width-limited: 40 × 200 box holds 40 × 80');
});

test('a stamp placed by a click stays on the page', async () => {
  // The fake page is 612 × 792, at zoom 1 a click puts a 200-wide stamp (200 × 100 here) centred on it, moved in from the edge if needed.
  const cases: [Point, number[]][] = [
    [[300, 400], [200, 350, 200, 100]],
    [[600, 400], [412, 350, 200, 100]],
    [[5, 400], [0, 350, 200, 100]],
    [[300, 790], [200, 692, 200, 100]],
    [[300, 2], [200, 0, 200, 100]],
  ];
  for (const [at, expected] of cases) {
    const h = await setup({ defaultStamp: () => fixedStamp(2) });
    h.tools.setTool('stamp');
    click(h.tools, at);
    const b = boundsOf(h.store.all()[0]!.points);
    near([b.x, b.y, b.w, b.h], expected, `click at ${at}`);
    await h.store.destroy();
  }
});

test('a stamp placed by a click that is larger than the page shrinks to fit, keeping its shape', async (t) => {
  const original = viewer.zoomFor;
  t.after(() => void (viewer.zoomFor = original));
  // Zoomed out to 0.1 the usual 200 px stamp is 2000 page points wide.
  viewer.zoomFor = () => 0.1;
  // 2:1 stamp, 2000 × 1000: the page width (612) is the tighter limit, so it scales by 612 / 2000 to 612 × 306,
  // centred on the click (300, 400) vertically, and pushed in from the left edge.
  let h = await setup({ defaultStamp: () => fixedStamp(2) });
  h.tools.setTool('stamp');
  click(h.tools, [300, 400]);
  let b = boundsOf(h.store.all()[0]!.points);
  near([b.x, b.y, b.w, b.h], [0, 247, 612, 306], 'wide stamp limited by page width');
  await h.store.destroy();
  // 1:2 stamp, 2000 × 4000: the page height (792) is the tighter limit, so it scales by 792 / 4000 to 396 × 792,
  // centred on x = 300, filling the page vertically.
  h = await setup({ defaultStamp: () => fixedStamp(0.5) });
  h.tools.setTool('stamp');
  click(h.tools, [300, 400]);
  b = boundsOf(h.store.all()[0]!.points);
  near([b.x, b.y, b.w, b.h], [102, 0, 396, 792], 'tall stamp limited by page height');
  await h.store.destroy();
});

test('a tiny drag or stray click does not leave an empty shape', async () => {
  const h = await setup();
  h.tools.setTool('rect');
  click(h.tools, [100, 100]);
  h.tools.setTool('polygon');
  click(h.tools, [100, 100]);
  click(h.tools, [150, 100]);
  h.tools.finish();
  assert.equal(h.store.all().length, 0);
  await h.store.destroy();
});

test('Escape (cancel) keeps a shape still being drawn as it is and ends the command', async () => {
  const h = await setup();
  h.tools.setTool('polyline');
  click(h.tools, [100, 100]);
  click(h.tools, [200, 100]);
  h.tools.cancel();
  assert.equal(h.store.all().length, 1);
  assert.deepEqual(h.store.all()[0]!.points, [[100, 100], [200, 100]]);
  assert.equal(h.tools.getState().tool, 'select');
  assert.equal(h.tools.getState().measuring, false);

  // Too few points to form a valid shape: drops the incomplete gesture and still ends the command.
  h.tools.setTool('polygon');
  click(h.tools, [100, 200]);
  click(h.tools, [200, 200]);
  h.tools.cancel();
  assert.equal(h.store.all().length, 1);
  assert.equal(h.tools.getState().tool, 'select');

  // Drag-drawn markup interrupted by Escape is kept as it is and ends the command.
  h.tools.setTool('rect');
  press(h.tools, [300, 300]);
  move(h.tools, [420, 380]);
  h.tools.cancel();
  assert.equal(h.store.all().length, 2);
  assert.equal(h.store.all()[1]!.type, 'rect');
  assert.equal(h.tools.getState().tool, 'select');
  await h.store.destroy();
});

test('clicking back on the first point closes a polygon', async () => {
  const h = await setup();
  h.tools.setTool('area');
  for (const p of [[100, 100], [200, 100], [200, 200], [100, 200], [100, 100]] as Point[]) click(h.tools, p);
  const [m] = h.store.all();
  assert.equal(m?.type, 'area');
  assert.equal(m?.points.length, 4, 'closed without repeating the first point');
  await h.store.destroy();
});

test('Snapshot: dragging copies a box, clicking point by point copies a polygon', async () => {
  const boxes: { pageIndex: number; rect: object }[] = [];
  const shots: { pageIndex: number; points: Point[] }[] = [];
  const h = await setup({ onSnapshot: (pageIndex, rect) => boxes.push({ pageIndex, rect }), onSnapshotPolygon: (pageIndex, points) => shots.push({ pageIndex, points }) });
  h.tools.setTool('snapshot');
  drag(h.tools, [100, 100], [300, 250]);
  assert.deepEqual(boxes, [{ pageIndex: 0, rect: { x: 100, y: 100, w: 200, h: 150 } }]);
  assert.equal(shots.length, 0);
  assert.equal(h.tools.getState().tool, 'select');
  h.tools.setTool('snapshot');
  for (const p of [[100, 100], [300, 100], [300, 250], [200, 300]] as Point[]) click(h.tools, p);
  assert.equal(shots.length, 0, 'still being outlined');
  h.tools.finish();
  assert.deepEqual(shots, [{ pageIndex: 0, points: [[100, 100], [300, 100], [300, 250], [200, 300]] }]);
  assert.equal(boxes.length, 1);
  assert.equal(h.store.all().length, 0);
  assert.equal(h.tools.getState().tool, 'select');
  await h.store.destroy();
});

for (const [tool, key, after] of [['eraseContent', 'onEraseContent', 'eraseContent'], ['cutContent', 'onCutContent', 'select']] as const) {
  test(`${tool}: dragging gives a box, clicking corners gives a polygon of at least three`, async () => {
    const calls: { pageIndex: number; rect: object; points?: Point[] }[] = [];
    const h = await setup({ [key]: (pageIndex: number, rect: object, points?: Point[]) => calls.push({ pageIndex, rect, points }) });
    h.tools.setTool(tool);
    drag(h.tools, [100, 100], [300, 250]);
    assert.deepEqual(calls, [{ pageIndex: 0, rect: { x: 100, y: 100, w: 200, h: 150 }, points: undefined }]);
    h.tools.setTool(tool);
    click(h.tools, [100, 100]);
    click(h.tools, [200, 100]);
    h.tools.finish();
    assert.equal(calls.length, 1, 'two corners are a line, not an area');
    h.tools.setTool(tool);
    for (const p of [[100, 100], [300, 100], [200, 300]] as Point[]) click(h.tools, p);
    assert.equal(calls.length, 1, 'still being outlined');
    h.tools.finish();
    assert.deepEqual(calls[1], { pageIndex: 0, rect: { x: 100, y: 100, w: 200, h: 200 }, points: [[100, 100], [300, 100], [200, 300]] });
    assert.equal(h.tools.getState().tool, after);
    h.tools.setTool(tool);
    for (const p of [[100, 100], [200, 100], [200, 200], [100, 100]] as Point[]) click(h.tools, p);
    assert.deepEqual(calls[2]?.points, [[100, 100], [200, 100], [200, 200]], 'closes on its first corner');
    assert.equal(h.store.all().length, 0);
    await h.store.destroy();
  });
}

test('Snapshot polygon closes on its first corner and needs three corners', async () => {
  const shots: Point[][] = [];
  const h = await setup({ onSnapshotPolygon: (_, points) => shots.push(points) });
  h.tools.setTool('snapshot');
  click(h.tools, [100, 100]);
  click(h.tools, [200, 100]);
  h.tools.finish();
  assert.equal(shots.length, 0, 'two corners are a line, not an area');
  h.tools.setTool('snapshot');
  for (const p of [[100, 100], [200, 100], [200, 200], [100, 100]] as Point[]) click(h.tools, p);
  assert.deepEqual(shots, [[[100, 100], [200, 100], [200, 200]]]);
  await h.store.destroy();
});

test('Snapshot corners snap to the drawing, for a polygon and for a box', async () => {
  const shots: Point[][] = [];
  const boxes: { x: number; y: number; w: number; h: number }[] = [];
  const h = await setup({ onSnapshotPolygon: (_, points) => shots.push(points), onSnapshot: (_, rect) => boxes.push(rect) });
  put(h, 'line', [[100, 100], [200, 100]]);
  put(h, 'line', [[300, 300], [400, 300]]);
  h.tools.setSnap(true);
  const internals = h.tools as unknown as { snapHit: unknown };
  h.tools.setTool('snapshot');
  h.tools.hover([101, 101] as never, 0);
  assert.ok(internals.snapHit, 'snap marker shows before the first click');
  click(h.tools, [101, 101]);
  click(h.tools, [399, 301]);
  click(h.tools, [250, 450]);
  h.tools.finish();
  assert.deepEqual(shots[0]!.slice(0, 2), [[100, 100], [400, 300]]);
  h.tools.setTool('snapshot');
  drag(h.tools, [101, 101], [399, 301]);
  assert.deepEqual(boxes, [{ x: 100, y: 100, w: 300, h: 200 }]);
  await h.store.destroy();
});

test('a box has grips on its corners and the middles of its edges', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // corners (100, 200) and (260, 300)
  const [m] = h.store.all();
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  // The middle of the right edge moves only that edge.
  drag(h.tools, [260, 250], [300, 270]);
  assert.deepEqual(h.store.get(m!.id)?.points, [[100, 200], [300, 300]]);
  // The middle of the top edge likewise.
  drag(h.tools, [200, 200], [210, 180]);
  assert.deepEqual(h.store.get(m!.id)?.points, [[100, 180], [300, 300]]);
  // The corner that is neither of the two it was drawn by moves two edges.
  drag(h.tools, [300, 180], [320, 170]);
  assert.deepEqual(h.store.get(m!.id)?.points, [[100, 170], [320, 300]]);
  await h.store.destroy();
});

test('a turned box resizes from a grip with the grip across from it staying put', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // 160 wide, 100 high, centre (180, 250)
  const [m] = h.store.all();
  h.store.update(m!.id, { rotation: 90 });
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  // Turned a quarter clockwise, the box's right edge middle (260, 250) sits at (180, 330).
  // Dragging it 20 further along the box's own axis (down on the page) lengthens it by 20.
  drag(h.tools, [180, 330], [180, 350]);
  const after = h.store.get(m!.id)!;
  const [a, b] = after.points as [Point, Point];
  assert.equal(Math.round(b[0] - a[0]), 180, 'wider by 20');
  assert.equal(Math.round(b[1] - a[1]), 100, 'same height');
  // The left edge middle stayed at (180, 170) on the page.
  const c: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const left: Point = [a[0], c[1]];
  const dx = left[0] - c[0];
  const dy = left[1] - c[1];
  assert.ok(Math.abs(c[0] - dy + 0 - 180) < 1e-6 && Math.abs(c[1] + dx - 170) < 1e-6, 'the opposite edge did not move');
  await h.store.destroy();
});

const ratio = (pts: readonly Point[]) => (pts[1]![0] - pts[0]![0]) / (pts[1]![1] - pts[0]![1]);

test('Shift on a line end grip keeps the line to 45° steps from its other end, as when drawing it', async () => {
  for (const type of ['line', 'arrow', 'dimension'] as const) {
    const h = await setup();
    await drawWith(h, type); // [100, 200] to [260, 300]
    const [m] = h.store.all();
    h.tools.setTool('select');
    h.tools.select([m!.id]);
    // From the fixed end the pointer is 200 across and 10 down: nearest 45° step is level.
    drag(h.tools, [260, 300], [300, 210], { shiftKey: true });
    const [a, b] = h.store.get(m!.id)!.points as [Point, Point];
    assert.deepEqual(a, [100, 200], `${type}: the other end stays`);
    assert.equal(b[1], 200, `${type}: level with the other end`);
    assert.ok(Math.abs(b[0] - (100 + Math.hypot(200, 10))) < 1e-9, `${type}: as long as the pointer is far`);
    // The first end, dragged with Shift, goes straight up from the second: 10 across and 150 up.
    drag(h.tools, [100, 200], [b[0] - 10, 50], { shiftKey: true });
    const [a2] = h.store.get(m!.id)!.points as [Point, Point];
    assert.ok(Math.abs(a2[0] - b[0]) < 1e-9, `${type}: plumb with the other end`);
    assert.ok(Math.abs(a2[1] - (200 - Math.hypot(10, 150))) < 1e-9, `${type}: as long as the pointer is far`);
    h.store.undo();
    h.store.undo();
    drag(h.tools, [260, 300], [300, 210]);
    assert.deepEqual(h.store.get(m!.id)?.points, [[100, 200], [300, 210]], `${type}: free without Shift`);
    await h.store.destroy();
  }
});

test('Shift on a box corner grip keeps its ratio, without it the corner is free', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // 160 x 100
  const [m] = h.store.all();
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  drag(h.tools, [260, 300], [340, 310], { shiftKey: true });
  const [, b] = h.store.get(m!.id)!.points as [Point, Point];
  assert.ok(Math.abs(ratio(h.store.get(m!.id)!.points) - 1.6) < 1e-9, 'ratio kept');
  assert.ok(b[0] > 260, 'and it grew');
  drag(h.tools, b, [300, 300]);
  assert.deepEqual(h.store.get(m!.id)?.points, [[100, 200], [300, 300]], 'free without Shift');
  await h.store.destroy();
});

test('an image corner grip keeps its ratio unless Shift is held', async () => {
  const h = await setup();
  await drawWith(h, 'image'); // drawn at 2:1
  const [m] = h.store.all();
  const [a, b] = m!.points as [Point, Point];
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  drag(h.tools, b, [b[0] + 40, b[1] + 10]);
  assert.ok(Math.abs(ratio(h.store.get(m!.id)!.points) - 2) < 1e-9, 'ratio kept');
  assert.ok(h.store.get(m!.id)!.points[1]![0] > b[0], 'and it did grow');
  h.store.undo();
  drag(h.tools, b, [b[0] + 40, b[1] + 10], { shiftKey: true });
  assert.deepEqual(h.store.get(m!.id)?.points, [a, [b[0] + 40, b[1] + 10]], 'Shift frees it');
  await h.store.destroy();
});

test('an image side grip stays free of the ratio lock', async () => {
  const h = await setup();
  await drawWith(h, 'image');
  const [m] = h.store.all();
  const [a, b] = m!.points as [Point, Point];
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  drag(h.tools, [b[0], (a[1] + b[1]) / 2], [b[0] + 40, (a[1] + b[1]) / 2]);
  assert.deepEqual(h.store.get(m!.id)?.points, [a, [b[0] + 40, b[1]]], 'only the right edge moved');
  await h.store.destroy();
});

test('a turned box keeps its ratio on a Shift corner drag', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // 160 x 100, centre (180, 250)
  const [m] = h.store.all();
  h.store.update(m!.id, { rotation: 90 });
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  // Turned a quarter clockwise the (260, 300) corner sits at (130, 330).
  drag(h.tools, [130, 330], [120, 380], { shiftKey: true });
  const after = h.store.get(m!.id)!;
  assert.ok(Math.abs(ratio(after.points) - 1.6) < 1e-9, 'ratio kept');
  assert.notDeepEqual(after.points, [[100, 200], [260, 300]], 'and it resized');
  await h.store.destroy();
});

test('select, move and delete a drawn markup', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  const [m] = h.store.all();
  h.tools.setTool('select');
  // Grab it by its edge and drag it 50 right, 20 down.
  drag(h.tools, [100, 250], [150, 270]);
  assert.deepEqual(h.tools.getState().selected, new Set([m!.id]), 'selected');
  assert.deepEqual(h.store.get(m!.id)?.points, [[150, 220], [310, 320]], 'moved with the pointer');
  h.store.undo();
  assert.deepEqual(h.store.get(m!.id)?.points, [[100, 200], [260, 300]], 'move undone');
  h.tools.select([m!.id]);
  h.tools.deleteSelected();
  assert.equal(h.store.all().length, 0, 'deleted');
  await h.store.destroy();
});

test('Shift-dragging a markup moves it along one axis only', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  const [m] = h.store.all();
  h.tools.setTool('select');
  drag(h.tools, [100, 250], [160, 270], { shiftKey: true });
  assert.deepEqual(h.store.get(m!.id)?.points, [[160, 200], [320, 300]], 'horizontal only');
  assert.deepEqual(h.tools.getState().selected, new Set([m!.id]), 'still selected');
  drag(h.tools, [200, 200], [210, 260], { shiftKey: true });
  assert.deepEqual(h.store.get(m!.id)?.points, [[160, 260], [320, 360]], 'vertical only');
  await h.store.destroy();
});

test('Shift-clicking a selected markup still deselects it', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  const [m] = h.store.all();
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  press(h.tools, [100, 220], { shiftKey: true });
  release(h.tools, [100, 220], { shiftKey: true });
  assert.equal(h.tools.getState().selected.size, 0);
  await h.store.destroy();
});

test('Ctrl-dragging a markup leaves it and drops a copy; with Shift the copy is axis-locked', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  const [m] = h.store.all();
  h.tools.setTool('select');
  drag(h.tools, [100, 250], [150, 270], { ctrlKey: true });
  assert.equal(h.store.all().length, 2, 'copy made');
  assert.deepEqual(h.store.get(m!.id)?.points, [[100, 200], [260, 300]], 'original stays');
  const copy = h.store.all().find((x) => x.id !== m!.id)!;
  assert.deepEqual(copy.points, [[150, 220], [310, 320]], 'copy at the drop point');
  assert.deepEqual(h.tools.getState().selected, new Set([copy.id]), 'copy selected');
  drag(h.tools, [150, 240], [210, 260], { ctrlKey: true, shiftKey: true });
  assert.equal(h.store.all().length, 3);
  const third = h.store.all().find((x) => x.id !== m!.id && x.id !== copy.id)!;
  assert.deepEqual(third.points, [[210, 220], [370, 320]], 'copy moved horizontally only');
  assert.deepEqual(h.store.get(copy.id)?.points, [[150, 220], [310, 320]], 'source copy stays');
  await h.store.destroy();
});

test('nudgeSelected moves points and holes as one undo step and skips locked markups', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  await drawWith(h, 'rect');
  const [a, b] = h.store.all();
  h.store.update(a!.id, { holes: [[[110, 210], [120, 210], [120, 220]]] });
  h.store.update(b!.id, { locked: true });
  const before = structuredClone(h.store.get(b!.id)!.points);
  h.tools.select([a!.id, b!.id]);
  h.tools.nudgeSelected(5, -3);
  assert.deepEqual(h.store.get(a!.id)?.points, [[105, 197], [265, 297]], 'points moved');
  assert.deepEqual(h.store.get(a!.id)?.holes, [[[115, 207], [125, 207], [125, 217]]], 'holes moved');
  assert.deepEqual(h.store.get(b!.id)?.points, before, 'locked markup stayed');
  h.store.undo();
  assert.deepEqual(h.store.get(a!.id)?.points, [[100, 200], [260, 300]], 'one undo takes the press back');
  assert.deepEqual(h.store.get(a!.id)?.holes, [[[110, 210], [120, 210], [120, 220]]], 'holes restored');
  h.tools.select([]);
  h.tools.nudgeSelected(5, 5);
  assert.deepEqual(h.store.get(a!.id)?.points, [[100, 200], [260, 300]], 'an empty selection moves nothing');
  await h.store.destroy();
});

test('nudgeScreen turns screen steps into page space by zoom, rotation, page and grid', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  const [a] = h.store.all();
  const v = viewer as unknown as { clientToPage: (x: number, y: number, page?: number) => Point };
  const was = v.clientToPage;
  const prefs = settings.get();
  try {
    // Zoom 2, view turned a quarter: screen right is page up, and a screen px is half a point.
    v.clientToPage = (x, y) => [y / 2, -x / 2];
    h.tools.select([a!.id]);
    h.tools.nudgeScreen(1, 0, false);
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 197.5], [260, 297.5]], '5 px at zoom 2');
    h.tools.nudgeScreen(1, 0, true);
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 172.5], [260, 272.5]], 'Shift takes 50 px');
    h.store.undo();
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 197.5], [260, 297.5]], 'one undo per press');
    // Grid on: whole squares along the page axis, ten with Shift.
    settings.set({ snapToGrid: true });
    const g = gridSpacingPoints(settings.get());
    h.tools.nudgeScreen(1, 0, false);
    assert.ok(Math.abs(h.store.get(a!.id)!.points[0]![1] - (197.5 - g)) < 1e-9, 'one grid square');
    h.tools.nudgeScreen(0, 1, true);
    assert.ok(Math.abs(h.store.get(a!.id)!.points[0]![0] - (100 + 10 * g)) < 1e-9, 'ten squares with Shift');
  } finally {
    v.clientToPage = was;
    settings.set({ snapToGrid: prefs.snapToGrid });
  }
  await h.store.destroy();
});

test('a selected line hanging over a page edge is adjusted from the part on the next page', async () => {
  const h = await setup();
  await drawWith(h, 'line');
  const [a] = h.store.all();
  // Page 0 is 792 tall: the line runs from y 700 on it to y 850, 58 below its edge, which is 58 down page 1.
  h.store.update(a!.id, { points: [[100, 700], [100, 850]] });
  h.tools.setTool('select');
  h.tools.select([a!.id]);
  const v = viewer as unknown as { mapPoint: (from: number, to: number, p: Point) => Point };
  const was = v.mapPoint;
  const onPage = (t: Tools, kind: 'down' | 'move' | 'up', p: Point) =>
    kind === 'down' ? t.pointerDown(pointer(), p, 1) : kind === 'move' ? t.pointerMove(pointer(), p, 1) : t.pointerUp(pointer({ buttons: 0 }), p, 1);
  try {
    // Page 1 starts where page 0 ends: a point at y on page 1 is y + 792 on page 0, and the reverse.
    v.mapPoint = (from, to, p) => (from === to ? p : from === 1 ? [p[0], p[1] + 792] : [p[0], p[1] - 792]);
    // The end handle, seen on page 1, drags the end.
    onPage(h.tools, 'down', [100, 58]);
    onPage(h.tools, 'move', [140, 108]);
    onPage(h.tools, 'up', [140, 108]);
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 700], [140, 900]], 'the end moved to page 0 point (140, 900)');
    // The stroke on page 1 (page 0 y 800) moves the whole line.
    onPage(h.tools, 'down', [120, 8]);
    onPage(h.tools, 'move', [150, 8]);
    onPage(h.tools, 'up', [150, 8]);
    assert.deepEqual(h.store.get(a!.id)?.points, [[130, 700], [170, 900]], 'the whole line moved 30 right');
    // A page that is not laid out with page 0 (single-page view) never routes to it.
    const vp = viewer as unknown as { isPlaced: (i: number) => boolean };
    vp.isPlaced = (i) => i !== 0;
    onPage(h.tools, 'down', [150, 8]);
    onPage(h.tools, 'move', [180, 8]);
    onPage(h.tools, 'up', [180, 8]);
    vp.isPlaced = () => true;
    assert.deepEqual(h.store.get(a!.id)?.points, [[130, 700], [170, 900]], 'an unplaced page leaves it alone');
    // A press nowhere near it on page 1 still starts nothing on the line.
    onPage(h.tools, 'down', [500, 400]);
    onPage(h.tools, 'up', [500, 400]);
    assert.deepEqual(h.store.get(a!.id)?.points, [[130, 700], [170, 900]], 'empty page 1 leaves it alone');
  } finally {
    v.mapPoint = was;
  }
  await h.store.destroy();
});

/** Runs `body` with page 1 laid out straight under page 0 (792 tall), as in a continuous view. */
async function withOverhang(body: (h: Harness, a: Markup, onPage: (kind: 'down' | 'move' | 'up', p: Point) => void) => Promise<void> | void) {
  const h = await setup();
  await drawWith(h, 'line');
  const [a] = h.store.all();
  h.store.update(a!.id, { points: [[100, 700], [100, 850]] });
  h.tools.setTool('select');
  h.tools.select([a!.id]);
  const v = viewer as unknown as { mapPoint: (from: number, to: number, p: Point) => Point };
  const was = v.mapPoint;
  v.mapPoint = (from, to, p) => (from === to ? p : from === 1 ? [p[0], p[1] + 816] : [p[0], p[1] - 816]);
  const onPage = (kind: 'down' | 'move' | 'up', p: Point) =>
    kind === 'down' ? h.tools.pointerDown(pointer(), p, 1) : kind === 'move' ? h.tools.pointerMove(pointer(), p, 1) : h.tools.pointerUp(pointer({ buttons: 0 }), p, 1);
  try {
    await body(h, a!, onPage);
  } finally {
    v.mapPoint = was;
    await h.store.destroy();
  }
}

test('a press on the overhang picks a markup drawn on the next page over the selected line', async () => {
  await withOverhang((h, a, onPage) => {
    // Page 1 starts 24 below page 0's edge, so the line crosses page 1 at x 100 from y -24 down to y 34.
    onPage('down', [100, 10]);
    onPage('move', [130, 10]);
    onPage('up', [130, 10]);
    assert.deepEqual(h.store.get(a.id)?.points, [[130, 700], [130, 850]], 'with nothing on page 1 the stroke moves the line');
  });
  await withOverhang(async (h, a, onPage) => {
    // A line of its own on page 1, over the spot where the overhang crosses it.
    await drawWith(h, 'line');
    const b = h.store.all().find((m) => m.id !== a.id)!;
    h.store.update(b.id, { pageIndex: 1, points: [[80, 10], [120, 10]] });
    h.tools.setTool('select');
    h.tools.select([a.id]);
    onPage('down', [100, 10]);
    onPage('move', [130, 40]);
    onPage('up', [130, 40]);
    assert.deepEqual(h.store.get(a.id)?.points, [[100, 700], [100, 850]], 'the selected line stayed put');
  });
});

test('a locked line, and a press with the line not laid out with it, are not taken onto its page', async () => {
  await withOverhang((h, a, onPage) => {
    h.store.update(a.id, { locked: true });
    onPage('down', [100, 10]);
    onPage('move', [130, 10]);
    onPage('up', [130, 10]);
    assert.deepEqual(h.store.get(a.id)?.points, [[100, 700], [100, 850]], 'locked');
  });
});

test('Escape in an overhang drag lets go of it, and the next gesture starts fresh', async () => {
  await withOverhang((h, a, onPage) => {
    onPage('down', [100, 10]);
    onPage('move', [130, 10]);
    h.tools.cancel();
    onPage('move', [160, 10]);
    onPage('up', [160, 10]);
    assert.deepEqual(h.store.get(a.id)?.points, [[100, 700], [100, 850]], 'cancelled drag restores the line and later moves do nothing');
    assert.equal((h.tools as unknown as { overhang: unknown }).overhang, null);
  });
});

test('two selected lines hanging over a page edge move together from the next page, and the cursor shows it', async () => {
  await withOverhang(async (h, a, onPage) => {
    await drawWith(h, 'line');
    const b = h.store.all().find((m) => m.id !== a.id)!;
    h.store.update(b.id, { points: [[200, 700], [200, 850]] });
    h.tools.setTool('select');
    h.tools.select([a.id, b.id]);
    assert.equal(h.tools.hover([200, 10], 1), 'move', 'hovering the overhang shows the move cursor');
    onPage('down', [200, 10]);
    onPage('move', [220, 10]);
    onPage('up', [220, 10]);
    assert.deepEqual(h.store.get(a.id)?.points, [[120, 700], [120, 850]]);
    assert.deepEqual(h.store.get(b.id)?.points, [[220, 700], [220, 850]]);
  });
});

test('dragging a markup onto another page moves its pageIndex, clears pdfAnnot, and keeps it selectable', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  const [a] = h.store.all();
  h.store.update(a!.id, { points: [[100, 600], [200, 700]], pdfAnnot: { index: 0, digest: '' } });
  const v = viewer as unknown as { mapPoint: (from: number, to: number, p: Point) => Point; pageUnder: (from: number, p: Point) => number | null };
  const wasMap = v.mapPoint;
  const wasUnder = v.pageUnder;
  v.mapPoint = (from, to, p) => (from === to ? p : from === 1 ? [p[0], p[1] + 816] : [p[0], p[1] - 816]);
  v.pageUnder = (from, p) => {
    const y0 = from === 0 ? p[1] : p[1] + 816;
    if (p[0] < 0 || p[0] > 612) return null;
    if (y0 >= 0 && y0 <= 792) return 0;
    if (y0 >= 816 && y0 <= 1608) return 1;
    return null;
  };
  try {
    h.tools.setTool('select');
    h.tools.select([a!.id]);
    h.store.checkpoint();
    // Grab on the left stroke away from the midpoint handle at (100, 650).
    // Drag into the gap: stays on page 0.
    h.tools.pointerDown(pointer(), [100, 625], 0);
    h.tools.pointerMove(pointer(), [100, 779], 0);
    h.tools.pointerUp(pointer({ buttons: 0 }), [100, 779], 0);
    assert.equal(h.store.get(a!.id)?.pageIndex, 0, 'dropping in the gap keeps page 0');
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 754], [200, 854]]);
    h.store.undo();

    // Drag onto page 1: moves to page 1 in page 1 space and clears pdfAnnot.
    h.store.checkpoint();
    h.tools.pointerDown(pointer(), [100, 625], 0);
    h.tools.pointerMove(pointer(), [100, 925], 0);
    h.tools.pointerUp(pointer({ buttons: 0 }), [100, 925], 0);
    assert.equal(h.store.get(a!.id)?.pageIndex, 1, 'moved onto page 1');
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 84], [200, 184]], 'mapped into page 1 space');
    assert.equal(h.store.get(a!.id)?.pdfAnnot, undefined, 'pdfAnnot cleared when changing pages');
    h.tools.select([]);
    h.tools.pointerDown(pointer(), [100, 109], 1);
    h.tools.pointerUp(pointer({ buttons: 0 }), [100, 109], 1);
    assert.deepEqual([...h.tools.getState().selected], [a!.id], 'selectable by clicking on page 1');
    h.store.undo();
    assert.equal(h.store.get(a!.id)?.pageIndex, 0, 'undo restores page 0');
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 600], [200, 700]], 'undo restores page 0 points');
    assert.equal(h.store.get(a!.id)?.pdfAnnot?.index, 0, 'undo restores pdfAnnot');

    // Ctrl-drag copy onto page 1 leaves original on page 0 and places copy on page 1.
    h.tools.select([a!.id]);
    h.tools.pointerDown(pointer({ ctrlKey: true }), [100, 625], 0);
    h.tools.pointerMove(pointer({ ctrlKey: true }), [100, 925], 0);
    h.tools.pointerUp(pointer({ buttons: 0, ctrlKey: true }), [100, 925], 0);
    assert.equal(h.store.all().length, 2, 'Ctrl-drag created a copy');
    const copy = h.store.all().find((m) => m.id !== a!.id)!;
    assert.equal(h.store.get(a!.id)?.pageIndex, 0, 'original stays on page 0');
    assert.equal(copy.pageIndex, 1, 'copy lands on page 1');
    assert.deepEqual(copy.points, [[100, 84], [200, 184]], 'copy mapped into page 1 space');

    // Grouped markups move onto page 1 together.
    const groupId = 'cross-page-group';
    h.store.update(a!.id, { groupId, points: [[100, 600], [200, 700]] });
    h.store.update(copy.id, { groupId, pageIndex: 0, points: [[220, 600], [320, 700]] });
    h.tools.select([a!.id]);
    h.tools.pointerDown(pointer(), [100, 625], 0);
    h.tools.pointerMove(pointer(), [100, 925], 0);
    h.tools.pointerUp(pointer({ buttons: 0 }), [100, 925], 0);
    assert.equal(h.store.get(a!.id)?.pageIndex, 1, 'first group member moved to page 1');
    assert.equal(h.store.get(copy.id)?.pageIndex, 1, 'second group member moved to page 1');
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 84], [200, 184]]);
    assert.deepEqual(h.store.get(copy.id)?.points, [[220, 84], [320, 184]]);
  } finally {
    v.mapPoint = wasMap;
    v.pageUnder = wasUnder;
    await h.store.destroy();
  }
});

test('an unselected markup straddling two pages can be hovered, selected, and right-clicked from the other page', async () => {
  await withOverhang(async (h, a, onPage) => {
    h.tools.select([]);
    assert.equal(h.tools.hover([100, 10], 1), 'pointer', 'hovering unselected overhang shows pointer cursor');
    assert.equal(h.tools.markupAt([100, 10], 1)?.id, a.id, 'markupAt finds unselected overhang');
    onPage('down', [100, 10]);
    onPage('up', [100, 10]);
    assert.deepEqual([...h.tools.getState().selected], [a.id], 'clicking unselected overhang selects it');
    assert.equal(h.tools.hover([100, 10], 1), 'move', 'hovering selected overhang shows move cursor');

    // A markup belonging to page 1 drawn over the overhang wins when clicked.
    await drawWith(h, 'line');
    const b = h.store.all().find((m) => m.id !== a.id)!;
    h.store.update(b.id, { pageIndex: 1, points: [[80, 10], [120, 10]] });
    h.tools.setTool('select');
    h.tools.select([]);
    assert.equal(h.tools.markupAt([100, 10], 1)?.id, b.id, 'page 1 markup wins in markupAt');
    onPage('down', [100, 10]);
    onPage('up', [100, 10]);
    assert.deepEqual([...h.tools.getState().selected], [b.id], 'page 1 markup wins on click');
  });
});

test('nudgeScreen gives each page its own offset', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  await drawWith(h, 'rect');
  const [a, b] = h.store.all();
  h.store.update(b!.id, { pageIndex: 1 });
  const v = viewer as unknown as { clientToPage: (x: number, y: number, page?: number) => Point };
  const was = v.clientToPage;
  try {
    // Page 1 is shown turned, so a screen step right is a page step down there.
    v.clientToPage = (x, y, page = 0) => (page === 1 ? [y, x] : [x, y]);
    h.tools.select([a!.id, b!.id]);
    h.tools.nudgeScreen(1, 0, false);
    assert.deepEqual(h.store.get(a!.id)?.points, [[105, 200], [265, 300]], 'page 0 moves right');
    assert.deepEqual(h.store.get(b!.id)?.points, [[100, 205], [260, 305]], 'page 1 moves down');
    h.store.undo();
    assert.deepEqual(h.store.get(a!.id)?.points, [[100, 200], [260, 300]], 'both back in one undo');
    assert.deepEqual(h.store.get(b!.id)?.points, [[100, 200], [260, 300]]);
  } finally {
    v.clientToPage = was;
  }
  await h.store.destroy();
});

test('copy and paste makes a new markup; group moves together; lock stops edits', async () => {
  const h = await setup();
  await drawWith(h, 'cloud');
  await drawWith(h, 'arrow');
  const [a, b] = h.store.all();
  h.tools.select([a!.id]);
  const copied = h.tools.copySelected();
  h.tools.paste(copied, 0, [400, 500]);
  assert.equal(h.store.all().length, 3);
  const pasted = h.store.all().find((m) => m.id !== a!.id && m.id !== b!.id)!;
  assert.equal(pasted.type, 'cloud');
  assert.notEqual(pasted.id, a!.id);

  h.tools.select([a!.id, b!.id]);
  h.tools.group();
  assert.ok(h.store.get(a!.id)?.groupId && h.store.get(a!.id)?.groupId === h.store.get(b!.id)?.groupId, 'grouped');
  h.tools.select([]);
  h.tools.setTool('select');
  // Selecting one selects the group; moving moves both.
  drag(h.tools, [100, 250], [110, 250]);
  assert.equal(h.store.get(a!.id)?.points[0]?.[0], 110);
  assert.equal(h.store.get(b!.id)?.points[0]?.[0], 110);

  h.tools.select([pasted.id]);
  h.tools.setLocked(true);
  assert.equal(h.store.get(pasted.id)?.locked, true);
  h.tools.deleteSelected();
  assert.ok(h.store.get(pasted.id), 'a locked markup is not deleted');
  await h.store.destroy();
});

test('a group selects whole with one box that scales and turns it; a second click picks one member', async () => {
  const h = await setup();
  h.tools.setTool('rect');
  drag(h.tools, [100, 100], [200, 150]);
  drag(h.tools, [300, 200], [400, 300]);
  const [a, b] = h.store.all();
  h.tools.select([a!.id, b!.id]);
  h.tools.group();
  h.tools.select([]);
  h.tools.setTool('select');
  const members = () => [h.store.get(a!.id)!, h.store.get(b!.id)!];

  // A click on one member selects the whole group; a second click picks just that member.
  click(h.tools, [100, 125]);
  assert.deepEqual(h.tools.getState().selected, new Set([a!.id, b!.id]), 'the group');
  click(h.tools, [100, 125]);
  assert.deepEqual(h.tools.getState().selected, new Set([a!.id]), 'the member');
  // The group's dashed box selects it whole again.
  const box = frameRect(groupFrame(members(), 0));
  click(h.tools, [box.x + box.w / 2, box.y]);
  assert.deepEqual(h.tools.getState().selected, new Set([a!.id, b!.id]), 'the group again');

  // The corner handle scales every member evenly about the opposite corner.
  const [ax, ay] = h.store.get(a!.id)!.points[0]!;
  drag(h.tools, [box.x + box.w, box.y + box.h], [box.x + box.w * 2, box.y + box.h * 2]);
  const [sx, sy] = h.store.get(a!.id)!.points[0]!;
  assert.ok(Math.abs(sx - (box.x + (ax - box.x) * 2)) < 1e-6 && Math.abs(sy - (box.y + (ay - box.y) * 2)) < 1e-6, 'scaled about the far corner');
  const [b0, b1] = h.store.get(b!.id)!.points;
  assert.ok(Math.abs(b1![0] - b0![0] - 200) < 1e-6, 'the other member grew with it');
  h.store.undo();
  assert.deepEqual(h.store.get(a!.id)!.points[0], [ax, ay], 'one undo step');

  // The knob above the box turns every member about its middle.
  const now = frameRect(groupFrame(members(), 0));
  drag(h.tools, [now.x + now.w / 2, now.y - 22], [now.x + now.w * 3, now.y + now.h / 2]);
  for (const m of members()) assert.ok(Math.abs((m.rotation ?? 0) - 90) < 0.2, `turned a quarter, got ${m.rotation}`);
  // The box turned with the group, so its knob now sits to the right of the middle and follows the pointer.
  const f = groupFrame(members(), 90);
  assert.equal(f.angle, 90);
  const knob = groupHandles(f, 1).find((x) => x.id === 'rotate')!.at;
  assert.ok(knob[0] > f.c[0] + f.h / 2 && Math.abs(knob[1] - f.c[1]) < 1e-6, 'knob out to the right');
  // Dragging it to the lower right turns the group on to 135°, snapping to a 15° step with Shift.
  drag(h.tools, knob, [f.c[0] + 100, f.c[1] + 90], { shiftKey: true });
  for (const m of members()) assert.ok(Math.abs((m.rotation ?? 0) - 135) < 0.2, `snapped to 135, got ${m.rotation}`);
  await h.store.destroy();
});

test('restyling the selection changes only it, as one undo step', async () => {
  const h = await setup();
  await drawWith(h, 'rect');
  await drawWith(h, 'ellipse');
  const [a, b] = h.store.all();
  h.tools.select([a!.id]);
  h.tools.applyStyle([a!.id], { stroke: '#00ff00', width: 4, dash: 'dashed' });
  assert.equal(h.store.get(a!.id)?.style.stroke, '#00ff00');
  assert.equal(h.store.get(a!.id)?.style.dash, 'dashed');
  assert.equal(h.store.get(b!.id)?.style.stroke, DEFAULT_STYLES.ellipse.stroke);
  h.store.undo();
  assert.equal(h.store.get(a!.id)?.style.stroke, DEFAULT_STYLES.rect.stroke);
  await h.store.destroy();
});

test('a read-only document draws nothing', async () => {
  const h = await setup();
  h.store.setReadOnly(true);
  for (const type of ['rect', 'pen', 'length', 'note'] as const) await drawWith(h, type);
  h.tools.finish();
  assert.equal(h.store.all().length, 0);
  await h.store.destroy();
});

test('Set as Default on a text highlight is what the next Highlight uses', async () => {
  const h = await setup();
  h.tools.setTool('highlighter');
  await settle();
  drag(h.tools, [50, 106], [160, 106]);
  const first = h.store.all()[0]!;
  h.store.update(first.id, { style: { ...first.style, stroke: '#a855f7', opacity: 0.5 }, subject: 'Review', label: 'Urgent', layer: 'Highlights' });
  h.tools.setDefaultFromMarkup(h.store.get(first.id)!);

  drag(h.tools, [50, 106], [160, 106]);
  const second = h.store.all().find((m) => m.id !== first.id)!;
  assert.equal(second.type, 'textHighlight');
  assert.equal(second.style.stroke, '#a855f7');
  assert.equal(second.style.opacity, 0.5);
  assert.equal(second.subject, 'Review');
  assert.equal(second.label, 'Urgent');
  assert.equal(second.layer, 'Highlights');

  // Freehand highlighter strokes drawn off the text also inherit the Highlight tool's saved defaults.
  drag(h.tools, [100, 220], [180, 220]);
  const stroke = h.store.all().find((m) => m.type === 'highlighter')!;
  assert.equal(stroke.style.stroke, '#a855f7');
  assert.equal(stroke.style.opacity, 0.5);
  assert.equal(stroke.subject, 'Review');
  assert.equal(stroke.label, 'Urgent');
  assert.equal(stroke.layer, 'Highlights');

  // Setting a plain highlight as default clears the saved metadata.
  h.store.update(first.id, { subject: undefined, label: undefined, layer: undefined });
  h.tools.setDefaultFromMarkup(h.store.get(first.id)!);
  drag(h.tools, [50, 106], [160, 106]);
  const cleared = h.store.all().at(-1)!;
  assert.equal(cleared.subject, undefined);
  assert.equal(cleared.label, undefined);
  assert.equal(cleared.layer, undefined);
  await h.store.destroy();
});

test('Tool Chest Highlight preset keeps subject, label and layer when dragging over text', async () => {
  const h = await setup();
  // Save a different default first to confirm the armed preset replaces it rather than leaking through.
  h.tools.setDefaultFromMarkup({
    type: 'highlighter',
    style: { ...DEFAULT_STYLES.highlighter, stroke: '#f97316' },
    subject: 'SavedDefault',
    label: 'OldLabel',
    layer: 'OldLayer',
  });
  h.tools.setTool('highlighter', {
    style: { ...DEFAULT_STYLES.highlighter, stroke: '#22c55e', opacity: 0.45 },
    subject: 'Preset Subject',
    label: 'Preset Label',
    layer: 'Highlights',
  });
  await settle();
  drag(h.tools, [50, 106], [160, 106]);
  const m = h.store.all()[0]!;
  assert.equal(m.type, 'textHighlight');
  assert.equal(m.style.stroke, '#22c55e');
  assert.equal(m.style.opacity, 0.45);
  assert.equal(m.subject, 'Preset Subject');
  assert.equal(m.label, 'Preset Label');
  assert.equal(m.layer, 'Highlights');
  await h.store.destroy();
});

test('Set as Default stores subject, label and layer for general markups, respects overrides, and resets cleanly', async () => {
  const h = await setup();
  h.tools.setTool('rect');
  drag(h.tools, [20, 20], [80, 60]);
  const first = h.store.all()[0]!;
  h.store.update(first.id, { style: { ...first.style, stroke: '#2563eb' }, subject: 'Detail Box', label: 'Note A', layer: 'Markup Layer' });
  h.tools.setDefaultFromMarkup(h.store.get(first.id)!);

  drag(h.tools, [100, 20], [160, 60]);
  const second = h.store.all().at(-1)!;
  assert.equal(second.style.stroke, '#2563eb');
  assert.equal(second.subject, 'Detail Box');
  assert.equal(second.label, 'Note A');
  assert.equal(second.layer, 'Markup Layer');

  // Active layer overrides the saved default layer, and ribbon toolFields override saved defaults.
  h.tools.setActiveLayer('Active Layer');
  h.tools.setToolFields({ subject: 'Override', label: '' });
  drag(h.tools, [200, 20], [260, 60]);
  const third = h.store.all().at(-1)!;
  assert.equal(third.subject, 'Override');
  assert.equal(third.label, undefined);
  assert.equal(third.layer, 'Active Layer');

  // Clearing default metadata leaves new markups without those fields.
  h.tools.setActiveLayer(null);
  h.tools.setTool('rect');
  h.tools.clearDefaultMetadata('rect');
  drag(h.tools, [300, 20], [360, 60]);
  const fourth = h.store.all().at(-1)!;
  assert.equal(fourth.subject, undefined);
  assert.equal(fourth.label, undefined);
  assert.equal(fourth.layer, undefined);

  // Text boxes store their label, not their body text.
  h.tools.setTool('text');
  drag(h.tools, [20, 120], [120, 160]);
  const box = h.store.all().at(-1)!;
  h.store.update(box.id, { text: 'Body text', subject: 'Callout Note', label: 'Category 1', layer: 'Notes' });
  h.tools.setDefaultFromMarkup(h.store.get(box.id)!);
  h.tools.setTool('text');
  drag(h.tools, [140, 120], [240, 160]);
  const nextBox = h.store.all().find((m) => m.type === 'text' && m.id !== box.id)!;
  assert.equal(nextBox.text, undefined);
  assert.equal(nextBox.subject, 'Callout Note');
  assert.equal(nextBox.label, 'Category 1');
  assert.equal(nextBox.layer, 'Notes');
  await h.store.destroy();
});

test('Set as Default stores subject, label, layer and assembly for measurements when the assembly exists', async () => {
  let panelDefaults: { subject?: string; label?: string; assemblyId?: string; assemblyInputs?: Record<string, number> } = {};
  const h = await setup({ measureDefaults: () => panelDefaults });
  const slab: Assembly = { id: 'slab', name: 'Concrete Slab', variables: [{ name: 'Thickness', value: 0.15, unit: 'm' }], items: [] };
  const roof: Assembly = { id: 'roof', name: 'Roof', variables: [], items: [] };
  h.store.setAssemblies([slab, roof]);

  h.tools.setTool('area');
  for (const pt of [[20, 20], [80, 20], [80, 80]] as Point[]) click(h.tools, pt);
  h.tools.finish();
  const first = h.store.all()[0]!;
  h.store.update(first.id, {
    style: { ...first.style, stroke: '#16a34a' },
    subject: 'Slab Takeoff',
    text: 'S1',
    layer: 'Takeoff',
    assemblyId: 'slab',
    assemblyInputs: { Thickness: 0.25 },
  });
  h.tools.setDefaultFromMarkup(h.store.get(first.id)!);

  for (const pt of [[120, 20], [180, 20], [180, 80]] as Point[]) click(h.tools, pt);
  h.tools.finish();
  const second = h.store.all().at(-1)!;
  assert.equal(second.style.stroke, '#16a34a');
  assert.equal(second.subject, 'Slab Takeoff');
  assert.equal(second.text, 'S1');
  assert.equal(second.layer, 'Takeoff');
  assert.equal(second.assemblyId, 'slab');
  assert.deepEqual(second.assemblyInputs, { Thickness: 0.25 });

  // Panel defaults override the saved default assembly without leaking the old assembly's inputs.
  panelDefaults = { assemblyId: 'roof' };
  for (const pt of [[220, 20], [280, 20], [280, 80]] as Point[]) click(h.tools, pt);
  h.tools.finish();
  const third = h.store.all().at(-1)!;
  assert.equal(third.assemblyId, 'roof');
  assert.equal(third.assemblyInputs, undefined);

  // In a document without that assembly, the saved assembly is ignored while subject/label/layer still apply.
  panelDefaults = {};
  h.store.setAssemblies([]);
  for (const pt of [[320, 20], [380, 20], [380, 80]] as Point[]) click(h.tools, pt);
  h.tools.finish();
  const fourth = h.store.all().at(-1)!;
  assert.equal(fourth.subject, 'Slab Takeoff');
  assert.equal(fourth.text, 'S1');
  assert.equal(fourth.layer, 'Takeoff');
  assert.equal(fourth.assemblyId, undefined);
  assert.equal(fourth.assemblyInputs, undefined);
  await h.store.destroy();
});

test('the highlighter marks words under the pointer and draws a stroke everywhere else', async () => {
  const h = await setup();
  h.tools.setTool('highlighter');
  h.tools.setStyle('highlighter', { stroke: '#22c55e', opacity: 0.55 });
  await settle();

  assert.equal(h.tools.hover([50, 106], 0), 'text', 'text cursor over a word');
  assert.equal(h.tools.hover([100, 200], 0), 'crosshair', 'crosshair off the text');
  holdCtrl(true);
  try {
    assert.equal(h.tools.hover([50, 106], 0), 'crosshair', 'Ctrl draws freely, so the cursor is a crosshair on text too');
  } finally {
    holdCtrl(false);
  }
  assert.equal(h.tools.hover([50, 106], 0), 'text');

  drag(h.tools, [50, 106], [160, 106]);
  const text = h.store.all()[0]!;
  assert.equal(text.type, 'textHighlight');
  assert.equal(text.comment, 'GENERAL NOTES');
  assert.equal(text.style.stroke, '#22c55e', 'uses the Highlight colour');
  assert.equal(text.style.opacity, 0.55);
  assert.equal(text.style.width, DEFAULT_STYLES.textHighlight.width, 'a text highlight is not a wide stroke');
  const b = boundsOf(text.points);
  assert.ok(b.x <= 50.5 && b.x + b.w >= 159.5 && b.y <= 101 && b.y + b.h >= 111);

  // Starting off the text stays a stroke, even when the drag ends on a word.
  drag(h.tools, [100, 200], [80, 106]);
  const stroke = h.store.all().find((m) => m.id !== text.id)!;
  assert.equal(stroke.type, 'highlighter');
  assert.equal(stroke.style.stroke, '#22c55e');
  assert.equal(stroke.style.width, DEFAULT_STYLES.highlighter.width);
  assert.ok(stroke.points.length >= 2 && stroke.points[0]![1] === 200);

  h.store.remove([stroke.id]);
  drag(h.tools, [50, 106], [160, 106], { ctrlKey: true });
  const free = h.store.all().find((m) => m.id !== text.id)!;
  assert.equal(free.type, 'highlighter', 'Ctrl draws a stroke over the words');
  assert.ok(free.points.length >= 2 && free.points[0]![1] === 106);

  h.store.undo();
  assert.equal(h.store.get(free.id), undefined, 'the stroke is one undo step');
  assert.ok(h.store.get(text.id), 'the text highlight stays');
  await h.store.destroy();
});

test('a highlight drag that starts before the page text loads still marks the words', async () => {
  const h = await setup();
  let deliver: (words: readonly WordBox[]) => void = () => {};
  h.tools.setTextSource(() => new Promise((resolve) => { deliver = resolve; }));
  h.tools.setTool('highlighter');
  press(h.tools, [50, 106]);
  move(h.tools, [160, 106]);
  assert.equal(h.store.all().length, 0, 'nothing is committed while the words are loading');
  deliver(WORDS);
  await settle();
  release(h.tools, [160, 106]);
  const [m] = h.store.all();
  assert.equal(m?.type, 'textHighlight');
  assert.equal(m?.comment, 'GENERAL NOTES');

  let deliverOff: (words: readonly WordBox[]) => void = () => {};
  h.tools.setTextSource(() => new Promise((resolve) => { deliverOff = resolve; }));
  press(h.tools, [100, 200]);
  move(h.tools, [150, 220]);
  deliverOff(WORDS);
  await settle();
  release(h.tools, [180, 240]);
  const off = h.store.all().find((markup) => markup.id !== m?.id);
  assert.equal(off?.type, 'highlighter', 'a drag that began off the text stays a stroke once the words arrive');
  await h.store.destroy();
});

test('placeCloudPlus writes a grouped cloud and callout in one undo step', async () => {
  const h = await setup();
  const { cloud, callout } = h.tools.placeCloudPlus(0, [[10, 20], [80, 90]], { text: 'Check', subject: 'Cloud+' });
  assert.equal(cloud.type, 'cloud');
  assert.equal(callout.type, 'callout');
  assert.equal(callout.text, 'Check');
  assert.ok(cloud.groupId && cloud.groupId === callout.groupId);
  assert.equal(callout.subject, 'Cloud+');
  assert.equal(h.store.all().length, 2);
  assert.equal(h.created.at(-1)?.id, cloud.id);
  h.store.undo();
  assert.equal(h.store.all().length, 0);
  await h.store.destroy();
});

test('a Cloud+ keeps the grips of its cloud and its callout, and a grip drags only its own markup', async () => {
  const h = await setup();
  const { cloud, callout } = h.tools.placeCloudPlus(0, [[100, 200], [300, 300]]);
  h.tools.setTool('select');
  h.tools.select([cloud.id]); // selecting one member selects the group
  assert.equal(h.tools.getState().selected.size, 2);
  // The cloud's bottom-left corner (a grip neither of the two defining corners).
  drag(h.tools, [100, 300], [80, 320]);
  assert.deepEqual(h.store.get(cloud.id)?.points, [[80, 200], [300, 320]]);
  // The callout's box moved nothing.
  assert.deepEqual(h.store.get(callout.id)?.points, callout.points);
  // A callout's arrow tip is a grip too.
  const tip = callout.points[0]!;
  drag(h.tools, [tip[0], tip[1]], [tip[0] + 10, tip[1] - 10]);
  assert.deepEqual(h.store.get(callout.id)?.points[0], [tip[0] + 10, tip[1] - 10]);
  assert.deepEqual(h.store.get(cloud.id)?.points, [[80, 200], [300, 320]]);
  await h.store.destroy();
});

test('place writes one markup and undo removes it', async () => {
  const h = await setup();
  const placed = h.tools.place('rect', 0, [[10, 20], [80, 90]], { text: 'A' });
  assert.equal(h.store.all().length, 1);
  assert.equal(placed.text, 'A');
  assert.equal(h.store.get(placed.id)?.author, 'Tester');
  assert.equal(h.created.at(-1)?.id, placed.id);
  h.store.undo();
  assert.equal(h.store.all().length, 0);
  await h.store.destroy();
});

test('the Table tool asks for its rows and columns, then places the table as one undo step', async () => {
  const asked: TableDraft[] = [];
  const h = await setup({ onNewTable: (d) => asked.push(d) });
  h.tools.setTool('table');
  drag(h.tools, [100, 200], [400, 320]);
  assert.equal(asked.length, 1, 'asked once');
  assert.equal(h.store.all().length, 0, 'nothing is placed until the size is chosen');
  const m = h.tools.addTable(asked[0]!, 4, 2)!;
  assert.deepEqual([m.table!.rows.length, m.table!.cols.length], [4, 2]);
  assert.deepEqual(boundsOf(m.points), { x: 100, y: 200, w: 300, h: 120 }, 'a dragged box is divided into equal cells');
  assert.deepEqual([...h.tools.getState().selected], [m.id]);
  assert.deepEqual(h.created.map((c) => c.id), [m.id]);
  h.store.undo();
  assert.equal(h.store.all().length, 0);
  await h.store.destroy();
});

test('a click with the Table tool gives each cell a comfortable size, and cancelling places nothing', async () => {
  const asked: TableDraft[] = [];
  const h = await setup({ onNewTable: (d) => asked.push(d) });
  h.tools.setTool('table');
  click(h.tools, [100, 200]);
  assert.equal(asked.length, 1);
  assert.ok(asked[0]!.tiny);
  assert.equal(h.store.all().length, 0, 'closing the dialog leaves nothing behind');
  const m = h.tools.addTable(asked[0]!, 2, 3)!;
  const b = boundsOf(m.points);
  assert.deepEqual([b.x, b.y], [100, 200]);
  assert.ok(b.w > 100 && b.h > 30 && b.w > b.h, 'wider than tall for 3 columns by 2 rows');
  await h.store.destroy();
});

test('double-clicking a table cell edits that cell', async () => {
  const edited: { id: string; row: number; col: number }[] = [];
  const h = await setup({ onEditTableCell: (id, row, col) => edited.push({ id, row, col }) });
  h.tools.setTool('table');
  drag(h.tools, [100, 200], [400, 320]);
  const m = h.store.all()[0]!;
  assert.equal(m.table?.rows.length, 3, 'three by three when nothing asks');
  h.tools.setTool('select');
  h.tools.doubleClick([350, 310], 0);
  assert.deepEqual(edited, [{ id: m.id, row: 2, col: 2 }]);
  await h.store.destroy();
});

/** A drawn 3 by 3 table, 100 wide and 40 tall per cell from (100, 200), selected with the Select tool. */
async function tableHarness(extra: Partial<MarkupToolsOptions> = {}) {
  const h = await setup(extra);
  h.tools.setTool('table');
  drag(h.tools, [100, 200], [400, 320]);
  h.tools.setTool('select');
  const m = h.store.all()[0]!;
  h.tools.select([m.id]);
  return { ...h, id: m.id, table: () => h.store.get(m.id)!.table! };
}

test('a click on a table cell selects that cell, and dragging across cells selects a block', async () => {
  const h = await tableHarness();
  click(h.tools, [250, 300]);
  assert.deepEqual(h.tools.getState().tableCells, { id: h.id, anchor: { row: 2, col: 1 }, focus: { row: 2, col: 1 } });
  drag(h.tools, [150, 220], [250, 260]);
  const sel = h.tools.getState().tableCells!;
  assert.deepEqual([sel.anchor, sel.focus], [{ row: 0, col: 0 }, { row: 1, col: 1 }]);
  assert.deepEqual(h.tools.tableSelection()!.range, { row: 0, col: 0, rowSpan: 2, colSpan: 2 });
  assert.deepEqual(boundsOf(h.store.get(h.id)!.points), { x: 100, y: 200, w: 300, h: 120 }, 'selecting cells does not move the table');
  h.tools.select([]);
  assert.equal(h.tools.getState().tableCells, null, 'deselecting the table drops its cells');
  await h.store.destroy();
});

test('the first press on a table selects it and its cell, and dragging then moves the table', async () => {
  const h = await tableHarness();
  h.tools.select([]);
  drag(h.tools, [150, 220], [170, 240]);
  assert.deepEqual(boundsOf(h.store.get(h.id)!.points), { x: 120, y: 220, w: 300, h: 120 });
  assert.deepEqual(h.tools.getState().tableCells?.anchor, { row: 0, col: 0 });
  await h.store.destroy();
});

test('a selected table moves by its outer edge', async () => {
  const h = await tableHarness();
  drag(h.tools, [100, 250], [130, 250]);
  assert.deepEqual(boundsOf(h.store.get(h.id)!.points), { x: 130, y: 200, w: 300, h: 120 });
  await h.store.destroy();
});

test('dragging a column or row line resizes the cells either side as one undo step', async () => {
  const h = await tableHarness();
  drag(h.tools, [200, 300], [250, 300]);
  assert.deepEqual(tableOfCols(h.table()), [150, 50, 100]);
  drag(h.tools, [350, 280], [350, 250]);
  assert.deepEqual(h.table().rows, [1, 0.25, 1.75]);
  assert.deepEqual(boundsOf(h.store.get(h.id)!.points), { x: 100, y: 200, w: 300, h: 120 }, 'the table keeps its size');
  h.store.undo();
  assert.deepEqual(h.table().rows, [1, 1, 1]);
  assert.deepEqual(tableOfCols(h.table()), [150, 50, 100]);
  await h.store.destroy();
});

test('a line stops short of squashing the cell beside it', async () => {
  const h = await tableHarness();
  drag(h.tools, [200, 300], [999, 300]);
  assert.deepEqual(tableOfCols(h.table()), [196, 4, 100]);
  await h.store.destroy();
});

test('selected cells merge into one and split again', async () => {
  const h = await tableHarness();
  assert.equal(h.tools.canMergeCells(), false, 'no cells are selected yet');
  drag(h.tools, [150, 220], [250, 260]);
  assert.equal(h.tools.canMergeCells(), true);
  assert.equal(h.tools.canSplitCells(), false);
  assert.equal(h.tools.mergeSelectedCells(), true);
  assert.deepEqual(h.table().merges, [{ row: 0, col: 0, rowSpan: 2, colSpan: 2 }]);
  assert.deepEqual(h.tools.getState().tableCells?.focus, { row: 0, col: 0 }, 'the merged cell is what stays selected');
  assert.equal(h.tools.canSplitCells(), true);
  assert.equal(h.tools.canMergeCells(), false, 'one merged cell is already one');
  click(h.tools, [250, 260]);
  assert.deepEqual(h.tools.getState().tableCells?.anchor, { row: 0, col: 0 }, 'any part of a merged cell selects it');
  assert.equal(h.tools.splitSelectedCells(), true);
  assert.equal(h.table().merges, undefined);
  h.store.undo();
  assert.equal(h.table().merges?.length, 1);
  await h.store.destroy();
});

test('typing on a selected cell edits it, and Enter or F2 edit it without replacing its text', async () => {
  const edited: { row: number; col: number; text?: string }[] = [];
  const h = await tableHarness({ onEditTableCell: (_id, row, col, text) => edited.push({ row, col, text }) });
  assert.equal(h.tools.editSelectedCell('x'), false, 'no cell is selected until one is clicked');
  click(h.tools, [350, 220]);
  assert.equal(h.tools.editSelectedCell('q'), true);
  assert.equal(h.tools.editSelectedCell(), true);
  assert.deepEqual(edited.slice(-2), [{ row: 0, col: 2, text: 'q' }, { row: 0, col: 2, text: undefined }]);
  await h.store.destroy();
});

test('a locked table lets its cells be selected but not merged or resized', async () => {
  const h = await tableHarness();
  h.store.update(h.id, { locked: true });
  drag(h.tools, [150, 220], [250, 260]);
  assert.equal(h.tools.mergeSelectedCells(), false);
  drag(h.tools, [200, 300], [250, 300]);
  assert.deepEqual(h.table().cols, [1, 1, 1]);
  await h.store.destroy();
});

const tableOfCols = (t: { cols: number[] }) => t.cols.map((n) => Math.round((n / t.cols.reduce((a, b) => a + b, 0)) * 300));

test('font settings go to the selected cells only, as in a spreadsheet', async () => {
  const h = await tableHarness();
  const before = h.store.get(h.id)!.style;
  drag(h.tools, [150, 220], [250, 260]);
  h.tools.applyCellStyle({ fontSize: 22, bold: true, textColor: '#ff0000', fill: '#ffff00' });
  const formats = h.table().formats!;
  assert.deepEqual(Object.keys(formats).sort(), ['0,0', '0,1', '1,0', '1,1']);
  assert.deepEqual(formats['1,1'], { fontSize: 22, bold: true, textColor: '#ff0000', fill: '#ffff00' });
  assert.deepEqual(h.store.get(h.id)!.style, before, 'the table itself is unchanged');
  assert.equal(h.tools.selectedCellStyle()!.fontSize, 22, 'the controls show the selected cell');
  h.store.undo();
  assert.equal(h.table().formats, undefined);
  await h.store.destroy();
});

test('the toolbar font controls follow the selected cells and leave the tool defaults alone', async () => {
  const h = await tableHarness();
  const defaults = h.tools.getState().styles.table;
  const size = h.store.get(h.id)!.style.fontSize;
  click(h.tools, [250, 300]);
  h.tools.setStyle('table', { fontFamily: 'serif', fontSize: 30 });
  assert.deepEqual(h.table().formats, { '2,1': { fontFamily: 'serif', fontSize: 30 } });
  assert.equal(h.store.get(h.id)!.style.fontSize, size, 'the table keeps its own size');
  assert.deepEqual(h.tools.getState().styles.table, defaults);
  await h.store.destroy();
});

test('a text setting for the whole table takes it off cells that had their own, and cell formatting can be cleared', async () => {
  const h = await tableHarness();
  click(h.tools, [250, 300]);
  h.tools.applyCellStyle({ fontSize: 30, fill: '#eeeeee' });
  h.tools.applyStyle([h.id], { fontSize: 9 });
  assert.deepEqual(h.table().formats, { '2,1': { fill: '#eeeeee' } }, 'its size goes, its background stays');
  assert.equal(h.store.get(h.id)!.style.fontSize, 9);
  h.tools.clearCellFormatting();
  assert.equal(h.table().formats, undefined);
  await h.store.destroy();
});

test('cells of a locked table cannot be formatted', async () => {
  const h = await tableHarness();
  click(h.tools, [250, 300]);
  h.store.update(h.id, { locked: true });
  h.tools.applyCellStyle({ bold: true });
  assert.equal(h.table().formats, undefined);
  await h.store.destroy();
});

test('drawing snaps to every corner and side middle of a box, and to a circle centre', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // (100, 200) to (260, 300)
  arm(h, 'ellipse');
  drag(h.tools, [300, 200], [400, 300]); // centre (350, 250)
  h.tools.setTool('line');
  // Pressed a little off the top-right corner, the right side's middle and the circle's centre.
  drag(h.tools, [262, 198], [258, 252]);
  drag(h.tools, [180, 302], [352, 248]);
  const lines = h.store.all().filter((m) => m.type === 'line');
  assert.deepEqual(lines[0]!.points, [[260, 200], [260, 250]]);
  assert.deepEqual(lines[1]!.points, [[180, 300], [350, 250]]);
  await h.store.destroy();
});

test("a length's text drags off the line (taking the line with it), along it, and turns", async () => {
  const h = await setup();
  arm(h, 'length');
  click(h.tools, [100, 200]);
  click(h.tools, [260, 200]);
  const [m] = h.store.all();
  h.tools.setTool('select');
  h.tools.select([m!.id]);
  // The text sits on the middle of the line; drag it 30 up and 100 right, past the end.
  drag(h.tools, [180, 200], [280, 170]);
  let style = h.store.get(m!.id)!.style;
  assert.equal(style.leader, -30, 'the dimension line moved out with the text');
  assert.equal(style.labelOffset, 100, 'slid along past the end');
  // Its turn knob sits above it; pointing right turns it a quarter.
  const knob: Point = [280, 170 - 7 - 14];
  drag(h.tools, knob, [320, 170]);
  style = h.store.get(m!.id)!.style;
  assert.equal(style.labelRotation, 90);
  h.store.undo();
  assert.equal(h.store.get(m!.id)!.style.labelRotation, undefined, 'turn undone');
  await h.store.destroy();
});

const rest = () => new Promise((r) => setTimeout(r, 450));

test('object snap tracking: rest on a corner, move away, and the point lines up with it', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // (100, 200) to (260, 300)
  h.tools.setTool('line');
  // Rest on the top-right corner until it is picked up.
  h.tools.hover([261, 201], 0);
  await rest();
  // Well below it, a little to the side: the line starts straight under the corner.
  drag(h.tools, [263, 420], [400, 420]);
  const line = h.store.all().find((m) => m.type === 'line')!;
  assert.deepEqual(line.points[0], [260, 420]);
  await h.store.destroy();
});

test('two picked-up points line the pointer up with both at once, and polar tracking follows angles', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // (100, 200) to (260, 300)
  arm(h, 'line');
  drag(h.tools, [400, 100], [450, 150]);
  arm(h, 'length');
  h.tools.hover([100, 200], 0);
  await rest();
  h.tools.hover([450, 150], 0);
  await rest();
  // Under the line's end and level with the box's corner.
  click(h.tools, [447, 204]);
  const g = h.tools.getState().measuring;
  assert.ok(g, 'measuring');
  // Polar tracking (45° steps) from that point: up and to the right.
  settings.set({ polarTracking: true, polarAngle: 45 });
  try {
    click(h.tools, [530, 122]);
  } finally {
    settings.set({ polarTracking: false });
  }
  const length = h.store.all().find((m) => m.type === 'length')!;
  assert.deepEqual(length.points[0], [450, 200]);
  const [a, b] = length.points as [Point, Point];
  assert.ok(Math.abs(b[0] - a[0] + (b[1] - a[1])) < 1e-6, `at 45°: ${JSON.stringify(b)}`);
  await h.store.destroy();
});

test('Scale to Length: two points on a markup are made a typed length, or the length between two picked points', async () => {
  const asked: Point[][] = [];
  const h = await setup({ onScaleToLength: (_page, points) => asked.push(points) });
  await drawWith(h, 'rect'); // (100, 200) to (260, 300)
  const [m] = h.store.all();
  h.tools.setTool('scaleLength');
  // Nothing selected: the first click picks the markup.
  click(h.tools, [100, 250]);
  assert.deepEqual(h.tools.getState().selected, new Set([m!.id]));
  // The reference: the box's top edge, from its left end (which stays put).
  click(h.tools, [101, 201]);
  click(h.tools, [259, 199]);
  assert.deepEqual(asked, [[[100, 200], [260, 200]]], 'asked for the new length');
  h.tools.scaleSelectionBy(0.5);
  assert.deepEqual(h.store.get(m!.id)!.points, [[100, 200], [180, 250]]);
  assert.equal(h.tools.getState().tool, 'select');
  h.store.undo();
  assert.deepEqual(h.store.get(m!.id)!.points, [[100, 200], [260, 300]], 'one undo step');

  // Picking the new length on the page: twice as long as the reference.
  h.tools.setTool('scaleLength');
  click(h.tools, [101, 201]);
  click(h.tools, [259, 199]);
  h.tools.pickScaleTarget();
  click(h.tools, [0, 500]);
  click(h.tools, [320, 500]);
  assert.deepEqual(h.store.get(m!.id)!.points, [[100, 200], [420, 400]]);
  await h.store.destroy();
});

test('Scale to Length and measuring ask for a page scale first on a page without one', async () => {
  const needed: string[] = [];
  const asked: Point[][] = [];
  const h = await setup({ onScaleRequired: (page, tool) => needed.push(`${page}:${tool}`), onScaleToLength: (_page, points) => asked.push(points) });
  await drawWith(h, 'rect'); // (100, 200) to (260, 300)
  const [m] = h.store.all();
  h.tools.select([m!.id]);
  h.tools.setTool('scaleLength');
  click(h.tools, [101, 201]);
  click(h.tools, [259, 199]);
  assert.deepEqual(asked, [], 'no scaling without a scale');
  h.tools.setTool('length');
  click(h.tools, [0, 0]);
  click(h.tools, [100, 0]);
  assert.equal(h.store.all().filter((s) => s.type === 'length').length, 0, 'nothing measured');
  assert.deepEqual(needed, ['0:scaleLength', '0:scaleLength', '0:length', '0:length']);
  assert.equal(h.tools.getState().tool, 'length', 'the tool stays armed');
  // Angles and counts have no length, so they need no scale.
  h.tools.setTool('count');
  click(h.tools, [50, 50]);
  assert.equal(needed.length, 4);

  // With the page's scale set, both work.
  h.store.setScale([0], { metersPerPoint: 0.01, unit: 'm', label: '1:100' } as Parameters<typeof h.store.setScale>[1]);
  h.tools.setTool('length');
  click(h.tools, [0, 0]);
  click(h.tools, [100, 0]);
  assert.equal(h.store.all().filter((s) => s.type === 'length').length, 1, 'measured');
  h.tools.select([m!.id]);
  h.tools.setTool('scaleLength');
  click(h.tools, [101, 201]);
  click(h.tools, [259, 199]);
  assert.equal(asked.length, 1, 'asked for the new length');
  assert.equal(needed.length, 4);
  await h.store.destroy();
});

test('Offset: picks a markup with nothing selected, then makes copies at a typed distance on the clicked side', async () => {
  const h = await setup();
  await drawWith(h, 'rect'); // (100, 200) to (260, 300)
  const [m] = h.store.all();
  h.tools.select([]);
  h.tools.setTool('offset');
  assert.equal(h.tools.getState().painterSource, null);
  click(h.tools, [100, 250]);
  assert.equal(h.tools.getState().painterSource?.id, m!.id, 'the click picked the box');

  // A unit-free typed distance is in the page's units: three copies outward, each 2 units further.
  const scale = h.store.scaleFor(0);
  const step = (METERS_PER_UNIT[scale.unit] / scale.metersPerPoint) * 2;
  settings.set({ offsetDistance: '2', offsetCount: 3 });
  try {
    click(h.tools, [300, 250]);
    const copies = h.store.all().filter((x) => x.id !== m!.id);
    assert.equal(copies.length, 3);
    const lefts = copies.map((c) => boundsOf(c.points).x).sort((a, b) => b - a);
    lefts.forEach((x, k) => assert.ok(Math.abs(x - (100 - step * (k + 1))) < 1e-6));
    assert.equal(h.tools.getState().tool, 'offset', 'the tool stays on for the next pick');
    assert.equal(h.tools.getState().painterSource, null);
    h.store.undo();
    assert.equal(h.store.all().length, 1, 'one undo step');
  } finally {
    settings.set({ offsetDistance: '', offsetCount: 1 });
  }

  // No distance: the copy goes through the clicked point, here inside the box.
  click(h.tools, [100, 250]);
  click(h.tools, [120, 250]);
  const inner = h.store.all().find((x) => x.id !== m!.id)!;
  assert.deepEqual(inner.points, [[120, 220], [240, 280]]);
});

/** Puts a markup on page 1 directly, as if drawn. */
function put(h: Harness, type: MarkupType, points: Point[], extra: Partial<Markup> = {}): Markup {
  const m: Markup = { id: crypto.randomUUID(), type, pageIndex: 0, points, style: { ...DEFAULT_STYLES[type] }, status: 'none', author: 'Tester', createdAt: 0, modifiedAt: 0, ...extra };
  h.store.add(m);
  return h.store.get(m.id)!;
}

test('box selection: left to right takes only what it encloses, right to left everything it touches', async () => {
  const h = await setup();
  const area = put(h, 'area', [[100, 100], [300, 100], [300, 300], [100, 300]]);
  const small = put(h, 'rect', [[400, 100], [420, 120]]);
  const far = put(h, 'rect', [[500, 500], [540, 540]]);
  h.tools.setTool('select');
  // Over the right half of the area, crossing its right edge.
  drag(h.tools, [250, 80], [330, 320]);
  assert.deepEqual([...h.tools.getState().selected], [], 'window: the area is only partly inside');
  h.tools.select([]);
  drag(h.tools, [330, 80], [250, 320]);
  assert.deepEqual([...h.tools.getState().selected], [area.id], 'crossing: one edge of the area is enough');
  h.tools.select([]);
  // Wholly inside the dragged box, in either direction.
  drag(h.tools, [380, 80], [440, 140]);
  assert.deepEqual([...h.tools.getState().selected], [small.id], 'window: a markup inside the box');
  h.tools.select([]);
  drag(h.tools, [450, 450], [600, 600]);
  assert.deepEqual([...h.tools.getState().selected], [far.id]);
  await h.store.destroy();
});

test('lasso: takes markups it encloses or crosses, not ones only near its bounding box', async () => {
  const h = await setup();
  const line = put(h, 'polyline', [[100, 100], [400, 100], [400, 400]]);
  const corner = put(h, 'polyline', [[100, 500], [100, 700], [300, 700]]);
  h.tools.setTool('lasso');
  // A small loop around a stretch of the first line's middle, touching neither end.
  const loop: Point[] = [[240, 60], [290, 60], [290, 140], [240, 140], [240, 60]];
  press(h.tools, loop[0]!);
  for (const p of loop.slice(1)) move(h.tools, p);
  release(h.tools, loop.at(-1)!);
  assert.deepEqual([...h.tools.getState().selected], [line.id]);
  h.tools.select([]);
  // Inside the corner's bounding box, clear of its lines.
  const inner: Point[] = [[180, 560], [260, 560], [260, 640], [180, 640], [180, 560]];
  press(h.tools, inner[0]!);
  for (const p of inner.slice(1)) move(h.tools, p);
  release(h.tools, inner.at(-1)!);
  assert.deepEqual([...h.tools.getState().selected], [], `${corner.id} is only near`);
  await h.store.destroy();
});

test('Shift on a box selection adds to what is selected', async () => {
  const h = await setup();
  const a = put(h, 'rect', [[100, 100], [140, 140]]);
  const b = put(h, 'rect', [[300, 100], [340, 140]]);
  h.tools.setTool('select');
  drag(h.tools, [80, 80], [160, 160]);
  drag(h.tools, [360, 160], [280, 80], { shiftKey: true });
  assert.deepEqual([...h.tools.getState().selected].sort(), [a.id, b.id].sort());
  await h.store.destroy();
});

test('Trim and Extend: cut a line at the lines crossing it, or carry it on to the next', async () => {
  const h = await setup();
  const line = put(h, 'line', [[0, 300], [400, 300]]);
  put(h, 'line', [[100, 200], [100, 400]]);
  put(h, 'line', [[300, 200], [300, 400]]);
  h.tools.setTool('trim');
  click(h.tools, [200, 301]);
  const pieces = h.store.all().filter((m) => m.points.every(([, y]) => y === 300));
  assert.deepEqual(pieces.map((m) => m.points).sort((a, b) => a[0]![0] - b[0]![0]), [[[0, 300], [100, 300]], [[300, 300], [400, 300]]]);
  assert.equal(h.tools.getState().tool, 'trim', 'stays on for the next cut');
  h.store.undo();
  assert.deepEqual(h.store.get(line.id)!.points, [[0, 300], [400, 300]], 'one undo step');

  // Clicking where nothing crosses says so and changes nothing.
  const short = put(h, 'line', [[150, 500], [250, 500]]);
  click(h.tools, [200, 500]);
  assert.match(h.tools.getState().cad?.error ?? '', /Nothing crosses/);
  h.tools.setTool('extend');
  click(h.tools, [245, 500]);
  assert.match(h.tools.getState().cad?.error ?? '', /Nothing lies ahead/);
  const stub = put(h, 'line', [[150, 250], [250, 250]]);
  click(h.tools, [245, 250]);
  assert.deepEqual(h.store.get(stub.id)!.points, [[150, 250], [300, 250]]);
  assert.ok(h.store.get(short.id));
});

test('Fillet: two lines meet at their corner, rounded by an arc when a radius is set', async () => {
  const h = await setup();
  const a = put(h, 'line', [[100, 100], [180, 100]]);
  const b = put(h, 'line', [[200, 200], [200, 120]]);
  h.tools.setTool('fillet');
  click(h.tools, [140, 100]);
  assert.equal(h.tools.getState().cad?.picks, 1);
  click(h.tools, [200, 160]);
  assert.deepEqual(h.store.get(a.id)!.points, [[100, 100], [200, 100]]);
  assert.deepEqual(h.store.get(b.id)!.points, [[200, 200], [200, 100]]);
  h.store.undo();
  settings.set({ filletRadius: '20' });
  try {
    // A unit-free radius is in the page's units; make it 20 pt whatever they are.
    const scale = h.store.scaleFor(0);
    settings.set({ filletRadius: String((20 * scale.metersPerPoint) / METERS_PER_UNIT[scale.unit]) });
    click(h.tools, [140, 100]);
    click(h.tools, [200, 160]);
    const arc = h.store.all().find((m) => m.type === 'arc')!;
    assert.ok(arc, 'an arc joins them');
    assert.ok(Math.abs(h.store.get(a.id)!.points[1]![0] - 180) < 1e-6);
    assert.ok(Math.abs(h.store.get(b.id)!.points[1]![1] - 120) < 1e-6);
  } finally {
    settings.set({ filletRadius: '' });
  }
});

test('Mirror copies the selection across a picked line; Escape steps back before leaving', async () => {
  const h = await setup();
  const r = put(h, 'polyline', [[100, 100], [150, 120], [120, 160]]);
  h.tools.setTool('mirror');
  // Nothing selected: the first click picks what to mirror.
  click(h.tools, [125, 110]);
  assert.deepEqual(h.tools.getState().selected, new Set([r.id]));
  click(h.tools, [200, 0]);
  h.tools.cancel();
  assert.equal(h.tools.getState().cad?.picks, 0, 'Escape dropped the first point');
  assert.equal(h.tools.getState().tool, 'mirror');
  click(h.tools, [200, 0]);
  click(h.tools, [200, 500]);
  const copy = h.store.all().find((m) => m.id !== r.id)!;
  assert.deepEqual(copy.points, [[300, 100], [250, 120], [280, 160]]);
  assert.equal(h.tools.getState().tool, 'select');
  assert.ok(h.tools.getState().selected.has(copy.id));
});

test('Rotate by a typed angle, Polar Array round a centre, Divide into a count', async () => {
  const h = await setup();
  const l = put(h, 'line', [[100, 100], [200, 100]]);
  h.tools.select([l.id]);
  settings.set({ rotateAngle: '90' });
  try {
    h.tools.setTool('rotateRef');
    click(h.tools, [100, 100]);
    // Counter-clockwise on paper: the far end goes up the page.
    const pts = h.store.get(l.id)!.points;
    assert.ok(Math.abs(pts[1]![0] - 100) < 1e-6 && Math.abs(pts[1]![1] - 0) < 1e-6);
  } finally {
    settings.set({ rotateAngle: '' });
  }
  h.tools.select([l.id]);
  settings.set({ arrayCount: 4, arrayAngle: 360 });
  h.tools.setTool('arrayPolar');
  click(h.tools, [100, 100]);
  assert.equal(h.store.all().filter((m) => m.type === 'line').length, 4);

  h.tools.setTool('divide');
  settings.set({ divideCount: 5 });
  try {
    const path = put(h, 'polyline', [[0, 600], [500, 600]]);
    click(h.tools, [250, 600]);
    const count = h.store.all().find((m) => m.type === 'count')!;
    assert.deepEqual(count.points, [[100, 600], [200, 600], [300, 600], [400, 600]]);
    assert.ok(h.store.get(path.id));
  } finally {
    settings.set({ divideCount: 4 });
  }
});

test('Stretch moves the points inside a crossing window', async () => {
  const h = await setup();
  const pl = put(h, 'polyline', [[100, 100], [200, 100], [200, 200]]);
  const box = put(h, 'rect', [[300, 100], [400, 200]]);
  h.tools.setTool('stretch');
  click(h.tools, [180, 80]);
  click(h.tools, [420, 220]);
  click(h.tools, [0, 0]);
  click(h.tools, [10, 0]);
  assert.deepEqual(h.store.get(pl.id)!.points, [[100, 100], [210, 100], [210, 200]]);
  assert.deepEqual(h.store.get(box.id)!.points, [[310, 100], [410, 200]], 'the box inside moved whole');
});

test('Join chains touching lines into a polyline or polygon; Explode splits it back into lines', async () => {
  const h = await setup();
  const a = put(h, 'line', [[0, 0], [100, 0]]);
  const b = put(h, 'line', [[100, 100], [100, 0]]);
  const c = put(h, 'polyline', [[100, 100], [0, 100], [0, 0]]);
  h.tools.select([a.id, b.id, c.id]);
  assert.equal(h.tools.joinSelected(), true);
  const all = h.store.all();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.type, 'polygon');
  assert.deepEqual(all[0]!.points, [[0, 0], [100, 0], [100, 100], [0, 100]]);
  assert.equal(h.tools.explodeSelected(), true);
  const lines = h.store.all();
  assert.equal(lines.length, 4);
  assert.ok(lines.every((m) => m.type === 'line' && m.points.length === 2));
  h.store.undo();
  assert.equal(h.store.all().length, 1, 'one undo step');
  // Lengths join into a measurement.
  const l1 = put(h, 'length', [[0, 300], [50, 300]]);
  const l2 = put(h, 'length', [[50, 300], [50, 350]]);
  h.tools.select([l1.id, l2.id]);
  h.tools.joinSelected();
  assert.equal(h.store.get(l1.id)!.type, 'polylength');
  assert.equal(h.store.get(l2.id), undefined);
});

test('Move and Copy by base point; Scale by a typed factor', async () => {
  const h = await setup();
  const l = put(h, 'line', [[100, 100], [200, 100]]);
  h.tools.select([l.id]);
  h.tools.setTool('move');
  click(h.tools, [100, 100]);
  click(h.tools, [150, 130]);
  assert.deepEqual(h.store.get(l.id)!.points, [[150, 130], [250, 130]]);
  assert.equal(h.tools.getState().tool, 'select');

  // Copy stays on from the same base, placing one copy per click.
  h.tools.setTool('copy');
  click(h.tools, [150, 130]);
  click(h.tools, [150, 200]);
  click(h.tools, [150, 300]);
  const copies = h.store.all().filter((m) => m.id !== l.id);
  assert.deepEqual(copies.map((m) => m.points[0]), [[150, 200], [150, 300]]);
  assert.deepEqual(h.tools.getState().selected, new Set([l.id]), 'the original stays selected');

  h.tools.setTool('scale');
  settings.set({ scaleFactor: '2' });
  try {
    click(h.tools, [150, 130]);
    assert.deepEqual(h.store.get(l.id)!.points, [[150, 130], [350, 130]]);
  } finally {
    settings.set({ scaleFactor: '' });
  }
});

test('Select Similar, Reverse and Convert to Cloud', async () => {
  const h = await setup();
  const a = put(h, 'arrow', [[0, 0], [10, 0]]);
  const b = put(h, 'arrow', [[0, 20], [10, 20]]);
  put(h, 'line', [[0, 40], [10, 40]]);
  const green = put(h, 'arrow', [[0, 60], [10, 60]], { style: { ...DEFAULT_STYLES.arrow, stroke: '#00ff00' } });
  h.tools.select([a.id]);
  h.tools.selectSimilar();
  assert.deepEqual(h.tools.getState().selected, new Set([a.id, b.id]), 'same type and colour only');
  assert.ok(!h.tools.getState().selected.has(green.id));

  h.tools.select([a.id]);
  assert.equal(h.tools.reverseSelected(), true);
  const rev = h.store.get(a.id)!;
  assert.deepEqual(rev.points, [[10, 0], [0, 0]]);
  assert.equal(rev.style.startCap, 'filledArrow');

  const poly = put(h, 'polygon', [[0, 100], [50, 100], [25, 150]]);
  const box = put(h, 'rect', [[100, 100], [150, 150]]);
  h.tools.select([poly.id, box.id]);
  assert.equal(h.tools.convertToCloud(), true);
  assert.equal(h.store.get(poly.id)!.type, 'polygonCloud');
  assert.equal(h.store.get(box.id)!.type, 'cloud');
  assert.ok(h.store.get(box.id)!.style.arcRadius! > 0);
  h.store.undo();
  assert.equal(h.store.get(poly.id)!.type, 'polygon', 'one undo step');
});

test('a Modify tool finishing clears its snap marker and tracking', async () => {
  const h = await setup();
  const l = put(h, 'line', [[100, 100], [200, 100]]);
  put(h, 'line', [[300, 300], [400, 300]]);
  h.tools.setSnap(true);
  h.tools.select([l.id]);
  h.tools.setTool('mirror');
  const internals = h.tools as unknown as { snapHit: unknown; tracking: { points: unknown[] }; tracked: unknown };
  click(h.tools, [100, 150]);
  // Hovering near an endpoint snaps to it.
  h.tools.hover([301, 301] as never, 0);
  assert.ok(internals.snapHit, 'snapped while picking');
  click(h.tools, [301, 301]);
  assert.equal(h.tools.getState().tool, 'select');
  assert.equal(internals.snapHit, null);
  assert.equal(internals.tracked, null);
  assert.equal(internals.tracking.points.length, 0);
});

test('Scale to Length handing back to Select clears its snap marker', async () => {
  const h = await setup();
  const l = put(h, 'line', [[100, 100], [200, 100]]);
  put(h, 'line', [[300, 300], [400, 300]]);
  h.tools.setSnap(true);
  h.tools.select([l.id]);
  h.tools.setTool('scaleLength');
  const internals = h.tools as unknown as { snapHit: unknown };
  click(h.tools, [100, 100]);
  click(h.tools, [200, 100]);
  h.tools.pickScaleTarget();
  click(h.tools, [300, 300]);
  h.tools.hover([399, 301] as never, 0);
  assert.ok(internals.snapHit, 'snapped to the end');
  // Finishing happens on the click, with no pointer move after it to redraw the marker away.
  click(h.tools, [399, 301]);
  assert.equal(h.tools.getState().tool, 'select');
  assert.equal(internals.snapHit, null);
});

test('the markup a tool would pick is highlighted under the pointer', async () => {
  const h = await setup();
  const l = put(h, 'line', [[100, 100], [200, 100]]);
  const box = put(h, 'rect', [[300, 300], [400, 400]]);
  const picked = () => (h.tools as unknown as { pickIds: string[] }).pickIds;
  h.tools.setTool('trim');
  h.tools.hover([150, 101] as never, 0);
  assert.deepEqual(picked(), [l.id], 'a line Trim can cut');
  h.tools.hover([300, 350] as never, 0);
  assert.deepEqual(picked(), [], 'a rectangle is not something Trim cuts');
  h.tools.setTool('divide');
  h.tools.hover([300, 350] as never, 0);
  assert.deepEqual(picked(), [box.id], 'but Divide can mark along it');
  // Mirror with nothing selected picks a markup; once one is selected it picks points instead.
  h.tools.setTool('mirror');
  h.tools.hover([150, 101] as never, 0);
  assert.deepEqual(picked(), [l.id]);
  click(h.tools, [150, 101]);
  h.tools.hover([150, 101] as never, 0);
  assert.deepEqual(picked(), []);
  h.tools.select([]);
  h.tools.setTool('offset');
  h.tools.hover([350, 300] as never, 0);
  assert.deepEqual(picked(), [box.id]);
  h.tools.hover(null, 0);
  assert.deepEqual(picked(), [], 'leaving the page clears it');
});

test('a connector segment drags across, as in Visio; bends are added and taken out; each is one undo step', async () => {
  const h = await setup();
  const shape = (id: string, x: number, y: number): Markup => ({ id, type: 'flowShape', flowShape: 'process', pageIndex: 0, points: [[x, y], [x + 100, y + 50]], style: { ...DEFAULT_STYLES.flowShape }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 });
  h.store.add(shape('a', 0, 0));
  h.store.add(shape('b', 300, 200));
  h.store.add({ id: 'c', type: 'connector', pageIndex: 0, points: [[100, 25], [300, 225]], style: { ...DEFAULT_STYLES.connector }, status: 'none', author: 'Tester', createdAt: 2, modifiedAt: 2 });
  // Gluing it routes it: across, down at the middle, across.
  h.store.update('c', { connect: { from: { id: 'a', side: 'right' }, to: { id: 'b', side: 'left' }, route: 'elbow' } });
  const auto = h.store.get('c')!.points;
  assert.equal(auto.length, 4);
  h.tools.setTool('select');
  h.tools.select(['c']);
  h.store.checkpoint();
  // The handle is in the middle of the down segment; drag it to x = 140.
  const handle: Point = [auto[1]![0], (auto[1]![1] + auto[2]![1]) / 2];
  drag(h.tools, handle, [140, handle[1] + 30]);
  let c = h.store.get('c')!;
  assert.deepEqual(c.points, [[100, 25], [140, 25], [140, 225], [300, 225]]);
  assert.deepEqual(c.connect?.bends, { first: 'h', mids: [40] });
  // Moving b keeps the hand-set segment where it was.
  h.store.checkpoint();
  h.store.update('b', { points: [[300, 260], [400, 310]] });
  assert.deepEqual(h.store.get('c')!.points, [[100, 25], [140, 25], [140, 285], [300, 285]]);
  // A plain double-click is for the connector's text; Ctrl+double-click on the first segment adds a bend there.
  h.store.checkpoint();
  holdCtrl(true);
  h.tools.doubleClick([120, 25], 0);
  holdCtrl(false);
  c = h.store.get('c')!;
  assert.deepEqual(c.connect?.bends, { first: 'h', mids: [20, 0, 40] });
  // Its new across segment drags down into a step (the upright beside it has no length yet).
  h.store.checkpoint();
  drag(h.tools, [130, 25], [130, 60]);
  assert.deepEqual(h.store.get('c')!.points, [[100, 25], [120, 25], [120, 60], [140, 60], [140, 285], [300, 285]]);
  // Alt-click on the step's handle takes it out again.
  h.store.checkpoint();
  press(h.tools, [130, 60], { altKey: true });
  release(h.tools, [130, 60], { altKey: true });
  assert.deepEqual(h.store.get('c')!.connect?.bends, { first: 'h', mids: [20] });
  // One undo step each: the removal, the step, the bend, b's move, then the drag.
  h.store.undo();
  assert.equal(h.store.get('c')!.points.length, 6);
  h.store.undo();
  assert.deepEqual(h.store.get('c')!.connect?.bends, { first: 'h', mids: [20, 0, 40] });
  h.store.undo();
  h.store.undo();
  assert.deepEqual(h.store.get('c')!.connect?.bends, { first: 'h', mids: [40] });
  h.store.undo();
  assert.equal(h.store.get('c')!.connect?.bends, undefined);
  // Set on its own from the menu: straight, then back, then the hand-set route dropped.
  h.tools.setRouteOf('c', 'straight');
  assert.equal(h.store.get('c')!.points.length, 2);
  h.tools.setRouteOf('c', 'elbow');
  h.tools.setRouteOf('c', 'reset');
  assert.equal(h.store.get('c')!.connect?.bends, undefined);
});

test('a connector end dragged onto another shape drops the route set by hand', async () => {
  const h = await setup();
  const shape = (id: string, x: number, y: number): Markup => ({ id, type: 'flowShape', flowShape: 'process', pageIndex: 0, points: [[x, y], [x + 100, y + 50]], style: { ...DEFAULT_STYLES.flowShape }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 });
  h.store.add(shape('a', 0, 0));
  h.store.add(shape('b', 300, 200));
  h.store.add(shape('c', 300, 400));
  h.store.add({ id: 'k', type: 'connector', pageIndex: 0, points: [[100, 25], [300, 225]], style: { ...DEFAULT_STYLES.connector }, status: 'none', author: 'Tester', createdAt: 2, modifiedAt: 2 });
  h.store.update('k', { connect: { from: { id: 'a', side: 'right' }, to: { id: 'b', side: 'left' }, route: 'elbow', bends: { first: 'h', mids: [40] } } });
  assert.deepEqual(h.store.get('k')!.connect?.bends, { first: 'h', mids: [40] });
  h.tools.setTool('select');
  h.tools.select(['k']);
  const end = h.store.get('k')!.points.at(-1)!;
  drag(h.tools, end, [350, 425]);
  const k = h.store.get('k')!;
  assert.equal(k.connect?.to?.id, 'c');
  assert.equal(k.connect?.bends, undefined);
});

test('Connect Shapes reads shapes in one column top to bottom, even when clicks left them a hair apart', async () => {
  const h = await setup();
  // A, then B to its right, then C under B: placed by clicks, so C's x is a hundred-thousandth off B's.
  const shape = (id: string, x: number, y: number): Markup => ({ id, type: 'flowShape', flowShape: 'process', pageIndex: 0, points: [[x - 60, y - 30], [x + 60, y + 30]], style: { ...DEFAULT_STYLES.flowShape }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 });
  h.store.add(shape('a', 200, 200));
  h.store.add(shape('b', 450.00002, 200));
  h.store.add(shape('c', 450.00001, 400));
  h.tools.setTool('select');
  h.tools.select(['a', 'b', 'c']);
  // Spread more across (250) than down (200): left to right, and B before C, the one beneath it.
  assert.equal(h.tools.connectSelected(), 2);
  const joins = h.store.all().filter((m) => m.type === 'connector').map((m) => `${m.connect?.from?.id}>${m.connect?.to?.id}`);
  assert.deepEqual(joins.sort(), ['a>b', 'b>c']);
});

test('Connect Shapes: shapes less than a point apart are in line, a point apart or more are not', async () => {
  const shape = (id: string, x: number, y: number): Markup => ({ id, type: 'flowShape', flowShape: 'process', pageIndex: 0, points: [[x - 60, y - 30], [x + 60, y + 30]], style: { ...DEFAULT_STYLES.flowShape }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 });
  const joins = async (dy: number) => {
    const h = await setup();
    // Spread down (300) beats spread across (50), so rows run top to bottom and x breaks ties in a row.
    h.store.add(shape('a', 100, 100));
    h.store.add(shape('b', 50, 100 + dy));
    h.store.add(shape('c', 100, 400));
    h.tools.setTool('select');
    h.tools.select(['a', 'b', 'c']);
    h.tools.connectSelected();
    return h.store.all().filter((m) => m.type === 'connector').map((m) => `${m.connect?.from?.id}>${m.connect?.to?.id}`).sort();
  };
  // b is 0.5 below a: in line, so the left one (b) comes first.
  assert.deepEqual(await joins(0.5), ['a>c', 'b>a']);
  // b is a full point below a: a real row apart, so a is first.
  assert.deepEqual(await joins(1), ['a>b', 'b>c']);
});

test('Area, Volume and Perimeter: dragging makes a four-point rectangle in one motion and keeps the tool', async () => {
  for (const type of ['area', 'volume', 'perimeter'] as const) {
    const h = await setup();
    h.tools.setTool(type);
    drag(h.tools, [100, 100], [300, 250]);
    const [m] = h.store.all();
    assert.equal(m?.type, type);
    assert.deepEqual(m?.points, [[100, 100], [300, 100], [300, 250], [100, 250]]);
    assert.equal(h.tools.getState().tool, type, 'still armed');
    assert.equal(h.tools.inProgress, false);
    // Dragging up and to the left gives the same kind of rectangle.
    drag(h.tools, [500, 500], [400, 450]);
    assert.equal(h.store.all()[1]?.points.length, 4);
    await h.store.destroy();
  }
});

test('Area: a small movement still starts a polygon point by point', async () => {
  const h = await setup();
  h.tools.setTool('area');
  drag(h.tools, [100, 100], [102, 101]);
  assert.equal(h.store.all().length, 0, 'not finished');
  assert.equal(h.tools.inProgress, true);
  click(h.tools, [200, 100]);
  click(h.tools, [200, 200]);
  h.tools.finish();
  assert.equal(h.store.all()[0]?.points.length, 3);
  await h.store.destroy();
});

test('Area: Shift drags a square in real-world units, even with a separate vertical scale', async () => {
  const h = await setup();
  h.store.setScale([0], { metersPerPoint: 0.01, yMetersPerPoint: 0.02, unit: 'm', label: 'x' } as Parameters<typeof h.store.setScale>[1]);
  h.tools.setTool('area');
  drag(h.tools, [100, 100], [300, 160], { shiftKey: true });
  const [m] = h.store.all();
  // 200 pt wide at 0.01 is 2 m, so the height is 2 m: 100 pt at 0.02.
  assert.deepEqual(m?.points, [[100, 100], [300, 100], [300, 200], [100, 200]]);
  await h.store.destroy();
});

test('Resume: a count carries on in the same markup, with its subject, label and total', async () => {
  const h = await setup();
  const counted = put(h, 'count', [[10, 10], [20, 10], [30, 10], [40, 10]], { subject: 'Poles', layer: 'L1', text: 'P' });
  assert.equal(h.tools.resume(counted.id, [500, 500]), true);
  click(h.tools, [50, 10]);
  click(h.tools, [60, 10]);
  assert.equal(h.store.all().length, 1, 'still one markup');
  const m = h.store.get(counted.id)!;
  assert.equal(m.points.length, 6);
  assert.deepEqual([m.subject, m.layer, m.text], ['Poles', 'L1', 'P']);
  // Escape ends the resume and keeps every point.
  h.tools.cancel();
  assert.equal(h.store.get(counted.id)!.points.length, 6);
  assert.equal(h.tools.getState().measuring, false);
  click(h.tools, [70, 10]);
  assert.equal(h.store.get(counted.id)!.points.length, 6, 'a click after Escape starts a new count, not another resumed point');
});

test('Resume: undo takes resumed points off one at a time and keeps the original', async () => {
  const h = await setup();
  const counted = put(h, 'count', [[10, 10], [20, 10]]);
  h.store.checkpoint();
  h.tools.resume(counted.id);
  click(h.tools, [30, 10]);
  click(h.tools, [40, 10]);
  click(h.tools, [50, 10]);
  assert.equal(h.store.get(counted.id)!.points.length, 5);
  h.store.undo();
  assert.equal(h.store.get(counted.id)!.points.length, 4);
  h.store.undo();
  assert.equal(h.store.get(counted.id)!.points.length, 3);
  // Still resumed: the next click adds to the same markup.
  click(h.tools, [60, 10]);
  assert.equal(h.store.get(counted.id)!.points.length, 4);
  h.store.undo();
  h.store.undo();
  assert.deepEqual(h.store.get(counted.id)!.points, [[10, 10], [20, 10]]);
  // Backspace also removes only resumed points.
  click(h.tools, [70, 10]);
  h.tools.removeLastPoint();
  h.tools.removeLastPoint();
  assert.equal(h.store.get(counted.id)!.points.length, 2, 'the original points stay');
});

test('Resume: a polylength grows from its end, or from its start with the order and curves turned around', async () => {
  const h = await setup();
  h.store.setScale([0], { metersPerPoint: 0.01, unit: 'm', label: '1:100' } as Parameters<typeof h.store.setScale>[1]);
  const line = put(h, 'polylength', [[0, 0], [100, 0], [100, 100]], { bulges: [0.5, 0], subject: 'Pipe' });
  assert.equal(h.tools.resume(line.id, [100, 90]), true);
  click(h.tools, [200, 100]);
  h.tools.finish();
  let m = h.store.get(line.id)!;
  assert.deepEqual(m.points, [[0, 0], [100, 0], [100, 100], [200, 100]]);
  assert.deepEqual(m.bulges, [0.5, 0]);
  assert.equal(m.subject, 'Pipe');
  assert.equal(h.store.all().length, 1);

  // Nearest the first point: the order is turned around (and each curve with it) before the new point.
  assert.equal(h.tools.resume(line.id, [2, 2]), true);
  click(h.tools, [-50, 0]);
  h.tools.finish();
  m = h.store.get(line.id)!;
  assert.deepEqual(m.points, [[200, 100], [100, 100], [100, 0], [0, 0], [-50, 0]]);
  assert.deepEqual(m.bulges, [0, -0.5]);
  assert.equal(h.store.all().length, 1);
});

test('Resume: only counts and open lines can be resumed', async () => {
  const h = await setup();
  const area = put(h, 'area', [[0, 0], [100, 0], [100, 100]]);
  const perimeter = put(h, 'perimeter', [[0, 0], [100, 0], [100, 100]]);
  const rect = put(h, 'rect', [[0, 0], [10, 10]]);
  const poly = put(h, 'polyline', [[0, 0], [10, 10]]);
  assert.equal(h.tools.canResumeMarkup(area.id), false);
  assert.equal(h.tools.canResumeMarkup(perimeter.id), false);
  assert.equal(h.tools.canResumeMarkup(rect.id), false);
  assert.equal(h.tools.resume(area.id), false);
  assert.equal(h.tools.canResumeMarkup(poly.id), true);
});

// Ctrl+drag while placing points bends the segment arriving at the new point.
async function polylengthHarness() {
  const h = await setup();
  h.store.setScale([0], { metersPerPoint: 0.05, unit: 'm', label: '1:100' } as Parameters<typeof h.store.setScale>[1]);
  h.tools.setTool('polylength');
  return h;
}

test('Ctrl-dragging a placed point curves its segment through the pointer, and later clicks are straight', async () => {
  const h = await polylengthHarness();
  click(h.tools, [50, 300]);
  click(h.tools, [150, 300]);
  // The pointer is the middle of the arc: a half circle over a chord of 80 points.
  drag(h.tools, [230, 300], [190, 340], { ctrlKey: true });
  click(h.tools, [290, 300]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(m.points.length, 4);
  assert.equal(m.bulges!.length, 3);
  assert.equal(m.bulges![0], 0);
  assert.ok(Math.abs(Math.abs(m.bulges![1]!) - 1) < 1e-9, 'half circle');
  assert.equal(m.bulges![2], 0, 'the click after the curve is straight');
  // 5 m + a half circle of radius 2 m + 3 m.
  const metres = measureValue('polylength', m.points, 0.05, { bulges: m.bulges });
  assert.ok(Math.abs(metres - (5 + 2 * Math.PI + 3)) < 1e-6, `${metres}`);
  assert.ok(Math.abs(metres - 14.283) < 1e-3);
});

test('the segment bends live while Ctrl-dragging', async () => {
  const h = await polylengthHarness();
  click(h.tools, [50, 300]);
  press(h.tools, [130, 300], { ctrlKey: true });
  move(h.tools, [90, 340], { ctrlKey: true });
  const g = (h.tools as unknown as { gesture: { markup: Markup } }).gesture;
  assert.ok(Math.abs(Math.abs(g.markup.bulges![0]!) - 1) < 1e-9);
  release(h.tools, [90, 340], { ctrlKey: true });
  h.tools.finish();
});

test('Ctrl-click without a drag places a straight point', async () => {
  const h = await polylengthHarness();
  click(h.tools, [50, 300]);
  press(h.tools, [150, 300], { ctrlKey: true });
  release(h.tools, [150, 300], { ctrlKey: true });
  click(h.tools, [250, 300]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(m.points.length, 3);
  assert.equal(m.bulges, undefined);
});

test('Backspace removes a curved point with its bulge', async () => {
  const h = await polylengthHarness();
  click(h.tools, [50, 300]);
  drag(h.tools, [130, 300], [90, 340], { ctrlKey: true });
  click(h.tools, [200, 300]);
  h.tools.removeLastPoint();
  h.tools.removeLastPoint();
  const g = (h.tools as unknown as { gesture: { markup: Markup } }).gesture;
  assert.equal(g.markup.points.length, 1);
  assert.equal(g.markup.bulges, undefined);
  click(h.tools, [140, 300]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(m.bulges, undefined, 'the new straight segment is not curved');
});

test('an area curves a segment with Ctrl+drag and leaves the closing segment straight', async () => {
  const h = await setup();
  h.store.setScale([0], { metersPerPoint: 0.05, unit: 'm', label: '1:100' } as Parameters<typeof h.store.setScale>[1]);
  h.tools.setTool('area');
  click(h.tools, [100, 100]);
  drag(h.tools, [200, 100], [150, 60], { ctrlKey: true });
  click(h.tools, [200, 200]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'area')!;
  assert.equal(m.points.length, 3);
  assert.ok(m.bulges![0] !== 0);
  assert.equal(m.bulges!.slice(1).every((b) => b === 0), true);
});

// Arc (3-point): armed, the next click is a point on the curve and the one after it the arc's end.
const onCircle = (c: Point, r: number, degrees: number): Point => [c[0] + r * Math.cos((degrees * Math.PI) / 180), c[1] + r * Math.sin((degrees * Math.PI) / 180)];

test('a 3-point arc through three points on a circle measures θ·r, and drawing goes straight again', async () => {
  const h = await polylengthHarness();
  const c: Point = [300, 400];
  const r = 100;
  click(h.tools, onCircle(c, r, 0));
  h.tools.toggleArc();
  assert.equal(h.tools.getState().arc, 'awaitMid');
  // Any point along the arc will do, not only its middle.
  click(h.tools, onCircle(c, r, 40));
  assert.equal(h.tools.getState().arc, 'awaitEnd');
  const g = (h.tools as unknown as { gesture: { markup: Markup } }).gesture;
  assert.equal(g.markup.points.length, 1, 'the point on the curve is not a vertex');
  click(h.tools, onCircle(c, r, 120));
  assert.equal(h.tools.getState().arc, 'off', 'one arc per toggle');
  const end = onCircle(c, r, 120);
  click(h.tools, [end[0] - 100, end[1]]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(m.points.length, 3);
  assert.equal(m.bulges!.length, 2);
  assert.equal(m.bulges![1], 0, 'the click after the arc is straight');
  const arc = pathLengthArcs(m.points.slice(0, 2), m.bulges!.slice(0, 1));
  const expected = ((2 * Math.PI) / 3) * r;
  assert.ok(Math.abs(arc - expected) / expected < 1e-6, `${arc} vs ${expected}`);
  assert.ok(Math.abs(pathLengthArcs(m.points, m.bulges) - (expected + 100)) / (expected + 100) < 1e-6);
});

test('a 3-point arc armed before the first vertex bends the segment after it', async () => {
  const h = await polylengthHarness();
  h.tools.toggleArc();
  assert.equal(h.tools.getState().arc, 'awaitMid');
  click(h.tools, [100, 300]);
  assert.equal(h.tools.getState().arc, 'awaitMid', 'the first click is the arc start');
  click(h.tools, [150, 250]);
  click(h.tools, [200, 300]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(m.points.length, 2);
  assert.ok(Math.abs(Math.abs(m.bulges![0]!) - 1) < 1e-9, 'a half circle');
});

test('an area with one 3-point arc edge has the polygon area plus the circular segment', async () => {
  const h = await setup();
  h.tools.setTool('area');
  click(h.tools, [100, 100]);
  click(h.tools, [300, 100]);
  h.tools.toggleArc();
  // The right side bulges out in a half circle of radius 100 about (300, 200).
  click(h.tools, [400, 200]);
  click(h.tools, [300, 300]);
  click(h.tools, [100, 300]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'area')!;
  assert.equal(m.points.length, 4);
  assert.equal(m.bulges!.filter(Boolean).length, 1);
  const expected = 200 * 200 + (Math.PI * 100 * 100) / 2;
  const area = polygonAreaArcs(m.points, m.bulges);
  assert.ok(Math.abs(area - expected) / expected < 1e-6, `${area} vs ${expected}`);
});

test('a 3-point arc ended on the first vertex closes the area along the arc', async () => {
  const h = await setup();
  h.tools.setTool('area');
  for (const p of [[100, 100], [300, 100], [300, 300], [100, 300]] as Point[]) click(h.tools, p);
  h.tools.toggleArc();
  // The left side bulges out in a half circle about (100, 200), and the end click closes the shape.
  click(h.tools, [0, 200]);
  click(h.tools, [100, 100]);
  assert.equal(h.tools.getState().measuring, false, 'the closing click finished it');
  const m = h.store.all().find((s) => s.type === 'area')!;
  assert.equal(m.points.length, 4);
  assert.equal(m.bulges!.length, 4, 'the closing segment has a bulge');
  assert.ok(Math.abs(Math.abs(m.bulges![3]!) - 1) < 1e-9);
  const expected = 200 * 200 + (Math.PI * 100 * 100) / 2;
  assert.ok(Math.abs(polygonAreaArcs(m.points, m.bulges) - expected) / expected < 1e-6);
});

test('Escape drops a pending 3-point arc and drawing carries on', async () => {
  const h = await polylengthHarness();
  click(h.tools, [100, 300]);
  h.tools.toggleArc();
  click(h.tools, [150, 250]);
  h.tools.cancel();
  assert.equal(h.tools.getState().arc, 'off');
  assert.equal(h.tools.getState().measuring, true, 'still drawing');
  click(h.tools, [200, 300]);
  h.tools.cancel();
  assert.equal(h.tools.getState().measuring, false, 'a second Escape finishes the drawing and ends the command');
  assert.equal(h.tools.getState().tool, 'select');
  assert.equal(h.store.all().length, 1);
  // Escape with the arc armed before any vertex disarms it, keeping the tool.
  h.tools.setTool('polylength');
  h.tools.toggleArc();
  h.tools.cancel();
  assert.equal(h.tools.getState().arc, 'off');
  assert.equal(h.tools.getState().tool, 'polylength');
});

test('Backspace drops a pending 3-point arc first, then removes points and their bulges', async () => {
  const h = await polylengthHarness();
  click(h.tools, [100, 300]);
  h.tools.toggleArc();
  click(h.tools, [150, 250]);
  click(h.tools, [200, 300]);
  h.tools.toggleArc();
  click(h.tools, [250, 350]);
  h.tools.removeLastPoint();
  assert.equal(h.tools.getState().arc, 'off');
  const g = (h.tools as unknown as { gesture: { markup: Markup } }).gesture;
  assert.equal(g.markup.points.length, 2, 'only the pending arc went');
  h.tools.removeLastPoint();
  assert.equal(g.markup.points.length, 1);
  assert.equal(g.markup.bulges, undefined, 'the arc went with its point');
  click(h.tools, [200, 300]);
  h.tools.finish();
  assert.equal(h.store.all()[0]!.bulges, undefined);
});

test('a 3-point arc through nearly collinear points is straight, and only curving measurements arm one', async () => {
  const h = await polylengthHarness();
  click(h.tools, [100, 300]);
  h.tools.toggleArc();
  click(h.tools, [150, 300.2]);
  click(h.tools, [200, 300]);
  h.tools.finish();
  assert.equal(h.store.all()[0]!.bulges, undefined);
  h.tools.setTool('line');
  h.tools.toggleArc();
  assert.equal(h.tools.getState().arc, 'off');
  assert.equal(h.tools.canArc(), false);
});

test('Ctrl+drag still curves a segment alongside a 3-point arc', async () => {
  const h = await polylengthHarness();
  click(h.tools, [50, 300]);
  h.tools.toggleArc();
  click(h.tools, [100, 250]);
  click(h.tools, [150, 300]);
  drag(h.tools, [250, 300], [200, 350], { ctrlKey: true });
  click(h.tools, [350, 300]);
  h.tools.finish();
  const m = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(m.points.length, 4);
  assert.ok(Math.abs(Math.abs(m.bulges![0]!) - 1) < 1e-9, '3-point arc');
  assert.ok(Math.abs(Math.abs(m.bulges![1]!) - 1) < 1e-9, 'Ctrl+drag');
  assert.equal(m.bulges![2], 0);
  // Half circles of radius 2.5 m each, then 5 m.
  const metres = measureValue('polylength', m.points, 0.05, { bulges: m.bulges });
  assert.ok(Math.abs(metres - (2 * Math.PI * 2.5 + 5)) < 1e-6, `${metres}`);
});

test('selected measurements: Ctrl-click smooths then corners a vertex; the ends of a path are left alone', async () => {
  const h = await setup();
  const line = put(h, 'polylength', [[0, 0], [100, 40], [200, 0]]);
  h.tools.select([line.id]);
  const length = () => pathLengthArcs(h.store.get(line.id)!.points, h.store.get(line.id)!.bulges);
  press(h.tools, [100, 40], { ctrlKey: true });
  release(h.tools, [100, 40]);
  const smooth = h.store.get(line.id)!;
  assert.ok(smooth.bulges?.[0] && smooth.bulges[1]);
  // One circle through the three points: chord 200, sagitta 40.
  const r = (100 * 100 + 40 * 40) / (2 * 40);
  assert.ok(Math.abs(length() - r * 2 * Math.asin(100 / r)) < 1e-9);
  // Tangent continuity: the directions arriving at and leaving the vertex agree.
  const chord = (a: Point, b: Point) => Math.atan2(b[1] - a[1], b[0] - a[0]);
  const arriving = chord(smooth.points[0]!, smooth.points[1]!) + 2 * Math.atan(smooth.bulges![0]!);
  const leaving = chord(smooth.points[1]!, smooth.points[2]!) - 2 * Math.atan(smooth.bulges![1]!);
  assert.ok(Math.abs(arriving - leaving) < 1e-9);
  press(h.tools, [100, 40], { ctrlKey: true });
  release(h.tools, [100, 40]);
  assert.equal(h.store.get(line.id)!.bulges, undefined);
  press(h.tools, [0, 0], { ctrlKey: true });
  release(h.tools, [0, 0]);
  assert.equal(h.store.get(line.id)!.bulges, undefined);
  assert.equal(h.store.get(line.id)!.points.length, 3);
});

test('Shift-click on a curved segment splits the arc, keeping its length; Shift- and Alt-click on a vertex remove it', async () => {
  const h = await setup();
  const line = put(h, 'polylength', [[0, 0], [200, 0], [200, 100]], { bulges: [0.5, 0] });
  h.tools.select([line.id]);
  const total = pathLengthArcs(line.points, line.bulges);
  // The arc's middle is 50 off the chord, on whichever side the page's axes put it.
  const at: Point = h.tools.segmentAt(line.id, [100, 50]) ? [100, 50] : [100, -50];
  assert.deepEqual(h.tools.segmentAt(line.id, at), { segment: 0, curved: true });
  press(h.tools, at, { shiftKey: true });
  release(h.tools, at);
  const split = h.store.get(line.id)!;
  assert.equal(split.points.length, 4);
  assert.ok(Math.abs(pathLengthArcs(split.points, split.bulges) - total) < 1e-9);
  assert.ok(Math.abs(split.bulges![0]! - Math.tan(Math.atan(0.5) / 2)) < 1e-9);
  // One undo step.
  h.store.undo();
  assert.equal(h.store.get(line.id)!.points.length, 3);
  h.store.redo();
  press(h.tools, split.points[1]!, { shiftKey: true });
  release(h.tools, split.points[1]!);
  assert.equal(h.store.get(line.id)!.points.length, 3);
  assert.equal(h.store.get(line.id)!.bulges, undefined);
  press(h.tools, [200, 0], { altKey: true });
  release(h.tools, [200, 0]);
  assert.equal(h.store.get(line.id)!.points.length, 2);
  // Never below two points.
  press(h.tools, [200, 100], { altKey: true });
  release(h.tools, [200, 100]);
  assert.equal(h.store.get(line.id)!.points.length, 2);
});

test('Ctrl-click on a vertex of a shape that cannot curve does nothing; polylines and areas can curve', async () => {
  const h = await setup();
  const space = put(h, 'space', [[0, 0], [100, 40], [200, 0]]);
  h.tools.select([space.id]);
  press(h.tools, [100, 40], { ctrlKey: true });
  release(h.tools, [100, 40]);
  assert.equal(h.store.get(space.id)!.points.length, 3);
  assert.equal(h.store.get(space.id)!.bulges, undefined);
  const poly = put(h, 'polyline', [[0, 100], [100, 140], [200, 100]]);
  h.tools.select([poly.id]);
  press(h.tools, [100, 140], { ctrlKey: true });
  release(h.tools, [100, 140]);
  assert.ok(h.store.get(poly.id)!.bulges?.some(Boolean));
  const area = put(h, 'area', [[0, 300], [100, 300], [100, 400], [0, 400]]);
  assert.deepEqual(h.tools.segmentAt(area.id, [50, 301]), { segment: 0, curved: false });
  h.tools.setSegmentCurve(area.id, 0, true);
  const b = h.store.get(area.id)!.bulges![0]!;
  assert.ok(Math.abs(Math.abs(b) - 0.4) < 1e-12);
  // Outward: the outline gets longer than the straight side it replaces.
  assert.ok(pathLengthArcs(area.points, h.store.get(area.id)!.bulges, true) > 400);
  h.tools.setSegmentCurve(area.id, 0, false);
  assert.equal(h.store.get(area.id)!.bulges, undefined);
});

test('a slope on the running measure tool or its preset goes on the next measurements (Hip, Valley, Takeoff › Slope)', async () => {
  const h = await setup();
  h.store.setScale([0], { metersPerPoint: 0.05, unit: 'm', label: '1:100' } as Parameters<typeof h.store.setScale>[1]);
  h.tools.setTool('polylength', { subject: 'Hip', slope: { kind: 'hip', a: { kind: 'pitch', value: 6 } } });
  click(h.tools, [50, 300]);
  click(h.tools, [150, 300]);
  h.tools.finish();
  const hip = h.store.all().find((s) => s.type === 'polylength')!;
  assert.equal(hip.subject, 'Hip');
  assert.deepEqual(hip.slope, { kind: 'hip', a: { kind: 'pitch', value: 6 } });

  h.tools.setTool('length');
  h.tools.setToolFields({ slope: { kind: 'pitch', value: 6 } });
  click(h.tools, [50, 400]);
  click(h.tools, [150, 400]);
  assert.deepEqual(h.store.all().find((s) => s.type === 'length')!.slope, { kind: 'pitch', value: 6 });
  assert.equal(h.tools.getState().tool, 'length', 'the command carries on');
});

test('Subject, Label and Layer edited on the running tool go on the next markups without leaving the tool', async () => {
  const h = await setup();
  h.tools.setTool('rect', { id: 'chest-1', style: h.tools.getState().styles.rect, subject: 'Original', layer: 'Base' });
  drag(h.tools, [100, 200], [160, 260]);
  assert.equal(h.created.at(-1)!.subject, 'Original');
  assert.equal(h.created.at(-1)!.layer, 'Base');

  h.tools.setToolFields({ subject: 'Downlight Type A', label: 'Lights', layer: 'Electrical' });
  assert.equal(h.tools.getState().tool, 'rect', 'the command carries on');
  drag(h.tools, [200, 200], [260, 260]);
  const m = h.created.at(-1)!;
  assert.deepEqual([m.subject, m.label, m.layer], ['Downlight Type A', 'Lights', 'Electrical']);
  assert.equal(h.tools.getState().tool, 'rect');

  // Clearing the layer on the tool beats the layer the Tool Chest tool carries.
  h.tools.setToolFields({ layer: '' });
  drag(h.tools, [300, 200], [360, 260]);
  assert.equal(h.created.at(-1)!.layer, undefined);

  // Choosing another tool starts afresh.
  h.tools.setTool('rect');
  drag(h.tools, [100, 300], [160, 360]);
  assert.equal(h.created.at(-1)!.subject, undefined);
});

test('Depth / Height edited on the running polylength tool stamps next and in-progress runs, and null clears a preset depth', async () => {
  const h = await setup();
  h.store.setScale([0], { metersPerPoint: 0.05, unit: 'm', label: '1:100' } as Parameters<typeof h.store.setScale>[1]);

  // Set height before starting a polylength: carried onto placed runs while the tool stays active.
  h.tools.setTool('polylength');
  h.tools.setToolFields({ depth: 2.7 });
  click(h.tools, [50, 100]);
  click(h.tools, [150, 100]);
  h.tools.finish();
  assert.equal(h.created.at(-1)!.type, 'polylength');
  assert.equal(h.created.at(-1)!.depth, 2.7);
  assert.equal(h.tools.getState().tool, 'polylength', 'the command carries on');

  // Editing height mid-gesture updates the in-progress polylength too.
  click(h.tools, [50, 200]);
  h.tools.setToolFields({ depth: 3.0 });
  click(h.tools, [150, 200]);
  h.tools.finish();
  assert.equal(h.created.at(-1)!.depth, 3.0);

  // Clearing depth overrides a preset's depth.
  h.tools.setTool('polylength', { depth: 2.4 });
  h.tools.setToolFields({ depth: null });
  click(h.tools, [50, 300]);
  click(h.tools, [150, 300]);
  h.tools.finish();
  assert.equal(h.created.at(-1)!.depth, undefined);
});

test('restyling a selected markup leaves the tool default alone; with nothing selected it sets it', async () => {
  const h = await setup();
  h.tools.setTool('line');
  const before = h.tools.getState().styles.line;
  drag(h.tools, [100, 100], [300, 100]);
  const line = h.store.all().find((m) => m.type === 'line')!;
  h.tools.select([line.id]);
  h.tools.setStyle('line', { width: 1.5, dash: 'dashed' });
  assert.equal(h.store.get(line.id)!.style.width, 1.5);
  assert.equal(h.store.get(line.id)!.style.dash, 'dashed');
  assert.deepEqual(h.tools.getState().styles.line, before, 'the default is unchanged');
  h.tools.select([]);
  h.tools.setStyle('line', { width: 4 });
  assert.equal(h.tools.getState().styles.line.width, 4, 'with nothing selected the toolbar sets the default');
  h.tools.setDefaultStyle('line', { ...h.store.get(line.id)!.style });
  assert.equal(h.tools.getState().styles.line.dash, 'dashed', 'Set as Default still sets it');
  await h.store.destroy();
});

test('setRotation turns clockwise on screen: a fall to the right is a positive angle', async () => {
  for (const [typed, expected] of [['-2%', 1.15], ['2%', 358.85], ['-1:50', 1.15], ['30', 30]] as const) {
    const h = await setup();
    const box = put(h, 'rect', [[300, 100], [400, 200]]);
    h.tools.select([box.id]);
    const r = parseRotationInput(typed);
    assert.ok(r.ok);
    h.tools.setRotation(r.degrees);
    assert.ok(Math.abs(h.store.get(box.id)!.rotation! - expected) < 1e-6, typed);
  }
});

test('Rotate by a typed grade turns an already diagonal line the right way', async () => {
  for (const [typed, sign] of [['-2%', 1], ['2%', -1]] as const) {
    const h = await setup();
    const l = put(h, 'line', [[100, 100], [200, 200]]);
    h.tools.select([l.id]);
    settings.set({ rotateAngle: typed });
    try {
      h.tools.setTool('rotateRef');
      click(h.tools, [100, 100]);
      const end = h.store.get(l.id)!.points[1]!;
      // Page y grows down, so a fall to the right (-2%) grows the angle from +x.
      const angle = Math.atan2(end[1]! - 100, end[0]! - 100) * (180 / Math.PI);
      assert.ok(Math.abs(angle - (45 + sign * 1.1458)) < 0.01, `${typed}: ${angle}`);
    } finally {
      settings.set({ rotateAngle: '' });
    }
  }
});

test('Rotate by a typed grade: positive rises to the right, negative falls to the right', async () => {
  for (const [typed, sign] of [['-2%', 1], ['2%', -1], ['-1:50', 1]] as const) {
    const h = await setup();
    const l = put(h, 'line', [[100, 100], [200, 100]]);
    h.tools.select([l.id]);
    settings.set({ rotateAngle: typed });
    try {
      h.tools.setTool('rotateRef');
      click(h.tools, [100, 100]);
      const end = h.store.get(l.id)!.points[1]!;
      // Page y grows downwards, so a fall to the right makes y larger.
      assert.ok(Math.abs(end[1]! - 100 - sign * 2) < 0.1, typed + ': ' + end);
    } finally {
      settings.set({ rotateAngle: '' });
    }
  }
});

test('addCalloutLeader turns a text box into a callout and undoes cleanly', async () => {
  const h = await setup();
  const tb = put(h, 'text', [[200, 100], [320, 140]], {
    text: 'Check footing depth',
    subject: 'Structural Note',
    style: { ...DEFAULT_STYLES.text, fill: '#fef9c3', fontSize: 14 },
  });

  h.tools.addCalloutLeader(tb.id);
  // Cancelling with right-click leaves the text box untouched.
  press(h.tools, [120, 120], { button: 2 });
  assert.equal(h.store.get(tb.id)!.type, 'text');
  assert.deepEqual(h.store.get(tb.id)!.points, [[200, 100], [320, 140]]);

  // Left-click places the arrow tip and converts the text box to a callout.
  h.tools.addCalloutLeader(tb.id);
  click(h.tools, [120, 120]);
  const after = h.store.get(tb.id)!;
  assert.equal(after.type, 'callout');
  assert.equal(after.text, 'Check footing depth');
  assert.equal(after.subject, 'Structural Note');
  assert.equal(after.style.fill, '#fef9c3');
  assert.equal(after.style.fontSize, 14);
  assert.equal(after.points.length, 4);
  assert.deepEqual(after.points[0], [120, 120]);
  // Knee lands to the left of the text box at its vertical midpoint.
  assert.ok(after.points[1]![0] < 200);
  assert.equal(after.points[1]![1], 120);
  assert.deepEqual(after.points.slice(2, 4), [[200, 100], [320, 140]]);
  assert.deepEqual([...h.tools.getState().selected], [tb.id]);

  // A second Add Leader appends another leader, and Remove Last Leader takes it back off.
  h.tools.addCalloutLeader(tb.id);
  click(h.tools, [380, 120]);
  assert.equal(h.store.get(tb.id)!.points.length, 6);
  assert.deepEqual(h.store.get(tb.id)!.points[4], [380, 120]);
  h.tools.removeCalloutLeader(tb.id);
  assert.equal(h.store.get(tb.id)!.points.length, 4);

  // Undo steps back to the original text box.
  h.store.undo(); // undo removeCalloutLeader
  h.store.undo(); // undo second leader
  h.store.undo(); // undo text -> callout conversion
  const undone = h.store.get(tb.id)!;
  assert.equal(undone.type, 'text');
  assert.deepEqual(undone.points, [[200, 100], [320, 140]]);
  assert.equal(undone.text, 'Check footing depth');

  await h.store.destroy();
});

test('addCalloutLeader on a text box keeps its turn, updates default subject, and preserves borderless look', async () => {
  const h = await setup();
  const tb = put(h, 'text', [[320, 140], [200, 100]], {
    text: 'Note',
    subject: 'Text Box',
    rotation: 30,
    style: { ...DEFAULT_STYLES.text, width: 0, noBox: true },
  });

  h.tools.addCalloutLeader(tb.id);
  click(h.tools, [120, 120]);
  const after = h.store.get(tb.id)!;
  assert.equal(after.type, 'callout');
  // A callout turns like the text box did: its box keeps the turn and the tip lands where it was clicked.
  assert.equal(after.rotation, 30);
  const tip = rotatePoint(after.points[0]!, rotationCentre(after), 30);
  assert.ok(Math.hypot(tip[0] - 120, tip[1] - 120) < 1e-6);
  assert.equal(after.subject, 'Callout');
  assert.equal(after.style.width, DEFAULT_STYLES.callout.width);
  assert.equal(after.style.borderless, true);
  // Box corners are normalized to top-left and bottom-right.
  assert.deepEqual(after.points.slice(2, 4), [[200, 100], [320, 140]]);

  // Locked text boxes do not accept a leader.
  const locked = put(h, 'text', [[100, 200], [200, 240]], { locked: true, text: 'Locked' });
  h.tools.addCalloutLeader(locked.id);
  click(h.tools, [50, 220]);
  assert.equal(h.store.get(locked.id)!.type, 'text');

  await h.store.destroy();
});

test('turning a callout turns its text box; the tip stays put, and dragging the turned box leaves it there too', async () => {
  const h = await setup();
  const c = put(h, 'callout', [[40, 200], [180, 120], [200, 100], [300, 140]], { text: 'Note' });
  const shown = (m: Markup, p: Point) => (m.rotation ? rotatePoint(p, rotationCentre(m), m.rotation) : p);
  const near = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;
  h.tools.select([c.id]);
  h.tools.setRotation(90);
  let m = h.store.get(c.id)!;
  assert.equal(m.rotation, 90);
  assert.ok(near(shown(m, m.points[0]!), [40, 200]), 'the tip stays where it points');
  assert.ok(near(rotationCentre(m), [250, 120]), 'the box turns about its middle');
  // The turned box is 40 wide and 100 tall about (250, 120): grabbing it below its middle moves it alone.
  drag(h.tools, [250, 160], [270, 170]);
  m = h.store.get(c.id)!;
  assert.ok(near(rotationCentre(m), [270, 130]), 'the box moved');
  assert.ok(near(shown(m, m.points[0]!), [40, 200]), 'the tip did not');
  await h.store.destroy();
});

test('two-click callout placement commits on pointerUp so TextEditor is not blurred by mousedown', async () => {
  const edited: string[] = [];
  const h = await setup({ onEditText: (id) => edited.push(id) });
  h.tools.setTool('callout');
  // First click places the arrow tip.
  click(h.tools, [100, 200]);
  assert.equal(h.store.all().length, 0);
  // Second click: pointerDown arms placement without committing yet.
  press(h.tools, [220, 150]);
  assert.equal(h.store.all().length, 0);
  assert.equal(edited.length, 0);
  // pointerUp commits the callout and opens TextEditor.
  release(h.tools, [220, 150]);
  assert.equal(h.store.all().length, 1);
  assert.equal(h.store.all()[0]!.type, 'callout');
  assert.deepEqual(h.store.all()[0]!.points[0], [100, 200]);
  assert.deepEqual(edited, [h.store.all()[0]!.id]);
  await h.store.destroy();
});

// Pasting a markup with replies onto a document on a server (the preference Bring replies when pasting markups).
async function serverPaste(bring: boolean, sources?: (source: Markup) => Markup[]) {
  const { FakeSyncServer, SyncDocument } = await import('@nb/sync');
  const { ReviewDocument } = await import('../review/ReviewDocument');
  const statuses = [{ id: 'open', name: 'Open', category: 'open' as const }];
  const server = new FakeSyncServer({ statuses });
  const actor = { userId: 'ben', partyId: null, groupId: null };
  const inner = await SyncDocument.open({
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'scope-1',
    revisionId: 'revision-1',
    pages: ['page-1'],
    actor,
    context: { actor: { id: 'ben', name: 'ben' } },
    transport: server.createTransport(actor),
    persistence: false,
    statuses,
  });
  const quiet = { connectionId: null, setPage() {}, retryNow() {}, onPresence: () => () => {}, onAccess: () => () => {}, onSessionEnded: () => () => {} };
  const info = { projectId: 'project-1', documentId: 'doc-1', projectName: 'Pavilion', documentTitle: 'S-101.pdf', documentNumber: 'S-101', revisionLabel: '1', userId: 'ben', userName: 'ben', role: 'reviewer' as const, statuses, rules: { changeStatus: true, tick: true, close: 'none' as const } };
  const doc = new ReviewDocument(inner, quiet, info, new Map());
  await inner.connect();
  const tools = new MarkupTools(viewer, { author: () => 'Ben', onEditText() {}, onCalibrate() {}, onFollowLink() {}, onCreated() {}, defaultStamp: () => DEFAULT_STAMPS[0]!, manualQuantity: () => ({ manual: { kind: 'area', value: 24 } }), stampValues: () => ({ file: 'A-101.pdf', page: '1' }) });
  tools.setStore(doc as never);
  tools.setSnap(false);
  const before = settings.get().pasteReplies;
  settings.set({ pasteReplies: bring });
  const source: Markup = {
    id: 'src',
    type: 'rect',
    pageIndex: 0,
    points: [[10, 10], [90, 60]],
    style: { stroke: '#d00000', fill: null, width: 2, opacity: 1 },
    status: 'none',
    author: 'Ada',
    createdAt: 1,
    modifiedAt: 1,
    replies: [
      { id: 'a', author: 'Ada', text: 'Which bolt?', createdAt: 1 },
      { id: 'b', author: 'Cy', text: 'M20', createdAt: 2, parentId: 'a' },
    ],
  };
  tools.paste(sources ? sources(source) : [source], 0, [100, 100]);
  settings.set({ pasteReplies: before });
  return { doc, server };
}

test('a markup pasted on a server brings its replies as new replies by the person pasting', async () => {
  const { doc } = await serverPaste(true);
  const [pasted] = doc.all();
  assert.equal(doc.all().length, 1);
  const replies = threadReplies(pasted!.replies!).map((t) => t.reply);
  assert.deepEqual(replies.map((r) => r.text), ['Which bolt?', 'M20']);
  assert.ok(replies.every((r) => r.id !== 'a' && r.id !== 'b'));
  assert.equal(replies[1]!.parentId, replies[0]!.id);
});

test('with the preference off a pasted markup on a server comes without its replies', async () => {
  const { doc } = await serverPaste(false);
  assert.equal(doc.all().length, 1);
  assert.equal(doc.all()[0]!.replies?.length ?? 0, 0);
});

test('with the preference off a pasted markup on a server says its replies are not copied', async () => {
  const { doc } = await serverPaste(false);
  assert.match(doc.problem ?? '', /Replies are not copied/);
});

// Two markups of a group each carry the group issue's thread; it is copied once, in order.
test('pasting a group on a server brings its thread once, in order, onto the group’s new issue', async () => {
  const { doc } = await serverPaste(true, (source) => {
    // A projected group: both markups carry the one thread.
    const sibling = { ...source, id: 'src2', points: [[120, 10], [190, 60]] as Point[] };
    return [{ ...source, groupId: 'g' }, { ...sibling, groupId: 'g' }];
  });
  const pasted = doc.all();
  assert.equal(pasted.length, 2);
  for (const m of pasted) {
    assert.deepEqual(threadReplies(m.replies!).map((t) => t.reply.text), ['Which bolt?', 'M20']);
  }
  // The same two replies for both, not a copy of the thread for each.
  assert.deepEqual(pasted[0]!.replies!.map((r) => r.id), pasted[1]!.replies!.map((r) => r.id));
  assert.equal(pasted[0]!.replies!.length, 2);
  assert.equal(pasted[0]!.groupId, pasted[1]!.groupId);
});

test('pasting two markups with threads of their own gives each its own thread', async () => {
  const { doc } = await serverPaste(true, (source) => [
    source,
    { ...source, id: 'src2', points: [[120, 10], [190, 60]] as Point[], replies: [{ id: 'c', author: 'Cy', text: 'Check the grout', createdAt: 3 }] },
  ]);
  const texts = doc.all().map((m) => threadReplies(m.replies ?? []).map((t) => t.reply.text));
  assert.deepEqual(texts.slice().sort((a, b) => b.length - a.length), [['Which bolt?', 'M20'], ['Check the grout']]);
});

test('a paste that brought replies is undone with them, and redone with them', async () => {
  const { doc, server } = await serverPaste(true);
  const live = () => Object.values(server.state.responses).filter((r) => !r.deleted).map((r) => r.body);
  assert.deepEqual(live(), ['Which bolt?', 'M20']);
  assert.deepEqual(doc.undoHistory().map((h) => h.label), ['Add markup']);
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(doc.all().length, 0);
  assert.deepEqual(live(), []);
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(doc.all().length, 1);
  assert.deepEqual(live(), ['Which bolt?', 'M20']);
});

/** Draws the page's overlay and returns every rectangle outlined, as [x, y, w, h]. */
function outlined(t: Tools): number[][] {
  const rects: number[][] = [];
  const ctx: unknown = new Proxy({} as Record<string | symbol, unknown>, {
    get: (o, k) => (k === 'strokeRect' ? (...r: number[]) => rects.push(r.map(Math.round)) : k in o ? o[k] : k === 'measureText' ? () => ({ width: 10 }) : () => ctx),
  });
  t.draw(ctx as CanvasRenderingContext2D, 0, 1);
  return rects;
}

/** Two groups of two boxes each, with no stroke so their bounds are their points. */
async function twoGroups() {
  const h = await setup();
  const add = (id: string, x: number, y: number, groupId: string) =>
    h.store.add({ id, type: 'rect', pageIndex: 0, points: [[x, y], [x + 20, y + 20]], style: { ...DEFAULT_STYLES.rect, width: 0 }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1, groupId });
  add('a1', 100, 100, 'a');
  add('a2', 140, 140, 'a');
  add('b1', 300, 300, 'b');
  add('b2', 340, 340, 'b');
  h.tools.setTool('select');
  return h;
}

const has = (rects: number[][], want: number[]) => rects.some((r) => r.join() === want.join());

test('several selected groups each show one box and no member handles', async () => {
  const h = await twoGroups();
  h.tools.select(['a1', 'a2', 'b1', 'b2']);
  const rects = outlined(h.tools);
  assert.ok(has(rects, [100, 100, 60, 60]), 'box around the first group');
  assert.ok(has(rects, [300, 300, 60, 60]), 'box around the second group');
  assert.ok(rects.every((r) => r[2]! > 6), 'no handle squares');
  await h.store.destroy();
});

test('the box of a selected group travels with it while dragging', async () => {
  const h = await twoGroups();
  h.tools.select(['a1', 'a2']);
  press(h.tools, [100, 110]);
  move(h.tools, [150, 130]);
  const rects = outlined(h.tools);
  assert.ok(has(rects, [150, 120, 60, 60]), 'box drawn where the members now are');
  assert.equal(rects.filter((r) => r[2] === 60).length, 1);
  release(h.tools, [150, 130]);
  await h.store.destroy();
});

test('undoLastPoint removes points while drawing a polyline or polygon by default', async () => {
  const h = await setup();
  const prev = settings.get().undoRemovesLastPoint;
  assert.equal(prev, true, 'enabled by default');
  try {
    // Earlier markup stays untouched while Undo steps back through the polyline's points.
    const existing = put(h, 'line', [[10, 10], [40, 10]]);
    h.tools.setTool('polyline');
    click(h.tools, [100, 100]);
    click(h.tools, [150, 100]);
    click(h.tools, [150, 150]);
    assert.equal(h.tools.undoLastPoint(), true);
    h.tools.finish();
    const poly = h.store.all().find((m) => m.type === 'polyline')!;
    assert.deepEqual(poly.points, [[100, 100], [150, 100]]);
    assert.ok(h.store.get(existing.id), 'previous markup was not undone');

    // Polygon: undoing all points ends the gesture; the next undo falls through to the store.
    h.tools.setTool('polygon');
    click(h.tools, [200, 200]);
    click(h.tools, [250, 200]);
    click(h.tools, [250, 250]);
    click(h.tools, [300, 300]);
    assert.equal(h.tools.undoLastPoint(), true);
    h.tools.finish();
    const gon = h.store.all().find((m) => m.type === 'polygon')!;
    assert.deepEqual(gon.points, [[200, 200], [250, 200], [250, 250]]);

    click(h.tools, [10, 50]);
    assert.equal(h.tools.getState().measuring, true);
    assert.equal(h.tools.undoLastPoint(), true);
    assert.equal(h.tools.getState().measuring, false);
    assert.equal(h.tools.undoLastPoint(), false, 'idle undo falls through to document undo');
  } finally {
    settings.set({ undoRemovesLastPoint: prev });
    await h.store.destroy();
  }
});

test('undoLastPoint respects the preference when turned off, while Backspace still removes points', async () => {
  const h = await setup();
  const prev = settings.get().undoRemovesLastPoint;
  try {
    settings.set({ undoRemovesLastPoint: false });
    h.tools.setTool('polyline');
    click(h.tools, [100, 100]);
    click(h.tools, [150, 100]);
    click(h.tools, [200, 100]);
    assert.equal(h.tools.undoLastPoint(), false);
    // Backspace still removes the last point regardless of the preference.
    h.tools.removeLastPoint();
    h.tools.finish();
    assert.deepEqual(h.store.all()[0]!.points, [[100, 100], [150, 100]]);
  } finally {
    settings.set({ undoRemovesLastPoint: prev });
    await h.store.destroy();
  }
});

test('active layer is adopted by newly created markups across tool switches until cleared', async () => {
  const h = await setup();
  try {
    // None active by default: new markups have no layer.
    assert.equal(h.tools.getState().activeLayer, null);
    h.tools.setTool('rect');
    press(h.tools, [10, 10]);
    move(h.tools, [60, 60]);
    release(h.tools, [60, 60]);
    assert.equal(h.store.all()[0]!.layer, undefined);

    // Setting an active layer causes subsequent markups (across different tools) to adopt it.
    h.tools.setActiveLayer('Electrical');
    assert.equal(h.tools.getState().activeLayer, 'Electrical');
    h.tools.setTool('rect');
    press(h.tools, [80, 10]);
    move(h.tools, [130, 60]);
    release(h.tools, [130, 60]);
    assert.equal(h.store.all().at(-1)!.layer, 'Electrical');

    h.tools.setTool('line');
    press(h.tools, [10, 100]);
    move(h.tools, [100, 100]);
    release(h.tools, [100, 100]);
    assert.equal(h.store.all().at(-1)!.layer, 'Electrical');

    // A tool-level override still wins for that tool; switching tools returns to the active layer.
    h.tools.setTool('rect');
    h.tools.setToolFields({ layer: 'Override' });
    press(h.tools, [150, 10]);
    move(h.tools, [200, 60]);
    release(h.tools, [200, 60]);
    assert.equal(h.store.all().at(-1)!.layer, 'Override');

    // Clearing the active layer stops new markups from adopting it.
    h.tools.setActiveLayer(null);
    assert.equal(h.tools.getState().activeLayer, null);
    h.tools.setTool('rect');
    press(h.tools, [220, 10]);
    move(h.tools, [270, 60]);
    release(h.tools, [270, 60]);
    assert.equal(h.store.all().at(-1)!.layer, undefined);
  } finally {
    await h.store.destroy();
  }
});

test('Pick Line: hover, 3-step Tab cycling, type promotion, scale check, and area guard', async () => {
  const notices: string[] = [];
  const scalePrompts: { page: number; tool: string }[] = [];
  const h = await setup({
    onNotice: (m) => notices.push(m),
    onScaleRequired: (page, tool) => scalePrompts.push({ page, tool }),
  });
  const prevReuse = settings.get().reuseTool;
  settings.set({ reuseTool: true });
  try {
    // Two-room floor plan: outer 200x100 divided at x=80 by an interior partition wall.
    const index = new SnapIndex(
      new Float32Array([
        0, 0, 80, 0,       // top-left wall
        80, 0, 200, 0,     // top-right wall
        200, 0, 200, 100,  // right wall
        200, 100, 80, 100, // bottom-right wall
        80, 100, 0, 100,   // bottom-left wall
        0, 100, 0, 0,      // left wall
        80, 0, 80, 100,    // interior partition
      ]),
    );
    h.tools.setSnapSource(async () => index);
    h.tools.setTool('pickLine');
    h.tools.setPickAs('line');

    // First hover loads the snap index asynchronously.
    h.tools.hover([40, 1], 0);
    await settle();
    assert.equal(h.tools.getState().pickMode, 'single');

    // Click in single mode creates a 2-point line markup.
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(h.store.all().length, 1);
    assert.equal(h.store.all()[0]!.type, 'line');
    assert.deepEqual(h.store.all()[0]!.points, [[0, 0], [80, 0]]);

    // 1st Tab cycles to 'chain' (outer 200x100 perimeter); 'line' promotes to closed 'polyline'.
    assert.equal(h.tools.cycleVectorPick(1), true);
    assert.equal(h.tools.getState().pickMode, 'chain');
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(h.store.all().length, 2);
    assert.equal(h.store.all()[1]!.type, 'polyline');
    assert.equal(h.store.all()[1]!.points.length, 5); // 4 corners + closing point

    // 2nd Tab cycles to 'loop' (80x100 left room).
    assert.equal(h.tools.cycleVectorPick(1), true);
    assert.equal(h.tools.getState().pickMode, 'loop');

    // Switching to 'length' on an unscaled page triggers onScaleRequired instead of placing.
    h.tools.setPickAs('length');
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(scalePrompts.length, 1);
    assert.equal(h.store.all().length, 2);

    // Once scaled, 'length' on a multi-segment loop promotes to 'polylength'.
    h.store.setScale([0], { metersPerPoint: METERS_PER_UNIT.ft / 10, unit: 'ft', label: '10 pt = 1 ft', feetInches: true, precision: 2 });
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(h.store.all().length, 3);
    assert.equal(h.store.all()[2]!.type, 'polylength');
    assert.equal(Math.max(...h.store.all()[2]!.points.map((p) => p[0])), 80);

    // 3rd Tab wraps back to 'single'; attempting 'area' on an open single line shows a notice.
    assert.equal(h.tools.cycleVectorPick(1), true);
    assert.equal(h.tools.getState().pickMode, 'single');
    h.tools.setPickAs('area');
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(h.store.all().length, 3);
    assert.ok(notices.some((n) => /closed loop/i.test(n)));
  } finally {
    settings.set({ reuseTool: prevReuse });
    await h.store.destroy();
  }
});

test('cutout grips reshape, insert, remove, and curve cutout vertices and edges', async () => {
  const h = await setup();
  try {
    const area = put(h, 'area', [[0, 0], [200, 0], [200, 200], [0, 200]], {
      holes: [[[40, 40], [100, 40], [100, 100], [40, 100]]],
    });
    h.tools.setTool('select');
    h.tools.select([area.id]);

    // Dragging a cutout corner handle moves only that cutout vertex.
    drag(h.tools, [100, 40], [120, 50]);
    assert.deepEqual(h.store.get(area.id)!.points, [[0, 0], [200, 0], [200, 200], [0, 200]]);
    assert.deepEqual(h.store.get(area.id)!.holes, [[[40, 40], [120, 50], [100, 100], [40, 100]]]);

    // Undo restores the cutout corner.
    h.store.undo();
    assert.deepEqual(h.store.get(area.id)!.holes, [[[40, 40], [100, 40], [100, 100], [40, 100]]]);

    // Dragging a cutout edge midpoint adds a vertex to the cutout and moves it.
    drag(h.tools, [70, 40], [70, 30]);
    assert.deepEqual(h.store.get(area.id)!.holes, [[[40, 40], [70, 30], [100, 40], [100, 100], [40, 100]]]);

    // Alt-click removes a cutout vertex, but never below 3 vertices.
    press(h.tools, [70, 30], { altKey: true });
    release(h.tools, [70, 30]);
    assert.deepEqual(h.store.get(area.id)!.holes, [[[40, 40], [100, 40], [100, 100], [40, 100]]]);
    press(h.tools, [40, 100], { altKey: true });
    release(h.tools, [40, 100]);
    assert.equal(h.store.get(area.id)!.holes![0]!.length, 3);
    press(h.tools, [40, 40], { altKey: true });
    release(h.tools, [40, 40]);
    assert.equal(h.store.get(area.id)!.holes![0]!.length, 3);

    // Shift-click on a cutout edge inserts a vertex on that cutout.
    press(h.tools, [70, 40], { shiftKey: true });
    release(h.tools, [70, 40]);
    assert.equal(h.store.get(area.id)!.holes![0]!.length, 4);

    // segmentAt + setSegmentCurve work on cutout edges too.
    const seg = h.tools.segmentAt(area.id, [100, 70]);
    assert.deepEqual(seg, { hole: 0, segment: 2, curved: false });
    h.tools.setSegmentCurve(area.id, seg!.segment, true, seg!.hole);
    assert.ok(Math.abs(Math.abs(h.store.get(area.id)!.holeBulges![0]![2]!) - 0.4) < 1e-12);
    h.tools.setSegmentCurve(area.id, seg!.segment, false, seg!.hole);
    assert.equal(h.store.get(area.id)!.holeBulges, undefined);
  } finally {
    await h.store.destroy();
  }
});

test('cutout tool previews and snaps its very first point before clicking', async () => {
  const h = await setup();
  try {
    const area = put(h, 'area', [[0, 0], [300, 0], [300, 300], [0, 300]]);
    put(h, 'line', [[50, 50], [150, 50]]);
    put(h, 'line', [[150, 50], [150, 150]]);
    h.tools.setSnap(true);
    const internals = h.tools as unknown as { snapHit: { point: Point } | null };
    h.tools.startCutout(area.id);
    h.tools.hover([51, 51] as never, 0);
    assert.deepEqual(internals.snapHit?.point, [50, 50], 'snap marker shows on the very first cutout point');
    click(h.tools, [51, 51]);
    click(h.tools, [149, 51]);
    click(h.tools, [149, 149]);
    h.tools.finish();
    assert.deepEqual(h.store.get(area.id)!.holes, [[[50, 50], [150, 50], [150, 150]]]);
  } finally {
    await h.store.destroy();
  }
});

test('the knob on a polylength segment length drags that label aside instead of adding a vertex', async () => {
  const h = await setup();
  const line = put(h, 'polylength', [[0, 0], [200, 0], [200, 100]]);
  h.tools.select([line.id]);
  drag(h.tools, [100, 0], [100, -40]);
  const moved = h.store.get(line.id)!;
  assert.equal(moved.points.length, 3, 'no vertex is added');
  assert.deepEqual(moved.style.segmentLabelShifts, [[0, -40], null]);
  // The knob follows the label: dragging it back home clears the offset.
  drag(h.tools, [100, -40], [100, 0]);
  assert.equal(h.store.get(line.id)!.style.segmentLabelShifts, undefined);
  // With segment lengths turned off the middle knob adds a vertex, as on other paths.
  h.store.update(line.id, { style: { ...h.store.get(line.id)!.style, showSegmentLabels: false } });
  drag(h.tools, [100, 0], [100, -40]);
  assert.equal(h.store.get(line.id)!.points.length, 4);
});

test('the knob under an area’s label drags the label, and Shift-click on a segment still adds a vertex', async () => {
  const h = await setup();
  const area = put(h, 'area', [[0, 0], [200, 0], [200, 200], [0, 200]]);
  h.tools.select([area.id]);
  const knob = labelMoveKnob(area)!;
  drag(h.tools, knob, [knob[0] + 50, knob[1] + 30]);
  const moved = h.store.get(area.id)!;
  assert.deepEqual(moved.style.labelShift, [50, 30]);
  assert.deepEqual(moved.points, area.points);
  const line = put(h, 'polylength', [[0, 300], [200, 300], [200, 400]]);
  h.tools.select([line.id]);
  press(h.tools, [100, 300], { shiftKey: true });
  release(h.tools, [100, 300], { shiftKey: true });
  assert.equal(h.store.get(line.id)!.points.length, 4);
});

test('pickboxCursor replaces the cursor in select mode and snapping tools only when enabled', async () => {
  const h = await setup();
  const rect = put(h, 'rect', [[100, 100], [200, 200]]);
  h.tools.setTool('select');

  const prev = settings.get().pickboxCursor;
  try {
    settings.set({ pickboxCursor: false });
    assert.equal(h.tools.hover([20, 20], 0), 'default', 'off by default: keeps standard cursor on empty page');
    assert.equal(h.tools.hover([100, 150], 0), 'pointer', 'pointer over an unselected markup');
    h.tools.setTool('rect');
    assert.equal(h.tools.hover([20, 20], 0), 'crosshair', 'off by default: snapping tools keep crosshair');

    settings.set({ pickboxCursor: true });
    h.tools.setTool('select');
    assert.equal(h.tools.hover([20, 20], 0), PICKBOX_CURSOR, 'enabled: shows pickbox cursor on empty page in select mode');
    assert.equal(h.tools.hover([100, 150], 0), 'pointer', 'still shows pointer over an unselected markup');
    h.tools.select([rect.id]);
    assert.equal(h.tools.hover([100, 150], 0), 'move', 'still shows move over a selected markup');

    h.tools.setTool('rect');
    assert.equal(h.tools.hover([20, 20], 0), PICKBOX_CURSOR, 'snapping drawing tools show pickbox cursor');
    h.tools.setTool('calibrate');
    assert.equal(h.tools.hover([20, 20], 0), PICKBOX_CURSOR, 'calibrate tool shows pickbox cursor');
    h.tools.setTool('connector');
    assert.equal(h.tools.hover([20, 20], 0), PICKBOX_CURSOR, 'connector tool shows pickbox cursor');

    h.tools.setTool('pen');
    assert.equal(h.tools.hover([20, 20], 0), 'crosshair', 'non-snapping drawing tools keep crosshair cursor');
    h.tools.setTool('lasso');
    assert.equal(h.tools.hover([20, 20], 0), 'crosshair', 'lasso keeps crosshair cursor');
    h.tools.setTool('selectText');
    assert.equal(h.tools.hover([20, 20], 0), 'text', 'select text mode keeps text cursor');
  } finally {
    settings.set({ pickboxCursor: prev });
  }
});

/** A drawing whose line work is a 100 by 80 box with its top-left corner at (300, 300), loaded for snapping. */
async function boxDrawing(h: Harness) {
  const box = [300, 300, 400, 300, 400, 300, 400, 380, 400, 380, 300, 380, 300, 380, 300, 300];
  h.tools.setSnapSource(async () => new SnapIndex(new Float32Array(box)));
  h.tools.setSnap(true);
  // snapIndexFor is private; calling it starts the index loading now rather than on the first draw.
  (h.tools as unknown as { snapIndexFor(page: number): unknown }).snapIndexFor(0);
  await settle();
}

test('a moved markup snaps the point it was grabbed by onto the drawing, for any kind of markup', async () => {
  const h = await setup();
  await boxDrawing(h);
  const area = put(h, 'area', [[100, 100], [200, 100], [200, 180], [100, 180]]);
  const line = put(h, 'line', [[100, 500], [180, 500]]);
  h.tools.setTool('select');
  // Pressed (not yet selected) on the top edge beside its top-left corner, dropped 3 right and 3 up of the drawing's box corner.
  // Grip (100, 100) + pointer's (203, 197) = (303, 297), 4.2 from the corner (300, 300) and within the
  // 10 pt snap radius: it snaps there, so the area moves (200, 200).
  h.tools.select([]);
  drag(h.tools, [101, 100], [304, 297]);
  assert.deepEqual(h.store.get(area.id)!.points, [[300, 300], [400, 300], [400, 380], [300, 380]]);
  // The line's right end (180, 500), grabbed close by, lands on the box's bottom-right corner: the pointer's
  // (218, -117) takes it to (398, 383), which snaps to (400, 380), so the line moves (220, -120).
  h.tools.select([]);
  drag(h.tools, [178, 500], [396, 383]);
  assert.deepEqual(h.store.get(line.id)!.points, [[320, 380], [400, 380]]);
  await h.store.destroy();
});

test('a Ctrl-dragged copy snaps onto the drawing and onto the markup it was copied from', async () => {
  const h = await setup();
  await boxDrawing(h);
  const rect = put(h, 'rect', [[100, 100], [160, 140]]);
  h.tools.setTool('select');
  h.tools.select([]);
  // Top-left corner to 2 off the drawing's corner (300, 300): (100, 100) + (202, 202) = (302, 302) snaps to
  // (300, 300), so the copy moves (200, 200).
  drag(h.tools, [101, 100], [303, 302], { ctrlKey: true });
  // Then the original's top-left corner to 2 off its own top-right corner (160, 100): (100, 100) + (62, -2)
  // = (162, 98) snaps to (160, 100), so the copy moves (60, 0).
  h.tools.select([]);
  drag(h.tools, [101, 100], [163, 98], { ctrlKey: true });
  const copies = h.store.all().filter((m) => m.id !== rect.id);
  assert.deepEqual(copies.map((m) => m.points), [[[300, 300], [360, 340]], [[160, 100], [220, 140]]]);
  assert.deepEqual(h.store.get(rect.id)!.points, [[100, 100], [160, 140]], 'the original stays');
  await h.store.destroy();
});

test('a markup moved away can be snapped back onto the drawing where it was', async () => {
  const h = await setup();
  await boxDrawing(h);
  const area = put(h, 'area', [[300, 300], [400, 300], [400, 380], [300, 380]]);
  h.tools.setTool('select');
  h.tools.select([]);
  // Moved by accident, well clear of the drawing; a move does not snap to the markup's own old place. The
  // grip, the top edge's middle (350, 300), goes to (380, 330): 30 from the box's top and 20 from its right
  // side, outside the snap radius, so the area moves (30, 30) as dropped.
  drag(h.tools, [350, 300], [380, 330]);
  assert.deepEqual(h.store.get(area.id)!.points, [[330, 330], [430, 330], [430, 410], [330, 410]]);
  h.tools.select([]);
  // Dragged back by its top edge's middle (380, 330) to (352, 302), 2.8 from the box's top middle (350, 300):
  // it snaps there, so the area moves (-30, -30) back to where it was.
  drag(h.tools, [380, 330], [352, 302]);
  assert.deepEqual(h.store.get(area.id)!.points, [[300, 300], [400, 300], [400, 380], [300, 380]]);
  await h.store.destroy();
});

test('moving with Alt or Shift held does not snap', async () => {
  const h = await setup();
  await boxDrawing(h);
  const rect = put(h, 'rect', [[100, 100], [160, 140]]);
  h.tools.setTool('select');
  h.tools.select([]);
  // Alt: moved by the pointer's (203, 197) exactly, though (303, 297) is within reach of the corner (300, 300).
  drag(h.tools, [101, 100], [304, 297], { altKey: true });
  assert.deepEqual(h.store.get(rect.id)!.points, [[303, 297], [363, 337]]);
  h.tools.select([]);
  // Shift keeps to the axis travelled further: 1 across, 10 down is straight down 10, a real drag (over the
  // 4 px threshold). The grip (303, 297) goes to (303, 307), 7.6 from the corner (300, 300): within reach, so
  // only Shift explains it staying where the pointer put it.
  drag(h.tools, [304, 297], [305, 307], { shiftKey: true });
  assert.deepEqual(h.store.get(rect.id)!.points, [[303, 307], [363, 347]]);
  await h.store.destroy();
});

test('a Ctrl-dragged copy shorter than the snap radius is made, not snapped onto the markup it was copied from', async () => {
  const h = await setup();
  await boxDrawing(h);
  const line = put(h, 'line', [[100, 100], [180, 100]]);
  h.tools.setTool('select');
  h.tools.select([]);
  // Grabbed beside its left end (100, 100) and pulled 6 straight down: the grip goes to (100, 106), 6 from
  // its own end on the original, inside the 10 pt snap radius. That would be a copy moved (0, 0), so it
  // is left unsnapped and the copy lands 6 below the original.
  drag(h.tools, [101, 100], [101, 106], { ctrlKey: true });
  const copies = h.store.all().filter((m) => m.id !== line.id);
  assert.deepEqual(copies.map((m) => m.points), [[[100, 106], [180, 106]]]);
  assert.deepEqual(h.store.get(line.id)!.points, [[100, 100], [180, 100]], 'the original stays');
  await h.store.destroy();
});

test('Escape or a cancelled pointer during a snapped drag takes the snap marker away', async () => {
  const h = await setup();
  await boxDrawing(h);
  const rect = put(h, 'rect', [[100, 100], [160, 140]]);
  const snapHit = () => (h.tools as unknown as { snapHit: unknown }).snapHit;
  h.tools.setTool('select');
  h.tools.select([]);
  for (const cancel of [() => h.tools.cancel(), () => h.tools.pointerCancel()]) {
    // Grip (100, 100) + (203, 197) = (303, 297): 4.2 from the box corner, so it snaps and shows a marker.
    press(h.tools, [101, 100]);
    for (let i = 1; i <= 5; i++) move(h.tools, [101 + (203 * i) / 5, 100 + (197 * i) / 5]);
    assert.ok(snapHit(), 'the marker shows while snapped');
    cancel();
    assert.equal(snapHit(), null, 'and goes when the drag is abandoned');
    assert.deepEqual(h.store.get(rect.id)!.points, [[100, 100], [160, 140]], 'nothing moved');
  }
  await h.store.destroy();
});

test('Shift+Space steps down through the markups stacked under the pointer', async () => {
  const h = await setup();
  const { store, tools } = h;
  // Three filled boxes on top of each other: bottom, middle, top.
  const [bottom, middle, top] = [0, 1, 2].map(() => tools.place('rect', 0, [[100, 100], [200, 200]]).id);
  for (const id of [bottom!, middle!, top!]) store.update(id, { style: { ...store.get(id)!.style, fill: '#ff0000' } });
  tools.setTool('select');
  tools.select([]);
  const selected = () => [...tools.getState().selected];

  // Nothing happens until the pointer is over the page.
  assert.equal(tools.selectNextUnderPointer(), false);
  tools.hover([150, 150], 0);
  const seen = [0, 1, 2, 3].map(() => (tools.selectNextUnderPointer(), selected()));
  assert.deepEqual(seen, [[top], [middle], [bottom], [top]]);

  // The one picked is what a drag moves and a right-click takes, though another is above it.
  tools.selectNextUnderPointer();
  assert.equal(tools.markupAt([150, 150], 0)!.id, middle);
  // Alt: a 10 pt drag would otherwise snap straight back onto the centre of the two boxes it sits on.
  drag(tools, [150, 150], [160, 150], { altKey: true });
  assert.deepEqual(selected(), [middle]);
  assert.equal(boundsOf(store.get(middle!)!.points).x, 110);
  assert.equal(boundsOf(store.get(top!)!.points).x, 100);

  // Once it is let go, the pointer takes the top one again.
  tools.select([]);
  click(tools, [150, 150]);
  assert.deepEqual(selected(), [top]);

  // A group counts as one step.
  tools.select([middle!, top!]);
  tools.group();
  tools.select([]);
  tools.hover([150, 150], 0);
  const grouped = [0, 1, 2].map(() => (tools.selectNextUnderPointer(), selected().sort()));
  const both = [middle!, top!].sort();
  assert.deepEqual(grouped, [both, [bottom], both]);
});

test('Pick Line started from the Measurement tab creates a length and asks for a scale first', async () => {
  const scalePrompts: { page: number; tool: string }[] = [];
  const h = await setup({ onScaleRequired: (page, tool) => scalePrompts.push({ page, tool }) });
  const prevReuse = settings.get().reuseTool;
  settings.set({ reuseTool: true });
  try {
    const index = new SnapIndex(new Float32Array([0, 0, 80, 0, 80, 0, 80, 100, 80, 100, 0, 100]));
    h.tools.setSnapSource(async () => index);
    h.tools.setTool('pickLine');
    h.tools.setPickOrigin('measure');
    assert.equal(h.tools.getState().pickAs, 'length');
    h.tools.hover([40, 1], 0);
    await settle();
    click(h.tools, [40, 1]);
    await settle();
    assert.deepEqual(scalePrompts, [{ page: 0, tool: 'pickLine' }]);
    assert.equal(h.store.all().length, 0);
    h.store.setScale([0], { metersPerPoint: METERS_PER_UNIT.ft / 10, unit: 'ft', label: '10 pt = 1 ft', feetInches: true, precision: 2 });
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(h.store.all()[0]!.type, 'length');
    // Chain promotes to polylength.
    h.tools.cycleVectorPick(1);
    click(h.tools, [40, 1]);
    await settle();
    assert.equal(h.store.all()[1]!.type, 'polylength');
    // The Markup tab starts simple markups again, but an explicit Create as choice wins over either tab.
    h.tools.setPickOrigin('markup');
    assert.equal(h.tools.getState().pickAs, 'line');
    h.tools.setPickAs('area');
    h.tools.setPickOrigin('measure');
    assert.equal(h.tools.getState().pickAs, 'area');
    h.tools.setPickOrigin('markup');
    assert.equal(h.tools.getState().pickAs, 'area');
  } finally {
    settings.set({ reuseTool: prevReuse });
  }
});

test('the preview of a tool that places a copy is where placing puts it, curves included', async () => {
  const { store, tools } = await setup();
  // A triangle whose first side bows: its points span x 0 to 40 and y 0 to 20, middle (20, 10).
  const bowed: Markup = {
    id: 'bowed', type: 'polygon', pageIndex: 0, points: [[0, 20], [40, 20], [20, 0]], curves: [[[10, 30], [30, 30]], null, null],
    style: { ...DEFAULT_STYLES.polygon }, status: 'none', author: 'Tester', createdAt: 0, modifiedAt: 0,
  };
  // Centred on (300, 200): everything moves by (280, 190), the curve's handles with the points.
  const expected = { points: [[280, 210], [320, 210], [300, 190]], curves: [[[290, 220], [310, 220]], null, null] };
  const [preview] = templateAt([bowed], [300, 200]);
  assert.deepEqual({ points: preview!.points, curves: preview!.curves }, expected);
  tools.placeTemplate([bowed], 0, [300, 200]);
  const [placed] = store.all();
  assert.deepEqual({ points: placed!.points, curves: placed!.curves }, expected);
  await store.destroy();
});

test('Connect Shapes: rows do not chain, so a shape a point or more past the first starts a new row', async () => {
  const shape = (id: string, x: number, y: number): Markup => ({ id, type: 'flowShape', flowShape: 'process', pageIndex: 0, points: [[x - 60, y - 30], [x + 60, y + 30]], style: { ...DEFAULT_STYLES.flowShape }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 });
  const h = await setup();
  // Rows run top to bottom (spread down 301.2 beats across 100). Centres 100, 100.6 and 101.2 down:
  // b is 0.6 from a (same row, left of a comes first), c is 1.2 from a but only 0.6 from b.
  // Chaining through b would put all three in one row, ordered by x: c, b, a.
  h.store.add(shape('a', 300, 100));
  h.store.add(shape('b', 200, 100.6));
  h.store.add(shape('c', 100, 101.2));
  h.store.add(shape('d', 200, 401.2));
  h.tools.setTool('select');
  h.tools.select(['a', 'b', 'c', 'd']);
  h.tools.connectSelected();
  const joins = h.store.all().filter((m) => m.type === 'connector').map((m) => `${m.connect?.from?.id}>${m.connect?.to?.id}`).sort();
  // First row {b, a} left to right, then c (a new row), then d.
  assert.deepEqual(joins, ['a>c', 'b>a', 'c>d']);
});

test('Connect Shapes: a tolerance of 0 still groups shapes that are exactly in line', async () => {
  const shape = (id: string, x: number, y: number): Markup => ({ id, type: 'flowShape', flowShape: 'process', pageIndex: 0, points: [[x - 60, y - 30], [x + 60, y + 30]], style: { ...DEFAULT_STYLES.flowShape }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1 });
  const before = settings.get().connectInLineTolerance;
  try {
    const joins = async (tolerance: number, dy: number) => {
      settings.set({ connectInLineTolerance: tolerance });
      const h = await setup();
      h.store.add(shape('a', 100, 100));
      h.store.add(shape('b', 50, 100 + dy));
      h.store.add(shape('c', 100, 400));
      h.tools.setTool('select');
      h.tools.select(['a', 'b', 'c']);
      h.tools.connectSelected();
      return h.store.all().filter((m) => m.type === 'connector').map((m) => `${m.connect?.from?.id}>${m.connect?.to?.id}`).sort();
    };
    // Exactly level: one row, the left one (b) first.
    assert.deepEqual(await joins(0, 0), ['a>c', 'b>a']);
    // A hair apart is a different row at 0, and the same row at the default.
    assert.deepEqual(await joins(0, 0.5), ['a>b', 'b>c']);
    assert.deepEqual(await joins(1, 0.5), ['a>c', 'b>a']);
    // A larger tolerance joins rows that are further apart: 3 pt apart is one row at 5, two at 1.
    assert.deepEqual(await joins(5, 3), ['a>c', 'b>a']);
    assert.deepEqual(await joins(1, 3), ['a>b', 'b>c']);
  } finally {
    settings.set({ connectInLineTolerance: before });
  }
});

test('dragging a point of a turned three-point arc starts its frame over, so its middle and grip follow the new points', async () => {
  const h = await setup();
  // A top half of a circle, from (100, 110) over (110, 100) to (120, 110), turned a quarter about its middle (110, 105).
  // A quarter turn clockwise sends an offset (dx, dy) from the middle to (-dy, dx): (-10, 5) to (-5, -10),
  // (0, -5) to (5, 0) and (10, 5) to (-5, 10).
  const flat = put(h, 'arc', [[100, 110], [110, 100], [120, 110]]);
  h.store.update(flat.id, turnedPoints(flat, 90));
  const arc = h.store.get(flat.id)!;
  assert.deepEqual(arc.points, [[105, 95], [115, 105], [105, 115]]);
  assert.equal(arc.pointsTurn, 90);
  h.tools.setTool('select');
  h.tools.select([arc.id]);
  // The first point is pulled up 10 to (105, 85).
  drag(h.tools, [105, 95], [105, 85]);
  const after = h.store.get(arc.id)!;
  assert.deepEqual(after.points, [[105, 85], [115, 105], [105, 115]]);
  // Its turn is forgotten, as on a freshly drawn arc: the middle of the points' box, x 105 to 115 and y 85 to 115.
  assert.equal(after.pointsTurn, undefined);
  assert.deepEqual(rotationCentre(after), [110, 100]);
  // And its grip sits straight above that middle, level with the top of the points.
  const knob = rotateHandle(after, 1)!;
  assert.equal(knob.at[0], 110);
  assert.ok(knob.at[1] < 85 - 17, `${knob.at}`);
  await h.store.destroy();
});

test('curveFlagsWith: one flag per segment, so the markup walls add 1 each, not 4', () => {
  // Two line-work segments, the second a curve, then 3 markup walls (12 coordinates).
  const flags = curveFlagsWith(Uint8Array.from([0, 1]), 12);
  assert.deepEqual([...flags], [0, 1, 0, 0, 0]);
  // doorSwings reads one flag per segment: segments.length / 4 of them, nothing past the end.
  assert.equal(flags.length, (2 * 4 + 12) / 4);
  assert.deepEqual([...curveFlagsWith(Uint8Array.from([1]), 0)], [1]);
});

test('disposed tools hear nothing more, so a closed second window can be freed', async () => {
  const { tools } = await setup();
  let told = 0;
  tools.subscribeView(() => told++);
  const flip = () => settings.set({ snapToGeometry: !settings.get().snapToGeometry });
  flip();
  assert.ok(told > 0, 'a preference change reaches the tools');
  tools.dispose();
  const before = told;
  flip();
  assert.equal(told, before);
});

test('a selected shape on a scaled page has dimensions: a press keeps it selected and a double-click edits one', async () => {
  const edited: [string, string][] = [];
  const h = await setup({ onEditDimension: (id, key) => edited.push([id, key]) });
  h.store.add({ id: 'ln', type: 'line', pageIndex: 0, points: [[100, 100], [300, 100]], style: { ...DEFAULT_STYLES.line }, status: 'none', author: 'Ben', createdAt: 1, modifiedAt: 1 });
  h.tools.setTool('select');
  h.tools.select(['ln']);
  // The length's text sits in its dimension line, 28 px above the line's middle.
  const above: Point = [200, 72];

  // No scale on the page: the spot is empty paper.
  h.tools.doubleClick(above, 0);
  click(h.tools, above);
  assert.equal(edited.length, 0);
  assert.equal(h.tools.getState().selected.size, 0);

  h.store.setScale([0], { metersPerPoint: 0.01, unit: 'm', precision: 2, feetInches: false, label: '1 pt = 10 mm' });
  h.tools.select(['ln']);
  click(h.tools, above);
  assert.deepEqual([...h.tools.getState().selected], ['ln']);
  // Resting on the text shows the text cursor, for the hint drawn with it.
  assert.equal(h.tools.hover(above, 0), 'text');
  h.tools.doubleClick(above, 0);
  h.tools.doubleClick([138, 122], 0);
  assert.deepEqual(edited, [['ln', 'length:0'], ['ln', 'angle:0']]);
  await h.store.destroy();
});

test('double-clicking a length measurement invokes onEditMeasure unless locked or finishing a drawing', async () => {
  const edited: [string, number | undefined][] = [];
  const h = await setup({ onEditMeasure: (id, seg) => edited.push([id, seg]) });
  h.store.add({ id: 'len', type: 'length', pageIndex: 0, points: [[100, 100], [300, 100]], style: { ...DEFAULT_STYLES.length }, status: 'none', author: 'Ben', createdAt: 1, modifiedAt: 1 });
  h.store.add({ id: 'locked', type: 'length', pageIndex: 0, points: [[100, 200], [300, 200]], style: { ...DEFAULT_STYLES.length }, status: 'none', author: 'Ben', createdAt: 2, modifiedAt: 2, locked: true });
  h.store.add({ id: 'cnt', type: 'count', pageIndex: 0, points: [[150, 300]], style: { ...DEFAULT_STYLES.count }, status: 'none', author: 'Ben', createdAt: 3, modifiedAt: 3 });
  h.store.add({ id: 'poly', type: 'polylength', pageIndex: 0, points: [[50, 50], [250, 50], [250, 250]], style: { ...DEFAULT_STYLES.polylength }, status: 'none', author: 'Ben', createdAt: 4, modifiedAt: 4 });
  h.store.add({ id: 'ang', type: 'angle', pageIndex: 0, points: [[300, 450], [400, 450], [300, 350]], style: { ...DEFAULT_STYLES.angle }, status: 'none', author: 'Ben', createdAt: 5, modifiedAt: 5 });

  h.tools.setTool('select');
  h.tools.doubleClick([200, 100], 0);
  h.tools.doubleClick([200, 200], 0);
  h.tools.doubleClick([150, 300], 0);
  // Segment 0 midpoint is [150, 50]; segment 1 midpoint is [250, 150]; angle vertex is [400, 450].
  h.tools.doubleClick([150, 50], 0);
  h.tools.doubleClick([250, 150], 0);
  h.tools.doubleClick([400, 450], 0);
  assert.deepEqual(edited, [
    ['len', undefined],
    ['poly', 0],
    ['poly', 1],
    ['ang', undefined],
  ]);

  // Finishing a polylength with double-click must not open Set Length.
  h.tools.setTool('polylength');
  press(h.tools, [50, 400]);
  release(h.tools, [50, 400]);
  press(h.tools, [200, 400]);
  release(h.tools, [200, 400]);
  h.tools.doubleClick([200, 400], 0);
  assert.equal(edited.length, 4);
  await h.store.destroy();
});

/** A markup sent to another side, opened on the revision it was carried to or on the one it was drawn on. */
async function sentMarkup(revisionId: 'revision-1' | 'revision-2') {
  const { FakeSyncServer, SyncDocument } = await import('@nb/sync');
  const server = new FakeSyncServer({ statuses: [{ id: 'open', name: 'Open', category: 'open' as const }] });
  const actor = { userId: 'ben', partyId: null, groupId: null };
  const open = async (revision: string, page: string) => {
    const transport = server.createTransport(actor);
    const doc = await SyncDocument.open({ streamId: 'doc-1', projectStreamId: 'project-1', scopeId: 'scope-1', revisionId: revision, pages: [page], actor, context: { actor: { id: 'ben', name: 'ben' } }, transport, persistence: false });
    await doc.connect();
    return { doc, transport };
  };
  const first = await open('revision-1', 'page-1');
  first.doc.add({ id: 'm1', type: 'rect', pageIndex: 0, points: [[10, 10], [90, 60]], style: { stroke: '#d00000', fill: null, width: 2, opacity: 1 }, status: 'none', author: 'ben', createdAt: 1, modifiedAt: 1 });
  first.transport.send([{ opId: 'carry-m1', schemaVersion: 1, streamId: 'doc-1', type: 'placement.create', entityId: 'carried', payload: { markupId: 'm1', revisionId: 'revision-2', pageId: 'page-2', geometry: { points: [[14, 11], [94, 61]] }, method: 'aligned', confidence: 0.9, state: 'confirmed' } }]);
  const { doc } = revisionId === 'revision-1' ? first : await open('revision-2', 'page-2');
  doc.setReleased({ ids: ['m1'], amend: false });
  const tools = new MarkupTools(viewer, { author: () => 'ben', onEditText() {}, onCalibrate() {}, onFollowLink() {}, onCreated() {}, defaultStamp: () => DEFAULT_STAMPS[0]!, manualQuantity: () => ({ manual: { kind: 'area', value: 24 } }), stampValues: () => ({ file: 'A-101.pdf', page: '1' }) });
  tools.setStore(doc as never);
  tools.select(['m1']);
  return { doc, tools };
}

test('whether Delete is offered matches what the Del key does to a markup sent to another side', async () => {
  // Carried to this revision: it can be taken off it.
  const carried = await sentMarkup('revision-2');
  assert.equal(carried.tools.canDeleteSelected(), true);
  carried.tools.deleteSelected();
  assert.equal(carried.doc.get('m1'), undefined);

  // Where it was drawn: it stays.
  const drawn = await sentMarkup('revision-1');
  assert.equal(drawn.tools.canDeleteSelected(), false);
  drawn.tools.deleteSelected();
  assert.ok(drawn.doc.get('m1'));

  // Locked: it stays, carried or not.
  const locked = await sentMarkup('revision-2');
  locked.doc.setReleased(null);
  locked.doc.update('m1', { locked: true });
  locked.doc.setReleased({ ids: ['m1'], amend: false });
  assert.equal(locked.tools.canDeleteSelected(), false);
  locked.tools.deleteSelected();
  assert.ok(locked.doc.get('m1'));
});
