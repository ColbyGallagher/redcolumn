import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup } from '@nb/markup';
import { PROTOCOL_VERSION, type Actor as OpsActor, type Operation } from '@nb/ops';
import { SyncDocument, type SyncDocumentOptions } from './document.ts';
import { FakeSyncServer, type InProcessTransport } from './inProcess.ts';
import { MemorySyncPersistence } from './persistence.ts';
import type { PersistedSyncState, ServerMessage, SyncHandshake, SyncTransport, TransportState } from './types.ts';

const STYLE = { stroke: '#d92d20', fill: null, width: 2, opacity: 1 };
const PAGES = ['page-a101', 'page-a102'] as const;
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

/** Wraps an in-process transport so a test can hold back (and later release or drop) acks and rejects. */
class HoldingTransport implements SyncTransport {
  holding = false;
  /** While set, what the client sends waits here instead of reaching the server. */
  holdingSends = false;
  readonly sentOps: Operation[] = [];
  private held: ServerMessage[] = [];
  private unsent: (readonly Operation[])[] = [];
  private readonly listeners = new Set<(message: ServerMessage) => void>();
  readonly inner: InProcessTransport;

  constructor(inner: InProcessTransport) {
    this.inner = inner;
    inner.onMessage((m) => {
      if (this.holding && (m.type === 'ack' || m.type === 'reject')) this.held.push(m);
      else this.emit(m);
    });
  }

  get state(): TransportState {
    return this.inner.state;
  }
  get heldCount(): number {
    return this.held.length;
  }
  connect(h: SyncHandshake): void {
    this.inner.connect(h);
  }
  disconnect(): void {
    this.inner.disconnect();
  }
  send(ops: readonly Operation[]): void {
    this.sentOps.push(...ops);
    if (this.holdingSends) this.unsent.push(ops);
    else this.inner.send(ops);
  }
  /** Lets everything held back reach the server. */
  releaseSends(): void {
    this.holdingSends = false;
    for (const ops of this.unsent.splice(0)) this.inner.send(ops);
  }
  onMessage(l: (m: ServerMessage) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onStateChange(l: (s: TransportState) => void): () => void {
    return this.inner.onStateChange(l);
  }
  /** Delivers the oldest held message. */
  releaseOne(): void {
    const m = this.held.shift();
    if (m) this.emit(m);
  }
  dropHeld(): void {
    this.held = [];
  }
  private emit(m: ServerMessage): void {
    for (const l of [...this.listeners]) l(m);
  }
}

/** A transport that connects but never answers. */
function silentTransport(): SyncTransport {
  return {
    state: 'disconnected',
    connect: () => undefined,
    disconnect: () => undefined,
    send: () => undefined,
    onMessage: () => () => undefined,
    onStateChange: () => () => undefined,
  };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/** Releases held messages one at a time until `done()` is true. */
async function releaseUntil(t: HoldingTransport, done: () => boolean, limit = 50): Promise<void> {
  for (let i = 0; i < limit && !done(); i++) {
    t.releaseOne();
    await tick();
  }
}

function track<T>(p: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let settled = false;
  void p.then(() => (settled = true));
  return { promise: p, settled: () => settled };
}

async function openClient(
  server: FakeSyncServer,
  actor: OpsActor,
  options: Partial<SyncDocumentOptions> & { autoConnect?: boolean; hold?: boolean } = {},
) {
  let idSeq = 0;
  let now = 5000;
  const transport = new HoldingTransport(server.createTransport(actor, 'lane-1'));
  const doc = await SyncDocument.open({
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'review-1',
    revisionId: 'rev-1',
    pages: PAGES,
    actor,
    context: { actor: { id: actor.userId, name: actor.userId } },
    transport,
    persistence: false,
    clock: () => ++now,
    newId: () => `${actor.userId}-${options.key ?? 'doc'}-${++idSeq}`,
    ...options,
  });
  if (options.autoConnect !== false) await doc.connect();
  return { doc, transport };
}

function liveMarkups(server: FakeSyncServer): string[] {
  return Object.values(server.state.markups)
    .filter((m) => !m.deleted)
    .map((m) => m.id)
    .sort();
}

class FlakyPersistence extends MemorySyncPersistence {
  failures = 0;
  override async save(key: string, state: PersistedSyncState): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('quota exceeded');
    }
    return super.save(key, state);
  }
}

// ---- Local persistence ---------------------------------------------------------------------

test('a failed local save does not stop later saves, and whenPersisted recovers', async () => {
  const server = new FakeSyncServer();
  const persistence = new FlakyPersistence();
  persistence.failures = 1;
  const { doc } = await openClient(server, ANN, { persistence, key: 'flaky', autoConnect: false });

  doc.add(makeMarkup('m1', { text: 'first' }));
  await assert.rejects(doc.whenPersisted(), /quota exceeded/);
  assert.match(doc.sync.lastError ?? '', /quota exceeded/);

  doc.add(makeMarkup('m2', { text: 'second' }));
  await doc.whenPersisted();
  assert.equal(doc.sync.lastError, null, 'a later successful save clears the save error');

  const saved = await persistence.load('flaky');
  assert.equal(saved?.pending.length, 4, 'both offline adds are on disk');
  await doc.destroy();
});

// ---- Undo/redo beyond the batch size limit -------------------------------------------------

test('undo and redo of a step with more than 1,000 ops runs in chunks and completes after every chunk', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const ids = Array.from({ length: 501 }, (_, i) => `m${i + 1}`);

  doc.batch(() => {
    for (const id of ids) doc.add(makeMarkup(id));
  });
  assert.equal(liveMarkups(server).length, 501);
  doc.remove(ids); // 1,002 ops
  await tick();
  assert.equal(liveMarkups(server).length, 0);

  transport.holding = true;
  const undo = track(doc.undo());
  await tick();
  assert.equal(transport.heldCount, 1, 'only the first chunk is sent before it is confirmed');
  transport.releaseOne();
  await tick();
  assert.equal(undo.settled(), false, 'the step is not complete after the first chunk');
  await releaseUntil(transport, undo.settled);
  assert.deepEqual(await undo.promise, { ok: true });
  assert.equal(doc.all().length, 501);
  assert.equal(liveMarkups(server).length, 501);
  transport.holding = false;

  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(liveMarkups(server).length, 0);
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(liveMarkups(server).length, 501);
  await doc.destroy();
});

test('a refused later chunk of a large undo takes back the chunks already committed', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  const ids = Array.from({ length: 501 }, (_, i) => `m${i + 1}`);
  doc.batch(() => {
    for (const id of ids) doc.add(makeMarkup(id));
  });
  doc.remove(ids);

  // The restore of m1 lands in the second chunk; the server refuses it.
  server.setAuthorize((_actor, op) => !(op.type === 'markup.restore' && op.entityId === 'm1'));
  assert.deepEqual(await doc.undo(), { ok: false, reason: 'forbidden' });
  await tick();
  assert.deepEqual(liveMarkups(server), [], 'committed chunks were compensated');
  assert.equal(doc.all().length, 0);
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.sync.inbox.length, 0);

  // The step is still there and works once the server allows it.
  server.setAuthorize(undefined);
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(liveMarkups(server).length, 501);
  assert.deepEqual(doc.confirmedState(), server.state);
  await doc.destroy();
});

test('submitOps and retryInboxAsNew chunk more than 1,000 ops', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  const ops: Operation[] = [];
  for (let i = 0; i < 501; i++) {
    ops.push(
      {
        opId: `create-${i}`,
        schemaVersion: PROTOCOL_VERSION,
        streamId: 'doc-1',
        type: 'markup.create',
        entityId: `s${i}`,
        payload: { scopeId: 'review-1', type: 'rect', content: { style: STYLE } },
      } as Operation,
      {
        opId: `place-${i}`,
        schemaVersion: PROTOCOL_VERSION,
        streamId: 'doc-1',
        type: 'placement.create',
        entityId: `p${i}`,
        payload: {
          markupId: `s${i}`,
          revisionId: 'rev-1',
          pageId: 'page-a101',
          geometry: { points: [[0, 0], [10, 10]] },
          method: 'original',
          confidence: null,
          state: 'confirmed',
        },
      } as Operation,
    );
  }
  assert.equal(doc.submitOps(ops), true, JSON.stringify(doc.sync.inbox[0]?.reason));
  await tick();
  assert.equal(liveMarkups(server).length, 501);
  assert.equal(doc.sync.pendingCount, 0);

  // A large rejected entry retried as new is re-chunked too.
  const deletes: Operation[] = ops
    .filter((o) => o.type === 'markup.create')
    .flatMap((o, i) => [
      { opId: `pdel-${i}`, schemaVersion: PROTOCOL_VERSION, streamId: 'doc-1', type: 'placement.delete', entityId: `p${i}`, payload: {} } as Operation,
      { opId: `mdel-${i}`, schemaVersion: PROTOCOL_VERSION, streamId: 'doc-1', type: 'markup.delete', entityId: o.entityId, payload: {} } as Operation,
    ]);
  server.setAuthorize(() => false);
  assert.equal(doc.submitOps(deletes), true);
  assert.ok(doc.sync.inbox.length >= 1);
  server.setAuthorize(undefined);
  for (const entry of [...doc.sync.inbox]) assert.equal(doc.sync.retryInboxAsNew(entry.id), true);
  assert.equal(liveMarkups(server).length, 0);
  assert.equal(doc.sync.inbox.length, 0);
  await doc.destroy();
});

// ---- Concurrent and interrupted undo -------------------------------------------------------

test('two undos while the first is in flight both apply, in order', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  doc.add(makeMarkup('m1', { text: 'v0' }));
  doc.update('m1', { text: 'v1' });
  doc.update('m1', { text: 'v2' });

  transport.holding = true;
  const p1 = track(doc.undo());
  const p2 = track(doc.undo());
  await releaseUntil(transport, () => p1.settled() && p2.settled());
  assert.deepEqual(await p1.promise, { ok: true });
  assert.deepEqual(await p2.promise, { ok: true });
  assert.equal(doc.get('m1')?.text, 'v0');
  assert.equal(server.state.markups.m1?.content.text, 'v0');
  await doc.destroy();
});

test('disconnecting after an undo was sent keeps it, and the reconnect completes the step', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  doc.add(makeMarkup('m1', { text: 'v0' }));
  doc.update('m1', { text: 'v1' });

  transport.holding = true;
  const undo = track(doc.undo());
  await tick();
  assert.equal(server.state.markups.m1?.content.text, 'v0', 'the server committed the undo');
  transport.dropHeld(); // the ack is lost
  await doc.disconnect();
  await tick();
  assert.equal(undo.settled(), false, 'a sent undo is not reported offline');
  transport.holding = false;

  await doc.connect();
  assert.deepEqual(await undo.promise, { ok: true });
  assert.equal(doc.get('m1')?.text, 'v0');
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(server.state.markups.m1?.content.text, 'v1');
  await doc.destroy();
});

test('an undo sent before a restart completes after reopening', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();
  const first = await openClient(server, ANN, { persistence, key: 'restart' });
  first.doc.add(makeMarkup('m1', { text: 'v0' }));
  first.doc.update('m1', { text: 'v1' });

  first.transport.holding = true;
  void first.doc.undo();
  await tick();
  first.transport.dropHeld();
  await first.doc.disconnect();
  await first.doc.destroy();

  const second = await openClient(server, ANN, { persistence, key: 'restart' });
  await tick();
  assert.equal(second.doc.get('m1')?.text, 'v0');
  assert.equal(second.doc.undoHistory().length, 1, 'only the add is left to undo');
  assert.deepEqual(await second.doc.redo(), { ok: true });
  assert.equal(server.state.markups.m1?.content.text, 'v1');
  await second.doc.destroy();
});

test('undo of a re-done add still refuses when someone else edited the markup', async () => {
  const server = new FakeSyncServer();
  const { doc: a } = await openClient(server, ANN);
  const { doc: b } = await openClient(server, BEN);

  a.add(makeMarkup('m1', { text: 'Ann note' }));
  assert.deepEqual(await a.undo(), { ok: true });
  assert.deepEqual(await a.redo(), { ok: true });
  assert.deepEqual(await a.undo(), { ok: true }, 'nobody else edited it: undo is allowed');
  assert.deepEqual(await a.redo(), { ok: true });

  b.update('m1', { text: 'Ben edit' });
  assert.deepEqual(await a.undo(), { ok: false, reason: 'changed' });
  assert.equal(server.state.markups.m1?.deleted, false);
  assert.equal(a.get('m1')?.text, 'Ben edit');
  await Promise.all([a.destroy(), b.destroy()]);
});

test('undo of a batch that edits and then removes a markup restores it', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  doc.add(makeMarkup('m1', { text: 'before' }));
  doc.batch(() => {
    doc.update('m1', { text: 'after' });
    doc.remove(['m1']);
  });
  assert.equal(doc.get('m1'), undefined);
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(doc.get('m1')?.text, 'before');

  doc.batch(() => {
    doc.add(makeMarkup('m2'));
    doc.remove(['m2']);
  });
  assert.deepEqual(await doc.undo(), { ok: true });
  await doc.destroy();
});

test('a new edit made while an undo is in flight discards redo', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  doc.add(makeMarkup('m1', { text: 'v0' }));
  doc.update('m1', { text: 'v1' });

  transport.holding = true;
  const undo = track(doc.undo());
  doc.update('m1', { comment: 'newer' });
  await releaseUntil(transport, undo.settled);
  assert.deepEqual(await undo.promise, { ok: true });
  transport.holding = false;
  assert.deepEqual(await doc.redo(), { ok: false, reason: 'nothing' });
  await doc.destroy();
});

// ---- Revocation ----------------------------------------------------------------------------

test('revocation clears setup from disk and survives a restart', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();
  const { doc } = await openClient(server, ANN, { persistence, key: 'revoked' });
  doc.setDetectedSheets([
    [0, { number: 'A-101', title: 'Level 1 Plan', discipline: null, scaleText: null, revision: null, source: 'manual', confidence: 1 }],
  ]);
  doc.setColumnSet({ columns: [{ id: 'trade', name: 'Trade', type: 'text' }], statuses: [] } as never);
  doc.add(makeMarkup('m1'));

  server.revokeAccess(ANN.userId);
  assert.equal(doc.sync.connection, 'revoked');
  assert.deepEqual(doc.allSheets(), {});
  await doc.whenPersisted();
  const saved = await persistence.load('revoked');
  assert.equal(saved?.revoked, true);
  assert.equal(saved?.setup, undefined);
  assert.equal(new TextDecoder().decode(persistence.rawBytes('revoked')).includes('Level 1 Plan'), false);
  await doc.destroy();

  const reopened = await openClient(server, ANN, { persistence, key: 'revoked', autoConnect: false });
  assert.equal(reopened.doc.sync.connection, 'revoked');
  assert.equal(reopened.doc.readOnly, true);
  reopened.doc.add(makeMarkup('m2'));
  assert.equal(reopened.doc.sync.pendingCount, 0, 'no edits queue on a revoked document');
  await reopened.doc.destroy();
});

test('connect() after revocation keeps the document read-only until the server welcomes it', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  server.revokeAccess(ANN.userId);
  assert.equal(doc.readOnly, true);

  void doc.connect(silentTransport());
  assert.equal(doc.readOnly, true);
  assert.equal(doc.sync.connection, 'revoked');
  doc.add(makeMarkup('m1'));
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.submitOps([{ opId: 'x', schemaVersion: PROTOCOL_VERSION, streamId: 'doc-1', type: 'markup.delete', entityId: 'm0', payload: {} } as Operation]), false);

  server.restoreAccess(ANN.userId);
  await doc.connect(server.createTransport(ANN, 'lane-1'));
  assert.equal(doc.sync.connection, 'connected');
  assert.equal(doc.readOnly, false);
  await doc.destroy();
});

// ---- A split edit with one batch refused ---------------------------------------------------

/** Adds `earlier`, then `m0` to `m599` as one edit, which goes in two batches: `m0` to `m499`, then the rest. */
function addInTwoBatches(doc: SyncDocument): string[] {
  const saved = Array.from({ length: 100 }, (_, i) => `m${i + 500}`).sort();
  doc.batch(() => {
    for (let i = 0; i < 600; i++) doc.add(makeMarkup(`m${i}`));
  });
  return saved;
}

const refuseCreate = (id: string) => (_actor: OpsActor, op: Operation) => !(op.type === 'markup.create' && op.entityId === id);

test('when one batch of a split edit is refused, undo and redo cover the batch that was saved', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  doc.add(makeMarkup('earlier'));
  server.setAuthorize(refuseCreate('m0'));
  const saved = addInTwoBatches(doc);
  await tick();
  server.setAuthorize(undefined);
  assert.equal(doc.sync.inbox.length, 1);
  assert.deepEqual(liveMarkups(server), ['earlier', ...saved]);
  assert.equal(doc.undoHistory().length, 2);

  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual(liveMarkups(server), ['earlier']);
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.deepEqual(liveMarkups(server), ['earlier', ...saved]);
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual(liveMarkups(server), []);
  assert.equal(doc.sync.inbox.length, 1);
  await doc.destroy();
});

test('when every batch of an edit is refused, its undo step goes', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  doc.add(makeMarkup('earlier'));
  server.setAuthorize(() => false);
  addInTwoBatches(doc);
  await tick();
  assert.equal(doc.sync.inbox.length, 2);
  assert.deepEqual(doc.undoHistory().map((s) => s.label), ['Add markup']);
  await doc.destroy();
});

test('a field a refused batch had changed again is undone from the value that was saved', async () => {
  const server = new FakeSyncServer();
  const { doc } = await openClient(server, ANN);
  doc.add(makeMarkup('m', { comment: 'Original' }));
  server.setAuthorize((_actor, op) => !(op.type === 'markup.patch' && op.payload.set?.comment === 'Second'));
  doc.batch(() => {
    doc.update('m', { comment: 'First' });
    // 1,000 operations, so the second change to the comment is in the second batch.
    for (let i = 0; i < 500; i++) doc.add(makeMarkup(`m${i}`));
    doc.update('m', { comment: 'Second' });
  });
  await tick();
  server.setAuthorize(undefined);
  assert.equal(doc.sync.inbox.length, 1);
  assert.equal(server.state.markups.m!.content.comment, 'First');

  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(server.state.markups.m!.content.comment, 'Original');
  assert.deepEqual(liveMarkups(server), ['m']);
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(server.state.markups.m!.content.comment, 'First');
  await doc.destroy();
});

test('an undo asked for before a batch is refused leaves the saved batches to undo', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  doc.add(makeMarkup('earlier'));
  server.setAuthorize(refuseCreate('m0'));
  transport.holding = true;
  const saved = addInTwoBatches(doc);
  await tick();
  const undo = track(doc.undo());
  await tick();
  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  assert.deepEqual(await undo.promise, { ok: false, reason: 'changed' });
  transport.holding = false;
  server.setAuthorize(undefined);
  assert.deepEqual(liveMarkups(server), ['earlier', ...saved]);

  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual(liveMarkups(server), ['earlier']);
  await doc.destroy();
});

// ---- Undo pressed before a refusal arrives --------------------------------------------------

const OLD_NOTE = 'a'.repeat(90_000);
const NEW_NOTE = 'b'.repeat(90_000);
const noteIds = Array.from({ length: 92 }, (_, i) => `n${i}`);

const withNewNote = (state: { markups: Record<string, { content: { fields?: Record<string, unknown> } }> }) =>
  Object.values(state.markups).filter((m) => m.content.fields?.note === NEW_NOTE).length;

/** Sets a large field on 92 markups, which goes in two batches. The server refuses the first, with every answer held. */
async function largeEditWithFirstBatchRefused(server: FakeSyncServer, doc: SyncDocument, transport: HoldingTransport) {
  doc.batch(() => {
    for (const id of noteIds) doc.add(makeMarkup(id, { fields: { note: OLD_NOTE } }));
  });
  await tick();
  server.setAuthorize((_actor, op) => !(op.type === 'markup.patch' && op.entityId === 'n0'));
  transport.holding = true;
  doc.setField(noteIds, 'note', NEW_NOTE);
  await tick();
}

test('an undo batch already sent is not dropped when a later one fails', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  await largeEditWithFirstBatchRefused(server, doc, transport);
  const saved = withNewNote(server.state);
  assert.ok(saved > 0 && saved < noteIds.length, 'the second batch was saved');

  const undo = track(doc.undo());
  await tick();
  assert.equal(withNewNote(server.state), 0, 'the server committed the first undo batch');
  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;

  assert.deepEqual(await undo.promise, { ok: false, reason: 'changed' });
  assert.equal(withNewNote(doc.viewState()), withNewNote(server.state));
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.equal(withNewNote(server.state), saved, 'the refused undo was taken back');

  // The saved batch is still there to undo, redo and undo again.
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(withNewNote(server.state), 0);
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(withNewNote(server.state), saved);
  assert.deepEqual(await doc.undo(), { ok: true });
  assert.deepEqual(await doc.undo(), { ok: true }, 'the add before it can be undone too');
  assert.deepEqual(liveMarkups(server), []);
  assert.deepEqual(doc.confirmedState(), server.state);
  await doc.destroy();
});

test('a later undo batch made stale by someone else leaves the sent one to be answered', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  doc.batch(() => {
    for (const id of noteIds) doc.add(makeMarkup(id, { fields: { note: OLD_NOTE } }));
  });
  doc.setField(noteIds, 'note', NEW_NOTE);
  await tick();

  transport.holding = true;
  const undo = track(doc.undo());
  await tick();
  const reverted = noteIds.length - withNewNote(server.state);
  assert.ok(reverted > 0 && reverted < noteIds.length, 'the server committed the first undo batch only');
  // Someone else changes a markup the second batch has still to revert.
  other.setField(['n0'], 'note', 'theirs');
  await tick();
  assert.equal(undo.settled(), false, 'the sent batch has not been answered');
  assert.ok(doc.sync.pendingCount > 0, 'so it is still queued');

  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;
  assert.deepEqual(await undo.promise, { ok: false, reason: 'changed' });
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.deepEqual(doc.viewState(), server.state);
  assert.equal(server.state.markups.n0!.content.fields?.note, 'theirs');
  assert.equal(withNewNote(server.state), noteIds.length - 1, 'the sent batch was taken back');
  assert.equal(doc.sync.inbox.length, 0);
  await Promise.all([doc.destroy(), other.destroy()]);
});

test('a sent undo that no longer applies here stays queued until the server answers it', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  doc.add(makeMarkup('m1', { text: 'v0' }));
  doc.update('m1', { text: 'v1' });

  transport.holdingSends = true;
  const undo = track(doc.undo());
  await tick();
  // Theirs reaches the server first.
  other.update('m1', { text: 'theirs' });
  await tick();
  assert.equal(undo.settled(), false);
  assert.equal(doc.sync.pendingCount, 1);
  assert.equal(doc.get('m1')?.text, 'theirs', 'it is left out of the view');

  transport.releaseSends();
  await tick();
  assert.deepEqual(await undo.promise, { ok: false, reason: 'changed' });
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.sync.inbox.length, 0);
  assert.deepEqual(doc.confirmedState(), server.state);
  await Promise.all([doc.destroy(), other.destroy()]);
});

test('a failed undo still waiting for an answer finishes after a restart', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();
  const first = await openClient(server, ANN, { persistence, key: 'failed' });
  await largeEditWithFirstBatchRefused(server, first.doc, first.transport);
  const saved = withNewNote(server.state);
  const undo = track(first.doc.undo());
  await tick();
  // The refusal and the saved batch are heard, then the answer to the sent undo batch is lost.
  first.transport.releaseOne();
  first.transport.releaseOne();
  await tick();
  assert.equal(undo.settled(), false);
  first.transport.dropHeld();
  await first.doc.disconnect();
  await first.doc.destroy();

  let reopenedId = 0;
  const second = await openClient(server, ANN, { persistence, key: 'failed', newId: () => `reopened-${++reopenedId}` });
  await tick();
  assert.equal(second.doc.sync.pendingCount, 0);
  assert.equal(withNewNote(server.state), saved, 'the refused undo was taken back');
  assert.deepEqual(second.doc.confirmedState(), server.state);
  assert.deepEqual(second.doc.viewState(), server.state);
  assert.deepEqual(await second.doc.undo(), { ok: true });
  assert.equal(withNewNote(server.state), 0);
  await second.doc.destroy();
});

test('an operation dropped while the queue is being sent is not sent', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN, { autoConnect: false });
  doc.add(makeMarkup('m1', { text: 'v0' }));
  doc.update('m1', { text: 'v1' });
  server.setAuthorize((_actor, op) => op.type !== 'markup.create');
  await doc.connect();
  await tick();
  assert.deepEqual(
    transport.sentOps.filter((op) => op.type === 'markup.patch'),
    [],
    'the edit of a refused markup went to the inbox without being sent',
  );
  assert.equal(doc.sync.pendingCount, 0);
  await doc.destroy();
});

// ---- Taking back a half-saved undo -----------------------------------------------------------

/**
 * Starts an undo that goes in two batches and stops it halfway: the first is saved and heard of,
 * and the second has been sent but has not reached the server. Everything the server sends is heard
 * in the order it sent it.
 */
async function undoSavedByHalf(doc: SyncDocument, transport: HoldingTransport) {
  transport.holding = true;
  const undo = track(doc.undo());
  await tick();
  transport.holdingSends = true;
  transport.releaseOne();
  await tick();
  return undo;
}

/** Adds the markups with large notes and changes every note, which can only be undone in two batches. */
async function largeNoteEdit(doc: SyncDocument): Promise<void> {
  doc.batch(() => {
    for (const id of noteIds) doc.add(makeMarkup(id, { fields: { note: OLD_NOTE } }));
  });
  doc.setField(noteIds, 'note', NEW_NOTE);
  await tick();
}

const noteOf = (server: FakeSyncServer, id: string) => server.state.markups[id]!.content.fields?.note;
const revertedNotes = (server: FakeSyncServer) => noteIds.filter((id) => noteOf(server, id) === OLD_NOTE);

test('taking back a half-saved undo leaves what someone else has changed since', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  await largeNoteEdit(doc);

  const undo = await undoSavedByHalf(doc, transport);
  const reverted = revertedNotes(server);
  assert.ok(reverted.length > 1 && reverted.length < noteIds.length, 'the first undo batch alone was saved');
  const theirs = reverted[0]!;
  // One of Ben's changes is to a markup the first batch put back; the other makes the second stale.
  other.setField([theirs], 'note', 'theirs');
  other.setField(['n0'], 'note', 'theirs too');
  await tick();

  transport.releaseSends();
  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;

  assert.deepEqual(await undo.promise, { ok: false, reason: 'changed' });
  assert.equal(noteOf(server, theirs), 'theirs', 'the newer note is not overwritten');
  assert.equal(noteOf(server, 'n0'), 'theirs too');
  assert.equal(withNewNote(server.state), noteIds.length - 2, 'everything else saved by the undo was taken back');
  assert.match(doc.sync.lastError ?? '', /could not be taken back/);
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.deepEqual(doc.viewState(), server.state);
  assert.equal(doc.sync.inbox.length, 0);
  assert.equal(other.sync.inbox.length, 0);
  await Promise.all([doc.destroy(), other.destroy()]);
});

test('the server refuses to take back a half-saved undo over a change that reaches it first', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  await largeNoteEdit(doc);

  const undo = await undoSavedByHalf(doc, transport);
  const theirs = revertedNotes(server)[0]!;
  server.setAuthorize((actor, op) => !(actor.userId === ANN.userId && op.type === 'markup.patch' && op.entityId === 'n0'));
  transport.releaseSends();
  // What the client sends once it hears of the refusal waits, so Ben's change arrives first.
  transport.holdingSends = true;
  transport.releaseOne();
  await tick();
  other.setField([theirs], 'note', 'theirs');
  await tick();
  server.setAuthorize(undefined);
  transport.releaseSends();
  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;

  assert.deepEqual(await undo.promise, { ok: false, reason: 'forbidden' });
  assert.equal(noteOf(server, theirs), 'theirs');
  assert.equal(doc.sync.inbox.length, 1, 'what could not be taken back is listed, like any refused change');
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.deepEqual(doc.viewState(), server.state);
  await Promise.all([doc.destroy(), other.destroy()]);
});

const removedIds = Array.from({ length: 501 }, (_, i) => `m${i + 1}`);

/** Adds 501 markups and removes them, which can only be undone in two batches: the last restores `m1`. */
async function largeRemoval(doc: SyncDocument): Promise<void> {
  doc.batch(() => {
    for (const id of removedIds) doc.add(makeMarkup(id));
  });
  doc.remove(removedIds);
  await tick();
}

const refuseRestoringM1 = (_actor: OpsActor, op: Operation) => !(op.type === 'markup.restore' && op.entityId === 'm1');

test('taking back a half-saved undo does not delete markups someone else has changed since', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  await largeRemoval(doc);

  const undo = await undoSavedByHalf(doc, transport);
  other.update('m2', { comment: 'Keep this one' });
  // Moving it changes only its placement; the markup must stay with it.
  other.update('m3', { points: [[0, 0], [5, 5]] });
  await tick();
  server.setAuthorize(refuseRestoringM1);
  transport.releaseSends();
  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;

  assert.deepEqual(await undo.promise, { ok: false, reason: 'changed' }, 'not all of it could be taken back');
  assert.deepEqual(liveMarkups(server), ['m2', 'm3']);
  assert.equal(server.state.markups.m2!.content.comment, 'Keep this one');
  assert.deepEqual(doc.get('m3')?.points, [[0, 0], [5, 5]]);
  assert.equal(doc.all().length, 2);
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.deepEqual(doc.viewState(), server.state);
  assert.equal(doc.sync.inbox.length, 0);
  await Promise.all([doc.destroy(), other.destroy()]);
});

/**
 * Removes 501 markups and puts them back, so a redo can only run in two batches, with `edit`
 * applied by someone else before it. The first batch is saved and heard of; the second is refused.
 */
async function redoSavedByHalf(edit: (other: SyncDocument) => void) {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  await largeRemoval(doc);
  assert.deepEqual(await doc.undo(), { ok: true });
  await tick();
  edit(other);
  await tick();

  transport.holding = true;
  const sentBefore = transport.sentOps.length;
  const redo = track(doc.redo());
  await tick();
  transport.holdingSends = true;
  transport.releaseOne();
  await tick();
  server.setAuthorize((_actor, op) => !(op.type === 'markup.delete' && op.entityId === 'm501'));
  transport.releaseSends();
  // Hear of the refusal, then stop with the operations that take the redo back unanswered.
  await releaseUntil(transport, () => transport.sentOps.slice(sentBefore).some((o) => o.type === 'markup.restore' && o.entityId === 'm2'));
  return { server, doc, other, transport, redo };
}

async function checkRolledBackRedo(edit: (other: SyncDocument) => void, check: (server: FakeSyncServer, doc: SyncDocument) => void) {
  const { server, doc, other, transport, redo } = await redoSavedByHalf(edit);
  assert.ok(doc.sync.pendingCount > 0, 'what takes the redo back is listed as unsaved until the server answers');
  assert.equal(doc.all().length, 501, 'the markups are back in the document');
  await releaseUntil(transport, () => redo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;

  assert.deepEqual(await redo.promise, { ok: false, reason: 'forbidden' });
  assert.equal(liveMarkups(server).length, 501, 'every markup is back, edited or moved or not');
  check(server, doc);
  assert.equal(doc.all().length, 501);
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.sync.inbox.length, 0);
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.deepEqual(doc.viewState(), server.state);
  // The redo was not dropped: it works once the server allows it.
  server.setAuthorize(undefined);
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(liveMarkups(server).length, 0);
  await Promise.all([doc.destroy(), other.destroy()]);
}

test('taking back a half-saved redo brings back a markup that was edited', async () => {
  await checkRolledBackRedo(
    (other) => other.update('m2', { comment: 'Keep this one' }),
    (server) => assert.equal(server.state.markups.m2!.content.comment, 'Keep this one'),
  );
});

test('taking back a half-saved redo brings back a markup that was moved', async () => {
  await checkRolledBackRedo(
    (other) => other.update('m3', { points: [[0, 0], [5, 5]] }),
    (_server, doc) => assert.deepEqual(doc.get('m3')?.points, [[0, 0], [5, 5]]),
  );
});

test('the server refuses to delete, when taking back an undo, a markup changed before the delete arrives', async () => {
  const server = new FakeSyncServer();
  const { doc, transport } = await openClient(server, ANN);
  const { doc: other } = await openClient(server, BEN);
  await largeRemoval(doc);

  const undo = await undoSavedByHalf(doc, transport);
  server.setAuthorize(refuseRestoringM1);
  transport.releaseSends();
  transport.holdingSends = true;
  transport.releaseOne();
  await tick();
  // A column never set before, so a group the delete could not have named.
  other.setField(['m2'], 'trade', 'Joinery');
  await tick();
  transport.releaseSends();
  await releaseUntil(transport, () => undo.settled() && doc.sync.pendingCount === 0);
  transport.holding = false;

  assert.deepEqual(await undo.promise, { ok: false, reason: 'forbidden' });
  assert.equal(server.state.markups.m2!.deleted, false);
  assert.equal(server.state.markups.m2!.content.fields?.trade, 'Joinery');
  assert.deepEqual(doc.confirmedState(), server.state);
  assert.deepEqual(doc.viewState(), server.state);
  assert.ok(doc.sync.inbox.length >= 1);
  // Retried by hand, it is an ordinary delete.
  server.setAuthorize(undefined);
  for (const entry of [...doc.sync.inbox]) assert.equal(doc.sync.retryInboxAsNew(entry.id), true);
  await Promise.all([doc.destroy(), other.destroy()]);
});

test('a half-saved undo can still be taken back after a restart', async () => {
  const server = new FakeSyncServer();
  const persistence = new MemorySyncPersistence();
  const first = await openClient(server, ANN, { persistence, key: 'halfway' });
  await largeRemoval(first.doc);

  await undoSavedByHalf(first.doc, first.transport);
  assert.equal(liveMarkups(server).length, 500, 'the first undo batch alone was saved');
  await first.doc.disconnect();
  await first.doc.destroy();

  server.setAuthorize(refuseRestoringM1);
  let reopenedId = 0;
  const second = await openClient(server, ANN, { persistence, key: 'halfway', newId: () => `reopened-${++reopenedId}` });
  await tick();
  assert.equal(second.doc.sync.pendingCount, 0);
  assert.deepEqual(liveMarkups(server), []);
  assert.equal(second.doc.sync.lastError, null);
  assert.deepEqual(second.doc.confirmedState(), server.state);
  await second.doc.destroy();
});
