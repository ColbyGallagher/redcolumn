import assert from 'node:assert/strict';
import test from 'node:test';
import { SnapIndex } from './snap.ts';
import { pickVectorCandidates } from './vectorPick.ts';

function segs(...list: [number, number, number, number][]): Float32Array {
  return new Float32Array(list.flat());
}

test('pickVectorCandidates returns null when empty or outside radius', () => {
  const empty = new SnapIndex(new Float32Array(0));
  assert.equal(pickVectorCandidates(empty, [10, 10], 8), null);

  const idx = new SnapIndex(segs([0, 0, 100, 0]));
  assert.equal(pickVectorCandidates(idx, [50, 20], 8), null);
});

test('skips paper-only mask segments and degenerate segments', () => {
  // Segment 0: visible wall at y=10; Segment 1: white paper mask closer to cursor at y=8; Segment 2: degenerate dot
  const data = segs([0, 10, 100, 10], [0, 8, 100, 8], [50, 8, 50.1, 8]);
  const paper = new Uint8Array([0, 1, 0]);
  const idx = new SnapIndex(data, 24, undefined, paper);

  const res = pickVectorCandidates(idx, [50, 8], 8);
  assert.ok(res);
  assert.equal(res.seed, 0);
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0]!.kind, 'single');
  assert.deepEqual(res.candidates[0]!.points, [[0, 10], [100, 10]]);
});

test('merges unbranched collinear split segments into one single line', () => {
  // Straight wall split into 3 collinear segments with no branches.
  const idx = new SnapIndex(segs([0, 0, 40, 0], [40, 0, 75, 0], [75, 0, 120, 0]));
  const res = pickVectorCandidates(idx, [55, 1], 8);
  assert.ok(res);
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0]!.kind, 'single');
  assert.equal(res.candidates[0]!.closed, false);
  assert.deepEqual(res.candidates[0]!.points, [[0, 0], [120, 0]]);
});

test('groups flattened Bézier curve facets into one single curve pick', () => {
  // 4 consecutive curve segments approximating a quarter circle.
  const pts: [number, number][] = [];
  for (let i = 0; i <= 4; i++) {
    const a = (i / 4) * (Math.PI / 2);
    pts.push([Math.cos(a) * 50, Math.sin(a) * 50]);
  }
  const flat: [number, number, number, number][] = [];
  for (let i = 0; i < 4; i++) flat.push([pts[i]![0], pts[i]![1], pts[i + 1]![0], pts[i + 1]![1]]);
  const curves = new Uint8Array([1, 1, 1, 1]);
  const idx = new SnapIndex(segs(...flat), 24, curves);

  const midX = (pts[1]![0] + pts[2]![0]) / 2;
  const midY = (pts[1]![1] + pts[2]![1]) / 2;
  const res = pickVectorCandidates(idx, [midX, midY], 8);
  assert.ok(res);
  assert.equal(res.candidates[0]!.kind, 'single');
  assert.equal(res.candidates[0]!.segmentCount, 4);
  assert.equal(res.candidates[0]!.points.length, 5);
});

test('open L-shaped polyline produces single and chain candidates', () => {
  const idx = new SnapIndex(segs([0, 0, 100, 0], [100, 0, 100, 80], [100, 80, 160, 80]));
  const res = pickVectorCandidates(idx, [50, 1], 8);
  assert.ok(res);
  assert.deepEqual(res.candidates.map((c) => c.kind), ['single', 'chain']);
  assert.deepEqual(res.candidates[0]!.points, [[0, 0], [100, 0]]);
  assert.equal(res.candidates[1]!.closed, false);
  assert.deepEqual(res.candidates[1]!.points, [[0, 0], [100, 0], [100, 80], [160, 80]]);
});

test('isolated closed rectangle deduplicates loop when identical to closed chain', () => {
  const idx = new SnapIndex(
    segs(
      [0, 0, 200, 0],
      [200, 0, 200, 100],
      [200, 100, 0, 100],
      [0, 100, 0, 0],
    ),
  );
  const res = pickVectorCandidates(idx, [100, 1], 8);
  assert.ok(res);
  assert.deepEqual(res.candidates.map((c) => c.kind), ['single', 'chain']);
  assert.equal(res.candidates[1]!.closed, true);
  assert.equal(res.candidates[1]!.points.length, 4);
});

test('two-room floor plan with T-junctions produces 3-step single -> chain -> loop', () => {
  // Outer rectangle 200x100 divided at x=80 by an interior partition wall (T-junctions at (80,0) and (80,100)).
  const idx = new SnapIndex(
    segs(
      [0, 0, 80, 0],       // 0: top-left wall
      [80, 0, 200, 0],     // 1: top-right wall
      [200, 0, 200, 100],  // 2: right wall
      [200, 100, 80, 100], // 3: bottom-right wall
      [80, 100, 0, 100],   // 4: bottom-left wall
      [0, 100, 0, 0],      // 5: left wall
      [80, 0, 80, 100],    // 6: interior partition
    ),
  );

  // Hovering top-left wall:
  // 1) single: [0,0] -> [80,0] (stops at T-junction)
  // 2) chain: continues straight through both T-junctions -> outer 200x100 perimeter (closed)
  // 3) loop: turns down the interior partition -> 80x100 left room loop (closed)
  const topRes = pickVectorCandidates(idx, [40, 1], 8);
  assert.ok(topRes);
  assert.deepEqual(topRes.candidates.map((c) => c.kind), ['single', 'chain', 'loop']);
  assert.deepEqual(topRes.candidates[0]!.points, [[0, 0], [80, 0]]);
  assert.equal(topRes.candidates[1]!.closed, true);
  assert.equal(topRes.candidates[1]!.points.length, 4); // outer 200x100 simplified to 4 corners
  assert.equal(topRes.candidates[2]!.closed, true);
  assert.equal(topRes.candidates[2]!.points.length, 4); // inner 80x100 room
  // Verify the loop's max x is 80 (the smaller left room, not the 200-wide building).
  assert.equal(Math.max(...topRes.candidates[2]!.points.map((p) => p[0])), 80);

  // Hovering interior partition wall:
  // 1) single: [80,0] -> [80,100]
  // 2) chain stops at both T-junctions (identical to single, deduplicated)
  // 3) loop: left room 80x100 (smaller area than right room 120x100)
  const partRes = pickVectorCandidates(idx, [81, 50], 8);
  assert.ok(partRes);
  assert.deepEqual(partRes.candidates.map((c) => c.kind), ['single', 'loop']);
  assert.equal(partRes.candidates[1]!.closed, true);
  assert.equal(Math.min(...partRes.candidates[1]!.points.map((p) => p[0])), 0);
  assert.equal(Math.max(...partRes.candidates[1]!.points.map((p) => p[0])), 80);
});

test('bridges micro-gaps within endpoint tolerance and deduplicates double-drawn CAD lines', () => {
  // Micro-gap of 0.3 pt at corner (100, 0) + duplicate overlapping segment on the second wall.
  const idx = new SnapIndex(
    segs(
      [0, 0, 100, 0],
      [100.3, 0, 100.3, 80],
      [100.3, 80, 100.3, 0], // duplicate reversed
      [100.3, 80, 160, 80],
    ),
  );
  const res = pickVectorCandidates(idx, [50, 0], 8);
  assert.ok(res);
  assert.deepEqual(res.candidates.map((c) => c.kind), ['single', 'chain']);
  assert.equal(res.candidates[1]!.points.length, 4);
});

test('respects maxSegments safety cap on long zig-zag runs', () => {
  const list: [number, number, number, number][] = [];
  for (let i = 0; i < 40; i++) {
    list.push([i * 10, i % 2 === 0 ? 0 : 10, (i + 1) * 10, i % 2 === 0 ? 10 : 0]);
  }
  const idx = new SnapIndex(segs(...list));
  const res = pickVectorCandidates(idx, [5, 5], 8, { maxSegments: 10 });
  assert.ok(res);
  assert.equal(res.candidates[1]!.kind, 'chain');
  assert.ok(res.candidates[1]!.segmentCount <= 10);
});
