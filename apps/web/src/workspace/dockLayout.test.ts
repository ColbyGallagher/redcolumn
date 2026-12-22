import { test } from 'node:test';
import assert from 'node:assert/strict';
import { belowStack, dockAllOn, emptyDock, findPanel, legacyFields, migrateDock, movePanel, normalizeDock, panelWindowName, parseDock, resetDock, resetOrder, resizeStack, setActive, shiftPanel, spotOf, moveToSpot, setCollapsed, setFloating, STACK_SIZE, type DockLayout } from './dockLayout.ts';

const KNOWN = ['files', 'pages', 'bookmarks', 'properties', 'measurements', 'markups', 'model3dProps'];
const RIGHT = ['model3dProps'];

/** The standard tree: everything on the left in order, Markups at the bottom, 3D properties on the right. */
const start = (): DockLayout => migrateDock({}, KNOWN, RIGHT);

test('a profile with no tree gets the standard one', () => {
  const d = start();
  assert.deepEqual(d.left, [{ tabs: ['files', 'pages', 'bookmarks', 'properties', 'measurements'], active: 'files' }]);
  assert.deepEqual(d.right, [{ tabs: ['model3dProps'], active: 'model3dProps' }]);
  assert.deepEqual(d.bottom, [{ tabs: ['markups'], active: 'markups' }]);
  assert.deepEqual(d.floating, []);
});

test('an old profile keeps its rail order, its right-hand panels and a docked Markups list', () => {
  const d = migrateDock({ panelOrder: ['measurements', 'files'], rightPanels: ['pages', 'markups'], markupsDocked: true }, KNOWN, RIGHT);
  // Listed panels first in their saved order, then the rest in the standard order, split by side.
  assert.deepEqual(d.left[0]!.tabs, ['measurements', 'files', 'bookmarks', 'properties', 'model3dProps']);
  assert.deepEqual(d.right[0]!.tabs, ['pages', 'markups']);
  assert.deepEqual(d.bottom[0]!.tabs, []);
});

test('an old profile with the Markups list not docked keeps it at the bottom even if listed on the right', () => {
  const d = migrateDock({ rightPanels: ['markups'], markupsDocked: false }, KNOWN, RIGHT);
  assert.deepEqual(d.bottom[0]!.tabs, ['markups']);
  assert.equal(findPanel(d, 'markups')?.zone, 'bottom');
});

test('the older fields are worked out from the tree', () => {
  let d = start();
  d = movePanel(d, 'pages', { zone: 'right', stack: 0 });
  d = movePanel(d, 'markups', { zone: 'left', stack: 0, before: 'files' });
  d = movePanel(d, 'bookmarks', { zone: 'right', stack: 'new' });
  assert.deepEqual(legacyFields(d), {
    panelOrder: ['markups', 'files', 'properties', 'measurements', 'model3dProps', 'pages'],
    rightPanels: ['model3dProps', 'pages', 'bookmarks'],
    markupsDocked: true,
  });
  // And a tree migrated back from them gives the same rails.
  const again = migrateDock(legacyFields(d), KNOWN, RIGHT);
  assert.deepEqual(again.left[0]!.tabs, d.left[0]!.tabs);
});

test('moving a panel to the other side puts it at the end of that rail and shows it', () => {
  const d = movePanel(start(), 'properties', { zone: 'right' });
  assert.deepEqual(d.left[0]!.tabs, ['files', 'pages', 'bookmarks', 'measurements']);
  assert.deepEqual(d.right[0]!.tabs, ['model3dProps', 'properties']);
  assert.equal(d.right[0]!.active, 'properties');
});

test('moving a panel before another reorders the rail', () => {
  const d = movePanel(start(), 'measurements', { zone: 'left', before: 'pages' });
  assert.deepEqual(d.left[0]!.tabs, ['files', 'measurements', 'pages', 'bookmarks', 'properties']);
  // Before itself: nothing changes.
  assert.equal(movePanel(d, 'pages', { zone: 'left', before: 'pages' }), d);
});

test('docking panels in the bottom dock stacks them as tabs beside the Markups list', () => {
  let d = movePanel(start(), 'measurements', { zone: 'bottom' });
  d = movePanel(d, 'pages', { zone: 'bottom', before: 'markups' });
  assert.deepEqual(d.bottom, [{ tabs: ['pages', 'markups', 'measurements'], active: 'pages' }]);
  assert.deepEqual(d.left[0]!.tabs, ['files', 'bookmarks', 'properties']);
  // The bottom has one stack: asking for a new one there joins the same tabs.
  d = movePanel(d, 'files', { zone: 'bottom', stack: 'new' });
  assert.equal(d.bottom.length, 1);
  assert.deepEqual(d.bottom[0]!.tabs, ['pages', 'markups', 'measurements', 'files']);
});

test('a new stack below the main panel holds tabs of its own and goes when emptied', () => {
  let d = movePanel(start(), 'properties', { zone: 'left', stack: 'new' });
  assert.equal(d.left.length, 2);
  assert.deepEqual(d.left[1], { tabs: ['properties'], active: 'properties', size: STACK_SIZE.initial });
  d = movePanel(d, 'measurements', { zone: 'left', stack: 1 });
  assert.deepEqual(d.left[1]!.tabs, ['properties', 'measurements']);
  assert.equal(d.left[1]!.active, 'measurements');
  // Taking the shown tab out shows the one in its place.
  d = movePanel(d, 'measurements', { zone: 'right' });
  assert.equal(d.left[1]!.active, 'properties');
  d = movePanel(d, 'properties', { zone: 'left', stack: 0 });
  assert.equal(d.left.length, 1);
  assert.deepEqual(d.left[0]!.tabs, ['files', 'pages', 'bookmarks', 'properties']);
});

test('moving the only tab of a stack into a later stack lands in that stack, which moved up', () => {
  let d = movePanel(start(), 'pages', { zone: 'left', stack: 'new' });
  d = movePanel(d, 'bookmarks', { zone: 'left', stack: 'new' });
  assert.equal(d.left.length, 3);
  d = movePanel(d, 'pages', { zone: 'left', stack: 2 });
  assert.equal(d.left.length, 2);
  assert.deepEqual(d.left[1]!.tabs, ['bookmarks', 'pages']);
});

test('active, collapsed and size of a stack', () => {
  let d = movePanel(start(), 'pages', { zone: 'left', stack: 'new' });
  d = movePanel(d, 'bookmarks', { zone: 'left', stack: 1 });
  d = setActive(d, 'pages');
  assert.equal(d.left[1]!.active, 'pages');
  d = setCollapsed(d, 'left', 1, true);
  assert.equal(d.left[1]!.collapsed, true);
  // Showing a tab unfolds its stack.
  d = setActive(d, 'bookmarks');
  assert.equal(d.left[1]!.collapsed, undefined);
  d = resizeStack(d, 'left', 1, 0.6);
  assert.equal(d.left[1]!.size, 0.6);
  assert.equal(resizeStack(d, 'left', 1, 5).left[1]!.size, STACK_SIZE.max);
  assert.equal(resizeStack(d, 'left', 1, 0).left[1]!.size, STACK_SIZE.min);
  // The main stack follows the window, not a share.
  assert.equal(resizeStack(d, 'left', 0, 0.5), d);
  // Unknown panels and stacks change nothing.
  assert.equal(setActive(d, 'nope'), d);
  assert.equal(setCollapsed(d, 'left', 7, true), d);
});

test('a floating panel keeps its place and comes back to it', () => {
  let d = setFloating(start(), 'properties', true);
  assert.deepEqual(d.floating, ['properties']);
  assert.equal(findPanel(d, 'properties')?.zone, 'left');
  assert.equal(setFloating(d, 'properties', true), d);
  d = setFloating(d, 'properties', false);
  assert.deepEqual(d.floating, []);
  // A panel the tree does not have cannot float.
  assert.equal(setFloating(start(), 'nope', true).floating.length, 0);
});

test('Dock All Panels on the Left takes the right side and the stacks below, and leaves the bottom', () => {
  let d = movePanel(start(), 'pages', { zone: 'left', stack: 'new' });
  d = movePanel(d, 'files', { zone: 'right' });
  d = dockAllOn(d, 'left');
  assert.equal(d.left.length, 1);
  assert.deepEqual(d.left[0]!.tabs, ['bookmarks', 'properties', 'measurements', 'pages', 'model3dProps', 'files']);
  assert.deepEqual(d.right[0]!.tabs, []);
  assert.deepEqual(d.bottom[0]!.tabs, ['markups']);
});

test('normalizing drops unknown and repeated panels, empty stacks and junk, and adds missing panels where they start', () => {
  const raw = {
    version: 1,
    left: [{ tabs: ['files', 'ghost', 'files', 7] }, { tabs: [] }, { tabs: ['pages'], size: 9, active: 'bogus', collapsed: 'yes' }],
    right: 'junk',
    bottom: [{ tabs: ['markups'] }, { tabs: ['bookmarks'] }],
    floating: ['pages', 'ghost', 'pages'],
  } as unknown as DockLayout;
  const d = normalizeDock(raw, KNOWN, RIGHT);
  assert.deepEqual(d.left, [
    { tabs: ['files', 'properties', 'measurements'], active: 'files' },
    { tabs: ['pages'], active: 'pages', size: STACK_SIZE.max },
  ]);
  assert.deepEqual(d.right, [{ tabs: ['model3dProps'], active: 'model3dProps' }]);
  assert.deepEqual(d.bottom, [{ tabs: ['markups', 'bookmarks'], active: 'markups' }]);
  assert.deepEqual(d.floating, ['pages']);
});

test('parsing a stored tree: a good one round trips, anything else is not a tree', () => {
  let d = movePanel(start(), 'pages', { zone: 'bottom' });
  d = setFloating(d, 'files', true);
  assert.deepEqual(parseDock(JSON.parse(JSON.stringify(d)), KNOWN, RIGHT), d);
  assert.equal(parseDock(null, KNOWN), null);
  assert.equal(parseDock([], KNOWN), null);
  assert.equal(parseDock({ version: 2, left: [] }, KNOWN), null);
  assert.equal(parseDock('x', KNOWN), null);
});

test('a panel added to the app since the tree was saved joins the rail it starts on', () => {
  const saved = migrateDock({}, ['files', 'pages'], []);
  const d = parseDock(JSON.parse(JSON.stringify(saved)), [...KNOWN], RIGHT)!;
  assert.deepEqual(d.left[0]!.tabs, ['files', 'pages', 'bookmarks', 'properties', 'measurements']);
  assert.deepEqual(d.right[0]!.tabs, ['model3dProps']);
  assert.deepEqual(d.bottom[0]!.tabs, ['markups']);
});

test('Reset Layout keeps sides, ends stacks and windows, and sends bottom panels home', () => {
  let d = movePanel(start(), 'pages', { zone: 'right' });
  d = movePanel(d, 'bookmarks', { zone: 'left', stack: 'new' });
  d = movePanel(d, 'measurements', { zone: 'bottom' });
  d = movePanel(d, 'files', { zone: 'left', before: 'properties' });
  d = setFloating(d, 'properties', true);
  const r = resetDock(d, KNOWN, RIGHT);
  assert.deepEqual(r.left, [{ tabs: ['files', 'bookmarks', 'properties', 'measurements'], active: 'files' }]);
  assert.deepEqual(r.right, [{ tabs: ['pages', 'model3dProps'], active: 'pages' }]);
  assert.deepEqual(r.bottom, [{ tabs: ['markups'], active: 'markups' }]);
  assert.deepEqual(r.floating, []);
});

test('Reset Panel Order puts each stack in the standard order and leaves every panel where it is docked', () => {
  let d = movePanel(start(), 'measurements', { zone: 'left', before: 'files' });
  d = movePanel(d, 'pages', { zone: 'right', before: 'model3dProps' });
  d = movePanel(d, 'bookmarks', { zone: 'bottom', before: 'markups' });
  const r = resetOrder(d, KNOWN);
  assert.deepEqual(r.left[0]!.tabs, ['files', 'properties', 'measurements']);
  assert.deepEqual(r.right[0]!.tabs, ['pages', 'model3dProps']);
  assert.deepEqual(r.bottom[0]!.tabs, ['bookmarks', 'markups']);
});

test('Arrange Panels: each panel names its spot, and moving to a spot puts it there', () => {
  let d = start();
  assert.equal(spotOf(d, 'pages'), 'left');
  assert.equal(spotOf(d, 'markups'), 'bottom');
  assert.equal(spotOf(d, 'model3dProps'), 'right');
  assert.equal(spotOf(d, 'ghost'), null);
  d = moveToSpot(d, 'pages', 'belowRight');
  assert.equal(spotOf(d, 'pages'), 'belowRight');
  assert.deepEqual(d.right[1]!.tabs, ['pages']);
  // Already there: nothing changes (no second stack).
  assert.equal(moveToSpot(d, 'pages', 'belowRight'), d);
  // A second panel stacked below the right joins the same stack as a tab.
  d = moveToSpot(d, 'bookmarks', 'belowRight');
  assert.equal(d.right.length, 2);
  assert.deepEqual(d.right[1]!.tabs, ['pages', 'bookmarks']);
  assert.equal(belowStack(d, 'right'), 1);
  assert.equal(belowStack(d, 'left'), 'new');
  d = moveToSpot(d, 'bookmarks', 'left');
  d = moveToSpot(d, 'pages', 'bottom');
  assert.deepEqual(d.bottom[0]!.tabs, ['markups', 'pages']);
  assert.equal(d.right.length, 1);
  d = moveToSpot(d, 'pages', 'left');
  // Each panel that came back joined the end of the rail.
  assert.deepEqual(d.left[0]!.tabs, ['files', 'properties', 'measurements', 'bookmarks', 'pages']);
});

test('shifting a panel along its stack stops at the ends', () => {
  let d = shiftPanel(start(), 'pages', -1);
  assert.deepEqual(d.left[0]!.tabs, ['pages', 'files', 'bookmarks', 'properties', 'measurements']);
  assert.equal(shiftPanel(d, 'pages', -1), d);
  d = shiftPanel(d, 'measurements', 1);
  assert.equal(d.left[0]!.tabs.at(-1), 'measurements');
  assert.equal(shiftPanel(d, 'ghost', 1), d);
});

test('an empty tree is valid', () => {
  const d = emptyDock();
  assert.deepEqual(normalizeDock(d, []), d);
});

test('window names are lower-case letters and hyphens, one per panel', () => {
  const names = KNOWN.map(panelWindowName);
  for (const n of names) assert.match(n, /^redcolumn-[a-z-]+$/);
  assert.equal(new Set(names).size, names.length);
  assert.equal(panelWindowName('model3dProps'), 'redcolumn-panel-model-three-d-props');
  assert.equal(panelWindowName('markups'), 'redcolumn-panel-markups');
});

test('moving an unknown panel returns the layout unchanged and does not add it', () => {
  const d = start();
  const snapshot = structuredClone(d);
  assert.equal(movePanel(d, 'ghost', { zone: 'left' }), d);
  assert.equal(movePanel(d, 'ghost', { zone: 'right', stack: 'new' }), d);
  assert.equal(moveToSpot(d, 'ghost', 'bottom'), d);
  assert.equal(moveToSpot(d, 'ghost', 'belowLeft'), d);
  assert.deepEqual(d, snapshot);
});

test('a normal move leaves the layout it started from untouched', () => {
  const d = start();
  const snapshot = structuredClone(d);
  const next = movePanel(d, 'pages', { zone: 'right', stack: 0 });
  assert.notEqual(next, d);
  assert.deepEqual(d, snapshot);
  assert.deepEqual(moveToSpot(d, 'files', 'bottom').bottom[0]!.tabs, ['markups', 'files']);
  assert.deepEqual(d, snapshot);
});

test('moving the only tab of a lower stack onto its own stack changes nothing', () => {
  let d = start();
  d = movePanel(d, 'bookmarks', { zone: 'left', stack: 'new' });
  d = movePanel(d, 'properties', { zone: 'left', stack: 'new' });
  assert.deepEqual(d.left.map((s) => s.tabs.length), [3, 1, 1]);
  const before = structuredClone(d);
  const same = movePanel(d, 'properties', { zone: 'left', stack: 2 });
  assert.equal(same, d);
  assert.deepEqual(same, before);
  const mid = movePanel(d, 'bookmarks', { zone: 'left', stack: 1 });
  assert.deepEqual(mid, before);
});
