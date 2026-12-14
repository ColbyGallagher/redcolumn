import assert from 'node:assert/strict';
import test from 'node:test';
import { linkify, normalizeSheet, resolvePage, resolveSheet, type LinkContext, type Segment } from './linkify';

// Six pages: two front-matter pages labelled i and ii, then 1 to 4. Pages 3 to 6 are sheets.
const CTX: LinkContext = {
  pageCount: 6,
  pageLabels: ['i', 'ii', '1', '2', '3', '4'],
  sheets: [null, null, 'A-101', 'A-201', 'A-201.1', 'S-1'],
  markups: [
    { id: 'm-seven', seq: 7 },
    { id: 'm-eight', seq: 8 },
    { id: '0b6e2a52-3f8c-4a8e-9d1e-2b7c4f9a1e10' },
  ],
};

const links = (segments: Segment[]) => segments.filter((s) => s.target).map((s) => [s.text, s.target]);
const text = (segments: Segment[]) => segments.map((s) => s.text).join('');

test('page words resolve by page label first, then by number', () => {
  // Label "3" is the fifth page (index 4); "5" is no label, so it is the fifth page by number.
  assert.equal(resolvePage('3', CTX), 4);
  assert.equal(resolvePage('ii', CTX), 1);
  assert.equal(resolvePage('5', { pageCount: 6 }), 4);
  assert.equal(resolvePage('7', { pageCount: 6 }), null);
  assert.equal(resolvePage('0', { pageCount: 6 }), null);
});

test('sheet numbers match without case, dashes or dots', () => {
  assert.equal(normalizeSheet('a-201.1'), 'A2011');
  assert.equal(resolveSheet('a201', CTX), 3);
  assert.equal(resolveSheet('S1', CTX), 5);
  assert.equal(resolveSheet('B-1', CTX), null);
});

test('page, p. and pg. become links; the text is kept exactly', () => {
  const input = 'See page 2, p. 4 and pg 1 (not page 9).';
  const out = linkify(input, { pageCount: 6 });
  assert.equal(text(out), input);
  assert.deepEqual(links(out), [
    ['page 2', { kind: 'page', pageIndex: 1 }],
    ['p. 4', { kind: 'page', pageIndex: 3 }],
    ['pg 1', { kind: 'page', pageIndex: 0 }],
  ]);
});

test('ranges and lists of pages', () => {
  const out = linkify('Walls are on pages 3–5 and pages 1, 2 and 6.', { pageCount: 6 });
  assert.deepEqual(links(out), [
    ['pages 3–5', { kind: 'pages', from: 2, to: 4 }],
    ['1', { kind: 'page', pageIndex: 0 }],
    ['2', { kind: 'page', pageIndex: 1 }],
    ['6', { kind: 'page', pageIndex: 5 }],
  ]);
  // A backwards or out-of-range range is not a link.
  assert.deepEqual(links(linkify('pages 5-3 and pages 2-9', { pageCount: 6 })), []);
});

test('sheets, with the word or bare, and the sentence full stop left out', () => {
  const out = linkify('Compare sheet A-201 with A101 and S-1.', CTX);
  assert.deepEqual(links(out), [
    ['sheet A-201', { kind: 'page', pageIndex: 3 }],
    ['A101', { kind: 'page', pageIndex: 2 }],
    ['S-1', { kind: 'page', pageIndex: 5 }],
  ]);
  assert.equal(text(out), 'Compare sheet A-201 with A101 and S-1.');
  // Not a sheet this document has, and not part of a longer word.
  assert.deepEqual(links(linkify('sheet B-7 and XA101 and A101x', CTX)), []);
});

test('markups by number and by id', () => {
  const out = linkify('I changed markup #7, markups 8 and 9, and 0b6e2a52-3f8c-4a8e-9d1e-2b7c4f9a1e10.', CTX);
  assert.deepEqual(links(out), [
    ['markup #7', { kind: 'markup', id: 'm-seven' }],
    ['markups 8', { kind: 'markup', id: 'm-eight' }],
    ['0b6e2a52-3f8c-4a8e-9d1e-2b7c4f9a1e10', { kind: 'markup', id: '0b6e2a52-3f8c-4a8e-9d1e-2b7c4f9a1e10' }],
  ]);
});

test('no links inside words, and plain text stays one run', () => {
  const out = linkify('homepage 2 and subpages 3-4', { pageCount: 6 });
  assert.deepEqual(links(out), []);
  assert.equal(out.length, 1);
});
