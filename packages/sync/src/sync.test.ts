import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup, MarkupDocument, MarkupType, Point } from '@nb/markup';
import { applyOp, emptyState, PROTOCOL_VERSION, type Actor as OpsActor, type Operation } from '@nb/ops';
import { SyncDocument, type SyncDocumentOptions } from './document.ts';
import { FakeSyncServer } from './inProcess.ts';
import { MemorySyncPersistence } from './persistence.ts';
import { rebasePending } from './rebase.ts';
import type { SyncFacet } from './types.ts';

const STYLE = { stroke: '#d92d20', fill: null, width: 2, opacity: 1 };
const PAGES = ['page-a101', 'page-a102', 'page-a103'] as const;

const ANN: OpsActor = { userId: 'ann', partyId: 'party-north', groupId: null };
const BEN: OpsActor = { userId: 'ben', partyId: 'party-north', groupId: null };

function makeMarkup(id: string, overrides: Partial<Markup> = {}): Markup {
  return {
    id,
    type: 'rect',
    pageIndex: 0,
    points: [[10, 20], [110, 80]],
    style: { ...STYLE },
    status: 'none',
    author: 'Ann',
    createdAt: 100,
    modifiedAt: 100,
    ...overrides,
  };
}

function makeShape(id: string, type: MarkupType, points: Point[], extra: Partial<Markup> = {}): Markup {
  return makeMarkup(id, { type, points, ...extra });
}

async function openClient(
  server: FakeSyncServer,
  actor: OpsActor,
  options: Partial<SyncDocumentOptions> & { autoConnect?: boolean; name?: string } = {},
) {
  let idSeq = 0;
  let now = 5000;
  const transport = server.createTransport(actor, options.laneId ?? 'lane-1');
  const doc = await SyncDocument.open({
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'review-1',
    revisionId: 'rev-1',
    pages: PAGES,
    actor,
    context: { actor: { id: actor.userId, name: options.name ?? actor.userId } },
    transport: options.transport ?? transport,
    persistence: options.persistence ?? false,
    clock: () => ++now,
    newId: () => `${actor.userId}-id-${++idSeq}`,
    ...options,
  });
  if (options.autoConnect !== false) await doc.connect();
  return { doc, transport };
}

test('SyncDocument satisfies MarkupDocument and SyncFacet', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  const asMarkupDoc: MarkupDocument = doc;
  const asSyncFacet: SyncFacet = doc;
  assert.equal(asMarkupDoc.key, 'doc-1:rev-1');
  assert.equal(asSyncFacet.sync.connection, 'connected');
  assert.equal(asSyncFacet.sync.pendingCount, 0);
  assert.deepEqual(asSyncFacet.sync.inbox, []);
  await doc.destroy();
});

test('two SyncDocuments on one fake server converge across add, update, setField, batch and remove', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN, { name: 'Ann' });
  const { doc: b } = await openClient(server, BEN, { name: 'Ben' });

  a.add(makeMarkup('m1', { text: 'Initial note', pageIndex: 1 }));
  assert.equal(a.sync.pendingCount, 0);
  assert.equal(b.get('m1')?.text, 'Initial note');
  assert.equal(b.get('m1')?.pageIndex, 1);
  assert.equal(b.forPage(1).length, 1);
  assert.equal(b.forPage(0).length, 0);
  // Boundary mapping stored the page ID rather than pageIndex on the server.
  const placement = Object.values(server.state.placements)[0]!;
  assert.equal(placement.pageId, 'page-a102');

  b.setField(['m1'], 'trade', 'Electrical');
  assert.equal(a.get('m1')?.fields?.trade, 'Electrical');

  a.batch(() => {
    a.add(makeMarkup('m2', { text: 'Box two' }));
    a.update('m1', { points: [[20, 30], [120, 90]] });
  });
  assert.deepEqual(b.get('m1')?.points, [[20, 30], [120, 90]]);
  assert.equal(b.get('m2')?.text, 'Box two');

  b.remove(['m2']);
  assert.equal(a.get('m2'), undefined);
  assert.deepEqual(
    a.all().map((m) => m.id),
    b.all().map((m) => m.id),
  );
  assert.deepEqual(a.confirmedState(), b.confirmedState());

  await Promise.all([a.destroy(), b.destroy()]);
});

test('concurrent edits to different field groups of one markup both survive', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'Original', comment: 'First' }));
  assert.equal(b.get('m1')?.text, 'Original');

  // Disconnect both so their edits are strictly concurrent from the same base version.
  await a.disconnect();
  await b.disconnect();

  a.update('m1', { text: 'Updated text' });
  a.setField(['m1'], 'discipline', 'Structural');
  b.update('m1', { style: { ...STYLE, stroke: '#0055ff' }, points: [[50, 50], [150, 150]] });
  b.setField(['m1'], 'priority', 'High');

  assert.equal(a.sync.pendingCount, 2);
  assert.equal(b.sync.pendingCount, 3); // style patch + geometry patch + field patch

  await a.connect();
  await b.connect();

  assert.equal(a.sync.pendingCount, 0);
  assert.equal(b.sync.pendingCount, 0);
  assert.equal(a.sync.inbox.length, 0);
  assert.equal(b.sync.inbox.length, 0);

  for (const doc of [a, b]) {
    const m = doc.get('m1')!;
    assert.equal(m.text, 'Updated text');
    assert.equal(m.style.stroke, '#0055ff');
    assert.deepEqual(m.points, [[50, 50], [150, 150]]);
    assert.deepEqual(m.fields, { discipline: 'Structural', priority: 'High' });
  }

  await Promise.all([a.destroy(), b.destroy()]);
});

test('concurrent edits to the same field group reject the later one to the inbox, supporting copy, retry and discard', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'Shared' }));

  await a.disconnect();
  await b.disconnect();

  a.update('m1', { text: 'Ann version' });
  b.update('m1', { text: 'Ben version' });

  // Ann reconnects first: her edit wins.
  await a.connect();
  assert.equal(a.sync.inbox.length, 0);
  assert.equal(server.state.markups.m1!.content.text, 'Ann version');

  // Ben reconnects second: his edit conflicts on group `text` and moves to his inbox.
  await b.connect();
  assert.equal(b.sync.pendingCount, 0);
  assert.equal(b.sync.inbox.length, 1);
  const entry = b.sync.inbox[0]!;
  assert.equal(entry.reason.code, 'conflict');
  assert.equal(b.get('m1')?.text, 'Ann version');

  // Copy returns an isolated clone of the rejected op.
  const copied = b.sync.copyInbox(entry.id);
  assert.ok(copied);
  assert.equal(copied.length, 1);
  assert.equal(copied[0]!.type, 'markup.patch');

  // Retry as new rebases onto Ann's version and succeeds.
  assert.equal(b.sync.retryInboxAsNew(entry.id), true);
  assert.equal(b.sync.inbox.length, 0);
  assert.equal(b.get('m1')?.text, 'Ben version');
  assert.equal(a.get('m1')?.text, 'Ben version');

  // Test discard on a second conflict.
  await b.disconnect();
  a.update('m1', { text: 'Ann final' });
  b.update('m1', { text: 'Ben discarded' });
  await b.connect();
  assert.equal(b.sync.inbox.length, 1);
  b.sync.discardInbox(b.sync.inbox[0]!.id);
  assert.equal(b.sync.inbox.length, 0);

  await Promise.all([a.destroy(), b.destroy()]);
});

test('a rejected op cascades dependent pending ops to the inbox', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'v0' }));
  await b.disconnect();

  // Ben makes two sequential offline edits to `text`: op2 chains on op1's opId.
  b.update('m1', { text: 'ben-1' });
  b.update('m1', { text: 'ben-2' });
  assert.equal(b.sync.pendingCount, 2);

  // Meanwhile Ann edits `text` on the server.
  a.update('m1', { text: 'ann-1' });

  // When Ben reconnects, op1 conflicts and op2 is rejected as a dependent.
  await b.connect();
  assert.equal(b.sync.pendingCount, 0);
  assert.equal(b.sync.inbox.length, 2);
  assert.equal(b.sync.inbox[0]!.reason.code, 'conflict');
  assert.equal(b.sync.inbox[1]!.reason.code, 'dependency_rejected');
  assert.equal(b.get('m1')?.text, 'ann-1');

  await Promise.all([a.destroy(), b.destroy()]);
});

test('offline edits queue, survive restart from persistence, and flush on reconnect', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();

  const { doc: peer } = await openClient(server, BEN);
  const { doc: a1 } = await openClient(server, ANN, { persistence, key: 'ann-doc' });

  a1.add(makeMarkup('m1', { text: 'Synced' }));
  await a1.whenPersisted();
  await a1.disconnect();

  // Make offline edits and shut down the client (simulating app restart).
  a1.update('m1', { text: 'Edited offline' });
  a1.add(makeMarkup('m2', { text: 'Created offline' }));
  assert.equal(a1.sync.pendingCount, 3); // 1 patch + 2 ops for add (markup.create + placement.create)
  await a1.whenPersisted();
  await a1.destroy();

  // Peer does not have the offline edits yet.
  assert.equal(peer.get('m1')?.text, 'Synced');
  assert.equal(peer.get('m2'), undefined);

  // Reopen Ann's document from persisted storage without connecting yet: optimistic view is restored.
  const { doc: a2 } = await openClient(server, ANN, { persistence, key: 'ann-doc', autoConnect: false });
  assert.equal(a2.sync.pendingCount, 3);
  assert.equal(a2.get('m1')?.text, 'Edited offline');
  assert.equal(a2.get('m2')?.text, 'Created offline');

  // Reconnect: pending ops flush in order and peer converges.
  await a2.connect();
  assert.equal(a2.sync.pendingCount, 0);
  assert.equal(peer.get('m1')?.text, 'Edited offline');
  assert.equal(peer.get('m2')?.text, 'Created offline');

  await Promise.all([a2.destroy(), peer.destroy()]);
});

test('lost ack + reconnect resend and duplicate delivery never double-apply', async () => {
  const server = new FakeSyncServer({ echoToSender: true });
  const { doc: a, transport: ta } = await openClient(server, ANN);
  const { doc: b, transport: tb } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'Start' }));
  const revAfterAdd = server.state.markups.m1!.rev;

  // Drop the ack for Ann's next edit (and disable echo for a pure lost-ack test on a second server).
  const server2 = new FakeSyncServer({ echoToSender: false });
  const { doc: c, transport: tc } = await openClient(server2, ANN);
  c.add(makeMarkup('m1', { text: 'Start' }));
  const baseRev = server2.state.markups.m1!.rev;

  tc.dropNextAck(1);
  c.update('m1', { text: 'Once' });
  // Server already applied it, but client did not get the ack so it stays pending.
  assert.equal(server2.state.markups.m1!.content.text, 'Once');
  assert.equal(server2.state.markups.m1!.rev, baseRev + 1);
  assert.equal(c.sync.pendingCount, 1);

  // Reconnect: catch-up / idempotent resend clears pending without bumping rev again.
  await c.disconnect();
  await c.connect();
  assert.equal(c.sync.pendingCount, 0);
  assert.equal(server2.state.markups.m1!.rev, baseRev + 1);
  assert.equal(c.confirmedState().markups.m1!.rev, baseRev + 1);

  // Duplicate delivery on peer + echoToSender on server1 never double-applies.
  tb.duplicateNextMessage(2);
  ta.duplicateNextMessage(2);
  a.update('m1', { text: 'Twice delivered' });
  assert.equal(server.state.markups.m1!.rev, revAfterAdd + 1);
  assert.equal(a.confirmedState().markups.m1!.rev, revAfterAdd + 1);
  assert.equal(b.confirmedState().markups.m1!.rev, revAfterAdd + 1);
  assert.equal(b.get('m1')?.text, 'Twice delivered');

  await Promise.all([a.destroy(), b.destroy(), c.destroy()]);
});

test('reusing an opId with altered payload is refused by the server', async () => {
  const server = new FakeSyncServer();
  const { doc: a, transport: ta } = await openClient(server, ANN);

  const op1: Operation = {
    opId: 'fixed-op-1',
    schemaVersion: PROTOCOL_VERSION,
    streamId: 'doc-1',
    type: 'markup.create',
    entityId: 'm-fixed',
    payload: { scopeId: 'review-1', type: 'rect', content: { style: STYLE, text: 'first' } },
  };
  assert.equal(a.submitOps([op1]), true);
  assert.equal(server.state.markups['m-fixed']?.content.text, 'first');

  const messages: unknown[] = [];
  ta.onMessage((m) => messages.push(m));
  ta.send([
    {
      ...op1,
      payload: { scopeId: 'review-1', type: 'rect', content: { style: STYLE, text: 'tampered' } },
    },
  ]);
  const last = messages[messages.length - 1] as { type: string; reason?: { code: string } };
  assert.equal(last.type, 'reject');
  assert.equal(last.reason?.code, 'op_id_reused');

  // A batch that only partly repeats an earlier unit is refused too, not answered with the old ack.
  const op2: Operation = { ...op1, opId: 'fixed-op-2', entityId: 'm-other' };
  ta.send([op1, op2]);
  const partial = messages[messages.length - 1] as { type: string; reason?: { code: string } };
  assert.equal(partial.type, 'reject');
  assert.equal(partial.reason?.code, 'op_id_reused');
  assert.equal(server.state.markups['m-other'], undefined);

  // The exact unit sent again gets the original answer.
  ta.send([op1]);
  assert.equal((messages[messages.length - 1] as { type: string }).type, 'ack');
  assert.equal(server.seq, 1);

  await a.destroy();
});

test('undo succeeds after another user edits a different group, and returns changed when the same group changed', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'v0' }));
  a.update('m1', { text: 'v1' });

  // Ben edits a DIFFERENT group (`style`): Ann's undo of `text` still succeeds.
  b.update('m1', { style: { ...STYLE, stroke: '#16a34a' } });
  const r1 = await a.undo();
  assert.deepEqual(r1, { ok: true });
  assert.equal(a.get('m1')?.text, 'v0');
  assert.equal(a.get('m1')?.style.stroke, '#16a34a');
  assert.equal(b.get('m1')?.text, 'v0');

  // Redo restores v1, then Ben edits `text` (SAME group): Ann's undo must return `{ ok: false, reason: 'changed' }`.
  assert.deepEqual(await a.redo(), { ok: true });
  assert.equal(a.get('m1')?.text, 'v1');

  b.update('m1', { text: 'ben-took-over' });
  const r2 = await a.undo();
  assert.deepEqual(r2, { ok: false, reason: 'changed' });
  assert.equal(a.get('m1')?.text, 'ben-took-over');
  assert.equal(a.sync.inbox.length, 0);

  await Promise.all([a.destroy(), b.destroy()]);
});

test('undo of a batch is all or nothing', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'a0' }));
  a.add(makeMarkup('m2', { text: 'b0' }));

  a.batch(() => {
    a.update('m1', { text: 'a1' });
    a.update('m2', { text: 'b1' });
  });

  // Ben edits only m2's text: undoing Ann's batch must fail completely and leave m1 untouched.
  b.update('m2', { text: 'b-conflict' });
  const res = await a.undo();
  assert.deepEqual(res, { ok: false, reason: 'changed' });
  assert.equal(a.get('m1')?.text, 'a1');
  assert.equal(a.get('m2')?.text, 'b-conflict');

  await Promise.all([a.destroy(), b.destroy()]);
});

test('undo of remove restores the markup; undo of add deletes it; chained undos and offline/forbidden work', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  assert.deepEqual(await a.undo(), { ok: false, reason: 'nothing' });

  a.add(makeMarkup('m1', { text: 'start' }));
  a.update('m1', { text: 'step1' });
  a.update('m1', { text: 'step2' });
  assert.equal(a.undoHistory().length, 3);

  // Offline undo returns offline and preserves the undo stack.
  await a.disconnect();
  assert.deepEqual(await a.undo(), { ok: false, reason: 'offline' });
  assert.equal(a.undoHistory().length, 3);
  await a.connect();

  // Consecutive undos chain all the way back through step2 -> step1 -> start -> deleted.
  assert.deepEqual(await a.undo(), { ok: true });
  assert.equal(a.get('m1')?.text, 'step1');
  assert.deepEqual(await a.undo(), { ok: true });
  assert.equal(a.get('m1')?.text, 'start');
  assert.deepEqual(await a.undo(), { ok: true });
  assert.equal(a.get('m1'), undefined);
  assert.equal(b.get('m1'), undefined);

  // Redo restores the markup.
  assert.deepEqual(await a.redo(), { ok: true });
  assert.equal(a.get('m1')?.text, 'start');

  // Remove and undo (sends markup.restore + placement.restore).
  a.remove(['m1']);
  assert.equal(a.get('m1'), undefined);
  assert.equal(b.get('m1'), undefined);
  assert.deepEqual(await a.undo(), { ok: true });
  assert.equal(a.get('m1')?.text, 'start');
  assert.equal(b.get('m1')?.text, 'start');

  // Forbidden undo when server denies permission.
  a.update('m1', { text: 'locked-later' });
  server.setAuthorize(() => false);
  assert.deepEqual(await a.undo(), { ok: false, reason: 'forbidden' });
  assert.equal(a.get('m1')?.text, 'locked-later');

  // Forbidden undo when readOnly.
  server.setAuthorize(undefined);
  a.setReadOnly(true);
  assert.deepEqual(await a.undo(), { ok: false, reason: 'forbidden' });

  await Promise.all([a.destroy(), b.destroy()]);
});

test('pure planners run inside SyncDocument: connector following, span shifting and cross-page moves', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeShape('s1', 'flowShape', [[0, 0], [100, 50]], { flowShape: 'process' }));
  a.add(makeShape('s2', 'flowShape', [[0, 150], [100, 200]], { flowShape: 'process' }));
  a.add(makeShape('c1', 'connector', [[0, 0], [1, 1]], { connect: { from: { id: 's1' }, to: { id: 's2' } } }));

  // Connector was routed on add.
  assert.deepEqual(b.get('c1')?.points, [[50, 50], [50, 150]]);

  // Moving s2 re-routes c1 atomically in the same edit and replicates to Ben.
  a.update('s2', { points: [[0, 260], [100, 310]] });
  assert.deepEqual(b.get('c1')?.points, [[50, 50], [50, 260]]);

  // Styled spans shift when text changes without an explicit spans patch.
  a.add(makeMarkup('t1', { text: 'Hello world', spans: [{ start: 6, end: 11, style: { bold: true } }] }));
  a.update('t1', { text: 'Hi world' });
  assert.deepEqual(b.get('t1')?.spans, [{ start: 3, end: 8, style: { bold: true } }]);

  // Moving a markup to another page replaces its placement cleanly.
  a.update('t1', { pageIndex: 2 });
  assert.equal(b.get('t1')?.pageIndex, 2);
  assert.equal(b.forPage(2).some((m) => m.id === 't1'), true);

  await Promise.all([a.destroy(), b.destroy()]);
});

test('access revocation clears cached state and preserves pending work in the inbox', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();
  const { doc: a } = await openClient(server, ANN, { persistence, key: 'ann-revoked' });

  a.add(makeMarkup('m1', { text: 'Confirmed' }));
  await a.disconnect();

  // Unsynced work made offline before access is removed.
  a.update('m1', { text: 'Unsynced draft' });
  assert.equal(a.sync.pendingCount, 1);

  server.revokeAccess(ANN.userId, 'Removed from project');
  await a.connect();

  assert.equal(a.sync.connection, 'revoked');
  assert.equal(a.readOnly, true);
  assert.equal(a.all().length, 0, 'cached markups must be cleared on revocation');
  assert.equal(a.sync.pendingCount, 0);
  assert.equal(a.sync.inbox.length, 1, 'unsynced work stays in the inbox to export');
  assert.equal(a.sync.inbox[0]!.reason.code, 'forbidden');

  await a.whenPersisted();
  const saved = await persistence.load('ann-revoked');
  assert.equal(Object.keys(saved?.confirmed.markups ?? {}).length, 0);
  assert.equal(saved?.inbox.length, 1);

  await a.destroy();
});

test('old client protocol keeps pending queue intact and reports update_required', async () => {
  const server = new FakeSyncServer({ protocol: { min: 2, max: 3 } });
  const { doc: a } = await openClient(server, ANN, { protocol: { min: 1, max: 1 }, autoConnect: false });

  a.add(makeMarkup('m1', { text: 'Queued before upgrade' }));
  assert.equal(a.sync.pendingCount, 2);

  await a.connect();
  assert.equal(a.sync.connection, 'update_required');
  assert.equal(a.sync.pendingCount, 2, 'pending ops stay queued until client updates');
  assert.equal(Object.keys(server.state.markups).length, 0);

  await a.destroy();
});

test('DocumentSetup methods maintain stable snapshots and persist across restarts', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();
  const { doc } = await openClient(server, ANN, { persistence, key: 'setup-doc' });

  const initialScales = doc.allScales();
  const initialSheets = doc.allSheets();
  const initialCols = doc.columnSet();

  // Markup edits keep setup snapshot references stable.
  doc.add(makeMarkup('m1'));
  assert.equal(doc.allScales(), initialScales);
  assert.equal(doc.allSheets(), initialSheets);
  assert.equal(doc.columnSet(), initialCols);

  doc.setScale([0], { metersPerPoint: 0.01, unit: 'm', precision: 2, feetInches: false, label: '1:100' });
  assert.equal(doc.hasScale(0), true);
  assert.equal(doc.scaleFor(0).metersPerPoint, 0.01);
  assert.equal(doc.isScaledAt(0, [5, 5]), true);

  doc.setViewport({
    id: 'vp-1',
    pageIndex: 0,
    name: 'Detail A',
    rect: { x: 0, y: 0, w: 50, h: 50 },
    scale: { metersPerPoint: 0.002, unit: 'mm', precision: 0, feetInches: false, label: '1:20' },
  });
  assert.equal(doc.scaleAt(0, [10, 10]).metersPerPoint, 0.002);
  assert.equal(doc.scaleAt(0, [80, 80]).metersPerPoint, 0.01);

  doc.setDetectedSheets([
    [0, { number: 'A101', title: 'Floor Plan', discipline: 'A', scaleText: '1:100', revision: 'A', source: 'text', confidence: 0.9 }],
  ]);
  doc.editSheet(0, { title: 'Ground Floor Plan' });
  assert.equal(doc.allSheets()[0]?.title, 'Ground Floor Plan');
  assert.equal(doc.allSheets()[0]?.source, 'manual');

  doc.setColumnSet({ columns: [{ id: 'trade', name: 'Trade', type: 'text' }], statuses: doc.columnSet().statuses });
  assert.equal(doc.hasColumnSet(), true);

  await doc.whenPersisted();
  await doc.destroy();

  const { doc: reopened } = await openClient(server, ANN, { persistence, key: 'setup-doc', autoConnect: false });
  assert.equal(reopened.scaleFor(0).metersPerPoint, 0.01);
  assert.equal(reopened.allViewports().length, 1);
  assert.equal(reopened.allSheets()[0]?.title, 'Ground Floor Plan');
  assert.equal(reopened.hasColumnSet(), true);
  assert.equal(reopened.columnSet().columns[0]?.id, 'trade');

  await reopened.destroy();
});

test('editing a remotely deleted markup goes to the inbox and cannot be retried as a patch', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'Live' }));
  await b.disconnect();

  // Ann deletes m1 while Ben edits it offline.
  a.remove(['m1']);
  b.update('m1', { text: 'Edit on deleted' });
  await b.connect();

  assert.equal(b.get('m1'), undefined);
  assert.equal(b.sync.pendingCount, 0);
  assert.equal(b.sync.inbox.length, 1);
  assert.equal(b.sync.inbox[0]!.reason.code, 'deleted');
  assert.equal(b.sync.retryInboxAsNew(b.sync.inbox[0]!.id), false);

  await Promise.all([a.destroy(), b.destroy()]);
});

test('undo race condition rejected on the server returns changed without polluting inbox', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'v0' }));
  a.update('m1', { text: 'v1' });

  // Simulate Ben's edit committing on the server without Ann having received the broadcast yet.
  const silentPeer = server.createTransport(BEN, 'lane-1');
  // Detach Ann from receiving broadcasts temporarily by disconnecting, committing Ben's edit on server,
  // then manually sending an undo op through a transport that skipped the broadcast.
  // Simpler: mutate server state directly via a separate connected peer while Ann's message listener is paused.
  const bRec = server.state.markups.m1!;
  const raceTransport = {
    state: 'connected' as const,
    connect: () => undefined,
    disconnect: () => undefined,
    send: (ops: readonly Operation[]) => {
      // Commit Ben's conflicting edit first so Ann's undo op hits the server stale.
      silentPeer.connect({ streamId: 'doc-1', cursor: server.cursor, protocol: { min: 1, max: 1 } });
      silentPeer.send([
        {
          opId: 'ben-race-op',
          schemaVersion: PROTOCOL_VERSION,
          streamId: 'doc-1',
          type: 'markup.patch',
          entityId: 'm1',
          basedOn: { text: bRec.versions.text!.v },
          payload: { set: { text: 'ben-won-race' } },
        },
      ]);
      // Now forward Ann's undo op to the server; server rejects it with conflict.
      const fwd = server.createTransport(ANN, 'lane-1');
      fwd.onMessage((msg) => {
        for (const l of listeners) l(msg);
      });
      fwd.connect({ streamId: 'doc-1', cursor: server.cursor, protocol: { min: 1, max: 1 } });
      fwd.send(ops);
    },
    onMessage: (l: (m: import('./types.ts').ServerMessage) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    onStateChange: () => () => undefined,
  };
  const listeners = new Set<(m: import('./types.ts').ServerMessage) => void>();

  await a.disconnect();
  await a.connect(raceTransport);
  // Mark connected via welcome so undo sends.
  for (const l of listeners) l({ type: 'welcome', protocol: { ok: true, version: 1 } });

  const result = await a.undo();
  assert.deepEqual(result, { ok: false, reason: 'changed' });
  assert.equal(a.sync.inbox.length, 0);

  await Promise.all([a.destroy(), b.destroy()]);
});

test('snapshot catch-up, sync.subscribe, editCount, onAdded and undoSteps behave as specified', async () => {
  const server = new FakeSyncServer({ maxLogLength: 1 });
  const addedLocally: string[] = [];
  const { doc: a } = await openClient(server, ANN, {
    context: {
      actor: { id: 'ann', name: 'Ann' },
      onAdded: (_doc, m) => addedLocally.push(m.id),
    },
  });
  const { doc: b } = await openClient(server, BEN);

  let syncEvents = 0;
  const unsub = a.sync.subscribe(() => {
    syncEvents += 1;
  });

  a.add(makeMarkup('m1', { text: 'one' }));
  assert.deepEqual(addedLocally, ['m1']);
  assert.equal(a.editCount, 1);
  assert.equal(b.editCount, 0); // remote event does not bump editCount
  assert.ok(syncEvents > 0);

  // Disconnect b and let a advance past server.maxLogLength so b must catch up via snapshot.
  await b.disconnect();
  a.update('m1', { text: 'two' });
  a.update('m1', { text: 'three' });
  a.update('m1', { text: 'four' });

  await b.connect();
  assert.equal(b.get('m1')?.text, 'four');
  assert.equal(b.sync.cursor, server.cursor);

  // undoSteps undoes two steps in a row.
  await a.undoSteps(2);
  assert.equal(a.get('m1')?.text, 'two');
  assert.equal(b.get('m1')?.text, 'two');

  unsub();
  await Promise.all([a.destroy(), b.destroy()]);
});


test('rebase keeps an operation already sent when it no longer applies locally; only the server can refuse it', () => {
  const ctx = { actor: ANN, laneId: 'lane-1', now: 1 };
  const env = { schemaVersion: PROTOCOL_VERSION, streamId: 'doc-1' };
  const create: Operation = { ...env, opId: 'c1', type: 'markup.create', entityId: 'm1', payload: { scopeId: 'review-1', type: 'rect', content: { style: STYLE, text: 'Start' } } };
  const remove: Operation = { ...env, opId: 'd1', type: 'markup.delete', entityId: 'm1', payload: {} };
  let confirmed = applyOp(emptyState(), create, ctx);
  assert.ok(confirmed.ok);
  confirmed = applyOp(confirmed.state, remove, ctx);
  assert.ok(confirmed.ok);
  // Queued against the live markup; a peer's delete arrived since.
  const patch: Operation = { ...env, opId: 'p1', type: 'markup.patch', entityId: 'm1', basedOn: { text: 'c1' }, payload: { set: { text: 'Mine' } } };
  const later: Operation = { ...env, opId: 'p2', type: 'markup.patch', entityId: 'm1', basedOn: { text: 'p1' }, payload: { set: { text: 'Mine again' } } };
  const input = { confirmed: confirmed.state, pending: [patch, later], ctx, now: 1, labelOf: () => 'Edit' };

  const local = rebasePending(input);
  assert.deepEqual(local.kept, []);
  assert.deepEqual([...local.rejectedOpIds], ['p1', 'p2'], 'not yet sent: refused here, with what is based on it');

  const sent = rebasePending({ ...input, awaitingServer: new Set(['p1']) });
  assert.deepEqual(sent.kept.map((o) => o.opId), ['p1', 'p2'], 'sent: kept until the server answers');
  assert.equal(sent.rejected.length, 0);
  assert.equal(sent.viewState.markups.m1!.deleted, true, 'but left out of the view');
});

test('moving a suggested position on a newer revision confirms it by hand, and undo makes it a suggestion again', async () => {
  const server = new FakeSyncServer();
  const { doc: first, transport } = await openClient(server, ANN);
  first.add(makeMarkup('m1', { text: 'Check the lintel' }));
  const original = Object.values(server.state.placements)[0]!;
  // What carrying the comment to the next revision writes.
  transport.send([
    {
      opId: 'carry-1',
      schemaVersion: PROTOCOL_VERSION,
      streamId: 'doc-1',
      type: 'placement.create',
      entityId: 'carried',
      payload: { markupId: 'm1', revisionId: 'rev-2', pageId: 'page-b101', geometry: { points: [[14, 11], [114, 71]] }, method: 'aligned', confidence: 0.9, state: 'suggested' },
    },
  ]);
  const { doc: second } = await openClient(server, BEN, { revisionId: 'rev-2', pages: ['page-b101'] });
  assert.deepEqual(second.get('m1')?.points, [[14, 11], [114, 71]]);
  assert.deepEqual([...second.suggestedPlacements()], ['m1']);
  // The revision it was raised on has nothing to confirm.
  assert.deepEqual([...first.suggestedPlacements()], []);

  second.update('m1', { points: [[20, 30], [120, 90]] });
  const moved = server.state.placements.carried!;
  assert.deepEqual([moved.method, moved.state, moved.confidence], ['manual', 'confirmed', null]);
  assert.deepEqual(moved.geometry.points, [[20, 30], [120, 90]]);
  assert.deepEqual([...second.suggestedPlacements()], []);
  assert.deepEqual(server.state.placements[original.id], original);

  assert.equal((await second.undo()).ok, true);
  const back = server.state.placements.carried!;
  assert.deepEqual([back.method, back.state, back.confidence], ['aligned', 'suggested', 0.9]);
  assert.deepEqual(back.geometry.points, [[14, 11], [114, 71]]);

  // Moving the original keeps it the original, and leaves the carried one where it is.
  first.update('m1', { points: [[0, 0], [100, 60]] });
  assert.equal(server.state.placements[original.id]!.method, 'original');
  assert.deepEqual(server.state.placements.carried!.geometry.points, [[14, 11], [114, 71]]);

  await Promise.all([first.destroy(), second.destroy()]);
});

test('a position carried to this revision can still be taken off it once the comment has been sent', async () => {
  const server = new FakeSyncServer();
  const { doc: first, transport } = await openClient(server, ANN);
  first.add(makeMarkup('m1'));
  transport.send([
    {
      opId: 'carry-m1',
      schemaVersion: PROTOCOL_VERSION,
      streamId: 'doc-1',
      type: 'placement.create',
      entityId: 'carried',
      payload: { markupId: 'm1', revisionId: 'rev-2', pageId: 'page-b101', geometry: { points: [[14, 11], [114, 71]] }, method: 'aligned', confidence: 0.9, state: 'confirmed' },
    },
  ]);
  const { doc } = await openClient(server, BEN, { revisionId: 'rev-2', pages: ['page-b101'] });
  for (const amend of [true, false]) {
    doc.setReleased({ ids: ['m1'], amend });
    assert.equal(doc.releaseHold('m1'), amend ? null : 'edit');
    doc.remove(['m1']);
    assert.equal(doc.get('m1'), undefined);
    assert.equal(server.state.markups.m1!.deleted, false);
    assert.equal((await doc.undo()).ok, true);
  }
  await Promise.all([first.destroy(), doc.destroy()]);
});

test('without amendments a sent comment is not moved to another page, by hand or by undo and redo', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN, { pages: ['page-a', 'page-b'] });
  const pageOf = () => doc.get('m1')!.pageIndex;
  doc.add(makeMarkup('m1'));
  doc.update('m1', { pageIndex: 1 });
  assert.equal(pageOf(), 1);
  doc.setReleased({ ids: ['m1'], amend: false });
  const sent = JSON.stringify(server.state.placements);
  doc.update('m1', { pageIndex: 0 });
  assert.equal(pageOf(), 1);
  assert.deepEqual(await doc.undo(), { ok: false, reason: 'forbidden' });
  assert.equal(pageOf(), 1);
  assert.equal(JSON.stringify(server.state.placements), sent);
  doc.setReleased({ ids: ['m1'], amend: true });
  assert.equal((await doc.undo()).ok, true);
  assert.equal(pageOf(), 0);
  doc.setReleased({ ids: ['m1'], amend: false });
  assert.deepEqual(await doc.redo(), { ok: false, reason: 'forbidden' });
  assert.equal(pageOf(), 0);
  await doc.destroy();
});

test('unconfirmed placements are those suggested or not found on the revision in front', async () => {
  const server = new FakeSyncServer();
  const { doc: first, transport } = await openClient(server, ANN);
  for (const id of ['m1', 'm2', 'm3']) first.add(makeMarkup(id));
  const carry = (markupId: string, state: 'suggested' | 'not_found' | 'confirmed'): Operation => ({
    opId: `carry-${markupId}`,
    schemaVersion: PROTOCOL_VERSION,
    streamId: 'doc-1',
    type: 'placement.create',
    entityId: `carried-${markupId}`,
    payload: {
      markupId,
      revisionId: 'rev-2',
      pageId: 'page-b101',
      geometry: { points: state === 'not_found' ? [] : [[14, 11], [114, 71]] },
      method: 'aligned',
      confidence: 0.9,
      state,
    },
  });
  // One send is one batch, so each comment is carried in its own.
  for (const op of [carry('m1', 'suggested'), carry('m2', 'not_found'), carry('m3', 'confirmed')]) transport.send([op]);
  const { doc: second } = await openClient(server, BEN, { revisionId: 'rev-2', pages: ['page-b101'] });
  assert.deepEqual([...second.unconfirmedPlacements()].sort(), ['m1', 'm2']);
  assert.deepEqual([...first.unconfirmedPlacements()], []);
  await Promise.all([first.destroy(), second.destroy()]);
});

test('deleting a carried position removes it from that revision only, and never the comment', async () => {
  const server = new FakeSyncServer();
  const { doc: first, transport } = await openClient(server, ANN);
  for (const id of ['m1', 'm2']) first.add(makeMarkup(id, { text: 'Check the lintel' }));
  const originals = structuredClone(server.state.placements);
  for (const [markupId, state] of [['m1', 'suggested'], ['m2', 'confirmed']] as const) {
    transport.send([
      {
        opId: `carry-${markupId}`,
        schemaVersion: PROTOCOL_VERSION,
        streamId: 'doc-1',
        type: 'placement.create',
        entityId: `carried-${markupId}`,
        payload: { markupId, revisionId: 'rev-2', pageId: 'page-b101', geometry: { points: [[14, 11], [114, 71]] }, method: 'aligned', confidence: 0.9, state },
      },
    ]);
  }
  // A second person, so the two clients make different ids.
  const { doc: second } = await openClient(server, BEN, { revisionId: 'rev-2', pages: ['page-b101'] });

  second.remove(['m1', 'm2']);
  assert.deepEqual(second.all(), []);
  assert.equal(second.sync.inbox.length, 0);
  assert.deepEqual([server.state.markups.m1!.deleted, server.state.markups.m2!.deleted], [false, false]);
  assert.deepEqual([server.state.placements['carried-m1']!.deleted, server.state.placements['carried-m2']!.deleted], [true, true]);
  for (const [id, original] of Object.entries(originals)) assert.deepEqual(server.state.placements[id], original);
  assert.deepEqual(first.all().map((m) => m.id).sort(), ['m1', 'm2']);

  assert.equal((await second.undo()).ok, true);
  assert.deepEqual(second.all().map((m) => m.id).sort(), ['m1', 'm2']);
  assert.equal((await second.redo()).ok, true);
  assert.deepEqual(second.all(), []);
  assert.deepEqual([server.state.markups.m1!.deleted, server.state.markups.m2!.deleted], [false, false]);

  // Where it was raised, deleting it still deletes the comment.
  first.remove(['m1']);
  assert.equal(server.state.markups.m1!.deleted, true);

  await Promise.all([first.destroy(), second.destroy()]);
});

test('changing only the arcs of a carried shape confirms it', async () => {
  const server = new FakeSyncServer();
  const { doc: first, transport } = await openClient(server, ANN);
  first.add(makeShape('wall', 'polylength', [[0, 0], [100, 0]], { bulges: [0] }));
  first.add(makeShape('slab', 'area', [[0, 0], [100, 0], [100, 100]], { holes: [[[60, 20], [80, 20], [80, 40]]] }));
  first.add(makeShape('swing', 'ellipticalArc', [[200, 200], [260, 240]], { arcAngles: [0, 180] }));
  const ids = ['wall', 'slab', 'swing'];
  for (const id of ids) {
    const { geometry } = Object.values(server.state.placements).find((p) => p.markupId === id)!;
    transport.send([
      {
        opId: `carry-${id}`,
        schemaVersion: PROTOCOL_VERSION,
        streamId: 'doc-1',
        type: 'placement.create',
        entityId: `carried-${id}`,
        payload: { markupId: id, revisionId: 'rev-2', pageId: 'page-b101', geometry: structuredClone(geometry), method: 'aligned', confidence: 0.9, state: 'suggested' },
      },
    ]);
  }
  const { doc: second } = await openClient(server, BEN, { revisionId: 'rev-2', pages: ['page-b101'] });
  const unconfirmed = () => [...second.unconfirmedPlacements()].sort();
  assert.deepEqual(unconfirmed(), ['slab', 'swing', 'wall']);

  second.update('wall', { bulges: [0.25] });
  assert.deepEqual(unconfirmed(), ['slab', 'swing']);
  second.update('slab', { holeBulges: [[0.25, 0, 0]] });
  assert.deepEqual(unconfirmed(), ['swing']);
  second.update('swing', { arcAngles: [0, 90] });
  assert.deepEqual(unconfirmed(), []);
  assert.equal(second.sync.inbox.length, 0);

  await Promise.all([first.destroy(), second.destroy()]);
});

test('only a person moving or reshaping a carried position confirms it', async () => {
  const server = new FakeSyncServer();
  const { doc: first, transport } = await openClient(server, ANN);
  first.add(makeShape('slab', 'volume', [[0, 0], [100, 0], [100, 100]], { depth: 1 }));
  first.add(makeMarkup('note', { type: 'text', text: 'Short' }));
  first.add(makeMarkup('box', { points: [[200, 200], [260, 240]] }));
  first.add(makeShape('link', 'connector', [[260, 220], [400, 220]], { connect: { from: { id: 'box', side: 'right' } } }));
  for (const id of ['slab', 'note', 'box', 'link']) {
    const { geometry } = Object.values(server.state.placements).find((p) => p.markupId === id)!;
    transport.send([
      {
        opId: `carry-${id}`,
        schemaVersion: PROTOCOL_VERSION,
        streamId: 'doc-1',
        type: 'placement.create',
        entityId: `carried-${id}`,
        payload: { markupId: id, revisionId: 'rev-2', pageId: 'page-b101', geometry: structuredClone(geometry), method: 'aligned', confidence: 0.9, state: 'suggested' },
      },
    ]);
  }
  const { doc: second } = await openClient(server, BEN, { revisionId: 'rev-2', pages: ['page-b101'] });
  const unconfirmed = () => [...second.unconfirmedPlacements()].sort();

  // A new depth is not a new position.
  second.update('slab', { depth: 2 });
  assert.equal(server.state.placements['carried-slab']!.geometry.depth, 2);
  // Nor is a text box growing to fit what was typed into it.
  second.update('note', { text: 'A much longer note', points: [[10, 20], [210, 80]] });
  assert.deepEqual(server.state.placements['carried-note']!.geometry.points, [[10, 20], [210, 80]]);
  assert.deepEqual(unconfirmed(), ['box', 'link', 'note', 'slab']);

  // Moving the box confirms it. The connector that follows it was moved by nobody.
  const linkBefore = server.state.placements['carried-link']!.geometry.points;
  second.update('box', { points: [[200, 300], [260, 340]] });
  assert.notDeepEqual(server.state.placements['carried-link']!.geometry.points, linkBefore);
  assert.deepEqual(unconfirmed(), ['link', 'note', 'slab']);

  second.update('note', { rotation: 15 });
  second.update('slab', { holes: [[[60, 20], [80, 20], [80, 40]]] });
  assert.deepEqual(unconfirmed(), ['link']);
  assert.equal(second.sync.inbox.length, 0);

  await Promise.all([first.destroy(), second.destroy()]);
});

test('what has been released cannot be deleted, and with amendments off cannot be changed either', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  doc.add(makeMarkup('sent', { comment: 'as sent' }));
  doc.addReply('sent', { id: 'r1', author: 'Ann', text: 'reply', createdAt: 100 });
  const reply = doc.get('sent')!.replies![0]!.id;
  doc.add(makeMarkup('draft', { comment: 'not sent' }));

  // Amendments allowed: a released markup and reply can be reworded, and neither can be deleted.
  doc.setReleased({ ids: ['sent', reply], amend: true });
  assert.equal(doc.mayEdit(doc.get('sent')!), true);
  assert.equal(doc.mayChangeReply('sent', reply), true);
  assert.equal(doc.mayDeleteReply('sent', reply), false);
  assert.deepEqual([doc.releaseHold('sent'), doc.releaseHold(reply), doc.releaseHold('draft')], ['delete', 'delete', null]);
  doc.update('sent', { comment: 'reworded' });
  doc.deleteReply('sent', reply);
  doc.remove(['sent', 'draft']);
  assert.deepEqual([doc.get('sent')?.comment, doc.get('draft'), doc.get('sent')?.replies?.length], ['reworded', undefined, 1]);

  // Amendments not allowed: nothing about it changes, though others still do.
  doc.setReleased({ ids: ['sent', reply], amend: false });
  assert.equal(doc.mayEdit(doc.get('sent')!), false);
  assert.equal(doc.mayChangeReply('sent', reply), false);
  assert.equal(doc.releaseHold('sent'), 'edit');
  doc.update('sent', { comment: 'changed after sending' });
  assert.equal(doc.get('sent')?.comment, 'reworded');

  doc.setReleased(null);
  assert.deepEqual([doc.releaseHold('sent'), doc.mayEdit(doc.get('sent')!), doc.mayDeleteReply('sent', reply)], [null, true, true]);
  await doc.destroy();
});

test('undo does not delete a markup that has been released since it was made', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  doc.add(makeMarkup('sent'));
  doc.setReleased({ ids: ['sent'], amend: true });
  assert.deepEqual(await doc.undo(), { ok: false, reason: 'forbidden' });
  assert.ok(doc.get('sent'));
  await doc.destroy();
});

test('where ticking closes, a tick on an open comment closes it in the same undoable step', async () => {
  const statuses = [
    { id: 'open', name: 'Open', color: '#d97706', category: 'open' as const },
    { id: 'answered', name: 'Answered', color: '#2563eb', category: 'open' as const },
    { id: 'closed', name: 'Closed', color: '#16a34a', category: 'closed' as const },
  ];
  const server = new FakeSyncServer({ statuses });
  const { doc } = await openClient(server, ANN, { statuses });
  doc.add(makeMarkup('m1'));
  doc.update('m1', { status: 'answered' });
  const steps = doc.undoHistory().length;

  doc.setTickCloses(true);
  doc.update('m1', { checked: true });
  assert.deepEqual([doc.isTicked('m1'), doc.get('m1')?.status], [true, 'closed']);
  assert.equal(doc.undoHistory().length, steps + 1);

  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual([doc.isTicked('m1'), doc.get('m1')?.status], [false, 'answered']);
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.deepEqual([doc.isTicked('m1'), doc.get('m1')?.status], [true, 'closed']);

  // Unticking does not reopen, and ticking again what is closed adds no status change.
  doc.update('m1', { checked: undefined });
  assert.deepEqual([doc.isTicked('m1'), doc.get('m1')?.status], [false, 'closed']);
  const events = doc.get('m1')!.statusHistory!.length;
  doc.update('m1', { checked: true });
  assert.equal(doc.get('m1')!.statusHistory!.length, events);

  // Without the option a tick leaves the status alone.
  doc.setTickCloses(false);
  doc.add(makeMarkup('m2'));
  doc.update('m2', { checked: true });
  assert.deepEqual([doc.isTicked('m2'), doc.get('m2')?.status], [true, 'open']);
  await doc.destroy();
});
