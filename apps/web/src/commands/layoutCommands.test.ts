import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutCommands } from './layoutCommands.ts';

/** The layout commands for a view in state `s`, recording the `spread` calls they make. */
function commands(s: { columns: 1 | 2; cover: boolean; continuous: boolean }) {
  const calls: unknown[][] = [];
  const actions = { singlePage: () => calls.push(['singlePage']), continuous: () => calls.push(['continuous']), spread: (...args: unknown[]) => calls.push(args) };
  const cmds = new Map(layoutCommands(actions, { hasDocument: true, stitched: false, ...s }).map((c) => [c.id, c]));
  return { run: (id: string) => cmds.get(id)!.run(), checked: (id: string) => cmds.get(id)!.checked, calls };
}

// The page mode reaches the command table with the viewer's stats, a frame after the layout changes:
// Show Cover Page run straight after Side-by-Side (from Continuous) still sees Continuous, and used to
// turn the view back to Continuous Side-by-Side.
test('Show Cover Page turns the cover on or off without setting the page mode', () => {
  const on = commands({ columns: 2, cover: false, continuous: true });
  on.run('view.coverPage');
  assert.deepEqual(on.calls, [[2, true]]);
  const off = commands({ columns: 2, cover: true, continuous: false });
  off.run('view.coverPage');
  assert.deepEqual(off.calls, [[2, false]]);
});

test('each layout command sets the columns and page mode it names, keeping the cover', () => {
  const { run, calls } = commands({ columns: 2, cover: true, continuous: true });
  run('view.sideBySide');
  run('view.continuousSideBySide');
  run('view.singlePage');
  run('view.continuous');
  assert.deepEqual(calls, [
    [2, true, false],
    [2, true, true],
    [1, true, false],
    [1, true, true],
  ]);
});

test('with one column, Single Page and Continuous only change the page mode; the checked one matches the view', () => {
  const { run, calls, checked } = commands({ columns: 1, cover: false, continuous: true });
  run('view.singlePage');
  run('view.continuous');
  assert.deepEqual(calls, [['singlePage'], ['continuous']]);
  assert.equal(checked('view.continuous'), true);
  assert.equal(checked('view.singlePage'), false);
  assert.equal(checked('view.sideBySide'), false);
});
