import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Word } from '@nb/sheets';
import { labelFromRegions, numberedLabels, parsePageRange, regionsOnPage, scaleFromRegions, textInRegion } from './regions.ts';

const word = (text: string, x0: number, y0: number, w = 30, h = 10, angle = 0): Word => ({ text, x0, y0, x1: x0 + w, y1: y0 + h, size: h, angle });

test('text in a box reads in lines, left to right', () => {
  const words = [word('PLAN', 140, 100), word('FLOOR', 100, 101), word('LEVEL', 100, 120), word('2', 140, 120), word('outside', 400, 100)];
  assert.equal(textInRegion(words, { x: 90, y: 90, w: 100, h: 50 }), 'FLOOR PLAN LEVEL 2');
});

test('sideways title blocks read along the text', () => {
  // Rotated a quarter turn clockwise: reading runs down the page, lines stack right to left.
  const down = Math.PI / 2;
  const words = [word('A-101', 500, 40, 10, 40, down), word('SHEET', 500, 90, 10, 40, down), word('NO.', 515, 40, 10, 30, down)];
  assert.equal(textInRegion(words, { x: 490, y: 30, w: 40, h: 120 }), 'NO. A-101 SHEET');
});

test('several boxes combine into one label', () => {
  const words = [word('A-101', 10, 10), word('Ground', 10, 50), word('Floor', 45, 50)];
  const regions = [
    { x: 0, y: 0, w: 60, h: 30 },
    { x: 0, y: 200, w: 60, h: 30 },
    { x: 0, y: 40, w: 100, h: 30 },
  ];
  assert.equal(labelFromRegions(words, regions, ' - '), 'A-101 - Ground Floor');
});

test('page ranges', () => {
  assert.deepEqual(parsePageRange('1-3, 5, 9-', 10), [0, 1, 2, 4, 8, 9]);
  assert.deepEqual(parsePageRange('0, 12', 10), []);
});

test('numberedLabels counts up the trailing number and keeps its zeros', () => {
  assert.deepEqual(
    numberedLabels([1, 2, 3], 'S-009', true).map((l) => l.label),
    ['S-009', 'S-010', 'S-011'],
  );
  assert.deepEqual(numberedLabels([4, 5], 'A1.01a', true), [
    { page: 4, label: 'A1.01a' },
    { page: 5, label: 'A1.02a' },
  ]);
  assert.deepEqual(numberedLabels([0, 1], 'COVER', true).map((l) => l.label), ['COVER', 'COVER']);
  assert.deepEqual(numberedLabels([0, 1], 'A-101', false).map((l) => l.label), ['A-101', 'A-101']);
});

test('a box drawn on one sheet reads the same title block on a larger scanned sheet', () => {
  // Sheet 1 is 1224 x 792, its number at (1100, 730) and scale at (1100, 760); sheet 2 is the same
  // layout scanned at 1836 x 1188 (1.5 times), so its number is at (1650, 1095) and scale at (1650, 1140).
  const texts = [
    { width: 1224, height: 792, words: [word('A-101', 1100, 730), word('SCALE: 1/4" = 1\'-0"', 1100, 760, 80)] },
    { width: 1836, height: 1188, words: [word('A-102', 1650, 1095, 45, 15), word('SCALE: 1/8" = 1\'-0"', 1650, 1140, 120, 15)] },
  ];
  const label = [{ x: 1080, y: 720, w: 100, h: 30, pageIndex: 0 }];
  assert.equal(labelFromRegions(texts[0]!.words, regionsOnPage(label, texts, 0), ''), 'A-101');
  assert.equal(labelFromRegions(texts[1]!.words, label, ''), '', 'the box as drawn misses the scan');
  assert.equal(labelFromRegions(texts[1]!.words, regionsOnPage(label, texts, 1), ''), 'A-102');
  // Bulk Apply Page Scale reads its box the same way: 1/8" on paper is 1 ft, so a point is 0.3048 / 9 m.
  const scale = scaleFromRegions(texts[1]!.words, regionsOnPage([{ x: 1080, y: 750, w: 140, h: 30, pageIndex: 0 }], texts, 1));
  assert.ok(scale && Math.abs(scale.metersPerPoint - 0.3048 / 9) < 1e-9, JSON.stringify(scale));
});
