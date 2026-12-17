import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBatch, applyOp } from './apply.ts';
import { applyAll, ctx, op, rejected, withMarkup } from './fixtures.ts';

const place = (id: string, markupId = 'm1') =>
  op('placement.create', id, { markupId, revisionId: 'revB', pageId: 'page7', geometry: { points: [[5, 5], [15, 15]], rotation: 90 }, method: 'aligned', confidence: 0.8, state: 'suggested' });

test('a markup has a placement on each revision; moving one does not move the others', () => {
  const { state, placeOp } = withMarkup();
  const after = applyAll(state, [place('p2'), op('placement.patch', 'p2', { geometry: { points: [[6, 6], [16, 16]] } }, { basedOn: { geometry: 0 } })]);
  assert.deepEqual(after.placements.p1!.geometry.points, [[0, 0], [10, 10]]);
  assert.equal(after.placements.p1!.createdBy, placeOp);
  assert.deepEqual(after.placements.p2!.geometry, { points: [[6, 6], [16, 16]], rotation: 90 });
  assert.equal(after.placements.p2!.revisionId, 'revB');
});

test('confirming a suggestion and nudging it are different groups', () => {
  const { state } = withMarkup();
  const s = applyAll(state, [place('p2')]);
  const confirm = op('placement.patch', 'p2', { placed: { state: 'confirmed', method: 'manual', confidence: null } }, { basedOn: { state: 0 } });
  const nudge = op('placement.patch', 'p2', { geometry: { rotation: null } }, { basedOn: { geometry: 0 } });
  const after = applyAll(s, [confirm, nudge]);
  const p = after.placements.p2!;
  assert.equal(p.state, 'confirmed');
  assert.equal(p.method, 'manual');
  assert.equal(p.confidence, null);
  assert.deepEqual(p.geometry, { points: [[5, 5], [15, 15]] });
  // A second move from the old base conflicts.
  const r = rejected(applyOp(after, op('placement.patch', 'p2', { geometry: { points: [[0, 0]] } }, { basedOn: { geometry: 0 } }), ctx('bob')));
  assert.deepEqual(r, { code: 'conflict', conflicts: [{ kind: 'placement', id: 'p2', groups: ['geometry'] }] });
});

test("a placement needs its markup, alive; deleting it doesn't", () => {
  const { state } = withMarkup();
  assert.deepEqual(rejected(applyOp(state, place('p2', 'ghost'), ctx())), { code: 'not_found', kind: 'markup', id: 'ghost' });
  const deleted = applyAll(state, [op('markup.delete', 'm1', {})]);
  assert.deepEqual(rejected(applyOp(deleted, place('p2'), ctx())), { code: 'deleted', kind: 'markup', id: 'm1' });
  assert.equal(rejected(applyOp(deleted, op('placement.patch', 'p1', { geometry: { depth: 3 } }, { basedOn: { geometry: 0 } }), ctx())).code, 'deleted');
  const gone = applyAll(deleted, [op('placement.delete', 'p1', {})]);
  assert.equal(gone.placements.p1!.deleted, true);
});

test("a placement's shape holds geometry only", () => {
  const { state } = withMarkup();
  const bad = op('placement.create', 'p2', { markupId: 'm1', revisionId: 'r', pageId: 'p', geometry: { points: [], text: 'no' }, method: 'manual', confidence: null, state: 'confirmed' } as never);
  assert.equal(rejected(applyOp(state, bad, ctx())).code, 'invalid');
  assert.equal(rejected(applyOp(state, op('placement.patch', 'p1', { geometry: { style: {} } } as never, { basedOn: { geometry: 0 } }), ctx())).code, 'invalid');
  assert.equal(rejected(applyOp(state, op('placement.patch', 'p1', {}), ctx())).code, 'invalid');
  assert.equal(rejected(applyOp(state, place('p1'), ctx())).code, 'exists');
});

test('undefined geometry entries in placement.patch are ignored', () => {
  const { state } = withMarkup();
  assert.equal(rejected(applyOp(state, op('placement.patch', 'p1', { geometry: { rotation: undefined } }), ctx())).code, 'invalid');
  const after = applyAll(state, [op('placement.patch', 'p1', { geometry: { points: undefined, rotation: 90 } }, { basedOn: { geometry: 0 } })]);
  assert.equal(after.placements.p1!.geometry.rotation, 90);
});

test('a placement that was not found has no shape until someone gives it one', () => {
  const { state } = withMarkup();
  const create = (over: object) =>
    op('placement.create', 'p2', { markupId: 'm1', revisionId: 'revB', pageId: 'page7', geometry: { points: [] }, method: 'aligned', confidence: 0.2, state: 'not_found', reason: 'content-missing', ...over } as never);
  // A reason belongs only to a placement that was not found.
  assert.equal(rejected(applyOp(state, create({ state: 'suggested' }), ctx())).code, 'invalid');
  const s = applyAll(state, [create({})]);
  assert.equal(s.placements.p2!.reason, 'content-missing');
  // Confirming it without saying where it is would confirm nothing.
  assert.equal(rejected(applyOp(s, op('placement.patch', 'p2', { placed: { state: 'confirmed' } }, { basedOn: { state: 0 } }), ctx())).code, 'invalid');
  const byHand = applyAll(s, [
    op('placement.patch', 'p2', { geometry: { points: [[1, 2], [3, 4]] }, placed: { method: 'manual', confidence: null, state: 'confirmed' } }, { basedOn: { geometry: 0, state: 0 } }),
  ]);
  assert.equal(byHand.placements.p2!.state, 'confirmed');
  assert.equal('reason' in byHand.placements.p2!, false);
  assert.deepEqual(byHand.placements.p1, state.placements.p1);
});

test('a markup sits once on each revision: two concurrent moves cannot both land', () => {
  const { state } = withMarkup();
  const moveTo = (newId: string, pageId: string) => [
    op('placement.delete', 'p1', {}, { batchId: `move-${newId}`, batchSize: 2 }),
    op('placement.create', newId, { markupId: 'm1', revisionId: 'revA', pageId, geometry: { points: [[0, 0], [10, 10]] }, method: 'original', confidence: null, state: 'confirmed' }, { batchId: `move-${newId}`, batchSize: 2 }),
  ];
  // Bob moves m1 to page 2 first; Ann's move from the same starting point now conflicts.
  const moved = applyAll(state, moveTo('p2', 'page2'), ctx('bob'));
  const second = applyBatch(moved, moveTo('p3', 'page3'), ctx('ann'));
  assert.equal(second.ok, false);
  assert.deepEqual(!second.ok && second.rejection, { code: 'conflict', conflicts: [{ kind: 'placement', id: 'p2', groups: ['deleted'] }] });

  // Restoring the old placement while the markup sits elsewhere on that revision conflicts too.
  assert.deepEqual(rejected(applyOp(moved, op('placement.restore', 'p1', {}), ctx('ann'))), {
    code: 'conflict',
    conflicts: [{ kind: 'placement', id: 'p2', groups: ['deleted'] }],
  });
  // Moving back (delete the new one, restore the old) is fine, and so is a placement on another revision.
  const back = applyAll(moved, [op('placement.delete', 'p2', {}), op('placement.restore', 'p1', {})]);
  assert.equal(back.placements.p1!.deleted, false);
  const other = applyAll(back, [place('p4')]);
  assert.equal(other.placements.p4!.revisionId, 'revB');
});

test('a person can say a position is wrong, which records why and takes its shape away', () => {
  const { state } = withMarkup();
  const s = applyAll(state, [place('p2')]);
  // A reason cannot be put on a position that stays.
  const stays = op('placement.patch', 'p2', { placed: { reason: 'marked-not-here' } }, { basedOn: { state: 0 } });
  assert.equal(rejected(applyOp(s, stays, ctx())).code, 'invalid');
  const notHere = op('placement.patch', 'p2', { geometry: { points: [] }, placed: { method: 'manual', confidence: null, state: 'not_found', reason: 'marked-not-here' } }, { basedOn: { geometry: 0, state: 0 } });
  const after = applyAll(s, [notHere]);
  const p = after.placements.p2!;
  assert.deepEqual([p.state, p.reason, p.confidence, p.geometry.points], ['not_found', 'marked-not-here', null, []]);
  assert.deepEqual(after.placements.p1, state.placements.p1);
});
