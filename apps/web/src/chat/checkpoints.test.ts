import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_STYLES, MarkupStore, type Markup } from '@nb/markup';
import { AutoCheckpointPolicy, CheckpointStore, diffAgainst, indexedDbBackend, memoryBackend, restoreCheckpoint } from './checkpoints.ts';

function rect(id: string, extra: Partial<Markup> = {}): Markup {
  return { id, type: 'rect', pageIndex: 0, points: [[0, 0], [10, 10]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'A', createdAt: 1, modifiedAt: 1, ...extra };
}

function clock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function ids() {
  let n = 0;
  return () => `cp${++n}`;
}

test('capture keeps checkpoints newest first and skips one identical to the newest', async () => {
  const c = clock();
  const store = new CheckpointStore(memoryBackend(), {}, c.now, ids());
  assert.ok(await store.capture('doc', [rect('a')], 'open', 'Opened'));
  c.advance(10);
  // Same markups, keys in another order and a new modifiedAt-free copy: still identical.
  assert.equal(await store.capture('doc', [{ ...rect('a') }], 'you', 'Edit'), null);
  c.advance(10);
  assert.ok(await store.capture('doc', [rect('a'), rect('b')], 'assistant', 'Glean'));
  const list = await store.list('doc');
  assert.deepEqual(list.map((x) => [x.id, x.by, x.count]), [['cp2', 'assistant', 2], ['cp1', 'open', 1]]);
  assert.deepEqual(await store.list('other'), []);
});

test('capture prunes the oldest beyond the count limit', async () => {
  const c = clock();
  const store = new CheckpointStore(memoryBackend(), { maxPerDocument: 3 }, c.now, ids());
  for (let i = 1; i <= 5; i++) {
    c.advance(1);
    await store.capture('doc', Array.from({ length: i }, (_, k) => rect(`m${k}`)), 'you', `Edit ${i}`);
  }
  assert.deepEqual((await store.list('doc')).map((x) => x.label), ['Edit 5', 'Edit 4', 'Edit 3']);
});

test('capture prunes the oldest beyond the byte limit, but always keeps the newest', async () => {
  const c = clock();
  const one = (await new CheckpointStore(memoryBackend()).capture('x', [rect('a', { subject: 'A' })], 'you', ''))!.bytes;
  // Room for two single-markup checkpoints, not three.
  const store = new CheckpointStore(memoryBackend(), { maxBytesPerDocument: one * 2 + 1 }, c.now, ids());
  for (const s of ['A', 'B', 'C']) {
    c.advance(1);
    await store.capture('doc', [rect('a', { subject: s })], 'you', s);
  }
  assert.deepEqual((await store.list('doc')).map((x) => x.label), ['C', 'B']);
  const tiny = new CheckpointStore(memoryBackend(), { maxBytesPerDocument: 1 }, c.now, ids());
  await tiny.capture('doc', [rect('a')], 'you', 'only');
  assert.deepEqual((await tiny.list('doc')).map((x) => x.label), ['only']);
});

test('onChange hears each new checkpoint', async () => {
  const store = new CheckpointStore(memoryBackend());
  const heard: string[] = [];
  const off = store.onChange((d) => heard.push(d));
  await store.capture('doc', [rect('a')], 'you', '');
  await store.capture('doc', [rect('a')], 'you', '');
  off();
  await store.capture('doc', [], 'you', '');
  assert.deepEqual(heard, ['doc']);
});

test('diffAgainst counts what restoring would bring back, remove and change', () => {
  const then = [rect('a'), rect('b', { subject: 'old' }), rect('c')];
  const now = [rect('b', { subject: 'new' }), rect('c', { modifiedAt: 50 }), rect('d'), rect('e')];
  // a comes back; d and e go; b changes; c differs only in its modifiedAt stamp.
  assert.deepEqual(diffAgainst(then, now), { added: 1, removed: 2, changed: 1 });
  assert.deepEqual(diffAgainst(now, now), { added: 0, removed: 0, changed: 0 });
});

test('a markup that came back with a new number is not "changed" (the store renumbers on add)', async () => {
  const store = await MarkupStore.open(`cp-seq-${Math.random()}`, { persist: false });
  store.add(rect('a'));
  const then = store.all();
  store.remove(['a']);
  store.add(then[0]!);
  assert.notEqual(store.get('a')!.seq, then[0]!.seq);
  assert.deepEqual(diffAgainst(then, store.all()), { added: 0, removed: 0, changed: 0 });
});

test('restoreCheckpoint makes the markups the checkpoint’s, as one undo step', async () => {
  const store = await MarkupStore.open(`checkpoints-${Math.random()}`, { persist: false });
  store.add(rect('a'));
  store.add(rect('b', { subject: 'old', comment: 'keep?' }));
  store.checkpoint();
  const cp = { markups: store.all() };
  store.remove(['a']);
  store.update('b', { subject: 'new', comment: undefined, layer: 'L' });
  store.add(rect('c'));
  store.checkpoint();
  const before = store.all().map((m) => m.id).sort();
  assert.deepEqual(restoreCheckpoint(store, cp), { added: 1, removed: 1, changed: 1 });
  assert.deepEqual(store.all().map((m) => m.id).sort(), ['a', 'b']);
  const b = store.get('b')!;
  assert.equal(b.subject, 'old');
  assert.equal(b.comment, 'keep?');
  assert.equal(b.layer, undefined);
  assert.deepEqual(store.undo(), { ok: true });
  assert.deepEqual(store.all().map((m) => m.id).sort(), before);
  assert.equal(store.get('b')!.subject, 'new');
});

test('restoreCheckpoint refuses a read-only document', () => {
  const ro = { readOnly: true, all: () => [], get: () => undefined, add() {}, update() {}, remove() {}, batch(fn: () => void) { fn(); }, checkpoint() {} };
  assert.throws(() => restoreCheckpoint(ro, { markups: [] }), /read-only/);
});

test('AutoCheckpointPolicy: big moments are now, small edits wait for the count or for the person to stop', () => {
  const p = new AutoCheckpointPolicy(() => ({ editCount: 5, bulkCount: 20, deleteCount: 3 }));
  assert.equal(p.settle(), false, 'nothing pending');
  assert.equal(p.noteEdit(1, 'edit'), 'later');
  assert.equal(p.settle(), true, 'one edit waits until the person stops');
  p.taken();
  assert.equal(p.settle(), false, 'nothing pending since');
  assert.equal(p.noteEdit(2, 'delete'), 'later', 'two deletions are small');
  assert.equal(p.noteEdit(3, 'delete'), 'now', 'three are not');
  p.taken();
  assert.equal(p.noteEdit(1, 'bulk'), 'now');
  p.taken();
  assert.equal(p.noteEdit(0, 'assistant'), 'now', 'an assistant message ends');
  p.taken();
  for (let i = 0; i < 4; i++) assert.equal(p.noteEdit(1, 'edit'), 'later');
  assert.equal(p.noteEdit(1, 'edit'), 'now', 'the fifth changed markup');
  p.taken();
  assert.equal(p.noteEdit(0, 'edit'), 'later');
  assert.equal(p.settle(), false, 'an edit that changed nothing is not pending');
});

test('AutoCheckpointPolicy: the thresholds are read at each change, so a changed preference applies at once', () => {
  const t = { editCount: 10, bulkCount: 20, deleteCount: 3 };
  const p = new AutoCheckpointPolicy(() => t);
  assert.equal(p.kindOf(19, 0), 'edit');
  assert.equal(p.kindOf(20, 0), 'bulk');
  assert.equal(p.kindOf(4, 3), 'delete');
  assert.equal(p.kindOf(4, 2), 'edit');
  assert.equal(p.noteEdit(2, 'edit'), 'later', '2 of 10');
  t.editCount = 2;
  t.bulkCount = 5;
  t.deleteCount = 1;
  assert.equal(p.noteEdit(1, 'edit'), 'now', '3 changed markups is past an edit count of 2');
  p.taken();
  assert.equal(p.kindOf(5, 0), 'bulk');
  assert.equal(p.kindOf(2, 1), 'delete');
  assert.equal(p.noteEdit(1, 'delete'), 'now', 'one deletion is a big delete at a delete count of 1');
});

test('CheckpointStore: a limits function is read at each capture (a cap of 2 keeps 2)', async () => {
  const c = clock();
  const limits = { maxPerDocument: 60, maxBytesPerDocument: 25 * 1024 * 1024 };
  const store = new CheckpointStore(memoryBackend(), () => limits, c.now, ids());
  for (let i = 1; i <= 4; i++) {
    c.advance(1);
    await store.capture('doc', Array.from({ length: i }, (_, k) => rect(`m${k}`)), 'you', `Edit ${i}`);
  }
  assert.equal((await store.list('doc')).length, 4);
  limits.maxPerDocument = 2;
  c.advance(1);
  await store.capture('doc', Array.from({ length: 5 }, (_, k) => rect(`m${k}`)), 'you', 'Edit 5');
  assert.deepEqual((await store.list('doc')).map((x) => x.label), ['Edit 5', 'Edit 4']);
});

test('indexedDbBackend falls back to memory where IndexedDB is missing', async () => {
  assert.equal(typeof indexedDB, 'undefined');
  const store = new CheckpointStore(indexedDbBackend(), {}, () => 1, ids());
  await store.capture('doc', [rect('a')], 'you', 'one');
  assert.deepEqual((await store.list('doc')).map((x) => x.label), ['one']);
});
