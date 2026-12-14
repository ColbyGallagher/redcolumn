import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateCells } from './equations';
import { cellId, sheetCells, userEquations } from './sheet';

const noTakeoff = { total: () => ({ ok: true as const, value: 0, unit: '', matched: 0 }) };

test("a person's equation lines: starting with =, or name = with an operator", () => {
  const text = 'Work out\n=12 * 4\nrate = 2.5 * 3\nnote = this is prose\n= \nx == 3';
  assert.deepEqual(
    userEquations(text).map((s) => s.source),
    ['=12 * 4', 'rate = 2.5 * 3'],
  );
  const [first] = userEquations(text);
  assert.equal(text.slice(first!.start, first!.end), '=12 * 4');
});

test('one sheet across messages: later cells use earlier names, and an edit replaces the original', () => {
  const messages = [
    { role: 'assistant' as const, text: 'Total:\n```calc\ntotal = 100 * 2\n```' },
    { role: 'user' as const, text: 'and\n=total * 0.5' },
  ];
  const { cells, spans } = sheetCells(messages, new Map());
  assert.deepEqual(cells, [
    { id: cellId(0, 0), source: 'total = 100 * 2' },
    { id: cellId(1, 0), source: '=total * 0.5' },
  ]);
  assert.equal(spans.get(1)!.length, 1);
  let values = evaluateCells(cells, noTakeoff);
  assert.deepEqual(values.get('1:0'), { ok: true, value: 100, unit: null, name: null });
  // The person edits the first cell; the second follows.
  values = evaluateCells(sheetCells(messages, new Map([['0:0', 'total = 10']])).cells, noTakeoff);
  assert.deepEqual(values.get('1:0'), { ok: true, value: 5, unit: null, name: null });
});
