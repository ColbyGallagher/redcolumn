import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addCustomColor, addRecentColor, cleanRecentColors, cleanSavedColors, clearSlot, dropOnSlot, savedSlots, SAVED_COLOR_SLOTS, cleanCustomColors, parseHex, HEX_COLOR, MAX_CUSTOM_COLORS, removeCustomColor } from './customColors.ts';

test('a new custom color goes first, lower-cased', () => {
  assert.deepEqual(addCustomColor(['#111111'], '#ABCDEF'), ['#abcdef', '#111111']);
});

test('a repeated custom color moves to the front instead of doubling up', () => {
  assert.deepEqual(addCustomColor(['#111111', '#222222', '#333333'], '#222222'), ['#222222', '#111111', '#333333']);
  assert.deepEqual(addCustomColor(['#aaaaaa', '#bbbbbb'], '#AAAAAA'), ['#aaaaaa', '#bbbbbb']);
});

test('the custom list keeps only the newest ten', () => {
  let list: string[] = [];
  for (let i = 0; i < 12; i++) list = addCustomColor(list, `#0000${i.toString(16).padStart(2, '0')}`);
  assert.equal(list.length, MAX_CUSTOM_COLORS);
  assert.equal(list[0], '#00000b');
  assert.ok(!list.includes('#000000'));
});

test('removing a custom color leaves the rest in order', () => {
  assert.deepEqual(removeCustomColor(['#111111', '#222222', '#333333'], '#222222'), ['#111111', '#333333']);
});

test('the hex field takes only #rrggbb', () => {
  assert.ok(HEX_COLOR.test('#a1B2c3'));
  for (const bad of ['a1b2c3', '#abc', '#12345g', '#1234567', '']) assert.ok(!HEX_COLOR.test(bad), bad);
});

test('a saved customColors value is cleaned: junk is dropped, a missing one stays missing', () => {
  assert.equal(cleanCustomColors(undefined), undefined);
  assert.equal(cleanCustomColors('#ff0000'), undefined);
  assert.deepEqual(cleanCustomColors([123, 'url(https://x.example/a)', '#FF0000', '#ff0000', null, '#00ff00']), ['#ff0000', '#00ff00']);
  assert.equal(cleanCustomColors(Array.from({ length: 15 }, (_, i) => `#0000${i.toString(16).padStart(2, '0')}`))!.length, MAX_CUSTOM_COLORS);
});

test('the hex field takes pasted spaces and a missing #', () => {
  assert.equal(parseHex(' #123456 '), '#123456');
  assert.equal(parseHex('ABCDEF'), '#abcdef');
  assert.equal(parseHex('#12345'), null);
  assert.equal(parseHex(''), null);
});

test('recent colours keep one row, newest first, without repeats', () => {
  assert.deepEqual(addRecentColor(['#111111', '#222222'], '#222222'), ['#222222', '#111111']);
  const six = ['#000001', '#000002', '#000003', '#000004', '#000005'].reduce((l, c) => addRecentColor(l, c), [] as string[]);
  assert.deepEqual(addRecentColor(six, '#00000a'), ['#00000a', '#000005', '#000004', '#000003', '#000002']);
});

test('saved colours always have twenty slots', () => {
  assert.equal(savedSlots(undefined).length, SAVED_COLOR_SLOTS);
  assert.equal(savedSlots(['#111111']).length, SAVED_COLOR_SLOTS);
  assert.equal(savedSlots(['#111111'])[0], '#111111');
});

test('dropping a recent colour fills the slot and does not keep it twice', () => {
  const start = dropOnSlot(undefined, 3, '#ABCDEF');
  assert.equal(start[3], '#abcdef');
  const moved = dropOnSlot(start, 7, '#abcdef');
  assert.equal(moved[7], '#abcdef');
  assert.equal(moved[3], null);
});

test('dragging a saved colour onto another slot swaps them', () => {
  let l = dropOnSlot(undefined, 0, '#111111');
  l = dropOnSlot(l, 1, '#222222');
  const swapped = dropOnSlot(l, 1, '#111111', 0);
  assert.equal(swapped[0], '#222222');
  assert.equal(swapped[1], '#111111');
  assert.equal(dropOnSlot(l, 99, '#333333').length, SAVED_COLOR_SLOTS);
});

test('a saved colour can be cleared', () => {
  assert.equal(clearSlot(dropOnSlot(undefined, 2, '#111111'), 2)[2], null);
});

test('saved and recent colours from a file are cleaned', () => {
  assert.equal(cleanSavedColors(undefined), undefined);
  assert.deepEqual(cleanSavedColors(['#ABCDEF', 'red', 5])!.slice(0, 3), ['#abcdef', null, null]);
  assert.deepEqual(cleanRecentColors(['#ABCDEF', 'x', '#abcdef', '#123456']), ['#abcdef', '#123456']);
});
