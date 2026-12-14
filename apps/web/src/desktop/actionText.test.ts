import assert from 'node:assert/strict';
import test from 'node:test';
import { describeToolCall, keyValues, markupLines, plainValue } from './actionText.ts';

const noJson = (text: string) => assert.doesNotMatch(text, /[{}[\]]|"\w+":/, text);

test('drawing one markup reads as a sentence with its subject', () => {
  const action = describeToolCall('place_markups', { page: 1, markups: [{ type: 'rect', points: [[300, 492], [500, 592]], subject: 'Room check' }] });
  assert.deepEqual(action, { summary: 'Draw 1 Rectangle on page 1 (subject: “Room check”)', details: [] });
});

test('drawing several markups counts them and lists each with its page', () => {
  const action = describeToolCall('place_markups', {
    page: 2,
    markups: [
      { type: 'cloud', points: [] },
      { type: 'cloud', points: [], page: 3, text: 'Check' },
    ],
  });
  assert.equal(action.summary, 'Draw 2 × Cloud on pages 2, 3');
  assert.deepEqual(action.details, ['Cloud on page 2', 'Cloud on page 3 · text: “Check”']);
  const mixed = describeToolCall('place_markups', { page: 1, markups: [{ type: 'rect' }, { type: 'ellipse' }] });
  assert.equal(mixed.summary, 'Draw 2 markups on page 1');
});

test('deletes, edits and status changes name what they touch', () => {
  assert.deepEqual(describeToolCall('delete_markups', { ids: ['a1', 'b2', 'c3'] }), { summary: 'Delete 3 markups', details: ['a1', 'b2', 'c3'] });
  assert.equal(describeToolCall('set_markups', { seqs: [4, 5], status: 'Accepted' }).summary, 'Change 2 markups: status: “Accepted”');
  assert.equal(describeToolCall('set_markup', { seq: 7, comment: 'ok' }).summary, 'Change markup #7: comment: “ok”');
  assert.deepEqual(describeToolCall('update_markups', { markups: [{ seq: 1, text: 'x', points: [] }] }), { summary: 'Edit 1 markup', details: ['#1: text, points'] });
});

test('run_command uses the menu label; tool_call is described as the tool it calls', () => {
  const labels = { commandLabel: (id: string) => (id === 'file.flatten' ? 'Flatten…' : undefined) };
  assert.equal(describeToolCall('run_command', { id: 'file.flatten' }, labels).summary, 'Run the command “Flatten”');
  assert.equal(describeToolCall('tool_call', { name: 'delete_markups', arguments: { ids: ['a'] } }).summary, 'Delete 1 markup');
});

test('a tool without its own wording gets its title and a key: value list, never JSON', () => {
  const action = describeToolCall('propose_takeoff', { source: 'Glean', items: [{ a: 1 }, { b: 2 }], options: { x: 1, y: 2 }, note: 'x'.repeat(100) }, { toolTitle: () => 'Propose a takeoff' });
  assert.equal(action.summary, 'Propose a takeoff');
  assert.deepEqual(action.details, ['source: “Glean”', 'items: 2 items', 'options: x, y', `note: “${'x'.repeat(59)}…”`]);
  for (const line of [action.summary, ...action.details]) noJson(line);
});

test('plain values and key lists', () => {
  assert.equal(plainValue([1, 2, 3]), '1, 2, 3');
  assert.equal(plainValue(null), '—');
  assert.equal(plainValue(true), 'true');
  assert.deepEqual(keyValues({ page: 2, all: false }), ['page: 2', 'all: false']);
});

test('markup lines for the delete prompt', () => {
  assert.deepEqual(markupLines([{ id: 'x', seq: 3, type: 'rect', pageIndex: 0, subject: 'Door' }, { id: 'abc', type: 'cloud', pageIndex: 1 }]), ['#3 · Rectangle on page 1 · subject: “Door”', 'abc · Cloud on page 2']);
});
