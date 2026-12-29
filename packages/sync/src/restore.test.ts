/*
 * A server put back to an older backup, with people's apps reconnecting to it: it hands out the same
 * sequence numbers and version numbers again for other changes, and reads no earlier cursor.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup } from '@nb/markup';
import type { Actor as OpsActor, Operation } from '@nb/ops';
import { SyncDocument, type SyncDocumentOptions } from './document.ts';
import { FakeSyncServer } from './inProcess.ts';
import { MemorySyncPersistence } from './persistence.ts';
import type { ServerMessage, SyncTransport } from './types.ts';

const ANN: OpsActor = { userId: 'ann', partyId: 'party-north', groupId: null };
const BEN: OpsActor = { userId: 'ben', partyId: 'party-north', groupId: null };

let idSeq = 0;

async function openClient(server: FakeSyncServer, actor: OpsActor, options: Partial<SyncDocumentOptions> = {}) {
  let now = 5000;
  const transport = server.createTransport(actor);
  const doc = await SyncDocument.open({
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'review-1',
    revisionId: 'rev-1',
    pages: ['page-a101'],
    actor,
    context: { actor: { id: actor.userId, name: actor.userId } },
    transport,
    persistence: false,
    clock: () => ++now,
    newId: () => `${actor.userId}-id-${++idSeq}`,
    ...options,
  });
  await doc.connect();
  return { doc, transport };
}

const note = (id: string, text: string): Markup => ({
  id,
  type: 'rect',
  pageIndex: 0,
  points: [[10, 20], [110, 80]],
  style: { stroke: '#d92d20', fill: null, width: 2, opacity: 1 },
  status: 'none',
  author: 'ann',
  createdAt: 100,
  modifiedAt: 100,
  text,
});

const serverText = (server: FakeSyncServer, id = 'm1') => server.state.markups[id]?.content.text;

/** Ann and Ben share the text of `m1`, versioned twice; the backup was taken after the first. */
async function sharedText(options: { ann?: Partial<SyncDocumentOptions>; ben?: Partial<SyncDocumentOptions> } = {}) {
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN, options.ann);
  const ben = await openClient(server, BEN, options.ben);
  ann.doc.add(note('m1', 'Draft'));
  ann.doc.update('m1', { text: 'Draft two' });
  const backup = server.backup();
  ann.doc.update('m1', { text: 'Draft three' });
  assert.equal(ben.doc.get('m1')?.text, 'Draft three');
  return { server, ann, ben, backup };
}

test('an offline edit conflicts with one that took its version number after a restore', async () => {
  const { server, ann, ben, backup } = await sharedText();
  await ben.doc.disconnect();
  ben.doc.update('m1', { text: 'Ben offline' });

  server.restore(backup);
  await ann.doc.connect();
  ann.doc.update('m1', { text: 'Ann retyped' });
  await ben.doc.connect();

  assert.equal(serverText(server), 'Ann retyped');
  assert.equal(ben.doc.sync.pendingCount, 0);
  assert.deepEqual(ben.doc.sync.inbox.map((entry) => entry.reason.code), ['conflict']);
  assert.equal(ben.doc.get('m1')?.text, 'Ann retyped');
});

test('an edit saved with a version number still conflicts after a restore', async () => {
  const persistence = new MemorySyncPersistence();
  const { server, ann, ben, backup } = await sharedText({ ben: { persistence } });
  await ben.doc.disconnect();
  ben.doc.update('m1', { text: 'Ben offline' });
  await ben.doc.destroy();
  // As an earlier version of the app saved it: the version by its number.
  const saved = (await persistence.load('doc-1:rev-1'))!;
  saved.pending[0]!.basedOn = { text: saved.confirmed.markups.m1!.versions.text!.v };
  await persistence.save('doc-1:rev-1', saved);

  server.restore(backup);
  await ann.doc.connect();
  ann.doc.update('m1', { text: 'Ann retyped' });
  const again = await openClient(server, BEN, { persistence });

  assert.equal(serverText(server), 'Ann retyped');
  assert.deepEqual(again.doc.sync.inbox.map((entry) => entry.reason.code), ['conflict']);
});

test('an edit saved with a version number is applied when nothing was restored', async () => {
  const persistence = new MemorySyncPersistence();
  const { server, ben } = await sharedText({ ben: { persistence } });
  await ben.doc.disconnect();
  ben.doc.update('m1', { text: 'Ben offline' });
  await ben.doc.destroy();
  const saved = (await persistence.load('doc-1:rev-1'))!;
  saved.pending[0]!.basedOn = { text: saved.confirmed.markups.m1!.versions.text!.v };
  await persistence.save('doc-1:rev-1', saved);

  const again = await openClient(server, BEN, { persistence });

  assert.equal(serverText(server), 'Ben offline');
  assert.equal(again.doc.sync.pendingCount, 0);
  assert.deepEqual(again.doc.sync.inbox, []);
});

/** Ben's change is committed and Ann sees it, but Ben never hears so; then the backup is put back. */
async function lostAnswer(annOptions: Partial<SyncDocumentOptions> = {}) {
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN, annOptions);
  const ben = await openClient(server, BEN);
  ann.doc.add(note('m1', 'Draft'));
  const backup = server.backup();
  ben.transport.dropNextAck();
  ben.doc.update('m1', { text: 'Ben version' });
  assert.equal(ann.doc.get('m1')?.text, 'Ben version');
  assert.equal(ben.doc.sync.pendingCount, 1);
  return { server, ann, ben, backup };
}

test('a change sent again after a restore reaches someone who saw it before', async () => {
  const { server, ann, ben, backup } = await lostAnswer();

  server.restore(backup);
  await ann.doc.connect();
  assert.equal(ann.doc.get('m1')?.text, 'Draft');
  await ben.doc.connect();

  assert.equal(serverText(server), 'Ben version');
  assert.equal(ann.doc.get('m1')?.text, 'Ben version');
});

test('the same for an app that was closed during the restore', async () => {
  const persistence = new MemorySyncPersistence();
  const { server, ann, ben, backup } = await lostAnswer({ persistence });
  await ann.doc.destroy();

  server.restore(backup);
  const again = await openClient(server, ANN, { persistence });
  await ben.doc.connect();

  assert.equal(again.doc.get('m1')?.text, 'Ben version');
});

test('the same when the app reconnects twice before the change is sent again', async () => {
  const { server, ann, ben, backup } = await lostAnswer();

  server.restore(backup);
  await ann.doc.connect();
  await ann.doc.disconnect();
  await ann.doc.connect();
  await ben.doc.connect();

  assert.equal(ann.doc.get('m1')?.text, 'Ben version');
});

test('a two-part undo still finishes when a snapshot arrives between its parts', async () => {
  // A short log, so that reconnecting brings a snapshot in ordinary use.
  let drop: (() => void) | null = null;
  const server = new FakeSyncServer({ maxLogLength: 1, onCommit: () => drop?.() });
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.add(note('m1', 'Draft'));
  // One step on both streams, the markup and its issue: its undo goes in two parts.
  ann.doc.batch(() => {
    ann.doc.update('m1', { points: [[20, 30], [120, 90]] });
    ann.doc.update('m1', { checked: true });
  });

  // The first part's answer arrives; the second's is lost.
  let commits = 0;
  drop = () => {
    if (++commits === 2) ann.transport.dropNextAck();
  };
  const undone = ann.doc.undo();
  drop = null;
  assert.equal(ann.doc.sync.pendingCount, 1);
  await ann.doc.disconnect();
  // Ben moves the markup over the first part, so nothing in the snapshot names it any more.
  ben.doc.update('m1', { points: [[40, 50], [140, 110]] });
  ben.doc.update('m1', { points: [[60, 70], [160, 130]] });
  await ann.doc.connect();

  const result = await Promise.race([undone, new Promise((resolve) => setImmediate(() => resolve('still waiting')))]);
  assert.deepEqual(result, { ok: true });
});

test('undo and redo after a restore', async () => {
  const { server, ann, backup } = await sharedText();
  server.restore(backup);
  await ann.doc.connect();
  assert.equal(ann.doc.get('m1')?.text, 'Draft two');

  // The last edit is gone with the restore, so there is nothing of it to take back.
  assert.deepEqual(await ann.doc.undo(), { ok: false, reason: 'changed' });
  // The one before it was in the backup.
  assert.deepEqual(await ann.doc.undo(), { ok: true });
  assert.equal(serverText(server), 'Draft');
  assert.deepEqual(await ann.doc.redo(), { ok: true });
  assert.equal(serverText(server), 'Draft two');
});

test('offline work on what a restore took away goes to the inbox', async () => {
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.add(note('m1', 'Draft'));
  ann.doc.addReply('m1', { id: 'reply-1', author: 'ann', text: 'First', createdAt: 100 });
  const backup = server.backup();
  ann.doc.add(note('m2', 'After the backup'));
  ann.doc.addReply('m1', { id: 'reply-2', author: 'ann', text: 'Later', createdAt: 100 });
  await ben.doc.disconnect();
  ben.doc.update('m2', { text: 'Ben on m2' });
  ben.doc.editReply('m1', 'reply-2', 'Ben on the later reply');
  ben.doc.add(note('m3', 'Made offline'));

  server.restore(backup);
  await ann.doc.connect();
  await ben.doc.connect();

  assert.equal(serverText(server, 'm2'), undefined);
  assert.equal(serverText(server, 'm3'), 'Made offline');
  assert.deepEqual(ben.doc.sync.inbox.map((entry) => entry.reason.code), ['not_found', 'not_found']);
  assert.equal(ann.doc.get('m3')?.text, 'Made offline');
});

test('an offline tick, and an offline change to a comment, conflict after a restore too', async () => {
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN);
  ann.doc.add(note('m1', 'Draft'));
  ann.doc.addReply('m1', { id: 'reply-1', author: 'ann', text: 'First', createdAt: 100 });
  const backup = server.backup();
  ann.doc.update('m1', { checked: true });
  ann.doc.editReply('m1', 'reply-1', 'Second');
  await ben.doc.disconnect();
  ben.doc.update('m1', { checked: false });
  ben.doc.editReply('m1', 'reply-1', 'Ben offline');

  server.restore(backup);
  await ann.doc.connect();
  ann.doc.update('m1', { checked: true });
  ann.doc.editReply('m1', 'reply-1', 'Ann retyped');
  await ben.doc.connect();

  assert.equal(ben.doc.isTicked('m1'), true);
  assert.equal(ben.doc.get('m1')?.replies?.[0]?.text, 'Ann retyped');
  assert.deepEqual(ben.doc.sync.inbox.map((entry) => entry.reason.code), ['conflict', 'conflict']);
});

test('a saved edit resent while its first sending commits does not take the next one with it', async () => {
  const persistence = new MemorySyncPersistence();
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN);
  const ben = await openClient(server, BEN, { persistence });
  ann.doc.add(note('m1', 'Draft'));
  await ben.doc.disconnect();
  ben.doc.update('m1', { text: 'One' });
  ben.doc.update('m1', { text: 'Two' });
  await ben.doc.destroy();
  // As an earlier version of the app saved and first sent it: the version by its number.
  const saved = (await persistence.load('doc-1:rev-1'))!;
  saved.pending[0]!.basedOn = { text: 0 };
  await persistence.save('doc-1:rev-1', saved);
  const first = structuredClone(saved.pending[0]!);

  // Both are sent before anything is answered. The server's transaction for the first sending of
  // "One" then commits: its ack arrives, and the refusal of the renamed copy after it.
  const inner = server.createTransport(BEN);
  const sent: (readonly Operation[])[] = [];
  const transport: SyncTransport = {
    get state() {
      return inner.state;
    },
    connect: (handshake) => inner.connect(handshake),
    disconnect: () => inner.disconnect(),
    send: (ops) => void sent.push(structuredClone(ops)),
    onMessage: (listener) => inner.onMessage(listener),
    onStateChange: (listener) => inner.onStateChange(listener),
  };
  const answers: ServerMessage['type'][] = [];
  inner.onMessage((message) => answers.push(message.type));
  const again = await openClient(server, BEN, { persistence, transport });
  assert.equal(sent.length, 2);
  inner.send([first]);
  for (const unit of sent) inner.send(unit);

  assert.deepEqual(answers, ['welcome', 'ack', 'reject', 'ack']);
  assert.equal(serverText(server), 'Two');
  assert.equal(again.doc.get('m1')?.text, 'Two');
  assert.equal(again.doc.sync.pendingCount, 0);
  assert.deepEqual(again.doc.sync.inbox, []);
});

test('an undo the server no longer has is not taken for done at the snapshot', async () => {
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN);
  ann.doc.add(note('m1', 'Draft'));
  const backup = server.backup();
  ann.doc.update('m1', { text: 'Draft two' });
  ann.transport.dropNextAck();
  const undone = ann.doc.undo();

  server.restore(backup);
  await ann.doc.connect();

  // The edit it takes back went with the restore, so the resent undo is refused.
  assert.deepEqual(await undone, { ok: false, reason: 'changed' });
});

test('a saved edit based on an older number than the confirmed one stays refused', async () => {
  const persistence = new MemorySyncPersistence();
  const { server, ben } = await sharedText({ ben: { persistence } });
  await ben.doc.disconnect();
  ben.doc.update('m1', { text: 'Ben stale' });
  await ben.doc.destroy();
  // Saved while a later change had already overtaken it.
  const saved = (await persistence.load('doc-1:rev-1'))!;
  saved.pending[0]!.basedOn = { text: saved.confirmed.markups.m1!.versions.text!.v - 1 };
  await persistence.save('doc-1:rev-1', saved);

  const again = await openClient(server, BEN, { persistence });

  assert.equal(serverText(server), 'Draft three');
  assert.deepEqual(again.doc.sync.inbox.map((entry) => entry.reason.code), ['conflict']);
});

test('the test server says only which of the waiting operations it accepted', async () => {
  const server = new FakeSyncServer();
  const ann = await openClient(server, ANN);
  ann.doc.add(note('m1', 'Draft'));
  const backup = server.backup();
  ann.doc.update('m1', { text: 'Since the backup' });
  const [create, , since] = server.history.flatMap((event) => event.ops.map((op) => op.opId));
  const applied = async () => {
    const transport = server.createTransport(BEN);
    let ids: readonly string[] | undefined;
    transport.onMessage((message) => {
      if (message.type === 'welcome') ids = message.snapshot?.appliedOpIds;
    });
    await transport.connect({ streamId: 'doc-1', cursor: null, protocol: { min: 1, max: 1 }, pendingOpIds: [since!, 'never-sent'] });
    return ids;
  };

  assert.deepEqual(await applied(), [since]);
  assert.notEqual(create, since);
  server.restore(backup);
  assert.deepEqual(await applied(), []);
});
