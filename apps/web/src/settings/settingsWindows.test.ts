import assert from 'node:assert/strict';
import test from 'node:test';

// settings.ts reads localStorage and listens to the window when it loads.
(globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => assert.fail('written back') };
const window = new EventTarget();
(globalThis as { window?: unknown }).window = window;

const { settings } = await import('./settings.ts');

const written = (key: string, newValue: string | null) => window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }));

test('takes up the cursor choices made in another window, and nothing else of theirs', () => {
  let told = 0;
  settings.subscribe(() => told++);
  const gridSize = settings.get().gridSize;
  written('nb.settings', JSON.stringify({ showMyCursor: false, showOtherCursors: false, gridSize: gridSize + 1 }));
  assert.deepEqual([settings.get().showMyCursor, settings.get().showOtherCursors, settings.get().gridSize, told], [false, false, gridSize, 1]);
  written('nb.settings', JSON.stringify({ showMyCursor: false, showOtherCursors: false }));
  written('nb.other', JSON.stringify({ showMyCursor: true }));
  written('nb.settings', 'not settings');
  written('nb.settings', null);
  assert.deepEqual([settings.get().showMyCursor, told], [false, 1]);
});
