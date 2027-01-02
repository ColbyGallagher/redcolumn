import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { olderSharing } from './olderSharing.ts';

const kept = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  },
});
beforeEach(() => kept.clear());
const keep = (key: string, value: unknown) => kept.set(key, JSON.stringify(value));

test('where hosting is not offered nothing changes, whatever is kept here', () => {
  assert.deepEqual(olderSharing(false), { sessions: 'as-before', projects: 'as-before' });
});

test('where hosting is offered, somebody with neither is shown neither', () => {
  assert.deepEqual(olderSharing(true), { sessions: 'hidden', projects: 'hidden' });
});

test('a session joined before, even one left or taken off the list, keeps the sessions panel', () => {
  keep('nb.studio.recent', [{ backend: 'folder', id: 's1', name: 'Alpha', joinedAt: 1, removed: true }]);
  assert.deepEqual(olderSharing(true), { sessions: 'older', projects: 'hidden' });
});

test('a session of a kind no longer offered does not count', () => {
  keep('nb.studio.recent', [{ backend: 'server', id: 's1', name: 'Alpha', joinedAt: 1 }]);
  assert.equal(olderSharing(true).sessions, 'hidden');
});

test('a folder Project opened before, a library file from one or a change waiting keeps them', () => {
  for (const [key, value] of [
    ['nb.projects.known', [{ id: 'p1', name: 'Alpha' }]],
    ['nb.projects.links', { lib1: { projectId: 'p1', fileId: 'f1', rev: 1, name: 'a.pdf' } }],
    ['nb.projects.queue', [{ id: 'q1', kind: 'note' }]],
  ] as const) {
    kept.clear();
    keep(key, value);
    assert.deepEqual(olderSharing(true), { sessions: 'hidden', projects: 'older' }, key);
  }
});
