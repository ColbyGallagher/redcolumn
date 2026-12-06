import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TYPE_INFO } from '@nb/markup';
import { toolHint } from './toolHints.ts';

test('Select and the CAD tools have no status-bar hint of their own', () => {
  assert.equal(toolHint('select'), null);
  assert.equal(toolHint('move'), null);
  assert.equal(toolHint('offset'), null);
});

test('a drag-drawn markup says to drag', () => {
  assert.match(toolHint('rect') ?? '', /^Drag to draw/);
});

test('a click-by-click markup says how to finish and undo a point', () => {
  const hint = toolHint('polyline') ?? '';
  assert.match(hint, /Click to place each point/);
  assert.match(hint, /Enter/);
  assert.match(hint, /Backspace/);
});

test('a fixed-point markup names its point count (an arc takes 3)', () => {
  assert.match(toolHint('arc') ?? '', /each of the 3 points/);
});

test('every markup tool has a hint', () => {
  for (const type of Object.keys(TYPE_INFO)) assert.ok(toolHint(type as keyof typeof TYPE_INFO), type);
});
