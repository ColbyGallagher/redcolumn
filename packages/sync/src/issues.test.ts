// Issues in a synced document: they are written to the project's stream while markups are written to
// the document's, from one pending queue. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup } from '@nb/markup';
import { applyOp, emptyState, PROTOCOL_VERSION, type Actor as OpsActor, type ApplyContext, type Operation, type OpsState, type StatusDef } from '@nb/ops';
import { SyncDocument, type SyncDocumentOptions } from './document.ts';
import { FakeSyncServer } from './inProcess.ts';
import { planRollback, recordKey } from './undo.ts';

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'actioned', name: 'Actioned', category: 'open' },
  { id: 'answered', name: 'Answered', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
];

const ANN: OpsActor = { userId: 'ann', partyId: null, groupId: null };
const BEN: OpsActor = { userId: 'ben', partyId: null, groupId: null };

function rectangle(id: string, patch: Partial<Markup> = {}): Markup {
  return {
    id,
    type: 'rect',
    pageIndex: 0,
    points: [[10, 20], [110, 80]],
    style: { stroke: '#d92d20', fill: null, width: 2, opacity: 1 },
    comment: 'Check the splice',
    status: 'none',
    author: 'Ann',
    createdAt: 100,
    modifiedAt: 100,
    ...patch,
  };
}

/**
 * A connected document that notes each unit the first time it is sent: its stream and its
 * operations' types. The in-process server answers during `send`, so a unit can be offered again.
 */
async function openClient(server: FakeSyncServer, actor: OpsActor, options: Partial<SyncDocumentOptions> = {}) {
  let ids = 0;
  const transport = server.createTransport(actor);
  // What the server sends can be held back, so that the client acts on what it last saw.
  const held: (() => void)[] = [];
  const view = {
    holding: false,
    /** Delivers what was held, in order, and whatever that brings. */
    async release() {
      while (held.length) {
        held.shift()!();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      view.holding = false;
    },
  };
  const onMessage = transport.onMessage.bind(transport);
  transport.onMessage = (listener) =>
    onMessage((message) => {
      if (view.holding) held.push(() => listener(message));
      else listener(message);
    });
  const sent: [stream: string, types: string[]][] = [];
  const send = transport.send.bind(transport);
  const offered = new Set<string>();
  transport.send = (ops: readonly Operation[]) => {
    assert.equal(new Set(ops.map((o) => o.streamId)).size, 1, 'a unit is for one stream');
    assert.equal(new Set(ops.map((o) => o.batchId)).size, 1, 'a unit is one batch');
    if (!offered.has(ops[0]!.opId)) sent.push([ops[0]!.streamId, ops.map((o) => o.type)]);
    offered.add(ops[0]!.opId);
    send(ops);
  };
  const doc = await SyncDocument.open({
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'review-1',
    revisionId: 'rev-1',
    pages: ['page-1'],
    actor,
    context: { actor: { id: actor.userId, name: actor.userId } },
    transport,
    persistence: false,
    statuses: STATUSES,
    newId: () => `${actor.userId}-${++ids}`,
    ...options,
  });
  await doc.connect();
  return { doc, sent, view };
}

test('an edit of markups and issues goes as the document’s batch and then the project’s', async () => {
  const { doc, sent } = await openClient(new FakeSyncServer({ statuses: STATUSES }), ANN);
  doc.add(rectangle('m1'));
  doc.add(rectangle('m2'));
  sent.length = 0;
  doc.batch(() => {
    for (const id of ['m1', 'm2']) doc.update(id, { status: 'actioned', comment: `Reply to ${id}` });
  });
  assert.deepEqual(sent, [
    ['doc-1', ['markup.patch', 'markup.patch']],
    ['project-1', ['issue.create', 'status.transition', 'issue.create', 'status.transition']],
  ]);
  assert.equal(doc.sync.inbox.length, 0);
  await doc.destroy();
});

test('work made offline is sent in the order it was made, each part to its stream', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const { doc, sent } = await openClient(server, ANN);
  await doc.disconnect();
  doc.add(rectangle('m1'));
  doc.update('m1', { status: 'actioned' });
  doc.update('m1', { comment: 'Grade confirmed' });
  doc.update('m1', { status: 'answered' });
  doc.update('m1', { checked: true });
  assert.equal(sent.length, 0);

  await doc.connect();
  assert.deepEqual(sent, [
    ['doc-1', ['markup.create', 'placement.create']],
    ['project-1', ['issue.create', 'status.transition']],
    ['doc-1', ['markup.patch']],
    ['project-1', ['status.transition']],
    ['project-1', ['issue.patch']],
  ]);
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.sync.inbox.length, 0);
  assert.deepEqual([doc.get('m1')!.status, doc.get('m1')!.checked], ['answered', true]);
  assert.deepEqual(
    Object.values(server.state.issues).map((i) => [i.markupIds, i.owner.userId]),
    [[['m1'], 'ann']],
  );
  await doc.destroy();
});

test('when a markup made offline is refused, the issue raised for it and later changes go with it', async () => {
  // Like the real server, it raises no issue for a markup it does not have.
  const server = new FakeSyncServer({
    statuses: STATUSES,
    authorize: (_actor, op, state) =>
      op.type !== 'markup.create' && (op.type !== 'issue.create' || !!op.payload.markupIds?.every((id) => id in state.markups)),
  });
  const { doc } = await openClient(server, ANN);
  await doc.disconnect();
  doc.add(rectangle('m1'));
  doc.update('m1', { status: 'actioned' });
  doc.update('m1', { status: 'answered' });
  await doc.connect();
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.get('m1'), undefined);
  assert.deepEqual(
    doc.sync.inbox.map((e) => [e.ops.map((o) => o.type), e.reason.code]),
    [
      [['markup.create', 'placement.create'], 'forbidden'],
      [['issue.create', 'status.transition'], 'dependency_rejected'],
      [['status.transition'], 'dependency_rejected'],
    ],
  );
  assert.deepEqual(server.state.issues, {});
  await doc.destroy();
});

test('an issue is raised by the markup’s author, and by the one acted on for a grouped comment', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.add(rectangle('cloud', { groupId: 'g1' }));
  ben.doc.add(rectangle('note', { groupId: 'g1' }));
  ann.doc.add(rectangle('single'));
  assert.equal(ben.doc.raiserOf('single')!.userId, 'ann', 'before it has an issue');

  ben.doc.update('single', { checked: true });
  ben.doc.update('note', { status: 'actioned' });
  // One issue for the whole comment, the markup acted on first: its author raised it.
  assert.deepEqual(
    Object.values(server.state.issues).map((i) => [i.markupIds, i.raisedBy.userId, i.owner.userId]),
    [
      [['single'], 'ann', 'ben'],
      [['note', 'cloud'], 'ben', 'ben'],
    ],
  );
  assert.deepEqual([ann.doc.get('cloud')!.status, ann.doc.get('note')!.status], ['actioned', 'actioned']);
  assert.equal(ann.doc.raiserOf('cloud')!.userId, 'ben');
  await ann.doc.destroy();
  await ben.doc.destroy();
});

test('undo and redo of one edit that ticks and rewords reach both streams', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const { doc, sent } = await openClient(server, ANN);
  doc.add(rectangle('m1'));
  doc.update('m1', { status: 'actioned' });
  // The tick comes between two rewordings, so the undo steps have to be put in sending order.
  doc.batch(() => {
    doc.update('m1', { comment: 'First' });
    doc.update('m1', { checked: true });
    doc.update('m1', { comment: 'Second' });
  });
  const seen = () => [server.state.markups.m1!.content.comment, Object.values(server.state.issues)[0]!.checked];
  assert.deepEqual(seen(), ['Second', true]);
  for (const [step, expected] of [
    ['undo', ['Check the splice', false]],
    ['redo', ['Second', true]],
    ['undo', ['Check the splice', false]],
  ] as const) {
    sent.length = 0;
    assert.deepEqual(await doc[step](), { ok: true }, step);
    assert.deepEqual(seen(), expected, step);
    assert.deepEqual(
      sent.map(([stream]) => stream),
      ['doc-1', 'project-1'],
      step,
    );
  }
  assert.equal(doc.sync.inbox.length, 0);
  await doc.destroy();
});

test('an undo pressed before a tick is refused leaves both sides with the same wording', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.add(rectangle('m1'));
  ann.doc.update('m1', { status: 'actioned' });
  const comment = () => server.state.markups.m1!.content.comment;

  // Ben ticks the issue before Ann hears of it, so her tick, sent with a rewording, is refused.
  ann.view.holding = true;
  ben.doc.update('m1', { checked: true });
  ann.doc.batch(() => ann.doc.update('m1', { comment: 'Reworded', checked: true }));
  assert.equal(comment(), 'Reworded');
  // Undo before any answer: its half for the markup is sent, and the server takes it.
  const undo = ann.doc.undo();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(comment(), 'Check the splice');
  await ann.view.release();

  assert.deepEqual(await undo, { ok: false, reason: 'changed' });
  assert.equal(ann.doc.sync.pendingCount, 0);
  assert.equal(comment(), 'Reworded', 'the undo that failed was taken back');
  assert.equal(ann.doc.get('m1')!.comment, 'Reworded');
  assert.deepEqual(ann.doc.confirmedState(), server.state);
  assert.deepEqual(ann.doc.sync.inbox.map((e) => e.ops.map((o) => o.type)), [['issue.patch']]);

  // The rewording that was saved can still be undone, and Ben's tick stays.
  assert.deepEqual(await ann.doc.undo(), { ok: true });
  assert.equal(comment(), 'Check the splice');
  assert.equal(ann.doc.get('m1')!.comment, 'Check the splice');
  assert.equal(ann.doc.get('m1')!.checked, true);
  assert.deepEqual(ann.doc.confirmedState(), server.state);
  await ann.doc.destroy();
  await ben.doc.destroy();
});

test('undo steps and refused changes are worded by the app', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const { doc } = await openClient(server, ANN, {
    changeLabel: (change) => ('count' in change ? `${change.kind} ${change.count}` : change.kind),
  });
  doc.batch(() => {
    doc.add(rectangle('m1'));
    doc.add(rectangle('m2'));
  });
  doc.update('m1', { status: 'actioned' });
  doc.update('m1', { checked: true });
  doc.setField(['m1', 'm2'], 'trade', 'Steel');
  doc.remove(['m2']);
  assert.deepEqual(
    doc.undoHistory().map((step) => step.label),
    ['delete 1', 'editField 2', 'check', 'statusKept', 'add 1'],
  );
  server.setAuthorize(() => false);
  doc.remove(['m1']);
  server.setAuthorize(undefined);
  assert.deepEqual(doc.sync.inbox.map((entry) => entry.label), ['delete 1']);
  await doc.destroy();
});

test('when one side of an edit is refused, the side that was saved can still be undone', async () => {
  for (const refused of ['issue.patch', 'markup.patch'] as const) {
    const server = new FakeSyncServer({ statuses: STATUSES });
    const { doc } = await openClient(server, ANN);
    doc.add(rectangle('m1'));
    doc.update('m1', { status: 'actioned' });
    server.setAuthorize((_actor, op) => op.type !== refused);
    doc.batch(() => doc.update('m1', { comment: 'Reworded', checked: true }));
    server.setAuthorize(undefined);
    const seen = () => [server.state.markups.m1!.content.comment, Object.values(server.state.issues)[0]!.checked];
    assert.deepEqual(doc.sync.inbox.map((e) => e.ops.map((o) => o.type)), [[refused]]);
    assert.deepEqual(seen(), refused === 'issue.patch' ? ['Reworded', false] : ['Check the splice', true]);
    assert.equal(doc.undoHistory()[0]!.label, 'Edit markup');

    assert.deepEqual(await doc.undo(), { ok: true }, refused);
    assert.deepEqual(seen(), ['Check the splice', false], refused);
    assert.equal(doc.sync.inbox.length, 1);
    await doc.destroy();
  }
});

test('the note that a status is kept stays only while some of the status change was saved', async () => {
  for (const refused of ['status.transition', 'markup.patch'] as const) {
    const server = new FakeSyncServer({ statuses: STATUSES });
    const { doc } = await openClient(server, ANN);
    doc.add(rectangle('m1'));
    server.setAuthorize((_actor, op) => op.type !== refused);
    doc.batch(() => doc.update('m1', { comment: 'Reworded', status: 'actioned' }));
    server.setAuthorize(undefined);
    assert.equal(doc.sync.inbox.length, 1);

    if (refused === 'markup.patch') {
      assert.deepEqual(await doc.undo(), { ok: false, reason: 'permanent' });
      assert.equal(doc.get('m1')!.status, 'actioned');
    }
    // What is left on top is the edit's saved wording, or the markup's creation.
    assert.deepEqual(await doc.undo(), { ok: true }, refused);
    assert.equal(server.state.markups.m1!.deleted, refused === 'markup.patch');
    assert.equal(server.state.markups.m1!.content.comment, 'Check the splice');
    await doc.destroy();
  }
});

test('a status set on many markups keeps its note when only one batch of it is refused', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const { doc } = await openClient(server, ANN);
  const ids = Array.from({ length: 600 }, (_, i) => `m${i}`);
  doc.batch(() => {
    for (const id of ids) doc.add(rectangle(id));
  });
  // An issue and its status for each: 1,200 operations, so two batches.
  server.setAuthorize((_actor, op) => !(op.type === 'issue.create' && op.payload.markupIds?.[0] === 'm0'));
  doc.batch(() => {
    for (const id of ids) doc.update(id, { status: 'actioned' });
  });
  server.setAuthorize(undefined);
  assert.equal(doc.sync.inbox.length, 1);
  assert.deepEqual(await doc.undo(), { ok: false, reason: 'permanent' });
  assert.equal(doc.get('m599')!.status, 'actioned');
  await doc.destroy();
});

test('taking back a half-saved undo of a tick and a rewording keeps someone else’s newer wording', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.add(rectangle('m1'));
  ann.doc.update('m1', { status: 'actioned' });
  ann.doc.update('m1', { comment: 'Reworded', checked: true });
  const seen = () => [server.state.markups.m1!.content.comment, Object.values(server.state.issues)[0]!.checked];
  assert.deepEqual(seen(), ['Reworded', true]);

  // The markup half of the undo is saved. Its tick half waits until Ann hears that.
  ann.view.holding = true;
  const undo = ann.doc.undo();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(seen(), ['Check the splice', true]);
  // Ben rewords the comment and takes off the tick before the tick half arrives, so it is refused.
  ben.doc.update('m1', { comment: 'Ben’s wording' });
  ben.doc.update('m1', { checked: false });
  await ann.view.release();

  assert.deepEqual(await undo, { ok: false, reason: 'changed' });
  assert.deepEqual(seen(), ['Ben’s wording', false]);
  assert.equal(ann.doc.get('m1')!.comment, 'Ben’s wording');
  assert.equal(ann.doc.sync.pendingCount, 0);
  assert.equal(ann.doc.sync.inbox.length, 0);
  assert.equal(ben.doc.sync.inbox.length, 0);
  assert.deepEqual(ann.doc.confirmedState(), server.state);
  assert.deepEqual(ann.doc.viewState(), server.state);
  await ann.doc.destroy();
  await ben.doc.destroy();
});

test('the tick of a comment with a markup that cannot be linked comes off again, from any of its markups', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const cara = await openClient(server, { userId: 'cara', partyId: null, groupId: null });
  // As for a reviewer, Ben may change only his own markups.
  const ben = await openClient(server, BEN, { editRule: (m) => m.author === 'ben' });
  ben.doc.add(rectangle('bens', { groupId: 'g1', author: 'ben' }));
  cara.doc.add(rectangle('caras', { groupId: 'g1', author: 'cara' }));
  const ids = ['bens', 'caras'];
  const issue = () => Object.values(server.state.issues)[0]!;
  /** What the menu's Check item does to a selection. */
  const check = (selected: readonly string[]) => {
    const on = !selected.every((id) => ben.doc.isTicked(id));
    ben.doc.batch(() => selected.forEach((id) => ben.doc.update(id, { checked: on || undefined })));
  };

  check(ids);
  assert.deepEqual([issue().markupIds, issue().checked], [['bens'], true]);
  assert.equal(ben.doc.get('caras')!.checked, undefined, 'the markup that is not linked shows no tick');
  assert.equal(ben.doc.isTicked('caras'), true, 'but a click on it would change the comment’s');

  for (const selected of [ids, ['caras']]) {
    check(selected);
    assert.equal(issue().checked, false, `off from ${selected}`);
    check(selected);
    assert.equal(issue().checked, true, `on again from ${selected}`);
  }
  assert.deepEqual(issue().markupIds, ['bens']);
  assert.equal(Object.keys(server.state.issues).length, 1);
  assert.equal(ben.doc.sync.inbox.length, 0);

  // Undo takes back that last tick.
  assert.deepEqual(await ben.doc.undo(), { ok: true });
  assert.equal(issue().checked, false);
  await cara.doc.destroy();
  await ben.doc.destroy();
});

test('taking back saved ticks of a half-saved undo leaves the one someone else has changed since', () => {
  // As when an undo of many ticks goes as two batches, and the second is refused.
  const ctx: ApplyContext = { actor: ANN, laneId: 'lane-1', now: 1, statuses: STATUSES };
  const apply = (state: OpsState, op: Operation) => applyOp(state, op, ctx);
  let state = emptyState();
  const run = (opId: string, type: 'issue.create' | 'issue.patch', entityId: string, payload: object, basedOn?: Record<string, string>) => {
    const op = { opId, schemaVersion: PROTOCOL_VERSION, streamId: 'project-1', type, entityId, payload, ...(basedOn ? { basedOn } : {}), clientTime: 1 } as Operation;
    const res = apply(state, op);
    assert.ok(res.ok, opId);
    state = res.state;
  };
  const issues = ['i1', 'i2'];
  for (const id of issues) {
    run(`raise-${id}`, 'issue.create', id, { scopeId: 'review-1', title: id, status: 'open' });
    run(`tick-${id}`, 'issue.patch', id, { checked: true }, { checked: `raise-${id}` });
  }
  const before = Object.fromEntries(issues.map((id) => [recordKey('issue', id), state.issues[id]!]));
  for (const id of issues) run(`undo-${id}`, 'issue.patch', id, { checked: false }, { checked: `tick-${id}` });
  run('ben-on', 'issue.patch', 'i2', { checked: true }, { checked: 'undo-i2' });
  run('ben-off', 'issue.patch', 'i2', { checked: false }, { checked: 'ben-on' });

  const spec = (id: string, checked: boolean) => ({ type: 'issue.patch' as const, entityId: id, payload: { checked }, groups: ['checked'], sourceOpId: `tick-${id}` });
  const plan = planRollback({
    specs: issues.map((id) => spec(id, true)),
    state,
    before,
    saved: issues.map((id) => ({ spec: spec(id, false), opId: `undo-${id}` })),
    checks: [],
    refused: new Set(),
    ownerOf: (s) => s.entityId,
    build: (s, basedOn) =>
      ({ opId: `back-${s.entityId}`, schemaVersion: PROTOCOL_VERSION, streamId: 'project-1', type: s.type, entityId: s.entityId, payload: s.payload, basedOn, clientTime: 1 }) as Operation,
    apply,
  });
  assert.deepEqual(plan.ops.map((planned) => [planned.op.entityId, planned.op.basedOn]), [['i1', { checked: 'undo-i1' }]]);
  assert.deepEqual([...plan.skipped], ['i2']);
});

// Replies made with a markup, in the same batch (a paste that brings its replies), are one step with it.
const live = (server: FakeSyncServer) => Object.values(server.state.responses).filter((r) => !r.deleted).map((r) => r.body);

test('a markup added with its replies is undone and redone with them, in one step', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const { doc } = await openClient(server, ANN);
  doc.batch(() => {
    doc.add(rectangle('m1'));
    doc.addReply('m1', { id: 'r1', author: 'ann', text: 'Which bolt?', createdAt: 1 });
    doc.addReply('m1', { id: 'r2', author: 'ann', text: 'M20', createdAt: 2, parentId: 'r1' });
  });
  assert.deepEqual(live(server), ['Which bolt?', 'M20']);
  assert.deepEqual(doc.undoHistory().map((h) => h.label), ['Add markup']);

  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(server.state.markups.m1!.deleted, true);
  assert.deepEqual(live(server), []);
  assert.equal(doc.get('m1'), undefined);

  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(server.state.markups.m1!.deleted, false);
  assert.deepEqual(live(server), ['Which bolt?', 'M20']);
  assert.deepEqual(doc.get('m1')!.replies!.map((r) => [r.id, r.parentId]), [['r1', undefined], ['r2', 'r1']]);
  // Undone again, as the first time.
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual(live(server), []);
  await doc.destroy();
});

test('a markup added with its replies is not undone over someone who answered them', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.batch(() => {
    ann.doc.add(rectangle('m1'));
    ann.doc.addReply('m1', { id: 'r1', author: 'ann', text: 'Which bolt?', createdAt: 1 });
  });
  ben.doc.addReply('m1', { id: 'r2', author: 'ben', text: 'M20', createdAt: 2, parentId: 'r1' });
  assert.deepEqual(await ann.doc.undo(), { ok: false, reason: 'changed' });
  assert.equal(server.state.markups.m1!.deleted, false);
  assert.deepEqual(live(server), ['Which bolt?', 'M20']);
  await ann.doc.destroy();
  await ben.doc.destroy();
});

test('a reply made on its own, after the markup was added, is still never undone', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const { doc } = await openClient(server, ANN);
  doc.add(rectangle('m1'));
  doc.addReply('m1', { id: 'r1', author: 'ann', text: 'Which bolt?', createdAt: 1 });
  assert.deepEqual(await doc.undo(), { ok: false, reason: 'permanent' });
  assert.deepEqual(live(server), ['Which bolt?']);
  await doc.destroy();
});
