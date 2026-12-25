import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_PEN_POINTS, MAX_PHOTO_DATA, MAX_PHOTO_MARKS, MAX_PHOTO_TEXT, MAX_PHOTOS, MAX_TOTAL_PHOTO_DATA, sanitizePhotos, type MarkupPhoto, type PhotoMark } from '@nb/markup';
import { addMark, fitPhotos } from './photoLimits.ts';

/** A photo whose data URL is about `length` characters (whole base64 groups). */
const photo = (id: string, length = 100): MarkupPhoto => {
  const head = 'data:image/jpeg;base64,';
  return { id, data: head + 'A'.repeat(Math.floor((length - head.length) / 4) * 4), name: id, width: 4, height: 3, author: '', addedAt: 0 };
};

test('a markup takes no more than the most photos, counting those it has', () => {
  const have = Array.from({ length: MAX_PHOTOS - 1 }, (_, i) => photo(`a${i}`));
  const { keep, rejected } = fitPhotos(have, [photo('b'), photo('c')]);
  assert.deepEqual(keep.map((p) => p.id), ['b']);
  assert.equal(rejected, 1);
});

test('a picture too large, or over the markup total, is rejected and a smaller one still fits', () => {
  assert.equal(fitPhotos([], [photo('big', MAX_PHOTO_DATA + 100)]).rejected, 1);
  const have = [photo('a', MAX_PHOTO_DATA), photo('b', MAX_TOTAL_PHOTO_DATA - MAX_PHOTO_DATA - 1000)];
  const { keep, rejected } = fitPhotos(have, [photo('c', 5000), photo('d', 200)]);
  assert.deepEqual(keep.map((p) => p.id), ['d']);
  assert.equal(rejected, 1);
  // What is kept survives being read back from a file.
  assert.equal(sanitizePhotos([...have, ...keep])?.length, 3);
});

test('a photo already there is neither added again nor counted as rejected', () => {
  assert.deepEqual(fitPhotos([photo('a')], [photo('a')]), { keep: [], rejected: 0 });
});

test('marks, pen points and text stop at their limits', () => {
  const dot: PhotoMark = { kind: 'pen', points: [[0, 0]], color: '#000000', width: 6 };
  assert.equal(addMark(Array.from({ length: MAX_PHOTO_MARKS }, () => dot), dot), null);
  const [pen] = addMark([], { ...dot, points: Array.from({ length: MAX_PEN_POINTS + 5 }, (): [number, number] => [0, 0]) })!;
  assert.equal(pen!.kind === 'pen' && pen!.points.length, MAX_PEN_POINTS);
  const [text] = addMark([], { kind: 'text', at: [0, 0], text: 'x'.repeat(MAX_PHOTO_TEXT + 5), color: '#000000', size: 40 })!;
  assert.equal(text!.kind === 'text' && text!.text.length, MAX_PHOTO_TEXT);
});
