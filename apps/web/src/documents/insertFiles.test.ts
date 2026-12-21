import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insertFileOps } from './insertFiles.ts';
import { insertedPages } from './importedLayers.ts';

const a = (page: number) => ({ source: 0, page });
const b = (page: number) => ({ source: 1, page });

test('two files dropped before page 2 of 3 go in between pages 1 and 2, in the order dropped', () => {
  // 3 pages, then file A (2 pages) and file B (1 page) at index 1:
  // page 1, A1, A2, B1, page 2, page 3.
  assert.deepEqual(insertedPages(3, insertFileOps(2, 1), [2, 1]), [null, a(0), a(1), b(0), null, null]);
});

test('files dropped below the last page are appended in the order dropped', () => {
  // 2 pages, then A (1 page) and B (2 pages) at the end: page 1, page 2, A1, B1, B2.
  assert.deepEqual(insertedPages(2, insertFileOps(2, Number.MAX_SAFE_INTEGER), [1, 2]), [null, null, a(0), b(0), b(1)]);
});

test('one file before the first page', () => {
  // 1 page, then A (2 pages) at index 0: A1, A2, page 1.
  assert.deepEqual(insertedPages(1, insertFileOps(1, 0), [2]), [a(0), a(1), null]);
});
