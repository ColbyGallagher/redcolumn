import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drawnLabels, type Markup } from '@nb/markup';
import { screenMarkup } from './measureLabels.ts';

const markup = (type: Markup['type'], points: [number, number][]): Markup => ({
  id: 'm',
  type,
  pageIndex: 0,
  points,
  style: { stroke: '#ff0000', fill: null, width: 1, opacity: 1 },
  author: 'Tester',
  createdAt: 1,
  modifiedAt: 1,
  status: 'none',
});

test('labels off: a measurement draws no total or segment labels, and is not changed', () => {
  const m = markup('polylength', [[0, 0], [100, 0], [100, 100]]);
  const before = structuredClone(m);
  // The total and its two segments.
  assert.equal(drawnLabels(screenMarkup(m, true)).length, 3);
  assert.deepEqual(drawnLabels(screenMarkup(m, false)), []);
  assert.deepEqual(m, before);
});

test('labels off: a manual quantity and markups that are not measurements stay as they are', () => {
  const manual = markup('manual', [[0, 0]]);
  const rect = markup('rect', [[0, 0], [10, 10]]);
  assert.equal(screenMarkup(manual, false), manual);
  assert.equal(screenMarkup(rect, false), rect);
});
