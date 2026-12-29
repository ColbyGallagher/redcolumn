import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HeldDocuments } from './heldDocuments.ts';
import { watchOnlyCopy } from './onlyCopy.ts';
import type { ReviewDocument } from './ReviewDocument.ts';

function emitter() {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    emit: () => [...listeners].forEach((listener) => listener()),
    get size() {
      return listeners.size;
    },
  };
}

function document(onlyCopy = false) {
  const changes = emitter();
  const sync = emitter();
  return { holdsOnlyCopy: onlyCopy, subscribe: changes.subscribe, sync, changes };
}

test('says whether an open document or a held one has changes that are nowhere else', () => {
  const doc = document();
  const held = { holdsChanges: false, ...emitter() };
  const said: boolean[] = [];
  const stop = watchOnlyCopy([doc], held, (on) => said.push(on));
  assert.deepEqual(said, [false]);
  doc.holdsOnlyCopy = true;
  doc.sync.emit();
  doc.changes.emit();
  assert.deepEqual(said, [false, true], 'each change is said once');
  doc.holdsOnlyCopy = false;
  doc.changes.emit();
  held.holdsChanges = true;
  held.emit();
  assert.deepEqual(said, [false, true, false, true]);
  stop();
  assert.equal(doc.sync.size + doc.changes.size + held.size, 0);
});

test('held documents tell when one is taken in and when it is let go', async () => {
  const sync = { ...emitter(), connection: 'connected', pendingCount: 1, inbox: [] };
  const doc = {
    key: 'k',
    sessionEnded: true,
    sync,
    endSession: () => undefined,
    wouldLoseChanges: async () => true,
    destroy: async () => undefined,
  } as unknown as ReviewDocument;
  const held = new HeldDocuments();
  const said: boolean[] = [];
  held.subscribe(() => said.push(held.holdsChanges));
  assert.equal(await held.retire(doc), 'held');
  assert.deepEqual(said, [true]);
  held.take('k');
  assert.deepEqual(said, [true, false]);
});
