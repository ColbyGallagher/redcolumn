import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Word } from '@nb/sheets';
import { titleRegionOf, titlesFromRegion } from './titleRegion.ts';

const word = (text: string, x0: number, y0: number, w: number, h = 12): Word => ({ text, x0, y0, x1: x0 + w, y1: y0 + h, size: h, angle: 0 });

test("a sheet's title is found where its words are printed", () => {
  const words = [word('A-101', 1100, 740, 60), word('FIRST FLOOR', 1010, 700, 80), word('PLAN', 1095, 700, 30), word('PLAN', 100, 100, 30)];
  const r = titleRegionOf(words, 'First Floor Plan');
  assert.ok(r);
  // From FIRST FLOOR (x 1010) to the PLAN beside it (x 1125), with half a line of room; the stray PLAN is also a title word, so it counts too.
  assert.ok(r.x <= 100 && r.x + r.w >= 1125, JSON.stringify(r));
  assert.equal(titleRegionOf(words, 'ROOF PLAN'), null, 'ROOF is nowhere');
});

test("a scanned sheet with no title takes the text in the other sheets' title place, scaled to its page", () => {
  // Sheet 1 (1224 x 792) prints FLOOR PLAN at (1010, 700); sheet 2 is a 1836 x 1188 scan, 1.5 times
  // larger, its OCR words at 1.5 times the places: SECTIONS at (1515, 1050).
  const texts = [
    { width: 1224, height: 792, words: [word('FLOOR PLAN', 1010, 700, 80), word('A-101', 1100, 740, 60)] },
    { width: 1836, height: 1188, words: [word('SECTIONS', 1515, 1050, 90, 18), word('A-301', 1650, 1110, 90, 18)] },
    { width: 1224, height: 792, words: [] },
  ];
  const titles = titlesFromRegion(texts, ['FLOOR PLAN', null, null]);
  assert.deepEqual([...titles], [[1, 'SECTIONS']]);
});
