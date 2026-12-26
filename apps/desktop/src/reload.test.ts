import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reloadPages, type ReloadPage } from './reload.ts';

type Navigation = { isMainFrame: boolean; isSameDocument: boolean };

function page() {
  const listeners = new Set<(details: Navigation) => void>();
  const p = {
    reloads: 0,
    on: (_event: 'did-start-navigation', listener: (details: Navigation) => void) => void listeners.add(listener),
    off: (_event: 'did-start-navigation', listener: (details: Navigation) => void) => void listeners.delete(listener),
    reload: () => void p.reloads++,
    navigate: (details: Partial<Navigation> = {}) => {
      for (const listener of [...listeners]) listener({ isMainFrame: true, isSameDocument: false, ...details });
    },
  };
  return p satisfies ReloadPage;
}

test('what the old pages could connect to is forgotten only once every page is really loading again', () => {
  const [first, second] = [page(), page()];
  let forgotten = 0;
  reloadPages([first, second], () => forgotten++);
  assert.deepEqual([first.reloads, second.reloads, forgotten], [1, 1, 0]);
  first.navigate({ isMainFrame: false });
  first.navigate({ isSameDocument: true });
  first.navigate();
  first.navigate();
  // The second page stopped its reload.
  assert.equal(forgotten, 0);
  second.navigate();
  assert.equal(forgotten, 1);
});

test('a page that stopped an earlier reload does not count for the next', () => {
  const [first, second] = [page(), page()];
  let forgotten = 0;
  reloadPages([first, second], () => forgotten++);
  first.navigate();
  reloadPages([first, second], () => forgotten++);
  second.navigate();
  assert.equal(forgotten, 0);
  first.navigate();
  assert.equal(forgotten, 1);
});
