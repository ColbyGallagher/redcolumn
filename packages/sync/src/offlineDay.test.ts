// A day offline, a restart and a reconnect: what was made on the way is sent once, in order, and
// none of it is lost. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup } from '@nb/markup';
import type { Actor as OpsActor, StatusDef } from '@nb/ops';
import { SyncDocument, type SyncDocumentOptions } from './document.ts';
import { FakeSyncServer } from './inProcess.ts';
import { MemorySyncPersistence } from './persistence.ts';

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'actioned', name: 'Actioned', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
];
const ANN: OpsActor = { userId: 'ann', partyId: null, groupId: null };
const DAY = 24 * 60 * 60 * 1000;

const rectangle = (id: string): Markup => ({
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
});

async function open(server: FakeSyncServer, persistence: MemorySyncPersistence, clock: () => number, ids: string, extra: Partial<SyncDocumentOptions> = {}) {
  let n = 0;
  const transport = server.createTransport(ANN);
  const doc = await SyncDocument.open({
    key: 'rev-1',
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'review-1',
    revisionId: 'rev-1',
    pages: ['page-1'],
    actor: ANN,
    context: { actor: { id: 'ann', name: 'Ann' } },
    transport,
    persistence,
    statuses: STATUSES,
    clock,
    newId: () => `${ids}-${++n}`,
    ...extra,
  });
  return { doc, transport };
}

test('a day offline, a restart and a reconnect lose nothing and send nothing twice', async () => {
  const server = new FakeSyncServer({ statuses: STATUSES });
  const persistence = new MemorySyncPersistence();
  let now = 1_800_000_000_000;

  // Online first, so the document has been seen by the server; then the connection goes.
  const first = await open(server, persistence, () => ++now, 'a');
  await first.doc.connect();
  first.doc.add(rectangle('m1'));
  await first.doc.disconnect();

  // A day on: an issue and a status on the markup, a new markup and a reply, all while offline.
  now += DAY;
  first.doc.update('m1', { status: 'actioned' });
  first.doc.add(rectangle('m2'));
  first.doc.addReply('m1', { id: 'r1', author: 'Ann', text: 'Grade confirmed', createdAt: now });
  const queued = first.doc.sync.pendingCount;
  assert.ok(queued >= 4, 'document and project changes are queued');
  await first.doc.whenPersisted();
  await first.doc.destroy();

  // The app restarts a day later still, from what was kept on the device.
  now += DAY;
  const second = await open(server, persistence, () => ++now, 'b');
  assert.equal(second.doc.sync.pendingCount, queued, 'the queue survived the restart');
  assert.deepEqual(second.doc.all().map((m) => m.id).sort(), ['m1', 'm2'], 'the work is shown before reconnecting');

  await second.doc.connect();
  assert.equal(second.doc.sync.pendingCount, 0);
  assert.equal(second.doc.sync.inbox.length, 0);
  const live = (records: Record<string, { deleted?: boolean }>) => Object.values(records).filter((r) => !r.deleted).length;
  assert.equal(live(server.state.markups), 2);
  assert.equal(Object.keys(server.state.issues).length, 1);
  assert.equal(live(server.state.responses), 1);
  const seq = server.seq;

  // Connecting again, or another restart, sends nothing more.
  await second.doc.disconnect();
  await second.doc.connect();
  await second.doc.whenPersisted();
  await second.doc.destroy();
  const third = await open(server, persistence, () => ++now, 'c');
  await third.doc.connect();
  assert.equal(third.doc.sync.pendingCount, 0);
  assert.equal(server.seq, seq);
  assert.deepEqual(third.doc.get('m1')!.replies?.map((r) => r.text), ['Grade confirmed']);
  await third.doc.destroy();
});
