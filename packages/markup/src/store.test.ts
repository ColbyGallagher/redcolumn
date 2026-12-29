import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';

test('replaced pages forget the sheet numbers read from them, but keep one a person typed', async () => {
  const store = await MarkupStore.open('test', { persist: false });
  const info = (number: string) => ({ number, title: null, discipline: null, scaleText: null, revision: null, source: 'text' as const, confidence: 1 });
  store.setDetectedSheets([
    [0, info('A-101')],
    [1, info('A-102')],
    [2, info('A-103')],
  ]);
  store.editSheet(2, { number: 'A-103B' });
  store.forgetImported([1, 2]);
  const sheets = store.allSheets();
  assert.deepEqual([sheets[0]?.number, sheets[1], sheets[2]?.number], ['A-101', undefined, 'A-103B']);
  await store.destroy();
});
import { MarkupStore } from './store.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import type { EditorContext } from './document.ts';

function rect(id: string, x: number): Markup {
  return { id, type: 'rect', pageIndex: 0, points: [[x, 0], [x + 10, 10]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: '', createdAt: 1, modifiedAt: 1 };
}

async function storeWith(n: number, context?: EditorContext<MarkupStore>) {
  const store = await MarkupStore.open('test', { persist: false, context });
  store.batch(() => {
    for (let i = 0; i < n; i++) store.add(rect(`m${i}`, i * 20));
  });
  store.checkpoint();
  return store;
}

test('a batch of edits notifies once and undoes as one step', async () => {
  const store = await storeWith(5);
  let heard = 0;
  store.subscribe(() => heard++);
  store.batch(() => {
    for (const m of store.all()) store.update(m.id, { points: m.points.map(([x, y]) => [x + 5, y + 5]) });
  });
  assert.equal(heard, 1);
  assert.equal(store.undoHistory()[0]?.label, 'Move 5 markups');
  store.undo();
  assert.deepEqual(
    store.all().map((m) => m.points[0]),
    [0, 20, 40, 60, 80].map((x) => [x, 0]),
  );
  await store.destroy();
});

test('a markup edit keeps the other snapshots as they were', async () => {
  const store = await storeWith(2);
  const before = { scales: store.allScales(), sheets: store.allSheets(), links: store.allLinks(), viewports: store.allViewports(), stitch: store.stitchGroups(), bookmarks: store.bookmarks(), places: store.places(), columns: store.columnSet() };
  const markups = store.all();
  store.update('m0', { status: 'accepted' });
  assert.notEqual(store.all(), markups);
  assert.equal(store.allScales(), before.scales);
  assert.equal(store.allSheets(), before.sheets);
  assert.equal(store.allLinks(), before.links);
  assert.equal(store.allViewports(), before.viewports);
  assert.equal(store.stitchGroups(), before.stitch);
  assert.equal(store.bookmarks(), before.bookmarks);
  assert.equal(store.places(), before.places);
  assert.equal(store.columnSet(), before.columns);
  await store.destroy();
});

test('a read-only store ignores a batch', async () => {
  const store = await storeWith(1);
  store.setReadOnly(true);
  store.batch(() => store.update('m0', { status: 'accepted' }));
  assert.equal(store.get('m0')?.status, 'none');
  await store.destroy();
});

test('a store is keyed by the id it was opened with', async () => {
  const store = await MarkupStore.open('doc-1', { persist: false });
  assert.equal(store.key, 'doc-1');
  await store.destroy();
});

test("one store's encoded state, applied to another, gives it the same markups, and the update comes with its origin", async () => {
  const from = await storeWith(2);
  const to = await MarkupStore.open('copy', { persist: false });
  let origin: unknown;
  to.yjs.doc.on('update', (_update: Uint8Array, o: unknown) => (origin = o));
  to.yjs.applyUpdate(from.yjs.encodeState(), 'seed');
  assert.deepEqual(to.all().map((m) => m.id), ['m0', 'm1']);
  assert.equal(origin, 'seed');
  await Promise.all([from.destroy(), to.destroy()]);
});

test('undo and redo say whether they did anything', async () => {
  const store = await MarkupStore.open('test', { persist: false });
  assert.deepEqual(store.undo(), { ok: false, reason: 'nothing' });
  assert.deepEqual(store.redo(), { ok: false, reason: 'nothing' });
  store.add(rect('m0', 0));
  store.checkpoint();
  assert.deepEqual(store.undo(), { ok: true });
  assert.equal(store.get('m0'), undefined);
  assert.deepEqual(store.redo(), { ok: true });
  assert.ok(store.get('m0'));
  store.setReadOnly(true);
  assert.deepEqual(store.undo(), { ok: false, reason: 'forbidden' });
  assert.ok(store.get('m0'));
  store.setReadOnly(false);
  store.undo();
  store.setReadOnly(true);
  assert.deepEqual(store.redo(), { ok: false, reason: 'forbidden' });
  assert.equal(store.get('m0'), undefined);
  await store.destroy();
});

const seqs = (store: MarkupStore) => Object.fromEntries(store.all().map((m) => [m.id, m.seq]));
const settle = () => new Promise((r) => setTimeout(r, 0));

test('markups are numbered 1, 2, 3... and a number is never reused', async () => {
  const store = await storeWith(3);
  assert.deepEqual(seqs(store), { m0: 1, m1: 2, m2: 3 });
  // Deleting the newest and adding another does not hand its number out again; nor does undo.
  store.remove(['m2']);
  store.add(rect('m3', 0));
  assert.equal(store.get('m3')!.seq, 4);
  store.undo();
  store.add(rect('m4', 0));
  assert.equal(store.get('m4')!.seq, 5);
  // A copy (a pasted markup, new id) gets its own number; replacing a markup keeps its number.
  store.add({ ...store.get('m0')!, id: 'copy' });
  assert.equal(store.get('copy')!.seq, 6);
  store.add({ ...store.get('m1')!, comment: 'replaced' });
  assert.equal(store.get('m1')!.seq, 2);
  await store.destroy();
});

test('markups stored before IDs are numbered in the order they were made', async () => {
  const store = await MarkupStore.open('legacy', { persist: false });
  // As loaded from an older copy of the document: no IDs.
  store.resetMarkups([{ ...rect('b', 0), createdAt: 20 }, { ...rect('a', 0), createdAt: 10 }]);
  await settle();
  assert.deepEqual(seqs(store), { a: 1, b: 2 });
  store.add(rect('c', 0));
  assert.equal(store.get('c')!.seq, 3);
  await store.destroy();
});

/** Counts the transactions that change the markups from now on (a numbering pass would be one). */
function countMarkupTransactions(store: MarkupStore) {
  const seen = { n: 0 };
  store.doc.on('afterTransaction', (tr: Y.Transaction) => {
    if (tr.changed.has(store.map as Y.AbstractType<any>)) seen.n++;
  });
  return seen;
}

test('markups that all have their own ID are left alone, in any order, through undo and redo', async () => {
  const store = await MarkupStore.open('settled', { persist: false });
  const seen = countMarkupTransactions(store);
  // IDs 5, 2, 9 are unique but do not follow the order the markups were made in (10, 20, 30... reversed).
  store.resetMarkups([
    { ...rect('x', 0), seq: 5, createdAt: 10 },
    { ...rect('y', 20), seq: 2, createdAt: 20 },
    { ...rect('z', 40), seq: 9, createdAt: 30 },
  ]);
  await settle();
  // Only the reset itself changed the markups: no renumbering pass followed it.
  assert.equal(seen.n, 1);
  assert.deepEqual(seqs(store), { x: 5, y: 2, z: 9 });
  // Adding one, then undoing and redoing it, is one change each; none is followed by a numbering pass.
  store.add({ ...rect('w', 60), createdAt: 40 });
  store.checkpoint();
  await settle();
  const added = store.get('w')!.seq;
  assert.equal(seen.n, 2);
  assert.deepEqual(store.undo(), { ok: true });
  await settle();
  assert.equal(seen.n, 3);
  assert.deepEqual(seqs(store), { x: 5, y: 2, z: 9 });
  assert.deepEqual(store.redo(), { ok: true });
  await settle();
  assert.equal(seen.n, 4);
  assert.deepEqual(seqs(store), { x: 5, y: 2, z: 9, w: added });
  await store.destroy();
});

test('a markup without an ID after settled ones is numbered, however it is missing', async () => {
  for (const missing of [undefined, 0]) {
    const store = await MarkupStore.open('mixed', { persist: false });
    // 3 and 1 are settled; "late" has none (or 0) and sits after them in the order they were made.
    store.resetMarkups([
      { ...rect('a', 0), seq: 3, createdAt: 10 },
      { ...rect('b', 20), seq: 1, createdAt: 20 },
      { ...rect('late', 40), seq: missing, createdAt: 30 },
    ]);
    await settle();
    // It takes the next ID after the highest (3); the settled ones keep theirs.
    assert.deepEqual(seqs(store), { a: 3, b: 1, late: 4 });
    await store.destroy();
  }
});

test('two people adding a markup at once settle on different IDs', async () => {
  const [one, two] = await Promise.all([MarkupStore.open('s1', { persist: false }), MarkupStore.open('s2', { persist: false })]);
  const sync = () => {
    Y.applyUpdate(two.doc, Y.encodeStateAsUpdate(one.doc), 'remote');
    Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(two.doc), 'remote');
  };
  one.add(rect('shared', 0));
  sync();
  // Both offline: each takes ID 2.
  one.add({ ...rect('mine', 0), createdAt: 5 });
  two.add({ ...rect('theirs', 0), createdAt: 6 });
  assert.equal(one.get('mine')!.seq, 2);
  assert.equal(two.get('theirs')!.seq, 2);
  sync();
  await settle();
  sync();
  await settle();
  // The one made first keeps 2, the other moves to 3, in both copies.
  assert.deepEqual(seqs(one), { shared: 1, mine: 2, theirs: 3 });
  assert.deepEqual(seqs(two), seqs(one));
  two.add(rect('next', 0));
  assert.equal(two.get('next')!.seq, 4);
  await Promise.all([one.destroy(), two.destroy()]);
});

test('a hook hears each new markup, not an edit of one already there', async () => {
  const heard: string[] = [];
  const store = await MarkupStore.open('test', { persist: false, context: { actor: { id: null, name: '' }, onAdded: (_, m) => heard.push(m.id) } });
  store.add(rect('a', 0));
  store.add({ ...rect('a', 0), author: 'Sam' });
  store.update('a', { author: 'Kim' });
  store.add(rect('b', 20));
  assert.deepEqual(heard, ['a', 'b']);
  await store.destroy();
});

test('the context is read at each change: a name or hook set after opening applies at once, to every store sharing it', async () => {
  const context: EditorContext<MarkupStore> = { actor: { id: null, name: 'Sam' } };
  const [one, two] = await Promise.all([MarkupStore.open('c1', { persist: false, context }), MarkupStore.open('c2', { persist: false, context })]);
  const heard: string[] = [];
  one.add(rect('a', 0));
  context.onAdded = (s, m) => heard.push(`${s.key}:${m.id}`);
  context.actor = { id: null, name: 'Kim' };
  two.add(rect('b', 0));
  one.update('a', { status: 'accepted' });
  two.update('b', { status: 'accepted' });
  assert.deepEqual(heard, ['c2:b']);
  assert.deepEqual([one.get('a')!.statusHistory?.at(-1)?.author, two.get('b')!.statusHistory?.at(-1)?.author], ['Kim', 'Kim']);
  await Promise.all([one.destroy(), two.destroy()]);
});

test('a page operation is one undo step: undo brings the markups and the file back, redo repeats it', async () => {
  const { planPageOps } = await import('./pages.ts');
  const context: EditorContext<MarkupStore> = { actor: { id: null, name: '' } };
  const store = await MarkupStore.open('test', { persist: false, context });
  store.batch(() => {
    store.add(rect('a', 0));
    store.add({ ...rect('b', 0), pageIndex: 1 });
  });
  store.checkpoint();
  const restored: string[] = [];
  context.onFileRestored = (s, hash) => s === store && restored.push(hash);
  try {
    const sizes = [{ width: 100, height: 100 }, { width: 100, height: 100 }];
    store.fileStep('Delete page 1', 'old', 'new', () => store.remapPages(planPageOps(2, [{ type: 'delete', pages: [0] }]), sizes));
    assert.deepEqual(store.all().map((m) => [m.id, m.pageIndex]), [['b', 0]]);
    assert.equal(store.undoHistory()[0]?.label, 'Delete page 1');
    // The markup added before the page operation is still undoable after it.
    assert.equal(store.undoHistory().length, 2);
    store.undo();
    assert.deepEqual(restored, ['old']);
    assert.deepEqual(store.all().map((m) => [m.id, m.pageIndex]).sort(), [['a', 0], ['b', 1]]);
    store.redo();
    assert.deepEqual(restored, ['old', 'new']);
    assert.deepEqual(store.all().map((m) => [m.id, m.pageIndex]), [['b', 0]]);
  } finally {
    await store.destroy();
  }
});

test('pasted copies of pages bring their markups, scale and viewports, in the page operation’s undo step', async () => {
  const { planPageOps } = await import('./pages.ts');
  const context: EditorContext<MarkupStore> = { actor: { id: null, name: '' } };
  const store = await MarkupStore.open('test', { persist: false, context });
  try {
    const scale = { metersPerPoint: 0.01, label: '1:100' } as never;
    store.batch(() => {
      store.add({ ...rect('a', 0), groupId: 'g', author: 'Sam', status: 'accepted', replies: [{ id: 'r1', author: 'Kim', text: 'ok', createdAt: 1 }, { id: 'r2', author: 'Sam', text: 're', createdAt: 2, parentId: 'r1' }] } as Markup);
      store.add({ ...rect('b', 20), groupId: 'g' });
      store.add({ ...rect('other', 0), pageIndex: 1 });
    });
    store.setScale([0], scale);
    store.setViewport({ id: 'v', pageIndex: 0, name: 'Detail', rect: { x: 0, y: 0, w: 50, h: 50 }, scale });
    store.importAnnotations([{ ...rect('imp', 40), pdfAnnot: { index: 3 } } as Markup], [], { 0: [3] });
    store.checkpoint();
    const clip = store.copyPages([0]);

    // Paste after page 2: the copy is page 3.
    const sizes = [{ width: 100, height: 100 }, { width: 100, height: 100 }];
    const ops = [{ type: 'insert' as const, source: 0, at: 2 }];
    context.actor = { id: null, name: 'Me' };
    store.fileStep('Insert pages', 'old', 'new', () => {
      store.remapPages(planPageOps(2, ops, [1]), sizes);
      store.pastePages(clip, 2);
    });
    const copies = store.forPage(2);
    assert.equal(copies.length, 3);
    assert.ok(copies.every((m) => !['a', 'b', 'imp'].includes(m.id)));
    assert.deepEqual(copies.map((m) => m.seq), [5, 6, 7]);
    // Like pasted markups: this user's, with no status, saved as new annotations.
    assert.ok(copies.every((m) => m.author === 'Me' && m.status === 'none' && !m.pdfAnnot));
    // The copied group is a new group of its own.
    const [ca, cb] = copies.filter((m) => m.groupId);
    assert.equal(ca!.groupId, cb!.groupId);
    assert.notEqual(ca!.groupId, 'g');
    // Replies keep their thread under new ids.
    const [r1, r2] = ca!.replies!;
    assert.ok(r1!.id !== 'r1' && r2!.id !== 'r2');
    assert.equal(r2!.parentId, r1!.id);
    assert.equal(r1!.author, 'Kim');
    assert.equal(store.forPage(0).length, 3);
    assert.equal(store.scaleFor(2), scale);
    assert.deepEqual(store.allViewports().map((v) => v.pageIndex).sort(), [0, 2]);
    assert.deepEqual(store.importedAnnotations(), { 0: [3], 2: [3] });

    store.undo();
    assert.deepEqual(store.forPage(2), []);
    assert.equal(store.hasScale(2), false);
    assert.deepEqual(store.importedAnnotations(), { 0: [3] });
  } finally {
    await store.destroy();
  }
});

test('a file change with nothing to remap is still undoable, and a markup edit after it undoes first', async () => {
  const context: EditorContext<MarkupStore> = { actor: { id: null, name: '' } };
  const store = await storeWith(1, context);
  const restored: string[] = [];
  context.onFileRestored = (s, hash) => s === store && restored.push(hash);
  try {
    store.fileStep('Page Setup', 'h1', 'h2');
    store.update('m0', { comment: 'after' });
    store.checkpoint();
    assert.deepEqual(store.undoHistory().map((s) => s.label).slice(0, 2), ['Comment on Rectangle', 'Page Setup']);
    store.undo();
    assert.deepEqual(restored, []);
    store.undo();
    assert.deepEqual(restored, ['h1']);
    // A second file change starts from where the file is now.
    store.fileStep('Rotate pages', 'h1', 'h3');
    store.undo();
    assert.deepEqual(restored, ['h1', 'h1']);
  } finally {
    await store.destroy();
  }
});

test('changing the custom columns is undoable', async () => {
  const store = await storeWith(1);
  const before = store.columnSet();
  store.setColumnSet({ columns: [{ id: 'c1', name: 'Trade', type: 'text' } as never], statuses: before.statuses });
  assert.equal(store.columnSet().columns.length, 1);
  assert.equal(store.undoHistory()[0]?.label, 'Edit columns');
  store.undo();
  assert.deepEqual(store.columnSet().columns, before.columns);
  await store.destroy();
});

test('hand-placed stitching follows page operations and is undoable', async () => {
  const { planPageOps } = await import('./pages.ts');
  const store = await MarkupStore.open('test', { persist: false });
  try {
    const line = (id: string, pageIndex: number, matchTo: string | null) => ({ id, pageIndex, p0: [10, 0] as [number, number], p1: [10, 50] as [number, number], contentSide: 1 as const, name: id, matchTo });
    store.setManualStitch({ lines: [line('a', 0, 'b'), line('b', 1, 'a'), line('c', 2, null)], regions: { 2: [[0, 0], [100, 0], [100, 80]] } });
    assert.equal(store.undoHistory()[0]?.label, 'Edit stitching');
    store.undo();
    assert.deepEqual(store.manualStitch(), { lines: [], regions: {} });
    store.redo();
    assert.equal(store.manualStitch().lines.length, 3);

    // Delete page 1: its line goes, its partner is unpaired, page 2 becomes page 1 and is turned.
    const sizes = [0, 1, 2].map(() => ({ width: 100, height: 100 }));
    store.remapPages(planPageOps(3, [{ type: 'delete', pages: [1] }, { type: 'rotate', pages: [1], quarterTurns: 1 }]), sizes);
    const s = store.manualStitch();
    assert.deepEqual(s.lines.map((l) => [l.id, l.pageIndex, l.matchTo]), [['a', 0, null], ['c', 1, null]]);
    assert.deepEqual(Object.keys(s.regions), ['1']);

    store.transformPages(new Map([[0, { scale: 2, dx: 5, dy: 0 }]]));
    assert.deepEqual(store.manualStitch().lines[0]!.p1, [25, 100]);

    // Adjustments are points on the pair's reference page (the lower ID's), so they scale with it.
    store.setManualStitch({ lines: [{ ...line('p', 0, 'q'), offset: [4, 2] }, { ...line('q', 1, 'p'), offset: [1, 0] }], regions: {} });
    store.transformPages(new Map([[0, { scale: 0.5, dx: 0, dy: 0 }]]));
    assert.deepEqual(store.manualStitch().lines.map((l) => l.offset), [[2, 1], [0.5, 0]]);
  } finally {
    await store.destroy();
  }
});

test('detected stitching is remapped in place on a pure reorder and cleared on destructive edits', async () => {
  const { planPageOps } = await import('./pages.ts');
  const store = await MarkupStore.open('test', { persist: false });
  try {
    store.setStitch([
      {
        placements: [
          { pageIndex: 0, toWorld: [1, 0, 0, 1, 0, 0], clips: [] },
          { pageIndex: 2, toWorld: [1, 0, 0, 1, 100, 0], clips: [] },
        ],
        edges: [{ a: 0, b: 2, station: null, votes: 5, confidence: 0.9 }],
      },
    ]);
    assert.equal(store.stitchDetected(), true);
    const sizes = [0, 1, 2].map(() => ({ width: 100, height: 100 }));
    // Move page 2 to index 0 -> [2, 0, 1]: old 0 -> 1, old 2 -> 0.
    store.remapPages(planPageOps(3, [{ type: 'move', pages: [2], to: 0 }]), sizes);
    assert.equal(store.stitchDetected(), true);
    assert.deepEqual(
      store.stitchGroups()[0]?.placements.map((p) => p.pageIndex),
      [1, 0],
    );
    assert.deepEqual(
      store.stitchGroups()[0]?.edges.map((e) => [e.a, e.b]),
      [[1, 0]],
    );
    // Deleting a page clears detected stitching so it can be recomputed.
    store.remapPages(planPageOps(3, [{ type: 'delete', pages: [1] }]), sizes);
    assert.equal(store.stitchDetected(), false);
  } finally {
    await store.destroy();
  }
});

test('links from taught marks wait in review, keep decisions, and survive text re-detection', async () => {
  const store = await MarkupStore.open('test', { persist: false });
  const link = (id: string, x: number, confidence = 0.9) => ({ id, pageIndex: 0, rect: { x, y: 0, w: 20, h: 20 }, label: '3/A-501', kind: 'detail' as const, detail: '3', targetPage: 1, targetRect: null, confidence });
  store.setDetectedLinks([link('0:3/A-501:0:0', 0)]);
  // Even a confident match waits for a person; one where text already found a link is left out.
  store.setMarkLinks([link('mark-a', 100), link('mark-b', 200), link('mark-dup', 2)], ['t1']);
  const status = () => Object.fromEntries(store.allLinks().map((l) => [l.id, l.status]));
  assert.deepEqual(status(), { '0:3/A-501:0:0': 'auto', 'mark-a': 'review', 'mark-b': 'review' });
  store.setLinkStatus('mark-a', 'accepted');
  store.setLinkStatus('mark-b', 'rejected');
  // A later run keeps the decisions and drops undecided candidates it no longer finds.
  store.setMarkLinks([link('mark-c', 300)], ['t1']);
  store.setMarkLinks([link('mark-a', 100), link('mark-b', 200)], ['t1']);
  assert.deepEqual(status(), { '0:3/A-501:0:0': 'auto', 'mark-a': 'accepted', 'mark-b': 'rejected' });
  // Detecting links from the text again leaves the taught marks' links alone.
  store.setMarkLinks([link('mark-a', 100), link('mark-b', 200), link('mark-c', 300)], ['t1']);
  store.setDetectedLinks([]);
  assert.deepEqual(status(), { 'mark-a': 'accepted', 'mark-b': 'rejected', 'mark-c': 'review' });
  assert.deepEqual(store.marksSearched(), ['t1']);
  await store.destroy();
});

test('another assembly drops the quantities set by hand and the AI approval made for the old one', async () => {
  const store = await MarkupStore.open(`assembly-change-${Math.random()}`, { persist: false });
  store.add({ id: 'w', type: 'length', pageIndex: 0, points: [[0, 0], [10, 0]], style: { stroke: '#f00', fill: null, width: 1, opacity: 1 }, status: 'none', author: 'me', createdAt: 0, modifiedAt: 0 });
  store.update('w', { assemblyId: 'wall', assemblyOverrides: { studs: 14 }, takeoffApproval: { by: 'Hana', at: 1, proposalId: 'p1', source: 'Claude' } });
  store.update('w', { comment: 'checked' });
  assert.deepEqual(store.get('w')!.assemblyOverrides, { studs: 14 }, 'other edits keep them');
  store.update('w', { assemblyId: 'slab' });
  assert.equal(store.get('w')!.assemblyOverrides, undefined);
  assert.equal(store.get('w')!.takeoffApproval, undefined);
});

test('a drawing standard is recorded per document, and choosing another clears what the old one read', async () => {
  const store = await MarkupStore.open('test', { persist: false });
  const info = (number: string, source: 'text' | 'standard' | 'manual') => ({ number, title: null, discipline: null, scaleText: null, revision: null, source, confidence: 1 });
  store.setDrawingStandard({ id: 'wsp', hash: 'h1' });
  store.setDetectedSheets([
    [0, info('C-101', 'standard')],
    [1, info('C-102', 'standard')],
    [2, info('C-103', 'text')],
  ]);
  store.editSheet(1, { number: 'C-102A' });
  assert.deepEqual(store.drawingStandard(), { id: 'wsp', hash: 'h1' });
  // Text detection does not overwrite what the standard read.
  store.setDetectedSheets([[0, info('X-1', 'text')]]);
  assert.equal(store.allSheets()[0]?.number, 'C-101');
  store.setDrawingStandard(null);
  assert.equal(store.drawingStandard(), null);
  // The standard's pages are free for text detection again; a person's edit and other sources stay.
  assert.deepEqual(
    Object.entries(store.allSheets()).map(([i, s]) => [i, s.number, s.source]),
    [
      ['1', 'C-102A', 'manual'],
      ['2', 'C-103', 'text'],
    ],
  );
  await store.destroy();
});

test('page and viewport scales are shown in the preferred length unit, without changing what is stored', async () => {
  const { setPreferredLengthUnit } = await import('@nb/measure');
  const store = await storeWith(0);
  // A 1:100 page measured in metres (as a file from another program might say), precision 2.
  const metres = { metersPerPoint: (0.0254 / 72) * 100, unit: 'm' as const, feetInches: false, precision: 2, label: '1:100' };
  const feet = { metersPerPoint: 3.048 / 100, unit: 'ft' as const, feetInches: true, precision: 16, label: 'Calibrated' };
  store.setScale([0], metres);
  store.setScale([1], feet);
  store.setViewport({ id: 'v', pageIndex: 0, name: 'Detail', rect: { x: 0, y: 0, w: 50, h: 50 }, scale: metres });
  try {
    setPreferredLengthUnit('mm');
    // Same size, lengths in mm, mm's own precision (whole millimetres).
    assert.deepEqual(store.scaleFor(0), { ...metres, unit: 'mm', precision: 0 });
    assert.equal(store.allScales()[0]!.unit, 'mm');
    assert.equal(store.scaleAt(0, [10, 10]).unit, 'mm');
    assert.equal(store.scaleOf({ pageIndex: 0, points: [[10, 10]] }).unit, 'mm');
    assert.equal(store.allViewports()[0]!.scale.unit, 'mm');
    // Stable while nothing changes, so React skips what reads it.
    assert.equal(store.allScales(), store.allScales());
    assert.equal(store.scaleFor(0), store.scaleFor(0));
    // A page in the other unit system keeps its own.
    assert.equal(store.scaleFor(1), store.allScales()[1]);
    assert.equal(store.scaleFor(1).unit, 'ft');
    // The preference changes: shown at once in the new unit.
    setPreferredLengthUnit('cm');
    assert.equal(store.scaleFor(0).unit, 'cm');
    // With no preference, the stored scale as it is.
    setPreferredLengthUnit(null);
    assert.deepEqual(store.scaleFor(0), metres);
  } finally {
    setPreferredLengthUnit(null);
    await store.destroy();
  }
});
