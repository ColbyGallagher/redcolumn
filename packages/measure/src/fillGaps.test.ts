import { test } from 'node:test';
import assert from 'node:assert/strict';
import { binarize, doorSwings, drawSegments, dynamicFill, fillGrid, gapToPoints, isPixelGap, MAX_SCAN_PIXELS, removeSmallMarks, scanFill } from './fill.ts';
import { polygonArea } from './measure.ts';
import type { Scale } from './scale.ts';

// Smart Fill on outlines with gaps and on scans. Every expected area is worked out from the
// drawing below, in grid cells (cell = 1 point or 1 pixel).

const page = { width: 400, height: 300, cell: 1 };
const line = (x1: number, y1: number, x2: number, y2: number) => [x1, y1, x2, y2];

// A 200 × 100 room, inner corner (100, 100), with a 30-wide door opening in its top wall (x 150–180).
const roomWithDoor = [...line(100, 100, 150, 100), ...line(180, 100, 300, 100), ...line(300, 100, 300, 200), ...line(300, 200, 100, 200), ...line(100, 200, 100, 100)];
// Line work is drawn into the cells it passes through, and the fill stops at the inside face of
// those cells: the lines at x = 100 and y = 100 take one cell off the room's width and height, the
// lines at x = 300 and y = 200 none. So the room fills (200 - 1) × (100 - 1) cells.
const ROOM_CELLS = 199 * 99;
// The 30 cells of the opening (row 100) are shared down the middle of the opening with the outside.
const DOOR_ROW = 30;

test('a door opening wider than the gap tolerance leaks; within it, the opening closes and the room keeps its full size', () => {
  assert.equal(dynamicFill(roomWithDoor, [200, 150], page), null, 'default tolerance: the fill runs out of the door');
  const area = polygonArea(dynamicFill(roomWithDoor, [200, 150], { ...page, gap: 40 })!);
  assert.ok(area >= ROOM_CELLS && area <= ROOM_CELLS + DOOR_ROW, `area ${area}, expected ${ROOM_CELLS}–${ROOM_CELLS + DOOR_ROW}`);
  // A tolerance below the opening (30) does not close it.
  assert.equal(dynamicFill(roomWithDoor, [200, 150], { ...page, gap: 24 }), null);
});

test('a large gap tolerance does not shrink the room (walls are not thickened into it)', () => {
  const closed = [...line(100, 100, 300, 100), ...roomWithDoor.slice(8)];
  for (const gap of [1.5, 10, 40, 80]) {
    const area = polygonArea(dynamicFill(closed, [200, 150], { ...page, gap })!);
    assert.equal(area, ROOM_CELLS, `gap ${gap}`);
  }
});

test('an L-shaped room with a door gap', () => {
  // (100,100) → (300,100) → (300,150) → (200,150) → (200,250) → (100,250), door at x 130–160 on the bottom.
  const L = [...line(100, 100, 300, 100), ...line(300, 100, 300, 150), ...line(300, 150, 200, 150), ...line(200, 150, 200, 250), ...line(200, 250, 160, 250), ...line(130, 250, 100, 250), ...line(100, 250, 100, 100)];
  // True area 200 × 50 + 100 × 100 = 20000. Edges with the room below or to the right of them (top
  // y = 100, 200 long; left x = 100, 150 long) lose a row or column of cells, sharing the corner cell.
  const cells = 20000 - 200 - 150 + 1;
  const area = polygonArea(dynamicFill(L, [150, 200], { ...page, gap: 40 })!);
  assert.ok(area >= cells && area <= cells + 30, `area ${area}, expected ${cells}–${cells + 30}`);
  assert.equal(dynamicFill(L, [150, 200], page), null, 'leaks without closing');
});

// The door: a leaf from the hinge (150, 100) into the room to (150, 130), and its swing, a quarter
// circle of radius 30 about the hinge back to the other jamb (180, 100), flattened into 9 chords.
const swing: number[] = [];
for (let k = 0; k < 9; k++) {
  const a0 = Math.PI / 2 - (k * Math.PI) / 18;
  const a1 = Math.PI / 2 - ((k + 1) * Math.PI) / 18;
  swing.push(150 + 30 * Math.cos(a0), 100 + 30 * Math.sin(a0), 150 + 30 * Math.cos(a1), 100 + 30 * Math.sin(a1));
}
const leaf = line(150, 100, 150, 130);
const withSwing = [...roomWithDoor, ...leaf, ...swing];
const curves = [...roomWithDoor.map(() => 0).slice(0, roomWithDoor.length / 4), 0, ...swing.slice(0, 9).map(() => 1)];

test('door swings are recognised: a quarter turn of curve, radius within the tolerance', () => {
  const s = doorSwings(withSwing, curves, 40);
  assert.deepEqual([...s].sort((a, b) => a - b), [6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.equal(doorSwings(withSwing, curves, 20).size, 0, 'radius 30 is wider than a 20 tolerance');
  // A full circle (a column) is not a door swing.
  const circle: number[] = [];
  for (let k = 0; k < 36; k++) circle.push(50 + 10 * Math.cos((k * Math.PI) / 18), 50 + 10 * Math.sin((k * Math.PI) / 18), 50 + 10 * Math.cos(((k + 1) * Math.PI) / 18), 50 + 10 * Math.sin(((k + 1) * Math.PI) / 18));
  assert.equal(doorSwings(circle, circle.map(() => 1), 40).size, 0);
});

test('a door swing does not cut its quarter circle out of the room', () => {
  // Without knowing which lines are curves, the leaf and swing close the opening and the fill
  // follows them: the room less the quarter circle, π × 30² / 4 = 706.9.
  const bare = polygonArea(dynamicFill(withSwing, [200, 150], page)!);
  const quarter = (Math.PI * 900) / 4;
  assert.ok(Math.abs(bare - (ROOM_CELLS - quarter)) < 60, `area ${bare}, expected about ${ROOM_CELLS - quarter}`);
  // Knowing them, with a tolerance covering the 30-wide door: the swing is left out, the opening
  // closes, and only the leaf (a 1-cell line 30 long, rows 101–130 of column 150) is not room.
  const area = polygonArea(dynamicFill(withSwing, [200, 150], { ...page, gap: 40, curves })!);
  assert.ok(area >= ROOM_CELLS - 30 && area <= ROOM_CELLS + DOOR_ROW, `area ${area}, expected ${ROOM_CELLS - 30}–${ROOM_CELLS + DOOR_ROW}`);
});

// --- Scans -------------------------------------------------------------------------------------

/** Deterministic random numbers (mulberry32). */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Scan {
  width: number;
  height: number;
  data: Uint8Array;
}
/** Paper brightness at x (a lighting gradient when `dim`), walls drawn at a quarter of it. */
function scan(opts: { door?: boolean; dim?: boolean; dark?: boolean } = {}): Scan {
  const width = 400;
  const height = 300;
  const paper = (x: number) => (opts.dark ? Math.round(240 - (180 * x) / (width - 1)) : opts.dim ? Math.round(250 - (140 * x) / (width - 1)) : 250);
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = paper(x);
  const ink = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data[y * width + x] = Math.round(paper(x) / 4);
  };
  // 4-pixel walls round the inside [100, 300) × [100, 200): 200 × 100 = 20000 pixels.
  if (opts.door) {
    ink(96, 96, 150, 100);
    ink(180, 96, 304, 100);
  } else ink(96, 96, 304, 100);
  ink(96, 200, 304, 204);
  ink(96, 96, 100, 204);
  ink(300, 96, 304, 204);
  return { width, height, data };
}
const ROOM_PX = 200 * 100;
// The door opening (30 wide, 4 deep: 120 pixels) is shared down the middle: 60 join the room.
const DOOR_HALF = 60;

test('binarize: ink found under uneven lighting, paper stays paper', () => {
  const img = scan({ dim: true });
  const ink = binarize(img);
  // Right-hand paper (110 grey) is darker than left-hand wall ink would be under a fixed 128 cut.
  assert.equal(ink[150 * 400 + 290], 0, 'dim paper inside the room');
  assert.equal(ink[150 * 400 + 350], 0, 'dim paper outside');
  assert.equal(ink[150 * 400 + 302], 1, 'the right wall');
  assert.equal(ink[150 * 400 + 97], 1, 'the left wall');
  let paperInk = 0;
  for (let y = 110; y < 190; y++) for (let x = 110; x < 290; x++) paperInk += ink[y * 400 + x]!;
  assert.equal(paperInk, 0, 'no ink inside the room');
});

test('removeSmallMarks drops specks and text but keeps walls', () => {
  const cols = 50;
  const g = new Uint8Array(cols * 50);
  for (let x = 0; x < 50; x++) g[10 * cols + x] = 1; // a wall line
  g[30 * cols + 30] = 1; // a speck
  for (let y = 20; y < 27; y++) for (let x = 5; x < 10; x++) g[y * cols + x] = 1; // a 5 × 7 letter
  removeSmallMarks(g, cols, 50, 12);
  assert.equal(g.reduce((a, b) => a + b, 0), 50, 'only the 50-cell wall is left');
});

test('scan: a room with a door opening closes with a gap tolerance', () => {
  const img = scan({ door: true });
  assert.equal(scanFill(img, [200, 150]), null, 'leaks through the door without one');
  const area = polygonArea(scanFill(img, [200, 150], { gap: 40 })!);
  assert.ok(Math.abs(area - (ROOM_PX + DOOR_HALF)) <= 30, `area ${area}, expected ${ROOM_PX + DOOR_HALF} ± 30`);
});

test('scan: paper darkening from 240 to 60 grey across the sheet', () => {
  // Under a fixed cut at 128 the right part of the room (paper below 128 from x = 250) would be ink.
  const area = polygonArea(scanFill(scan({ dark: true }), [150, 150])!);
  assert.equal(area, ROOM_PX);
});

test('scan: uneven lighting and salt-and-pepper noise', () => {
  const img = scan({ dim: true });
  const rnd = random(7);
  let pepperAtFace = 0;
  for (let i = 0; i < img.data.length; i++) {
    const r = rnd();
    if (r < 0.01) img.data[i] = 0;
    else if (r < 0.02) img.data[i] = 255;
  }
  // Pepper right against an inside wall face joins the wall: count those pixels (each is one less
  // pixel of room). Everything else is a speck on its own and is dropped.
  for (let y = 100; y < 200; y++) {
    for (let x = 100; x < 300; x++) {
      if (img.data[y * 400 + x] !== 0) continue;
      if (x === 100 || x === 299 || y === 100 || y === 199) pepperAtFace++;
    }
  }
  const seed: [number, number] = [201, 151];
  img.data[seed[1] * 400 + seed[0]] = 250;
  const area = polygonArea(scanFill(img, seed)!);
  // Pepper touching the face can also sit at a corner of a face pixel (8-connected): allow 1 % of
  // the face band (600 pixels) on top of the counted ones.
  assert.ok(Math.abs(area - (ROOM_PX - pepperAtFace)) <= 12, `area ${area}, expected ${ROOM_PX - pepperAtFace} (pepper at the faces: ${pepperAtFace})`);
  // And with a door tolerance the noise does not grow into walls everywhere.
  const gapped = polygonArea(scanFill(img, seed, { gap: 40 })!);
  assert.ok(Math.abs(gapped - (ROOM_PX - pepperAtFace)) <= 12, `with a gap tolerance: area ${gapped}`);
});

test('scan: text and a stipple hatch inside the room are ignored', () => {
  const img = scan({ door: true });
  const dot = (x0: number, y0: number, w: number, h: number) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) img.data[y * 400 + x] = 30;
  };
  // A stipple hatch: 2 × 2 dots every 10 pixels, 4 or more pixels clear of the walls, masked
  // around the room name (as CAD hatching is).
  for (let y = 105; y < 195; y += 10) for (let x = 105; x < 295; x += 10) if (x < 172 || x > 220 || y < 140 || y > 158) dot(x, y, 2, 2);
  // A room name: four 6 × 9 letters, the click lands on one.
  for (let k = 0; k < 4; k++) dot(180 + k * 9, 146, 6, 9);
  const at: [number, number] = [182, 150];
  // Kept as ink, the text is under the click, and with a door tolerance the dots fill the room.
  assert.equal(scanFill(img, at, { gap: 40, minFeature: 0 }), null);
  assert.equal(scanFill(img, [200, 120], { gap: 40, minFeature: 0 }), null, 'the dots, grown by the tolerance, leave no room');
  const area = polygonArea(scanFill(img, at, { gap: 40 })!);
  assert.ok(Math.abs(area - (ROOM_PX + DOOR_HALF)) <= 30, `area ${area}, expected ${ROOM_PX + DOOR_HALF} ± 30`);
});

test('scan: markups drawn on the page count as walls', () => {
  const img = scan({ door: true });
  // A line across the door's inside face closes it without any tolerance.
  const area = polygonArea(scanFill(img, [200, 150], { segments: [150, 99.5, 180, 99.5] })!);
  assert.equal(area, ROOM_PX);
});

test('gap tolerance as typed: screen pixels or a real length on a scaled page', () => {
  // 1/4" = 1'-0": 18 points to the foot.
  const scale: Scale = { metersPerPoint: 0.3048 / 18, unit: 'ft', feetInches: true, precision: 16, label: '1/4" = 1\'-0"' };
  assert.equal(gapToPoints('', 2, scale), undefined);
  assert.equal(gapToPoints('12', 2, scale), 6, '12 screen pixels at 200 %');
  assert.equal(gapToPoints('12 px', 2, scale), 6);
  assert.ok(Math.abs(gapToPoints(`3'6"`, 2, scale)! - 63) < 1e-9, '3.5 ft at 18 pt/ft');
  assert.ok(Math.abs(gapToPoints('1067 mm', 1, scale)! - (1.067 / 0.3048) * 18) < 1e-9);
  assert.equal(gapToPoints(`3'`, 1, null), null, 'a real length needs a scale');
  assert.equal(gapToPoints('wide', 1, scale), null);
});

test('binarize: the ink contrast and grey levels decide whether a faint line is ink', () => {
  // Paper at 200 with a one-pixel line at 176: 24 levels, about 12 % darker than the mean around it.
  const w = 60;
  const data = new Uint8ClampedArray(w * w).fill(200);
  for (let y = 0; y < w; y++) data[y * w + 30] = 176;
  const img = { width: w, height: w, data };
  const at = 30 * w + 30;
  // The mean of the 15 × 15 window holding the line: 200 - 24 / 15 = 198.4.
  assert.equal(binarize(img)[at], 0, 'default 15 %: 176 is above 198.4 × 0.85 = 168.6, so paper');
  assert.equal(binarize(img, undefined, { contrast: 0.1 })[at], 1, '10 %: 176 is below 198.4 × 0.9 = 178.6, and 22.4 levels ≥ 16');
  assert.equal(binarize(img, undefined, { contrast: 0.1, levels: 30 })[at], 0, '22.4 levels is short of 30');
  assert.equal(binarize(img, undefined, { contrast: 0.1 })[30 * w + 10], 0, 'the paper stays paper');
});

// Degenerate and oversized inputs: the fill must answer null (or a sensible region), never throw,
// hang or allocate without bound.
test('scanFill: empty, tiny and malformed images find nothing', () => {
  assert.equal(scanFill({ width: 0, height: 0, data: new Uint8Array(0) }, [0, 0]), null, 'empty');
  assert.equal(scanFill({ width: 1, height: 1, data: new Uint8Array([0]) }, [0, 0]), null, '1 × 1');
  assert.equal(scanFill({ width: 2, height: 2, data: new Uint8Array(4) }, [1, 1]), null, '2 × 2: under the 3 × 3 minimum');
  assert.equal(scanFill({ width: 10, height: 10, data: new Uint8Array(50).fill(255) }, [5, 5]), null, 'fewer pixels than width × height');
  assert.equal(scanFill({ width: 10.5, height: 10, data: new Uint8Array(200).fill(255) }, [5, 5]), null, 'a fractional width');
  const white = { width: 20, height: 20, data: new Uint8Array(400).fill(255) };
  assert.equal(scanFill(white, [Number.NaN, 5]), null, 'NaN point');
  assert.equal(scanFill(white, [5, Number.POSITIVE_INFINITY]), null, 'infinite point');
  assert.equal(scanFill(white, [-3, 5]), null, 'a point off the image');
});

test('scanFill: an all-black page is all wall, an all-white one is open to the edge', () => {
  const black = { width: 60, height: 60, data: new Uint8Array(3600) };
  assert.equal(scanFill(black, [30, 30]), null, 'the point is on ink');
  assert.equal(scanFill(black, [30, 30], { minFeature: 0 }), null);
  const white = { width: 60, height: 60, data: new Uint8Array(3600).fill(255) };
  assert.equal(scanFill(white, [30, 30]), null, 'nothing encloses the point');
  // A 3 × 3 image has one interior pixel and an open edge all round it.
  assert.equal(scanFill({ width: 3, height: 3, data: new Uint8Array(9).fill(255) }, [1, 1]), null);
});

test('scanFill: an image over the pixel cap is refused before anything is allocated for it', () => {
  const side = Math.ceil(Math.sqrt(MAX_SCAN_PIXELS)) + 1;
  // Sparse typed array of the real size would be 10 MB; the cap is checked first either way.
  const big = { width: side, height: side, data: new Uint8Array(0) };
  assert.equal(scanFill(big, [side / 2, side / 2]), null);
  const exact = { width: 3, height: Math.floor(MAX_SCAN_PIXELS / 3) + 1, data: new Uint8Array(0) };
  assert.equal(scanFill(exact, [1, 5]), null, 'one pixel over the cap');
});

test('dynamicFill: a page with no size, a NaN point or a grid over the cap finds nothing', () => {
  const box = [10, 10, 90, 10, 90, 10, 90, 90, 90, 90, 10, 90, 10, 90, 10, 10];
  assert.ok(dynamicFill(box, [50, 50], { width: 100, height: 100, cell: 1 }), 'the baseline room fills');
  assert.equal(dynamicFill([], [0, 0], { width: 0, height: 0 }), null, 'empty page');
  assert.equal(dynamicFill([], [0, 0], { width: 1, height: 1 }), null, '1 × 1 page');
  assert.equal(dynamicFill(box, [Number.NaN, 50], { width: 100, height: 100, cell: 1 }), null);
  assert.equal(dynamicFill(box, [50, 50], { width: Number.NaN, height: 100, cell: 1 }), null);
  assert.equal(dynamicFill(box, [50, 50], { width: 100, height: Number.POSITIVE_INFINITY, cell: 1 }), null);
  assert.equal(dynamicFill(box, [50, 50], { width: 100, height: 100, cell: 0.01 }), null, '10 000 × 10 000 cells is over the cap');
  assert.equal(dynamicFill([], [50, 50], { width: 100, height: 100, cell: 1 }), null, 'no line work at all: open to the edge');
});

test('fillGrid: many one-cell pockets, a gap wider than the grid, and a non-finite gap', () => {
  // A checkerboard of walls: every free cell is a pocket of its own (4-connected).
  const n = 400;
  const wall = new Uint8Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) wall[y * n + x] = (x + y) % 2;
  const one = fillGrid(wall, n, n, 200, 200, 0, 0.9)!;
  assert.equal(one.reduce((a, b) => a + b, 0), 1, 'the pocket is the seed cell alone');
  assert.equal(one[200 * n + 200], 1);
  // The room's walls and a gap of a million cells: grown over everything, so nothing is left.
  const room = new Uint8Array(20 * 20);
  for (let i = 0; i < 20; i++) room[i] = room[380 + i] = room[i * 20] = room[i * 20 + 19] = 1;
  assert.equal(fillGrid(room, 20, 20, 10, 10, 1e6, 0.9), null);
  const nan = fillGrid(room, 20, 20, 10, 10, Number.NaN, 0.95)!;
  assert.equal(nan.reduce((a, b) => a + b, 0), 18 * 18, 'a NaN gap is no gap: the 18 × 18 inside');
  assert.equal(fillGrid(room, 20, 20, 10.5, 10, 0, 0.95), null, 'a fractional seed');
});

test('removeSmallMarks: all-black and all-white grids', () => {
  const black = new Uint8Array(30 * 30).fill(1);
  removeSmallMarks(black, 30, 30, 12);
  assert.equal(black.reduce((a, b) => a + b, 0), 900, 'one mark as big as the grid stays');
  const white = new Uint8Array(30 * 30);
  removeSmallMarks(white, 30, 30, 12);
  assert.equal(white.reduce((a, b) => a + b, 0), 0);
  const one = new Uint8Array([1]);
  removeSmallMarks(one, 1, 1, 12);
  assert.equal(one[0], 0, 'a 1 × 1 grid holding a speck');
});

test('isPixelGap: the screen-pixel forms gapToPoints reads, and only those', () => {
  for (const ok of ['12', '12 px', '20px', '1.5', '1,5 PX', ' 7 ']) assert.equal(isPixelGap(ok), true, ok);
  for (const bad of ['', 'd', 'ddpx', '12 pt', '3 ft', '-4', 'px', '1.', '12px 3']) assert.equal(isPixelGap(bad), false, bad);
  // The toolbar's check and the parser agree: a value that is screen pixels is read as such.
  for (const t of ['12', '12 px', '1,5px']) assert.equal(typeof gapToPoints(t, 1, null), 'number', t);
  assert.equal(gapToPoints('ddpx', 1, null), null);
});

test('drawSegments (via dynamicFill): non-finite and huge segments neither hang nor spoil the fill', () => {
  const room = [10, 10, 90, 10, 90, 10, 90, 90, 90, 90, 10, 90, 10, 90, 10, 10];
  const stray = [0, 0, Infinity, 0, NaN, 5, 10, 5, -Infinity, -Infinity, Infinity, Infinity, -1e12, -10, 1e12, -10, 500, -1e12, 500, 1e12];
  const start = Date.now();
  const poly = dynamicFill([...room, ...stray], [50, 50], { width: 100, height: 100, cell: 1, gap: 0 });
  assert.ok(Date.now() - start < 2000, 'finished quickly');
  assert.ok(poly, 'the room is still filled');
});

test('drawSegments: a long off-page segment is clipped to the grid', () => {
  const wall = new Uint8Array(10 * 10);
  const start = Date.now();
  // Horizontal line at y = 5 far past both sides of the 10-wide grid.
  drawSegments(wall, 10, 10, [-1e12, 5, 1e12, 5], 1, null);
  assert.ok(Date.now() - start < 1000);
  for (let x = 0; x < 10; x++) assert.equal(wall[5 * 10 + x], 1, `x ${x}`);
  assert.equal(wall.reduce((a, b) => a + b, 0), 10);
  drawSegments(wall, 10, 10, [0, 0, Infinity, 0, NaN, 1, 2, 2], 1, null);
  assert.equal(wall.reduce((a, b) => a + b, 0), 10, 'non-finite segments draw nothing');
});

test('dynamicFill: a NaN cell size is rejected before any grid is made', () => {
  assert.equal(dynamicFill([0, 0, 10, 0], [5, 5], { width: 10, height: 10, cell: Number.NaN }), null);
});

test('fillGrid: a gap wider than the Uint16 chamfer can hold leaves nothing, as a gap wider than the grid does', () => {
  // 70 000 × 100 cells (7 M, within MAX_SCAN_PIXELS), walled all round: any gap over 100 cells is wider than it.
  const cols = 70_000;
  const rows = 100;
  const wall = new Uint8Array(cols * rows);
  for (let x = 0; x < cols; x++) wall[x] = wall[(rows - 1) * cols + x] = 1;
  for (let y = 0; y < rows; y++) wall[y * cols] = wall[y * cols + cols - 1] = 1;
  assert.equal(fillGrid(wall, cols, rows, 35_000, 50, 60_000, 1), null);
  assert.ok(fillGrid(wall, cols, rows, 35_000, 50, 10, 1), 'a small gap fills the room');
});
