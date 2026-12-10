import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Mask } from '@nb/align';
import { parseOperation, type Operation } from '@nb/ops';
import {
  aiAskOrder,
  aiCandidates,
  aiRegion,
  aiSuggestionOp,
  alignmentJobs,
  askAiPlacement,
  centredOn,
  commentGeometry,
  confirmOp,
  groupCarryItems,
  isAlreadyPlaced,
  mayMarkNotHere,
  otherSideKeepsPosition,
  pictureWithinLimit,
  needsScaleCheck,
  notHereOp,
  placeByHandOps,
  suggestionOp,
  unplacedWhy,
  type CarryItem,
  type CarryList,
  type CarryPage,
} from './carry.ts';
import { alignComments } from './carryAlign.ts';
import { ServerClientError } from '../connect/client.ts';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STREAM = uuid(1);
const REV2 = uuid(2);
const PAGE: CarryPage = { id: uuid(3), pageIndex: 0, sheetNumber: 'A-101', width: 400, height: 300 };
const OTHER_PAGE: CarryPage = { id: uuid(4), pageIndex: 1, sheetNumber: 'A-102', width: 400, height: 300 };

function item(n: number, extra: Partial<CarryItem> = {}, points = [[55, 55], [120, 100]]): CarryItem {
  return {
    markupId: uuid(100 + n),
    markupType: 'rectangle',
    title: `Comment ${n}`,
    issueId: uuid(200 + n),
    issueNumber: n,
    source: { revisionId: uuid(5), revisionLabel: '1', pageId: uuid(6), pageIndex: 0, sheetNumber: 'A-101', geometry: { points } as CarryItem['source']['geometry'] },
    targetPageId: PAGE.id,
    blocked: null,
    placement: null,
    canPlace: true,
    ...extra,
  };
}

function placed(state: 'suggested' | 'confirmed' | 'not_found', pageId = PAGE.id): NonNullable<CarryItem['placement']> {
  return {
    id: uuid(300),
    pageId,
    pageIndex: 0,
    method: 'aligned',
    confidence: 0.6,
    state,
    reason: state === 'not_found' ? 'content-missing' : null,
    geometry: { points: state === 'not_found' ? [] : [[1, 1], [2, 2]] } as CarryItem['source']['geometry'],
    geometryVersion: 4,
    stateVersion: 7,
  };
}

const list = (items: CarryItem[]): CarryList => ({ revisionId: REV2, streamId: STREAM, pages: [PAGE, OTHER_PAGE], items });

function ids(): () => string {
  let n = 900;
  return () => uuid(n++);
}

const payloadOf = (op: Operation) => op.payload as Record<string, unknown>;

function assertValid(ops: readonly Operation[]) {
  for (const op of ops) assert.equal(parseOperation(op).ok, true, `${op.type} is not a valid operation`);
}

test('every comment is in exactly one group, and those without a position say why', () => {
  const items = [
    item(1, { placement: placed('suggested') }),
    item(2, { placement: placed('confirmed') }),
    item(3, { placement: placed('not_found') }),
    item(4),
    item(5, { targetPageId: null, blocked: 'sheet_not_in_revision' }),
  ];
  const groups = groupCarryItems(items);
  assert.deepEqual(groups.suggested.map((i) => i.issueNumber), [1]);
  assert.deepEqual(groups.confirmed.map((i) => i.issueNumber), [2]);
  assert.deepEqual(groups.unplaced.map((i) => i.issueNumber), [3, 4, 5]);
  assert.deepEqual(groups.unplaced.map(unplacedWhy), ['content-missing', 'not_looked_for', 'sheet_not_in_revision']);
});

test('only comments with a page here, no placement and permission are looked for, one job per page pair', () => {
  const jobs = alignmentJobs(
    list([
      item(1),
      item(2),
      item(3, { targetPageId: OTHER_PAGE.id }),
      item(4, { placement: placed('not_found') }),
      item(5, { canPlace: false }),
      item(6, { targetPageId: null, blocked: 'no_sheet' }),
    ]),
  );
  assert.deepEqual(
    jobs.map((j) => [j.targetPageIndex, j.items.map((i) => i.issueNumber)]),
    [
      [0, [1, 2]],
      [1, [3]],
    ],
  );
});

test('only markups whose value depends on the scale ask for it to be checked', () => {
  assert.deepEqual(['length', 'area', 'volume', 'count', 'angle', 'cloud'].map(needsScaleCheck), [true, true, true, false, false, false]);
});

test('confirming changes only the state, against the version that was read', () => {
  const op = confirmOp({ streamId: STREAM, revisionId: REV2, newId: ids() }, item(1, { placement: placed('suggested') }));
  assert.equal(op.type, 'placement.patch');
  assert.equal(op.entityId, uuid(300));
  assert.deepEqual(op.payload, { placed: { state: 'confirmed' } });
  assert.deepEqual(op.basedOn, { state: 7 });
  assertValid([op]);
});

test('a shape is centred on the page without changing its size', () => {
  // The bounds of (10,20)-(30,60) are centred on (20,40); the page's middle is (200,150).
  assert.deepEqual(centredOn({ points: [[10, 20], [30, 60]] }, PAGE).points, [
    [190, 130],
    [210, 170],
  ]);
});

test('placing by hand creates an unconfirmed manual position', () => {
  const [op, ...rest] = placeByHandOps({ streamId: STREAM, revisionId: REV2, newId: ids() }, item(1), PAGE);
  assert.equal(rest.length, 0);
  assert.equal(op!.type, 'placement.create');
  assert.equal(payloadOf(op!).method, 'manual');
  assert.equal(payloadOf(op!).state, 'suggested');
  assert.equal(payloadOf(op!).confidence, null);
  assertValid([op!]);
});

test('placing by hand replaces a record of not finding it, on the same page or another', () => {
  const notFound = item(1, { placement: placed('not_found') });
  const same = placeByHandOps({ streamId: STREAM, revisionId: REV2, newId: ids() }, notFound, PAGE);
  assert.deepEqual(same.map((op) => op.type), ['placement.patch']);
  assert.deepEqual(same[0]!.basedOn, { geometry: 4, state: 7 });
  assertValid(same);

  const moved = placeByHandOps({ streamId: STREAM, revisionId: REV2, newId: ids() }, notFound, OTHER_PAGE);
  assert.deepEqual(moved.map((op) => op.type), ['placement.delete', 'placement.create']);
  assert.equal(moved[0]!.batchId, moved[1]!.batchId);
  assert.equal(payloadOf(moved[1]!).pageId, OTHER_PAGE.id);
  assertValid(moved);
});

// A generated pair of revisions: a small plan, then the same plan shifted by (14, -9) with the
// top-right room taken out. One pixel is one point.

function strokeRect(m: Mask, x: number, y: number, w: number, h: number) {
  const fill = (rx: number, ry: number, rw: number, rh: number) => {
    for (let j = Math.max(0, ry); j < Math.min(m.height, ry + rh); j++) {
      for (let i = Math.max(0, rx); i < Math.min(m.width, rx + rw); i++) m.data[j * m.width + i] = 1;
    }
  };
  fill(x, y, w, 2);
  fill(x, y + h - 2, w, 2);
  fill(x, y, 2, h);
  fill(x + w - 2, y, 2, h);
}

function plan(dx: number, dy: number, withRoomB: boolean): Mask {
  const m: Mask = { width: 400, height: 300, data: new Uint8Array(400 * 300) };
  const rooms = [
    [10, 10, 380, 280],
    [40, 40, 120, 90],
    [65, 65, 40, 25],
    [60, 170, 240, 80],
    [110, 190, 50, 40],
    ...(withRoomB
      ? [
          [220, 40, 120, 90],
          [250, 70, 50, 30],
        ]
      : []),
  ];
  for (const [x, y, w, h] of rooms) strokeRect(m, x! + dx, y! + dy, w!, h!);
  return m;
}

const words = (dx: number, dy: number, withRoomB: boolean) =>
  [
    { text: 'LOBBY', x0: 70, y0: 50, x1: 110, y1: 60 },
    ...(withRoomB ? [{ text: 'OFFICE', x0: 250, y0: 50, x1: 295, y1: 60 }] : []),
    { text: 'HALL', x0: 190, y0: 200, x1: 225, y1: 210 },
  ].map((w) => ({ text: w.text, x0: w.x0 + dx, y0: w.y0 + dy, x1: w.x1 + dx, y1: w.y1 + dy }));

test('on a generated revision, each open comment is either suggested where it moved to or listed with a reason', () => {
  const comments = [
    item(1), // in the top-left room, which only moved
    item(2, {}, [[245, 65], [305, 105]]), // around the fitting in the room that was taken out
    item(3, {}, [[105, 185], [165, 235]]), // around the fitting in the bottom room
  ];
  const results = alignComments(
    {
      oldSize: { width: 400, height: 300 },
      newSize: { width: 400, height: 300 },
      oldMask: plan(0, 0, true),
      newMask: plan(14, -9, false),
      scale: 1,
      oldWords: words(0, 0, true),
      newWords: words(14, -9, false),
    },
    comments.map((c) => commentGeometry(c.source.geometry)),
  );
  const newId = ids();
  const ops = comments.map((c, i) => suggestionOp({ streamId: STREAM, revisionId: REV2, newId }, c, PAGE.id, results[i]!));
  assertValid(ops);

  assert.deepEqual(
    ops.map((op) => payloadOf(op).state),
    ['suggested', 'not_found', 'suggested'],
  );
  // The corners, each moved by (14, -9).
  assert.deepEqual((payloadOf(ops[0]!).geometry as { points: number[][] }).points, [
    [69, 46],
    [134, 91],
  ]);
  assert.deepEqual((payloadOf(ops[2]!).geometry as { points: number[][] }).points, [
    [119, 176],
    [179, 226],
  ]);
  // Nothing is guessed for the one that has gone.
  assert.deepEqual(payloadOf(ops[1]!).geometry, { points: [] });
  assert.equal(payloadOf(ops[1]!).reason, 'content-missing');

  const after = comments.map((c, i) => ({
    ...c,
    placement: { ...placed(payloadOf(ops[i]!).state as 'suggested' | 'not_found'), reason: (payloadOf(ops[i]!).reason as 'content-missing') ?? null },
  }));
  const groups = groupCarryItems(after);
  assert.deepEqual(groups.suggested.map((i) => i.issueNumber), [1, 3]);
  assert.deepEqual(groups.unplaced.map((i) => i.issueNumber), [2]);
  assert.equal(groups.confirmed.length, 0);
});

test('a suggested or confirmed carried position can be marked as not here, by someone who may place it', () => {
  assert.equal(mayMarkNotHere(item(1, { placement: placed('suggested') })), true);
  assert.equal(mayMarkNotHere(item(2, { placement: placed('confirmed') })), true);
  assert.equal(mayMarkNotHere(item(3, { placement: placed('not_found') })), false);
  assert.equal(mayMarkNotHere(item(4)), false);
  assert.equal(mayMarkNotHere(item(5, { placement: placed('suggested'), canPlace: false })), false);
  assert.equal(mayMarkNotHere(item(6, { placement: { ...placed('confirmed'), method: 'original' } })), false);
});

test('rejecting a position already sent to another side is said to leave it there', () => {
  const sent = (state: 'suggested' | 'confirmed' | 'not_found') => ({ ...placed(state), sentAcross: true });
  assert.equal(otherSideKeepsPosition(item(1, { placement: sent('confirmed') })), true);
  // Still true once it has been marked as not here: placing it elsewhere deletes only this side's.
  assert.equal(otherSideKeepsPosition(item(2, { placement: sent('not_found') })), true);
  assert.equal(otherSideKeepsPosition(item(3, { placement: placed('confirmed') })), false);
  assert.equal(otherSideKeepsPosition(item(4, { placement: sent('confirmed'), canPlace: false })), false);
  assert.equal(otherSideKeepsPosition(item(5)), false);
});

test('marking a position as not here records why, against the versions that were seen', () => {
  const rejectedItem = item(1, { placement: placed('confirmed') });
  const op = notHereOp({ streamId: STREAM, revisionId: REV2, newId: ids() }, rejectedItem);
  assertValid([op]);
  assert.equal(op.type, 'placement.patch');
  assert.equal(op.entityId, uuid(300));
  assert.deepEqual(op.basedOn, { geometry: 4, state: 7 });
  assert.deepEqual(payloadOf(op), {
    geometry: { points: [] },
    placed: { method: 'manual', confidence: null, state: 'not_found', reason: 'marked-not-here' },
  });
  const after: CarryItem = { ...rejectedItem, placement: { ...rejectedItem.placement!, state: 'not_found', reason: 'marked-not-here' } };
  assert.deepEqual(groupCarryItems([after]).unplaced, [after]);
  assert.equal(unplacedWhy(after), 'marked-not-here');
});

test('a comment someone else placed meanwhile is not one that could not be checked', () => {
  assert.equal(isAlreadyPlaced(new ServerClientError(409, 'conflict')), true);
  assert.equal(isAlreadyPlaced(new ServerClientError(403, 'forbidden')), false);
  assert.equal(isAlreadyPlaced(new TypeError('fetch failed')), false);
});

test('an arc on a page that turned has its start and end angles turned with it', () => {
  const source = (extra: object) => {
    const base = item(1);
    return { ...base, markupType: 'ellipticalArc', source: { ...base.source, geometry: { points: [[100, 100], [200, 150]], arcAngles: [0, 180], ...extra } as CarryItem['source']['geometry'] } };
  };
  const found = (points: [number, number][], rotation?: number) =>
    ({ kind: 'suggested', confidence: 0.9, pageConfidence: 0.9, local: null, geometry: { points, ...(rotation === undefined ? {} : { rotation }) } }) as const;
  const geometryOf = (from: CarryItem, result: ReturnType<typeof found>) =>
    payloadOf(suggestionOp({ streamId: STREAM, revisionId: REV2, newId: ids() }, from, PAGE.id, result)).geometry;

  // A quarter turn clockwise, (x, y) -> (500 - y, x). The arc over the top, east to west, now runs
  // over the right-hand side: from south (-90) to north (90).
  const quarter: [number, number][] = [[400, 100], [350, 200]];
  assert.deepEqual(geometryOf(source({}), found(quarter)), { points: quarter, arcAngles: [-90, 90] });
  // Only moved: the angles stay.
  const shifted: [number, number][] = [[130, 90], [230, 140]];
  assert.deepEqual(geometryOf(source({}), found(shifted)), { points: shifted, arcAngles: [0, 180] });
  // A shape that has a rotation takes the turn there.
  assert.deepEqual(geometryOf(source({ rotation: 0 }), found(shifted, 90)), { points: shifted, rotation: 90, arcAngles: [0, 180] });
});

test('with no AI service on the server there is nothing to ask about', () => {
  const unfound = item(1, { placement: placed('not_found') });
  assert.deepEqual(aiCandidates(list([unfound])), []);
  assert.deepEqual(aiCandidates({ ...list([unfound]), aiPlacement: false }), []);
});

test('the AI is asked only about comments alignment did not find, that this person may place', () => {
  const unfound = (extra: Partial<NonNullable<CarryItem['placement']>> = {}) => ({ ...placed('not_found'), ...extra });
  const items = [
    item(1, { placement: unfound() }),
    item(2, { placement: placed('suggested') }),
    item(3, { placement: placed('confirmed') }),
    item(4),
    item(5, { placement: unfound(), canPlace: false }),
    item(6, { placement: unfound({ method: 'manual', reason: 'marked-not-here' }) }),
    item(7, { placement: unfound({ reason: 'empty-geometry' }) }),
    item(8, { placement: unfound({ pageId: OTHER_PAGE.id }) }),
  ];
  assert.deepEqual(aiCandidates({ ...list(items), aiPlacement: true }).map((i) => i.issueNumber), [1]);
});

test('the AI is shown the comment with drawing around it, within the page', () => {
  const region = (points: number[][]) => aiRegion({ points } as CarryItem['source']['geometry'], { width: 400, height: 300 });
  // 100 wide and 50 tall, so 100 all round: 0..300 across, 0..250 down.
  assert.deepEqual(region([[100, 100], [200, 150]]), { x: 0, y: 0, width: 300, height: 250 });
  // Small, so the least margin, 72: 128..282 across, 78..232 down.
  assert.deepEqual(region([[200, 150], [210, 160]]), { x: 128, y: 78, width: 154, height: 154 });
  // Against the far corner: cut off at the page's edges.
  assert.deepEqual(region([[390, 290], [400, 300]]), { x: 318, y: 218, width: 82, height: 82 });
});

test("an AI position is recorded as a suggestion by AI, on the version it was asked about", () => {
  const unfound = item(1, { placement: placed('not_found') });
  const op = aiSuggestionOp({ streamId: STREAM, revisionId: REV2, newId: ids() }, unfound, { kind: 'suggested', geometry: { points: [[75, 65], [140, 110]] }, confidence: 0.95 });
  assertValid([op]);
  assert.equal(op.type, 'placement.patch');
  assert.equal(op.entityId, unfound.placement!.id);
  assert.deepEqual(op.basedOn, { geometry: 4, state: 7 });
  assert.deepEqual(payloadOf(op), { geometry: { points: [[75, 65], [140, 110]] }, placed: { method: 'ai', confidence: 0.95, state: 'suggested' } });
});

test('an AI suggestion is checked like any other: it can be confirmed or sent back', () => {
  const suggested = item(1, { placement: { ...placed('suggested'), method: 'ai' } });
  assert.deepEqual(groupCarryItems([suggested]).suggested, [suggested]);
  assert.equal(mayMarkNotHere(suggested), true);
  const context = { streamId: STREAM, revisionId: REV2, newId: ids() };
  assert.deepEqual(payloadOf(confirmOp(context, suggested)), { placed: { state: 'confirmed' } });
  assert.equal((payloadOf(notHereOp(context, suggested)).placed as { state: string }).state, 'not_found');
});

test('asking sends the pictures to this server only, and a refusal is an error', async () => {
  const calls: string[] = [];
  const target = { projectId: 'p 1', documentId: 'd', revisionId: 'r' };
  const body = { oldRegion: { x: 0, y: 0, width: 1, height: 1 }, oldImage: 'a', newImage: 'b' };
  const outcome = await askAiPlacement(target, 'm/1', body, async (url, init) => {
    calls.push(url);
    assert.deepEqual(JSON.parse(String(init?.body)), body);
    return new Response(JSON.stringify({ kind: 'none', reason: 'timeout' }));
  });
  assert.deepEqual(outcome, { kind: 'none', reason: 'timeout' });
  assert.deepEqual(calls, ['/api/projects/p%201/documents/d/revisions/r/carry/m%2F1/ai-suggestion']);
  await assert.rejects(askAiPlacement(target, 'm', body, async () => new Response('{"error":"rate_limited"}', { status: 429 })), ServerClientError);
});

test('comments already asked about are asked after the others, longest ago first', () => {
  const [one, two, three, four] = [item(1), item(2), item(3), item(4)];
  const all = [one, two, three, four];
  const order = (asked: string[]) => aiAskOrder(all, new Set(asked)).map((i) => i.issueNumber);
  assert.deepEqual(order([]), [1, 2, 3, 4]);
  // The first two got no position: the rest come first, so a limit on requests does not hide them.
  assert.deepEqual(order([one.markupId, two.markupId]), [3, 4, 1, 2]);
  // All asked: the one asked longest ago is next. One no longer a candidate is left out.
  assert.deepEqual(order([three.markupId, 'placed-since', one.markupId, four.markupId, two.markupId]), [3, 1, 4, 2]);
});

test('a picture too large to send is drawn at half the size, then a quarter, then given up', async () => {
  const drawn: number[] = [];
  // As many bytes as the side has pixels.
  const draw = async (side: number) => {
    drawn.push(side);
    return new Uint8Array(side);
  };
  const picture = async (maxBytes: number) => {
    drawn.length = 0;
    return (await pictureWithinLimit(2048, draw, maxBytes)).length;
  };
  assert.equal(await picture(2048), 2048);
  assert.deepEqual(drawn, [2048]);
  assert.equal(await picture(1500), 1024);
  assert.deepEqual(drawn, [2048, 1024]);
  assert.equal(await picture(600), 512);
  assert.deepEqual(drawn, [2048, 1024, 512]);
  await assert.rejects(picture(500), /too large/);
  assert.deepEqual(drawn, [2048, 1024, 512]);
});
