import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTabShown, addCommand, arrangeSlots, cleanCommands, DEFAULT_QUICK_ACCESS, emptyRibbon, moveGroup, moveItem, orderGroups, parseRibbon, quickAccessCustomized, quickAccessOf, removeCommand, ribbonCustomized, ribbonOf, setGroupShown, setTabCommands, MAX_LIST_LENGTH, MAX_TABS, own, usableCommands, validSelection } from './toolbarLayout.ts';

test('adding a command puts it at the end, or where asked, and never twice', () => {
  assert.deepEqual(addCommand(['a', 'b'], 'c'), ['a', 'b', 'c']);
  assert.deepEqual(addCommand(['a', 'b'], 'c', 0), ['c', 'a', 'b']);
  assert.deepEqual(addCommand(['a', 'b'], 'c', 1), ['a', 'c', 'b']);
  assert.deepEqual(addCommand(['a', 'b'], 'c', 99), ['a', 'b', 'c']);
  assert.deepEqual(addCommand(['a', 'b'], 'a', 2), ['a', 'b']);
});

test('removing a command', () => {
  assert.deepEqual(removeCommand(['a', 'b', 'c'], 'b'), ['a', 'c']);
  assert.deepEqual(removeCommand(['a'], 'x'), ['a']);
});

test('moving an item along stops at the ends', () => {
  assert.deepEqual(moveItem(['a', 'b', 'c'], 'c', -1), ['a', 'c', 'b']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 'a', 1), ['b', 'a', 'c']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 'a', -1), ['a', 'b', 'c']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 'b', 5), ['a', 'c', 'b']);
  assert.deepEqual(moveItem(['a', 'b'], 'x', 1), ['a', 'b']);
});

test('a stored command list keeps strings once, and only known commands when asked', () => {
  assert.deepEqual(cleanCommands(['a', 'a', 3, '', null, 'b']), ['a', 'b']);
  assert.deepEqual(cleanCommands('a'), []);
  assert.deepEqual(cleanCommands(['a', 'gone', 'b'], (id) => id !== 'gone'), ['a', 'b']);
});

test('group order: saved groups first, new groups after in their own order, gone groups dropped', () => {
  const ids = ['Clipboard', 'History', 'Select', 'Quick Tools'];
  assert.deepEqual(orderGroups(ids, undefined), ids);
  assert.deepEqual(orderGroups(ids, ['Select', 'Gone', 'Clipboard']), ['Select', 'Clipboard', 'History', 'Quick Tools']);
});

test('moving a group saves the whole order of the tab', () => {
  const ids = ['Clipboard', 'History', 'Select'];
  let r = moveGroup(emptyRibbon(), 'home', ids, 'Select', -1);
  assert.deepEqual(r.order.home, ['Clipboard', 'Select', 'History']);
  r = moveGroup(r, 'home', ids, 'Clipboard', 1);
  assert.deepEqual(r.order.home, ['Select', 'Clipboard', 'History']);
  assert.deepEqual(orderGroups(ids, r.order.home), ['Select', 'Clipboard', 'History']);
});

test('hiding and showing a group', () => {
  let r = setGroupShown(emptyRibbon(), 'home', 'Clipboard', false);
  assert.deepEqual(r.hidden, ['home/Clipboard']);
  r = setGroupShown(r, 'home', 'Clipboard', false);
  assert.deepEqual(r.hidden, ['home/Clipboard']);
  r = setGroupShown(r, 'home', 'Clipboard', true);
  assert.deepEqual(r.hidden, []);
});

test("a tab's added commands, and an emptied list leaves no entry", () => {
  let r = setTabCommands(emptyRibbon(), 'view', ['view.zoomIn']);
  assert.deepEqual(r.added, { view: ['view.zoomIn'] });
  assert.equal(ribbonCustomized(r), true);
  r = setTabCommands(r, 'view', []);
  assert.deepEqual(r.added, {});
  assert.equal(ribbonCustomized(r), false);
});

test('parsing keeps the well-formed parts of a stored arrangement', () => {
  const r = parseRibbon({ hidden: ['home/Clipboard', 4], order: { home: ['Select'], view: 'x', bad: [] }, added: [] });
  assert.deepEqual(r, { hidden: ['home/Clipboard'], order: { home: ['Select'] }, added: {} });
  assert.deepEqual(parseRibbon(null), emptyRibbon());
  assert.deepEqual(parseRibbon('x'), emptyRibbon());
  const full = { hidden: ['a/b'], order: { home: ['x', 'y'] }, added: { view: ['c'] } };
  assert.deepEqual(parseRibbon(JSON.parse(JSON.stringify(full))), full);
});

test('a profile from before keeps the groups Preferences hid; a profile with its own arrangement uses that', () => {
  assert.deepEqual(ribbonOf(undefined, ['home/Clipboard']), { hidden: ['home/Clipboard'], order: {}, added: {} });
  assert.deepEqual(ribbonOf({ hidden: [], order: {}, added: {} }, ['home/Clipboard']).hidden, []);
});

test('the Quick Access Toolbar: the default for old profiles, the saved list otherwise', () => {
  assert.deepEqual(quickAccessOf(undefined), [...DEFAULT_QUICK_ACCESS]);
  assert.deepEqual(quickAccessOf([]), []);
  assert.deepEqual(quickAccessOf(['edit.undo', 'edit.undo', 1]), ['edit.undo']);
  assert.equal(quickAccessCustomized(DEFAULT_QUICK_ACCESS), false);
  assert.equal(quickAccessCustomized([...DEFAULT_QUICK_ACCESS].reverse()), true);
  assert.equal(quickAccessCustomized([]), true);
});

test('arranging a tab: groups fill the group slots in the saved order, other items keep their place', () => {
  // Items: group A, a spacer, group B, group C.
  assert.deepEqual(arrangeSlots(['A', null, 'B', 'C'], ['C', 'A']), [3, 1, 0, 2]);
  assert.deepEqual(arrangeSlots(['A', null, 'B'], undefined), [0, 1, 2]);
});

test('a stored ribbon with prototype keys does not change any prototype and drops those keys', () => {
  const r = parseRibbon(JSON.parse('{"order":{"__proto__":["Clipboard"],"constructor":["x"],"home":["A"]},"added":{"__proto__":["file.save"],"prototype":["y"]}}'));
  assert.equal(Object.getPrototypeOf(r.order), Object.prototype);
  assert.equal(Object.getPrototypeOf(r.added), Object.prototype);
  assert.deepEqual(Object.keys(r.order), ['home']);
  assert.deepEqual(Object.keys(r.added), []);
  assert.equal(({} as Record<string, unknown>).Clipboard, undefined);
});

test('stored lists and tab tables are capped', () => {
  const many = Array.from({ length: MAX_LIST_LENGTH * 3 }, (_, i) => 'cmd.' + i);
  assert.equal(quickAccessOf(many).length, MAX_LIST_LENGTH);
  assert.equal(parseRibbon({ hidden: many }).hidden.length, MAX_LIST_LENGTH);
  assert.equal(parseRibbon({ added: { home: many } }).added.home!.length, MAX_LIST_LENGTH);
  const tabs = Object.fromEntries(Array.from({ length: MAX_TABS * 2 }, (_, i) => ['tab' + i, ['g']]));
  assert.equal(Object.keys(parseRibbon({ order: tabs }).order).length, MAX_TABS);
  assert.deepEqual(quickAccessOf(['x'.repeat(1000), 'ok']), ['ok']);
});

test('a value is looked up only on the map itself, not on Object.prototype', () => {
  const icons = { 'file.save': 'S' };
  assert.equal(own(icons, 'file.save'), 'S');
  assert.equal(own(icons, 'toString'), undefined);
  assert.equal(own(icons, 'constructor'), undefined);
  assert.equal(own(icons, '__proto__'), undefined);
});

test('My Commands lists only commands that exist and are not removed by policy', () => {
  const state: Record<string, { managed?: boolean }> = { 'file.save': {}, 'file.print': { managed: true } };
  const usable = (id: string) => Object.hasOwn(state, id) && !state[id]!.managed;
  assert.deepEqual(usableCommands(['removed.cmd', 'toString', 'file.print', 'file.save'], usable), ['file.save']);
  assert.deepEqual(usableCommands(['removed.cmd'], usable), []);
  assert.deepEqual(usableCommands(undefined, usable), []);
});

test('a list selection is kept only while the item is in the list', () => {
  assert.equal(validSelection('Clipboard', ['Clipboard', 'History']), 'Clipboard');
  assert.equal(validSelection('Clipboard', ['Draw']), '');
  assert.equal(validSelection('Clipboard', []), '');
  assert.equal(validSelection('', ['a']), '');
});

test('a tab is hidden by its id alone and shown again, leaving hidden groups as they are', () => {
  const start = { ...emptyRibbon(), hidden: ['home/Clipboard'] };
  const hidden = setTabShown(start, 'markup', false);
  assert.deepEqual(hidden.hidden, ['home/Clipboard', 'markup']);
  assert.deepEqual(setTabShown(hidden, 'markup', false).hidden, ['home/Clipboard', 'markup']);
  assert.deepEqual(setTabShown(hidden, 'markup', true).hidden, ['home/Clipboard']);
  assert.deepEqual(parseRibbon(hidden).hidden, ['home/Clipboard', 'markup']);
});
