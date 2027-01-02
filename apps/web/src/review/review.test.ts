// Server documents in the viewer: which facets they offer, what the app hides for them, the
// editing adapter and the resumable upload. Fictional data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MarkupStore, type Markup } from '@nb/markup';
import { DEFAULT_SCALE } from '@nb/measure';
import type { StatusDef } from '@nb/ops';
import { FakeSyncServer, MemorySyncPersistence, SyncDocument, type StatusRules, type SyncPersistence } from '@nb/sync';
import { cellsFor } from '../columns/listColumns.ts';
import type { Command } from '../commands/appCommands.ts';
import type { Tool } from '../markup/MarkupTools.ts';
import { ServerClientError } from '../connect/client.ts';
import { applyFacetPolicy, facetOfCommand, facetOfTool, hiddenRibbonTabs, listedCommandIds, panelUnavailable, toolsFor } from './facetUi.ts';
import { hasFacet, hasFileSteps, hasReplyFacet, hasYjs, isSynced, requireFileSteps, type FacetName } from './facets.ts';
import { HeldDocuments } from './heldDocuments.ts';
import { MissingFacetError, ReviewDocument, type ReviewTransport } from './ReviewDocument.ts';
import { isTicked, mayChooseStatus, mayTick, raisedBy, temporaryId } from './statusUi.ts';
import { canRetry } from './syncText.ts';
import { mayResumeUpload, uploadPdf } from './upload.ts';
import { claimWindowSlot, MAX_WINDOW_SLOTS, sendLeftoverChanges, slotKey, type LockManagerLike } from './windowSlots.ts';

const FACETS: FacetName[] = ['takeoff', 'aiReview', 'portals', 'links', 'stitch', 'geo', 'import', 'fileSteps', 'yjs', 'setup'];

const quietTransport: ReviewTransport = {
  connectionId: null,
  setPage: () => {},
  retryNow: () => {},
  onPresence: () => () => {},
  onAccess: () => () => {},
  onSessionEnded: () => () => {},
};

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'actioned', name: 'Actioned', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
];

const RULES: Record<'project_admin' | 'reviewer' | 'viewer', StatusRules> = {
  project_admin: { changeStatus: true, tick: true, close: 'any' },
  reviewer: { changeStatus: true, tick: true, close: 'none' },
  viewer: { changeStatus: false, tick: false, close: 'none' },
};

const statusServer = () => new FakeSyncServer({ statuses: STATUSES });

async function serverDocument(server: FakeSyncServer, userId: string, role: 'project_admin' | 'reviewer' | 'viewer', rules: StatusRules = RULES[role]) {
  const transport = server.createTransport({ userId, partyId: null, groupId: null });
  const inner = await SyncDocument.open({
    streamId: 'doc-1',
    projectStreamId: 'project-1',
    scopeId: 'scope-1',
    revisionId: 'revision-1',
    pages: ['page-1', 'page-2'],
    actor: { userId, partyId: null, groupId: null },
    context: { actor: { id: userId, name: userId } },
    transport,
    persistence: false,
    statuses: STATUSES,
  });
  const info = { projectId: 'project-1', documentId: 'doc-1', projectName: 'Wharf Pavilion', documentTitle: 'S-101.pdf', documentNumber: 'S-101', revisionLabel: '1', userId, userName: userId, role, statuses: STATUSES, rules };
  const doc = new ReviewDocument(inner, quietTransport, info, new Map([['ada', 'Ada Admin'], ['ben', 'Ben Reviewer']]));
  await inner.connect();
  return { doc, inner, transport };
}

const rectangle = (id: string, author: string, patch: Partial<Markup> = {}): Markup => ({
  id,
  type: 'rect',
  pageIndex: 0,
  points: [[10, 10], [90, 60]],
  style: { stroke: '#d00000', fill: null, width: 2, opacity: 1 },
  status: 'none',
  author,
  createdAt: 1,
  modifiedAt: 1,
  ...patch,
});

const command = (id: string): Command => ({ id, label: id, category: 'Tools', run: () => {}, enabled: true });

test('a local file has every facet, and nothing is hidden from it', async () => {
  const store = await MarkupStore.open('review-test-local', { persist: false });
  for (const facet of FACETS) assert.equal(hasFacet(store, facet), true, facet);
  assert.equal(hasFileSteps(store), true);
  assert.equal(hasYjs(store), true);
  assert.equal(isSynced(store), false);
  const commands = [...listedCommandIds(), 'tool.length', 'tool.cloud'].map(command);
  const after = applyFacetPolicy(commands, store);
  after.forEach((c, i) => assert.equal(c, commands[i], c.id));
  assert.equal(panelUnavailable('bookmarks', store), false);
  assert.deepEqual(hiddenRibbonTabs(store), []);
  assert.equal(toolsFor(store, null, ['rect', 'length']), null);
  await store.destroy();
});

test('a server document offers no optional facet and the app hides what needs one', async () => {
  const { doc } = await serverDocument(new FakeSyncServer(), 'ada', 'project_admin');
  for (const facet of FACETS) assert.equal(hasFacet(doc, facet), false, facet);
  assert.equal(hasFileSteps(doc), false);
  assert.equal(isSynced(doc), true);

  const hidden = (id: string) => {
    const [after] = applyFacetPolicy([command(id)], doc);
    return !after!.enabled && after!.managed === true;
  };
  for (const id of [...listedCommandIds(), 'tool.length', 'tool.area', 'tool.count']) assert.equal(hidden(id), true, id);
  for (const id of ['tool.rect', 'tool.cloud', 'tool.pen', 'edit.copy', 'edit.undo', 'file.saveAs', 'file.print', 'file.exportCsv', 'view.zoomIn']) {
    assert.equal(hidden(id), false, id);
  }
  assert.equal(panelUnavailable('stitching', doc), true);
  assert.equal(panelUnavailable('layers', doc), false);
  // The Projects panel stays, to move between a server's documents.
  assert.equal(panelUnavailable('projects', doc), false);
  assert.equal(panelUnavailable('sessions', doc), true);
  assert.deepEqual(hiddenRibbonTabs(doc), ['measure', 'takeoff']);
  assert.deepEqual(toolsFor(doc, null, ['rect', 'length', 'redaction', 'pen']), ['rect', 'pen']);
  await doc.destroy();
});

/** Ada's document with a markup she drew while offline, so it is still unsent. */
async function withUnsent(server: FakeSyncServer) {
  const ada = await serverDocument(server, 'ada', 'project_admin');
  await ada.inner.disconnect();
  ada.doc.add(rectangle('unsent', 'ada'));
  assert.ok(ada.doc.sync.pendingCount > 0);
  return ada;
}

const onServer = (server: FakeSyncServer) => Object.keys(server.state.markups).sort();

test('once its session ends a document takes no more edits, and sends nothing until it carries on', async () => {
  const server = new FakeSyncServer();
  const ada = await withUnsent(server);
  let changes = 0;
  ada.doc.subscribeStatus(() => (changes += 1));
  ada.doc.endSession();
  assert.equal(ada.doc.sessionEnded, true);
  assert.ok(changes > 0);
  const pending = ada.doc.sync.pendingCount;

  // Whoever is at the window now may not be Ada, so nothing more is added as hers.
  assert.equal(ada.doc.readOnly, true);
  ada.doc.add(rectangle('someone-else', 'ada'));
  ada.doc.update('unsent', { comment: 'Not hers' });
  ada.doc.remove(['unsent']);
  ada.doc.setReadOnly(false);
  assert.equal(ada.doc.readOnly, true, 'asking does not unlock it');
  assert.deepEqual(await ada.doc.undo(), { ok: false, reason: 'forbidden' });
  assert.equal(ada.doc.sync.pendingCount, pending);
  assert.equal(ada.doc.get('unsent')!.comment, undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(onServer(server), []);

  await ada.doc.resumeSession();
  assert.equal(ada.doc.sessionEnded, false);
  assert.equal(ada.doc.readOnly, false);
  await until(() => onServer(server).length === 1, 'the unsent markup to be sent');
  assert.deepEqual(onServer(server), ['unsent']);
  await ada.doc.destroy();
  await ada.doc.resumeSession();
});

test("a socket's ended session locks the document too, and a viewer stays read-only on carrying on", async () => {
  const server = new FakeSyncServer();
  let end!: () => void;
  const transport = server.createTransport({ userId: 'vic', partyId: null, groupId: null });
  const inner = await SyncDocument.open({
    streamId: 'doc-1', projectStreamId: 'project-1', scopeId: 'scope-1', revisionId: 'revision-1', pages: ['page-1'],
    actor: { userId: 'vic', partyId: null, groupId: null }, transport, persistence: false,
  });
  const info = { projectId: 'project-1', documentId: 'doc-1', projectName: 'Wharf Pavilion', documentTitle: 'S-101.pdf', documentNumber: 'S-101', revisionLabel: '1', userId: 'vic', userName: 'Vic', role: 'viewer' as const, statuses: STATUSES, rules: RULES.viewer };
  const doc = new ReviewDocument(inner, { ...quietTransport, onSessionEnded: (listener) => ((end = listener), () => {}) }, info, new Map());
  await inner.connect();
  end();
  assert.equal(doc.sessionEnded, true);
  await doc.resumeSession();
  assert.equal(doc.readOnly, true);
  await doc.destroy();
});

test('closing loses changes only when something is unsent and is not saved on this device', async () => {
  const server = new FakeSyncServer();
  const clean = await serverDocument(server, 'ben', 'reviewer');
  assert.equal(await clean.doc.wouldLoseChanges(), false);
  const ada = await withUnsent(server);
  assert.equal(await ada.doc.wouldLoseChanges(), true);
  assert.equal(ada.doc.holdsOnlyCopy, true, 'what closing or reloading the window asks about');
  ada.doc.keptOnDevice = true;
  assert.equal(await ada.doc.wouldLoseChanges(), false);
  assert.equal(ada.doc.holdsOnlyCopy, false);
  assert.equal(clean.doc.holdsOnlyCopy, false);
  await clean.doc.destroy();
  await ada.doc.destroy();
});

test('a device that stops taking saves leaves the window holding the only copy, until it takes one again', async () => {
  let broken = false;
  class Full extends MemorySyncPersistence {
    override save(...args: Parameters<MemorySyncPersistence['save']>): Promise<void> {
      return broken ? Promise.reject(new Error('quota exceeded')) : super.save(...args);
    }
  }
  const server = new FakeSyncServer();
  const inner = await SyncDocument.open({
    key: 'https://server.example|ada|doc-1:revision-1', streamId: 'doc-1', projectStreamId: 'project-1', scopeId: 'scope-1', revisionId: 'revision-1',
    pages: ['page-1'], actor: { userId: 'ada', partyId: null, groupId: null }, persistence: new Full(),
    transport: server.createTransport({ userId: 'ada', partyId: null, groupId: null }),
  });
  const info = { projectId: 'project-1', documentId: 'doc-1', projectName: 'Wharf Pavilion', documentTitle: 'S-101.pdf', documentNumber: 'S-101', revisionLabel: '1', userId: 'ada', userName: 'Ada Admin', role: 'reviewer' as const, statuses: STATUSES, rules: RULES.reviewer };
  const doc = new ReviewDocument(inner, quietTransport, info, new Map());
  doc.keptOnDevice = true;
  let told = 0;
  doc.sync.subscribe(() => told++);
  broken = true;
  doc.add(rectangle('first', 'ada'));
  await assert.rejects(inner.whenPersisted());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(doc.holdsOnlyCopy, true);
  assert.ok(told > 0, 'whoever watches is told');
  broken = false;
  doc.add(rectangle('second', 'ada'));
  await inner.whenPersisted();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(doc.holdsOnlyCopy, false);
  await doc.destroy();
});

test('two documents held for one revision are both kept', async () => {
  const server = new FakeSyncServer();
  const first = await withUnsent(server);
  const second = await withUnsent(server);
  assert.equal(first.doc.key, second.doc.key);
  const held = new HeldDocuments();
  await held.retire(first.doc);
  await held.retire(second.doc);
  assert.equal(held.take(first.doc.key), first.doc);
  assert.equal(held.holdsChanges, true, 'the other is still held');
  assert.equal(held.take(first.doc.key), second.doc);
  assert.equal(held.holdsChanges, false);
  await first.doc.destroy();
  await second.doc.destroy();
});

test("a put-away document whose unsent changes are on the device is closed, and they stay under its author's key", async () => {
  const server = new FakeSyncServer();
  const device = new MemorySyncPersistence();
  const transport = server.createTransport({ userId: 'ada', partyId: null, groupId: null });
  const options = {
    key: 'https://server.example|ada|doc-1:revision-1', streamId: 'doc-1', projectStreamId: 'project-1', scopeId: 'scope-1', revisionId: 'revision-1',
    pages: ['page-1'], actor: { userId: 'ada', partyId: null, groupId: null }, persistence: device,
  };
  const inner = await SyncDocument.open({ ...options, transport });
  const info = { projectId: 'project-1', documentId: 'doc-1', projectName: 'Wharf Pavilion', documentTitle: 'S-101.pdf', documentNumber: 'S-101', revisionLabel: '1', userId: 'ada', userName: 'Ada Admin', role: 'reviewer' as const, statuses: STATUSES, rules: RULES.reviewer };
  const doc = new ReviewDocument(inner, quietTransport, info, new Map());
  doc.keptOnDevice = true;
  // Offline: never connected.
  doc.add(rectangle('unsent', 'ada'));
  const held = new HeldDocuments();
  assert.equal(await held.retire(doc), 'closed');
  assert.equal(doc.closing, true);
  assert.equal(held.holdsChanges, false);
  assert.equal(held.take(options.key), null);
  assert.ok((await device.load(options.key))!.pending.length > 0);
  assert.deepEqual(onServer(server), []);
});

test('a put-away document holding the only copy of unsent changes is kept, and sends them when it carries on', async () => {
  const server = new FakeSyncServer();
  const ada = await withUnsent(server);
  const held = new HeldDocuments();
  assert.equal(await held.retire(ada.doc), 'held');
  assert.equal(ada.doc.closing, false);
  assert.equal(ada.doc.sessionEnded, true);
  assert.equal(held.holdsChanges, true);
  assert.deepEqual(onServer(server), []);

  // Its author is signed in again.
  await ada.doc.resumeSession();
  await until(() => !held.holdsChanges, 'the changes to be sent and the document closed');
  assert.deepEqual(onServer(server), ['unsent']);
  assert.equal(ada.doc.closing, true);
});

test('a held document taken back is the caller\'s, and is not closed behind their back', async () => {
  const server = new FakeSyncServer();
  const ada = await withUnsent(server);
  const held = new HeldDocuments();
  await held.retire(ada.doc);
  assert.equal(held.take('another key'), null);
  assert.equal(held.take(ada.doc.key), ada.doc);
  assert.equal(held.holdsChanges, false);
  await ada.doc.resumeSession();
  await until(() => onServer(server).length === 1 && ada.doc.sync.pendingCount === 0, 'the changes to be sent');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ada.doc.closing, false);
  await ada.doc.destroy();
});

test('every command and measuring tool in the facet tables exists', () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const commands = source('../commands/appCommands.ts');
  const toolbar = source('../components/ToolBar.tsx');
  for (const id of listedCommandIds()) {
    // Tool commands are made from the toolbar's tool lists.
    const found = commands.includes(`'${id}'`) || (id.startsWith('tool.') && toolbar.includes(`tool: '${id.slice(5)}'`));
    assert.equal(found, true, id);
  }
  const measureGroups = toolbar.slice(toolbar.indexOf('export const MEASURE_GROUPS'), toolbar.indexOf('export const MARKUP_TOOLS'));
  const measureTools = [...measureGroups.matchAll(/tool: '(\w+)'/g)].map((m) => m[1]! as Tool);
  assert.ok(measureTools.length > 5);
  // Measuring needs takeoff, and calibrating writes the shared scale.
  for (const tool of measureTools) assert.equal(facetOfTool(tool), tool === 'calibrate' ? 'setup' : 'takeoff', tool);
});

test('a command that needs a facet arms a tool that needs one too, so it cannot stay armed', () => {
  const source = readFileSync(new URL('../commands/appCommands.ts', import.meta.url), 'utf8');
  const arming = [...source.matchAll(/cmd\('([\w.]+)',[^\n]*?a\.setTool\('(\w+)'\)/g)].map((m) => [m[1]!, m[2]! as Tool] as const);
  const needing = arming.filter(([id]) => facetOfCommand(id) !== null);
  assert.ok(needing.length >= 5, JSON.stringify(needing));
  for (const [id, tool] of needing) assert.notEqual(facetOfTool(tool), null, `${id} arms ${tool}`);
});

test('every tool that changes the file, the scale or the takeoff is unusable on a server document', async () => {
  const needing: [Tool, FacetName][] = [
    ['eraseContent', 'fileSteps'],
    ['cutContent', 'fileSteps'],
    ['editText', 'fileSteps'],
    ['formField', 'fileSteps'],
    ['redaction', 'fileSteps'],
    ['cropArea', 'fileSteps'],
    ['viewport', 'setup'],
    ['scaleLength', 'setup'],
    ['labelRegion', 'setup'],
    ['calibrate', 'setup'],
    ['portalPolygon', 'portals'],
    ['manual', 'takeoff'],
    ['cutout', 'takeoff'],
    ['dynamicFill', 'takeoff'],
    ['visualSearch', 'takeoff'],
    ['matchLine', 'stitch'],
    ['stitchRegion', 'stitch'],
    ['stitchPolygon', 'stitch'],
    ['stitchMove', 'stitch'],
  ];
  const local = await MarkupStore.open('review-test-tools', { persist: false });
  const { doc } = await serverDocument(new FakeSyncServer(), 'ada', 'project_admin');
  for (const [tool, facet] of needing) {
    assert.equal(facetOfTool(tool), facet, tool);
    assert.equal(hasFacet(doc, facet), false, tool);
    assert.equal(hasFacet(local, facet), true, tool);
  }
  for (const tool of ['select', 'rect', 'cloud', 'pen', 'snapshot', 'selectText', 'cropImage', 'move', 'painter', 'pan'] as const) {
    assert.equal(facetOfTool(tool), null, tool);
  }
  assert.deepEqual(toolsFor(doc, ['rect', 'eraseContent', 'pen'], ['rect', 'eraseContent', 'pen']), ['rect', 'pen']);

  // The check made before a changed file is written anywhere.
  assert.throws(() => requireFileSteps(doc), /not available for documents on a server/);
  assert.doesNotThrow(() => requireFileSteps(local));
  await doc.destroy();
  await local.destroy();
});

test('a server document refuses file changes instead of making them only here', async () => {
  const { doc } = await serverDocument(new FakeSyncServer(), 'ada', 'project_admin');
  assert.throws(() => doc.fileStep(), MissingFacetError);
  assert.throws(() => doc.copyPages(), MissingFacetError);
  assert.throws(() => doc.importAnnotations([], [], {}), MissingFacetError);
  assert.deepEqual([doc.allLinks(), doc.portals(), doc.assemblies(), doc.bookmarks(), doc.stitchGroups()], [[], [], [], [], []]);
  // Reads are the same object each time, as the panels' subscriptions need.
  assert.equal(doc.allLinks(), doc.allLinks());
  assert.equal(doc.aiReview(), doc.aiReview());

  doc.setScale([0], DEFAULT_SCALE);
  assert.match(doc.problem ?? '', /not shared/);
  assert.equal(doc.hasScale(0), false);
  await doc.destroy();
});

test('a record revision is refused aloud, and the rest of the same change is kept', async () => {
  const { doc } = await serverDocument(statusServer(), 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada'));
  assert.equal(doc.problem, null);

  doc.update('m1', { raisedRev: 'B', comment: 'Check the splice' });
  assert.equal(doc.get('m1')!.comment, 'Check the splice');
  assert.equal(doc.get('m1')!.raisedRev, undefined);
  assert.match(doc.problem ?? '', /not saved/);

  doc.dismissProblem();
  // Sending back an unchanged value is not a refusal.
  doc.update('m1', { status: 'none', label: 'B2' });
  assert.equal(doc.problem, null);
  assert.equal(doc.get('m1')!.label, 'B2');
  await doc.destroy();
});

test('a reply is a response to the markup’s issue, which the first reply raises', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  assert.equal(hasReplyFacet(ada.doc), true);
  ada.doc.add(rectangle('m1', 'ada', { comment: 'Bolt grade missing' }));
  assert.equal(Object.keys(server.state.issues).length, 0);

  ada.doc.addReply('m1', { id: 'r1', author: 'ada', text: 'Which bolt?', createdAt: 1 });
  const [issue] = Object.values(server.state.issues);
  assert.deepEqual(issue!.markupIds, ['m1']);
  const [response] = Object.values(server.state.responses);
  assert.deepEqual([response!.id, response!.body, response!.parent, response!.owner.userId], ['r1', 'Which bolt?', { kind: 'issue', id: issue!.id }, 'ada']);
  assert.deepEqual(ben.doc.get('m1')!.replies!.map((r) => [r.id, r.author, r.text]), [['r1', 'ada', 'Which bolt?']]);

  // Ben answers Ada's reply, and the second reply uses the issue the first one raised.
  ben.doc.addReply('m1', { id: 'r2', author: 'ben', text: 'M20, grade 8.8', createdAt: 2, parentId: 'r1' });
  assert.equal(Object.keys(server.state.issues).length, 1);
  assert.equal(server.state.responses.r2!.inReplyTo, 'r1');
  assert.deepEqual(ada.doc.get('m1')!.replies!.map((r) => r.parentId ?? null), [null, 'r1']);

  // A reviewer changes only their own replies, an admin anyone's.
  assert.equal(ben.doc.mayChangeReply('m1', 'r2'), true);
  assert.equal(ben.doc.mayChangeReply('m1', 'r1'), false);
  assert.equal(ada.doc.mayChangeReply('m1', 'r2'), true);
  ben.doc.editReply('m1', 'r2', 'M20, grade 10.9');
  assert.equal(server.state.responses.r2!.body, 'M20, grade 10.9');

  // Deleting a reply deletes only that one: the replies under it stay, and what others added meanwhile.
  ada.doc.addReply('m1', { id: 'r3', author: 'ada', text: 'Thanks', createdAt: 3 });
  ada.doc.deleteReply('m1', 'r1');
  assert.deepEqual(ben.doc.get('m1')!.replies!.map((r) => [r.id, r.parentId ?? null]), [['r2', null], ['r3', null]]);
  assert.equal(server.state.responses.r1!.deleted, true);
  assert.equal(server.state.responses.r2!.deleted, false);
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('a reviewer deletes their own reply even when someone else has answered it', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  ada.doc.add(rectangle('m1', 'ada', { comment: 'Bolt grade missing' }));
  ben.doc.addReply('m1', { id: 'r1', author: 'ben', text: 'Which bolt?', createdAt: 1 });
  ada.doc.addReply('m1', { id: 'r2', author: 'ada', text: 'M20', createdAt: 2, parentId: 'r1' });
  ben.doc.addReply('m1', { id: 'r3', author: 'ben', text: 'Under Ada', createdAt: 3, parentId: 'r2' });

  assert.equal(ben.doc.mayChangeReply('m1', 'r1'), true);
  assert.equal(ben.doc.mayChangeReply('m1', 'r2'), false);
  ben.doc.deleteReply('m1', 'r1');
  assert.equal(server.state.responses.r1!.deleted, true);
  assert.equal(server.state.responses.r2!.deleted, false);
  assert.equal(ben.doc.sync.inbox.length, 0);
  assert.deepEqual(ben.doc.get('m1')!.replies!.map((r) => [r.id, r.parentId ?? null]), [['r2', null], ['r3', 'r2']]);

  // Deleting a reply that has others' under it keeps those, under the nearest reply that is left.
  ada.doc.deleteReply('m1', 'r2');
  assert.deepEqual(ada.doc.get('m1')!.replies!.map((r) => [r.id, r.parentId ?? null]), [['r3', null]]);
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('a patch of replies on a server document changes only what the person may, and keeps the rest', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  ada.doc.add(rectangle('m1', 'ada', { comment: 'Bolt grade missing' }));
  ada.doc.addReply('m1', { id: 'r1', author: 'ada', text: 'Which bolt?', createdAt: 1 });
  ben.doc.addReply('m1', { id: 'r2', author: 'ben', text: 'M20', createdAt: 2 });

  // A list that is out of date (it lacks r2) deletes nothing; a reply of someone else's is not changed.
  ben.doc.update('m1', { replies: [{ id: 'r1', author: 'ada', text: 'Rewritten', createdAt: 1 }, { id: 'r9', author: 'ben', text: 'New', createdAt: 3 }] });
  assert.equal(server.state.responses.r1!.body, 'Which bolt?');
  assert.match(ben.doc.problem ?? '', /only your own replies/);
  assert.equal(server.state.responses.r2!.deleted, false);
  assert.equal(server.state.responses.r9!.body, 'New');

  ben.doc.dismissProblem();
  ben.doc.update('m1', { replies: [{ id: 'r2', author: 'ben', text: 'M20 grade 8.8', createdAt: 2 }] });
  assert.equal(server.state.responses.r2!.body, 'M20 grade 8.8');
  assert.equal(ben.doc.problem, null);

  // Replies set to undefined are no change.
  ada.doc.update('m1', { replies: undefined, label: 'B2' });
  assert.deepEqual(Object.values(server.state.responses).map((r) => r.deleted), [false, false, false]);
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('a patch of replies from a list that is out of date does not make a deleted reply again', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  ada.doc.add(rectangle('m1', 'ada', { comment: 'Bolt grade missing' }));
  ada.doc.addReply('m1', { id: 'r1', author: 'ada', text: 'Which bolt?', createdAt: 1 });
  ben.doc.addReply('m1', { id: 'r2', author: 'ben', text: 'M20', createdAt: 2 });

  // Ben takes the list, then Ada deletes hers.
  const stale = ben.doc.get('m1')!.replies!;
  assert.equal(stale.length, 2);
  ada.doc.deleteReply('m1', 'r1');
  assert.equal(server.state.responses.r1!.deleted, true);

  ben.doc.update('m1', { replies: stale.map((r) => ({ ...r, text: `${r.text}!` })) });
  assert.equal(server.state.responses.r2!.body, 'M20!');
  assert.equal(server.state.responses.r1!.deleted, true);
  assert.equal(server.state.responses.r1!.body, 'Which bolt?');
  assert.deepEqual(ben.doc.get('m1')!.replies!.map((r) => r.id), ['r2']);
  assert.equal(ben.doc.problem, null);
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('a reply stays after undo, as a status does, and a patch of replies is made one by one', async () => {
  const server = statusServer();
  const { doc, inner } = await serverDocument(server, 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada'));
  doc.update('m1', { comment: 'Check the splice', replies: [{ id: 'r1', author: 'ada', text: 'Which bolt?', createdAt: 1 }] });
  assert.equal(doc.get('m1')!.comment, 'Check the splice');
  assert.equal(doc.get('m1')!.replies!.length, 1);
  assert.equal(doc.problem, null);

  // The reply is kept, and Undo says so rather than quietly doing nothing.
  const first = await inner.undo();
  assert.equal(first.ok, false);
  assert.equal(doc.get('m1')!.replies!.length, 1);
  await doc.destroy();
});

test('a copied markup does not bring its replies, and says so', async () => {
  const { doc } = await serverDocument(statusServer(), 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada', { replies: [{ id: 'r1', author: 'ada', text: 'Which bolt?', createdAt: 1 }] }));
  assert.equal(doc.get('m1')!.replies, undefined);
  assert.match(doc.problem ?? '', /not copied/);
  await doc.destroy();
});

test('a viewer cannot reply', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const vic = await serverDocument(server, 'vic', 'viewer');
  ada.doc.add(rectangle('m1', 'ada'));
  vic.doc.addReply('m1', { id: 'r1', author: 'vic', text: 'Hello', createdAt: 1 });
  assert.equal(Object.keys(server.state.responses).length, 0);
  await vic.doc.destroy();
  await ada.doc.destroy();
});

test('the status controls list the project statuses, in the same object each time', async () => {
  const { doc } = await serverDocument(statusServer(), 'ada', 'project_admin');
  assert.deepEqual(doc.columnSet().statuses.map((s) => s.id), ['none', 'open', 'actioned', 'closed']);
  assert.equal(doc.columnSet(), doc.columnSet());
  await doc.destroy();
});

test('a markup has no issue until a status is set, and shows a temporary ID until the server numbers it', async () => {
  const server = statusServer();
  const { doc, inner } = await serverDocument(server, 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada', { comment: 'Bolt grade missing' }));
  assert.equal(Object.keys(server.state.issues).length, 0);
  assert.equal(doc.get('m1')!.seq, undefined);
  assert.equal(temporaryId(doc, 'm1'), null);

  doc.update('m1', { status: 'actioned' });
  const [issue] = Object.values(server.state.issues);
  assert.equal(issue!.title, 'Bolt grade missing');
  assert.deepEqual(issue!.markupIds, ['m1']);
  assert.equal(doc.get('m1')!.status, 'actioned');
  // The history names statuses as they read: raising an issue for a change is not an entry of its own.
  assert.deepEqual(doc.get('m1')!.statusHistory!.map((h) => h.state), ['Actioned']);

  // This server gives no numbers, as when the change was made offline.
  const label = temporaryId(doc, 'm1')!;
  assert.match(label, /^Draft-[0-9A-Z]{4}$/);
  const cells = cellsFor(doc.get('m1')!, { scaleOf: (m) => doc.scaleOf(m), sheets: {}, statuses: doc.columnSet().statuses, columns: [], idLabel: (m) => temporaryId(doc, m.id) });
  assert.equal(cells.seq!.text, label);
  assert.equal(cells.status!.text, 'Actioned');

  inner.submitOps([{ opId: 'reopen', schemaVersion: 1, streamId: 'project-1', type: 'status.transition', entityId: 'e2', payload: { issueId: issue!.id, from: 'actioned', to: 'open' } }]);
  assert.deepEqual(doc.get('m1')!.statusHistory!.map((h) => h.state), ['Actioned', 'Open']);
  await doc.destroy();
});

test('raising an issue with its first status keeps that status in the history', async () => {
  const { doc } = await serverDocument(statusServer(), 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada'));
  doc.update('m1', { status: 'open' });
  assert.equal(doc.get('m1')!.status, 'open');
  assert.deepEqual(doc.get('m1')!.statusHistory!.map((h) => [h.state, h.author]), [['Open', 'ada']]);
  await doc.destroy();
});

test('markups grouped as one comment get one issue', async () => {
  const server = statusServer();
  const { doc } = await serverDocument(server, 'ada', 'project_admin');
  doc.add(rectangle('cloud', 'ada', { groupId: 'g1' }));
  doc.add(rectangle('note', 'ada', { groupId: 'g1' }));
  doc.batch(() => ['cloud', 'note'].forEach((id) => doc.update(id, { status: 'actioned' })));
  assert.equal(Object.keys(server.state.issues).length, 1);
  assert.deepEqual([doc.get('cloud')!.status, doc.get('note')!.status], ['actioned', 'actioned']);
  assert.equal(Object.keys(server.state.statusEvents).length, 1);
  await doc.destroy();
});

test('a markup grouped later with someone else’s comment changes its issue without taking it over', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  ada.doc.add(rectangle('cloud', 'ada', { groupId: 'g1' }));
  ada.doc.update('cloud', { status: 'open' });
  ben.doc.add(rectangle('note', 'ben', { groupId: 'g1' }));

  // Only whoever raised the issue, or an admin, may link another markup to it.
  ben.doc.batch(() => ['cloud', 'note'].forEach((id) => ben.doc.update(id, { checked: true })));
  const [issue, ...rest] = Object.values(server.state.issues);
  assert.deepEqual(rest, []);
  assert.deepEqual(issue!.markupIds, ['cloud']);
  assert.equal(issue!.checked, true);
  assert.equal(ben.doc.sync.inbox.length, 0);

  ada.doc.update('note', { status: 'actioned' });
  assert.deepEqual(server.state.issues[issue!.id]!.markupIds, ['cloud', 'note']);
  assert.deepEqual([ben.doc.get('cloud')!.status, ben.doc.get('note')!.status], ['actioned', 'actioned']);
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('a reviewer’s issue and links name only markups of a comment that the server lets them link', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  const cara = await serverDocument(server, 'cara', 'reviewer');
  ada.doc.add(rectangle('cloud', 'ada', { groupId: 'g1' }));
  ada.doc.add(rectangle('arrow', 'ada', { groupId: 'g1' }));
  ben.doc.add(rectangle('bens', 'ben', { groupId: 'g1' }));
  cara.doc.add(rectangle('caras', 'cara', { groupId: 'g1' }));
  const issues = () => Object.values(server.state.issues);

  // Ada's markups join as her one comment, and Ben's as his to edit. Cara's is neither.
  ben.doc.update('cloud', { checked: true });
  assert.deepEqual(
    issues().map((i) => [[...i.markupIds].sort(), i.raisedBy.userId, i.owner.userId]),
    [[['arrow', 'bens', 'cloud'], 'ada', 'ben']],
  );

  // Ben's own comment, to which Ada then adds a markup: the issue is his, the markup is not.
  ben.doc.add(rectangle('base', 'ben', { groupId: 'g2' }));
  ben.doc.update('base', { status: 'open' });
  ada.doc.add(rectangle('extra', 'ada', { groupId: 'g2' }));
  ben.doc.update('extra', { status: 'actioned' });
  assert.deepEqual(issues()[1]!.markupIds, ['base']);
  assert.equal(ben.doc.get('base')!.status, 'actioned');
  assert.equal(ben.inner.sync.inbox.length, 0);
  for (const client of [ada, ben, cara]) await client.doc.destroy();
});

test('adding a markup that is already here says nothing about its status', async () => {
  const { doc } = await serverDocument(statusServer(), 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada'));
  doc.update('m1', { status: 'actioned', checked: true });
  doc.add({ ...doc.get('m1')!, comment: 'Replaced' });
  assert.equal(doc.problem, null);
  assert.deepEqual([doc.get('m1')!.comment, doc.get('m1')!.status, doc.get('m1')!.checked], ['Replaced', 'actioned', true]);

  doc.add({ ...doc.get('m1')!, id: 'copy' });
  assert.match(doc.problem ?? '', /without a status/);
  assert.deepEqual([doc.get('copy')!.status, doc.get('copy')!.checked, doc.get('copy')!.seq], ['none', undefined, undefined]);
  await doc.destroy();
});

test('a status change is not undone: undo says so, and the next undo reaches the edit before it', async () => {
  const server = statusServer();
  const { doc } = await serverDocument(server, 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada'));
  doc.update('m1', { comment: 'First wording' });
  doc.update('m1', { status: 'closed' });

  assert.deepEqual(await doc.undo(), { ok: false, reason: 'permanent' });
  assert.match(doc.problem ?? '', /cannot be undone/);
  assert.equal(doc.get('m1')!.status, 'closed');
  assert.equal(doc.get('m1')!.comment, 'First wording');

  assert.deepEqual(await doc.undo(), { ok: true });
  assert.equal(doc.get('m1')!.comment ?? '', '');
  assert.equal(doc.get('m1')!.status, 'closed');
  assert.deepEqual(await doc.redo(), { ok: true });
  assert.equal(doc.get('m1')!.comment, 'First wording');
  assert.equal(Object.keys(server.state.statusEvents).length, 1);
  await doc.destroy();
});

test('stepping back several steps passes a status change and keeps it', async () => {
  const { doc } = await serverDocument(statusServer(), 'ada', 'project_admin');
  doc.add(rectangle('m1', 'ada'));
  doc.update('m1', { comment: 'First wording' });
  doc.update('m1', { status: 'actioned' });
  await doc.undoSteps(2);
  assert.equal(doc.get('m1')!.comment ?? '', '');
  assert.equal(doc.get('m1')!.status, 'actioned');
  await doc.destroy();
});

test('the tick is apart from the status, is shared, and undoes like an edit', async () => {
  const server = statusServer();
  const ben = await serverDocument(server, 'ben', 'reviewer');
  const ada = await serverDocument(server, 'ada', 'project_admin');
  ada.doc.add(rectangle('m1', 'ada'));

  // A reviewer ticks off someone else's markup, which raises its issue.
  ben.doc.update('m1', { checked: true });
  assert.equal(ada.doc.get('m1')!.checked, true);
  assert.equal(ada.doc.get('m1')!.status, 'open');
  ada.doc.update('m1', { status: 'actioned' });
  assert.equal(ben.doc.get('m1')!.checked, true);

  assert.deepEqual(await ben.doc.undo(), { ok: true });
  assert.equal(ada.doc.get('m1')!.checked, undefined);
  assert.equal(ada.doc.get('m1')!.status, 'actioned', 'the status is not the tick’s to undo');
  assert.deepEqual(await ben.doc.redo(), { ok: true });
  assert.equal(ada.doc.get('m1')!.checked, true);

  // Ticked since by someone else: undoing says so.
  ada.doc.update('m1', { checked: undefined });
  assert.deepEqual(await ben.doc.undo(), { ok: false, reason: 'changed' });
  assert.equal(ada.doc.get('m1')!.checked, undefined);
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('an issue is raised by its markup’s author, whoever sets the first status or tick', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer', { changeStatus: true, tick: true, close: 'own' });
  ada.doc.add(rectangle('adas', 'ada'));
  ben.doc.add(rectangle('bens', 'ben'));
  assert.equal(raisedBy(ben.doc, 'adas'), null, 'no issue yet');
  // Closing "your own" follows who would be recorded as raising the issue: the markup's author.
  assert.deepEqual(
    ['adas', 'bens'].map((id) => mayChooseStatus(ben.doc, [id], 'closed')),
    [false, true],
  );

  ben.doc.update('adas', { checked: true });
  ada.doc.update('bens', { status: 'actioned' });
  assert.deepEqual(
    [raisedBy(ben.doc, 'adas'), raisedBy(ada.doc, 'bens')],
    ['Ada Admin', 'Ben Reviewer'],
  );
  // Each issue belongs to whoever made it, which is not who it shows as raised by.
  assert.deepEqual(['adas', 'bens'].map((id) => ben.inner.issueFor(id)!.owner.userId), ['ben', 'ada']);
  assert.equal(mayChooseStatus(ben.doc, ['bens'], 'closed'), true, 'raised by Ben, though Ada set its status');
  assert.equal(mayChooseStatus(ben.doc, ['adas'], 'closed'), false, 'raised by Ada, though Ben ticked it');
  await ben.doc.destroy();
  await ada.doc.destroy();
});

test('a markup joins a comment’s issue for whoever raised the issue, not for its owner', async () => {
  const server = statusServer();
  const ben = await serverDocument(server, 'ben', 'reviewer');
  const cara = await serverDocument(server, 'cara', 'reviewer');
  cara.doc.add(rectangle('caras', 'cara', { groupId: 'g1' }));
  const issue = () => Object.values(server.state.issues)[0]!;

  // Ben ticks Cara's comment, so the issue is his, raised by her.
  ben.doc.update('caras', { checked: true });
  assert.deepEqual([issue().owner.userId, issue().raisedBy.userId], ['ben', 'cara']);
  // As on the server, the right to add to it is hers: his own markup in the group is not linked.
  ben.doc.add(rectangle('bens', 'ben', { groupId: 'g1' }));
  ben.doc.update('bens', { status: 'actioned' });
  assert.deepEqual(issue().markupIds, ['caras']);
  cara.doc.add(rectangle('caras2', 'cara', { groupId: 'g1' }));
  cara.doc.update('caras2', { status: 'open' });
  assert.deepEqual(issue().markupIds, ['caras', 'caras2']);
  for (const client of [ben, cara]) await client.doc.destroy();
});

test('a comment with a markup the person cannot link can be unticked', async () => {
  const server = statusServer();
  const ben = await serverDocument(server, 'ben', 'reviewer');
  const cara = await serverDocument(server, 'cara', 'reviewer');
  ben.doc.add(rectangle('bens', 'ben', { groupId: 'g1' }));
  cara.doc.add(rectangle('caras', 'cara', { groupId: 'g1' }));
  const issue = () => Object.values(server.state.issues)[0]!;
  const caras = () => ben.doc.get('caras')!;
  /** The right-click Check item, as the app builds it: its mark, and what choosing it does. */
  const menu = (ids: readonly string[]) => {
    const ms = ids.map((id) => ben.doc.get(id)!);
    const marked = ms.every((m) => isTicked(ben.doc, m));
    const choose = () => ben.doc.batch(() => ms.forEach((m) => ben.doc.update(m.id, { checked: !marked || undefined })));
    return { marked, choose };
  };

  menu(['bens', 'caras']).choose();
  assert.deepEqual([issue().markupIds, issue().checked], [['bens'], true]);
  assert.deepEqual([caras().checked, isTicked(ben.doc, caras())], [undefined, true]);

  for (const ids of [['bens', 'caras'], ['caras']]) {
    assert.equal(menu(ids).marked, true, `marked for ${ids}`);
    menu(ids).choose();
    assert.equal(issue().checked, false, `off for ${ids}`);
    assert.equal(menu(ids).marked, false);
    menu(ids).choose();
    assert.equal(issue().checked, true, `on again for ${ids}`);
  }
  assert.equal(ben.inner.sync.inbox.length, 0);

  // A file on this device keeps each markup's own tick.
  assert.deepEqual([isTicked({}, { id: 'x', checked: true }), isTicked(null, { id: 'x' })], [true, false]);
  await ben.doc.destroy();
  await cara.doc.destroy();
});

test('closing is offered only to those the server lets close, and viewers set nothing', async () => {
  const server = statusServer();
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const ben = await serverDocument(server, 'ben', 'reviewer');
  const own = await serverDocument(server, 'eve', 'reviewer', { changeStatus: true, tick: true, close: 'own' });
  const vic = await serverDocument(server, 'vic', 'viewer');
  ada.doc.add(rectangle('m1', 'ada'));
  ada.doc.update('m1', { status: 'open' });

  assert.equal(mayChooseStatus(ben.doc, ['m1'], 'actioned'), true);
  assert.equal(mayChooseStatus(ben.doc, ['m1'], 'closed'), false);
  assert.equal(mayChooseStatus(ben.doc, ['m1'], 'none'), false, 'an issue keeps a status');
  assert.equal(mayChooseStatus(ada.doc, ['m1'], 'closed'), true);
  assert.equal(mayChooseStatus(own.doc, ['m1'], 'closed'), false, 'someone else raised it');
  own.doc.add(rectangle('eves', 'eve'));
  assert.equal(mayChooseStatus(own.doc, ['eves'], 'closed'), true, 'its issue would be their own');

  ben.doc.update('m1', { status: 'closed' });
  assert.equal(ben.doc.get('m1')!.status, 'open');
  assert.match(ben.doc.problem ?? '', /may not set that status/);

  assert.equal(mayTick(vic.doc), false);
  assert.equal(mayChooseStatus(vic.doc, ['m1'], 'actioned'), false);
  vic.doc.update('m1', { status: 'actioned', checked: true });
  assert.equal(vic.inner.sync.pendingCount, 0);
  assert.equal(ada.doc.get('m1')!.status, 'open');
  assert.equal(ada.doc.get('m1')!.checked, undefined);

  // A file on this device asks nothing.
  const local = await MarkupStore.open('review-test-statuses', { persist: false });
  assert.deepEqual(
    [mayChooseStatus(local, ['x'], 'accepted'), mayTick(local), temporaryId(local, 'x'), raisedBy(local, 'x')],
    [true, true, null, null],
  );
  await local.destroy();
  for (const each of [ada, ben, own, vic]) await each.doc.destroy();
});

test('a refused status is decided again, not sent again', () => {
  assert.equal(canRetry({ ops: [{ type: 'status.transition' }] as never }), false);
  assert.equal(canRetry({ ops: [{ type: 'markup.patch' }] as never }), true);
});

test('the edit hint follows the role: reviewers their own markups, admins any, viewers none', async () => {
  const server = new FakeSyncServer();
  const ben = await serverDocument(server, 'ben', 'reviewer');
  ben.doc.add(rectangle('bens', 'ben'));
  const eve = await serverDocument(server, 'eve', 'reviewer');
  const ada = await serverDocument(server, 'ada', 'project_admin');
  const vic = await serverDocument(server, 'vic', 'viewer');

  assert.equal(ben.doc.mayEdit(ben.doc.get('bens')!), true);
  assert.equal(eve.doc.mayEdit(eve.doc.get('bens')!), false);
  assert.equal(ada.doc.mayEdit(ada.doc.get('bens')!), true);
  assert.equal(vic.doc.readOnly, true);
  assert.equal(vic.doc.mayEdit(vic.doc.get('bens')!), false);
  vic.doc.setReadOnly(false);
  assert.equal(vic.doc.readOnly, true, 'the role still holds');
  for (const each of [ben, eve, ada, vic]) await each.doc.destroy();
});

test('an undo that cannot happen is said, not skipped', async () => {
  const server = new FakeSyncServer();
  const ben = await serverDocument(server, 'ben', 'reviewer');
  const ada = await serverDocument(server, 'ada', 'project_admin');
  ben.doc.add(rectangle('m1', 'ben'));
  ben.doc.update('m1', { comment: 'First wording' });
  ada.doc.update('m1', { comment: 'Changed by someone else' });

  assert.deepEqual(await ben.doc.undo(), { ok: false, reason: 'changed' });
  assert.match(ben.doc.problem ?? '', /changed since/);
  assert.equal(ben.doc.get('m1')!.comment, 'Changed by someone else');
  await ben.doc.destroy();
  await ada.doc.destroy();
});

/** `navigator.locks`, as far as taking a free lock goes. */
function fakeLocks() {
  const held = new Set<string>();
  const locks: LockManagerLike = {
    request: async (name, _options, callback) => {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
  return { locks, held };
}

const WINDOW_KEY = 'https://review.example|ben|doc-1:revision-1';
const released = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** One window on the revision: a slot of its own and a document saved there, not yet connected. */
async function windowOn(server: FakeSyncServer, locks: LockManagerLike, persistence: SyncPersistence) {
  const slot = await claimWindowSlot(WINDOW_KEY, locks, persistence);
  assert.ok(slot);
  const open = async (saved: SyncPersistence) => {
    const actor = { userId: 'ben', partyId: null, groupId: null };
    return SyncDocument.open({
      key: WINDOW_KEY,
      streamId: 'doc-1',
      projectStreamId: 'project-1',
      scopeId: 'scope-1',
      revisionId: 'revision-1',
      pages: ['page-1'],
      actor,
      context: { actor: { id: 'ben', name: 'ben' } },
      transport: server.createTransport(actor),
      persistence: saved,
    });
  };
  const doc = await open(slot.persistence);
  const close = async () => {
    await doc.disconnect();
    await doc.destroy();
    slot.release();
    await released();
  };
  return { doc, slot, open, close };
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${what}`);
}

test('two windows on one revision keep their offline changes apart, and both are sent', async () => {
  const server = new FakeSyncServer();
  const { locks, held } = fakeLocks();
  const device = new MemorySyncPersistence();
  const first = await windowOn(server, locks, device);
  const second = await windowOn(server, locks, device);
  assert.deepEqual([first.slot.slot, second.slot.slot], [0, 1]);

  first.doc.add(rectangle('from-first', 'ben'));
  second.doc.add(rectangle('from-second', 'ben'));
  await first.doc.whenPersisted();
  await second.doc.whenPersisted();
  await first.close();
  await second.close();
  assert.equal(held.size, 0);

  // One window comes back: it takes the first slot with unsent work, and sends the other's too.
  const back = await windowOn(server, locks, device);
  assert.equal(back.slot.slot, 0);
  await back.doc.connect();
  const leftovers = sendLeftoverChanges({
    key: WINDOW_KEY,
    ownSlot: back.slot.slot,
    locks,
    persistence: device,
    open: async (saved) => {
      const left = await back.open(saved);
      await left.connect();
      return left;
    },
    adopt: async (entries) => {
      back.doc.adoptRejected(entries);
      await back.doc.whenPersisted();
    },
    intervalMs: 20,
  });
  await until(async () => (await device.load(slotKey(WINDOW_KEY, 1))) === null, 'the other slot to be sent and emptied');
  await until(() => !!back.doc.get('from-first') && !!back.doc.get('from-second'), 'both markups to arrive');
  assert.deepEqual(Object.keys(server.state.markups).sort(), ['from-first', 'from-second']);
  await leftovers.stop();
  await back.close();
  assert.equal(held.size, 0);
});

test('a window takes the slot a closed window left work in, and an open window is left alone', async () => {
  const server = new FakeSyncServer();
  const { locks, held } = fakeLocks();
  const device = new MemorySyncPersistence();
  const first = await windowOn(server, locks, device);
  const second = await windowOn(server, locks, device);
  second.doc.add(rectangle('from-second', 'ben'));
  await second.doc.whenPersisted();
  await second.close();

  let opened = 0;
  const watching = sendLeftoverChanges({
    key: WINDOW_KEY,
    // As if it held no slot: even then, the first window's lock keeps its slot from being touched.
    ownSlot: -1,
    locks,
    persistence: device,
    open: async (saved) => {
      opened++;
      return first.open(saved);
    },
    adopt: async () => {},
  });
  await until(() => opened === 1, 'the left slot to be opened');
  // Offline, so nothing is sent: stopping leaves the work where it is.
  await watching.stop();
  await released();
  assert.equal((await device.load(slotKey(WINDOW_KEY, 1)))?.pending.length, 2);

  await first.close();
  const next = await windowOn(server, locks, device);
  assert.equal(next.slot.slot, 1);
  assert.ok(next.doc.get('from-second'));
  await next.close();
  assert.equal(held.size, 0);
});

test('changes the server refused from a left slot join the open window\'s list', async () => {
  const server = new FakeSyncServer();
  const { locks } = fakeLocks();
  const device = new MemorySyncPersistence();
  const first = await windowOn(server, locks, device);
  const second = await windowOn(server, locks, device);
  second.doc.add(rectangle('refused', 'ben'));
  await second.doc.whenPersisted();
  await second.close();
  server.setAuthorize(() => false);
  await first.doc.connect();

  const leftovers = sendLeftoverChanges({
    key: WINDOW_KEY,
    ownSlot: first.slot.slot,
    locks,
    persistence: device,
    open: async (saved) => {
      const left = await first.open(saved);
      await left.connect();
      return left;
    },
    adopt: async (entries) => {
      first.doc.adoptRejected(entries);
      await first.doc.whenPersisted();
    },
  });
  await until(() => first.doc.sync.inbox.length === 1, 'the refusal to move here');
  await until(async () => (await device.load(slotKey(WINDOW_KEY, 1))) === null, 'the left slot to be emptied');
  assert.equal((await device.load(WINDOW_KEY))?.inbox.length, 1, 'and saved here');
  await leftovers.stop();
  await first.close();
});

test('a refusal that arrives while this window is closing stays saved, and is shown next time', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const server = new FakeSyncServer();
  const { locks, held } = fakeLocks();
  const device = new MemorySyncPersistence();
  const first = await windowOn(server, locks, device);
  const second = await windowOn(server, locks, device);
  second.doc.add(rectangle('refused', 'ben'));
  await second.doc.whenPersisted();
  await second.close();
  server.setAuthorize(() => false);

  let left: SyncDocument | undefined;
  const leftovers = sendLeftoverChanges({
    key: WINDOW_KEY,
    ownSlot: first.slot.slot,
    locks,
    persistence: device,
    // Not connected yet, so the test chooses when the server answers.
    open: async (saved) => (left = await first.open(saved)),
    adopt: async (entries) => {
      first.doc.adoptRejected(entries);
      await first.doc.whenPersisted();
    },
  });
  t.after(leftovers.stop);
  await until(() => !!left, 'the left slot to be opened');
  await released();
  // The order closing a document goes in: the open one first, then the leftovers are stopped.
  await first.doc.disconnect();
  await first.doc.destroy();
  await left!.connect();
  await until(() => warned.mock.callCount() === 1, 'the changes not to be taken over');
  await leftovers.stop();
  first.slot.release();
  await released();
  assert.equal((await device.load(slotKey(WINDOW_KEY, 1)))?.inbox.length, 1);
  assert.equal(held.size, 0);

  const next = await windowOn(server, locks, device);
  assert.equal(next.slot.slot, 1);
  assert.equal(next.doc.sync.inbox.length, 1);
  await next.close();
});

test('an idle slot a closed window left is emptied, but the first one is kept', async () => {
  const server = new FakeSyncServer();
  const { locks, held } = fakeLocks();
  const device = new MemorySyncPersistence();
  const windows = [await windowOn(server, locks, device), await windowOn(server, locks, device)];
  for (const each of windows) {
    await each.doc.connect();
    await until(() => each.doc.sync.connection === 'connected', 'the window to connect');
    await each.doc.whenPersisted();
    await each.close();
  }
  assert.ok(await device.load(WINDOW_KEY));
  assert.ok(await device.load(slotKey(WINDOW_KEY, 1)));

  const watching = sendLeftoverChanges({
    key: WINDOW_KEY,
    ownSlot: -1,
    locks,
    persistence: device,
    open: async () => assert.fail('there is nothing to send'),
    adopt: async () => {},
  });
  await until(async () => (await device.load(slotKey(WINDOW_KEY, 1))) === null, 'the idle slot to be emptied');
  await watching.stop();
  await released();
  assert.ok(await device.load(WINDOW_KEY));
  assert.equal(held.size, 0);
});

test('with every slot taken there is none to claim, and unreadable saved changes hold no lock', async () => {
  const { locks, held } = fakeLocks();
  const device = new MemorySyncPersistence();
  const slots = [];
  for (let i = 0; i < MAX_WINDOW_SLOTS; i++) slots.push((await claimWindowSlot(WINDOW_KEY, locks, device))!);
  assert.equal(await claimWindowSlot(WINDOW_KEY, locks, device), null);
  for (const slot of slots) slot.release();
  await released();
  assert.equal(held.size, 0);

  const broken: SyncPersistence = { load: async () => { throw new Error('sealed'); }, save: async () => {}, clear: async () => {} };
  await assert.rejects(claimWindowSlot(WINDOW_KEY, locks, broken), /sealed/);
  await released();
  assert.equal(held.size, 0);
});

/** A stand-in for the upload API that holds what it was sent and can drop the connection. */
function uploadServer(options: { failChunks?: Set<number>; chunkSize?: number } = {}) {
  const received: number[] = [];
  const calls: string[] = [];
  let chunkCalls = 0;
  let created = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url.replace('/api/projects/p1/uploads', '')}`);
    if (url.endsWith('/uploads') && method === 'POST') {
      created += 1;
      received.length = 0;
      return json({ uploadId: `u${created}`, chunkSize: options.chunkSize ?? 4 }, 201);
    }
    if (url.endsWith('/chunks')) {
      chunkCalls += 1;
      const offset = Number((init.headers as Record<string, string>)['x-upload-offset']);
      if (offset !== received.length) return json({ error: 'offset_mismatch', expectedOffset: received.length }, 409);
      const bytes = new Uint8Array(await (init.body as Blob).arrayBuffer());
      if (options.failChunks?.has(chunkCalls)) {
        // Part of the chunk arrived before the connection was cut.
        received.push(...bytes.slice(0, 1));
        throw new TypeError('network error');
      }
      received.push(...bytes);
      return json({ receivedBytes: received.length });
    }
    if (url.endsWith('/complete')) return json({ documentId: 'd1', revisionId: 'r1' }, 201);
    return json({ state: 'uploading', receivedBytes: received.length, chunkSize: options.chunkSize ?? 4 });
  };
  return { fetchImpl, received, calls, created: () => created };
}

const pdfFile = () => Object.assign(new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])]), { name: 'S-101.pdf' });

test('an upload resumes from what the server has after the connection drops', async () => {
  const api = uploadServer({ failChunks: new Set([2]) });
  const progress: number[] = [];
  const result = await uploadPdf('p1', pdfFile(), { fetchImpl: api.fetchImpl, wait: async () => {}, onProgress: (sent) => progress.push(sent) });
  assert.deepEqual(result, { documentId: 'd1', revisionId: 'r1' });
  assert.deepEqual(api.received, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(api.created(), 1);
  assert.ok(api.calls.includes('GET /u1'), 'asked the server how far it got');
  assert.equal(progress.at(-1), 10);
});

test('a new revision names its document and label, and sends the sheet numbers read', async () => {
  const api = uploadServer();
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/uploads') && init.method === 'POST') bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return api.fetchImpl(url, init);
  };
  const sheetSuggestions = [{ pageIndex: 0, sheetNumber: 'S-101', title: 'Ground floor' }];
  await uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {}, revision: { documentId: 'd1', revisionLabel: 'B' }, sheetSuggestions });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.documentId, 'd1');
  assert.equal(bodies[0]!.revisionLabel, 'B');
  assert.deepEqual(bodies[0]!.sheetSuggestions, sheetSuggestions);
  // The document keeps its own title.
  assert.equal('documentTitle' in bodies[0]!, false);

  // A new document sends none of these.
  await uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {} });
  assert.equal(bodies[1]!.documentTitle, 'S-101.pdf');
  assert.equal('documentId' in bodies[1]!, false);
  assert.equal('sheetSuggestions' in bodies[1]!, false);
});

test('sheet numbers are read once for an upload, and sent again if it has to start over', async () => {
  const api = uploadServer({ failChunks: new Set([1]) });
  const bodies: Record<string, unknown>[] = [];
  let lost = false;
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/uploads') && init.method === 'POST') bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    // The server no longer has the first upload.
    if (lost && url.endsWith('/u1')) return new Response(JSON.stringify({ error: 'upload_not_found' }), { status: 404 });
    return api.fetchImpl(url, init);
  };
  let reads = 0;
  const read = async () => {
    reads += 1;
    return [{ pageIndex: 0, sheetNumber: 'S-101', title: null }];
  };
  const attempt = {};
  await assert.rejects(uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {}, attempt, maxRetries: 0, readSheetSuggestions: read }), TypeError);
  lost = true;
  await uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {}, attempt, readSheetSuggestions: read });
  assert.equal(reads, 1);
  assert.deepEqual(bodies.map((b) => b.sheetSuggestions), [await read(), await read()]);
});

test('a PDF whose sheet numbers cannot be read is uploaded without them', async () => {
  const api = uploadServer();
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/uploads') && init.method === 'POST') bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return api.fetchImpl(url, init);
  };
  await uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {}, readSheetSuggestions: async () => Promise.reject(new Error('damaged')) });
  assert.equal(bodies.length, 1);
  assert.equal('sheetSuggestions' in bodies[0]!, false);
});

test('an upload cancelled while its sheet numbers are read sends nothing', async () => {
  const api = uploadServer();
  const abort = new AbortController();
  const read = async () => {
    abort.abort();
    return [];
  };
  await assert.rejects(
    uploadPdf('p1', pdfFile(), { fetchImpl: api.fetchImpl, wait: async () => {}, signal: abort.signal, readSheetSuggestions: read }),
    { name: 'AbortError' },
  );
  assert.deepEqual(api.calls, []);
});

test('a revision label the document already has is not offered again', () => {
  assert.equal(mayResumeUpload(new ServerClientError(409, 'revision_label_conflict')), false);
  assert.equal(mayResumeUpload(new ServerClientError(503, 'unavailable')), true);
  assert.equal(mayResumeUpload(new TypeError('network error')), true);
});

test('an upload that gave up carries on with the same attempt', async () => {
  const api = uploadServer({ failChunks: new Set([2, 3]) });
  const attempt = {};
  await assert.rejects(uploadPdf('p1', pdfFile(), { fetchImpl: api.fetchImpl, wait: async () => {}, attempt, maxRetries: 1 }), TypeError);
  const result = await uploadPdf('p1', pdfFile(), { fetchImpl: api.fetchImpl, wait: async () => {}, attempt });
  assert.equal(result.revisionId, 'r1');
  assert.deepEqual(api.received, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(api.created(), 1, 'the same upload session');
});

test('an edit the server cannot store is set aside, and later edits carry on', async () => {
  const server = new FakeSyncServer();
  const { doc } = await serverDocument(server, 'ben', 'reviewer');
  // Half an emoji, as cutting text through the middle of one leaves.
  doc.add(rectangle('broken', 'ben', { comment: 'cut \ud83d' }));
  doc.add(rectangle('fine', 'ben'));
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(doc.sync.inbox.length, 1);
  assert.equal(doc.sync.inbox[0]!.reason.code, 'invalid');
  assert.equal(doc.get('broken'), undefined);
  assert.deepEqual(Object.keys(server.state.markups), ['fine']);
  await doc.destroy();
});

test('an upload keeps its place on the server when the session ends part-way', async () => {
  const api = uploadServer();
  let signedOut = false;
  let chunks = 0;
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/chunks') && ++chunks === 2) signedOut = true;
    if (signedOut) return new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 });
    return api.fetchImpl(url, init);
  };
  const attempt = {};
  await assert.rejects(uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {}, attempt }), (err: unknown) => err instanceof ServerClientError && err.status === 401);
  signedOut = false;
  await uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {}, attempt });
  assert.equal(api.created(), 1, 'the same upload session');
  assert.deepEqual(api.received, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('an upload the server refuses is not retried', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: 'invalid_total_bytes' }), { status: 400 });
  };
  await assert.rejects(
    uploadPdf('p1', pdfFile(), { fetchImpl, wait: async () => {} }),
    (err: unknown) => err instanceof ServerClientError && err.code === 'invalid_total_bytes',
  );
  assert.equal(calls, 1);
});

test('what was sent to another side says why it cannot be deleted or, with amendments off, changed', async () => {
  const server = new FakeSyncServer();
  const off: StatusRules = { ...RULES.reviewer, released: { ids: ['sent'], amend: false } };
  const { doc, inner } = await serverDocument(server, 'ben', 'reviewer', off);
  inner.add(rectangle('sent', 'ben', { comment: 'as sent' }));
  assert.equal(doc.mayEdit(doc.get('sent')!), false);
  doc.update('sent', { comment: 'changed' });
  assert.equal(doc.get('sent')?.comment, 'as sent');
  assert.equal(doc.problem, 'Already sent to another side, and this project does not allow it to be changed.');
  doc.dismissProblem();
  doc.remove(['sent']);
  assert.ok(doc.get('sent'));
  assert.equal(doc.problem, 'Already sent to another side, so it cannot be deleted.');
  await doc.destroy();

  const { doc: open, inner: openInner } = await serverDocument(new FakeSyncServer(), 'ben', 'reviewer', { ...RULES.reviewer, released: { ids: ['sent'], amend: true } });
  openInner.add(rectangle('sent', 'ben', { comment: 'as sent' }));
  open.update('sent', { comment: 'reworded' });
  assert.equal(open.get('sent')?.comment, 'reworded');
  assert.equal(open.problem, null);
  open.remove(['sent']);
  assert.ok(open.get('sent'));
  assert.equal(open.problem, 'Already sent to another side, so it cannot be deleted.');
  await open.destroy();
});

test('where a tick closes, only someone who may close is offered it; unticking is not held back', async () => {
  const server = statusServer();
  const { doc, inner } = await serverDocument(server, 'ben', 'reviewer', { ...RULES.reviewer, tickCloses: true });
  inner.add(rectangle('mine', 'ben'));
  assert.equal(doc.mayTick(['mine']), false);
  doc.update('mine', { checked: true });
  assert.deepEqual([doc.isTicked('mine'), doc.problem], [false, 'You may not check markups here.']);
  const own = await serverDocument(statusServer(), 'ben', 'reviewer', { ...RULES.reviewer, close: 'own', tickCloses: true });
  own.inner.add(rectangle('mine', 'ben'));
  assert.equal(own.doc.mayTick(['mine']), true);
  own.doc.update('mine', { checked: true });
  assert.deepEqual([own.doc.isTicked('mine'), own.doc.get('mine')?.status], [true, 'closed']);
  await doc.destroy();
  await own.doc.destroy();
});

test('a reply is offered to whoever the register lets reply', async () => {
  const closed: StatusRules = { changeStatus: false, tick: false, close: 'none', editAny: false };
  // Who may change other people's comments, and who may close them, make no difference.
  for (const [who, role, rules, expected] of [
    ['ben', 'reviewer', { ...RULES.reviewer, editAny: false }, true],
    ['ben', 'reviewer', { ...RULES.reviewer, editAny: true }, true],
    ['ada', 'project_admin', { ...RULES.project_admin, editAny: false }, true],
    ['ben', 'viewer', RULES.viewer, false],
    // A locked or closed review session.
    ['ben', 'reviewer', closed, false],
  ] as const) {
    const { doc } = await serverDocument(new FakeSyncServer(), who, role, rules);
    assert.equal(doc.mayReply(), expected, `${role} ${JSON.stringify(rules)}`);
    await doc.destroy();
  }
  const { doc } = await serverDocument(new FakeSyncServer(), 'ben', 'reviewer');
  doc.setReadOnly(true);
  assert.equal(doc.mayReply(), false, 'read only');
  doc.setReadOnly(false);
  doc.endSession();
  assert.equal(doc.mayReply(), false, 'signed out');
  await doc.destroy();
});
