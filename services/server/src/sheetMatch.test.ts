import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfirmation, proposeSheetMatches, sheetNumberKey, type ExistingSheet, type LatestSheetPage, type NewPage } from './sheetMatch.ts';

const A1 = { width: 842, height: 595 };
const A0 = { width: 1191, height: 842 };

const sheets: ExistingSheet[] = [
  { id: 's1', sheetNumber: 'A-101', title: 'Ground floor plan' },
  { id: 's2', sheetNumber: 'A-102', title: 'First floor plan' },
  { id: 's3', sheetNumber: 'A-103', title: 'Roof plan' },
];

const page = (id: string, position: number, size = A1): NewPage => ({ id, position, ...size });
const latest = (sheetId: string, position: number, size = A1): LatestSheetPage => ({ sheetId, position, ...size });

/** The same cases as in apps/web/src/review/sheetMatch.test.ts, so the two sides compare sheet numbers alike. */
const SHEET_NUMBER_CASES: readonly (readonly [string, string | null])[] = [
  [' a \u2013 101: ', 'A-101'],
  ['a - 101.', 'A-101'],
  ['A\u2212101', 'A-101'],
  ['A\u2010101,;', 'A-101'],
  ['A 101', 'A101'],
  ['\uff21-\uff11\uff10\uff11', 'A-101'],
  ['s2.01', 'S2.01'],
  ['', null],
  ['  ', null],
  ['.;', null],
];

describe('sheetNumberKey', () => {
  it('gives the same key as the web app for each shared case', () => {
    for (const [text, key] of SHEET_NUMBER_CASES) assert.equal(sheetNumberKey(text), key, JSON.stringify(text));
  });

  it('ignores case, spaces, dash variants and trailing punctuation', () => {
    assert.equal(sheetNumberKey(' a – 101: '), 'A-101');
    assert.equal(sheetNumberKey('A-101.'), 'A-101');
    assert.equal(sheetNumberKey('A 101'), 'A101');
    assert.equal(sheetNumberKey('s2.01'), 'S2.01');
  });

  it('is null when nothing is left', () => {
    assert.equal(sheetNumberKey(''), null);
    assert.equal(sheetNumberKey('  '), null);
    assert.equal(sheetNumberKey('.;'), null);
  });
});

describe('proposeSheetMatches', () => {
  it('matches by number, then by position and size, then proposes new sheets and lists what is missing', () => {
    const proposal = proposeSheetMatches({
      pages: [page('p3', 3), page('p0', 0), page('p1', 1), page('p2', 2, A0)],
      detected: [
        { pageIndex: 0, sheetNumber: 'a-101', title: null },
        { pageIndex: 3, sheetNumber: 'A-104', title: 'Sections' },
      ],
      sheets,
      latestPages: [latest('s1', 0), latest('s2', 1), latest('s3', 2)],
    });
    assert.deepEqual(proposal.rows, [
      // The number read is A-101's, whatever its case.
      { pageId: 'p0', position: 0, detectedNumber: 'a-101', detectedTitle: null, choice: { kind: 'sheet', sheetId: 's1' }, confidence: 'high', reason: 'sheet_number' },
      // No number; A-102's latest page was at position 1 and A1 size.
      { pageId: 'p1', position: 1, detectedNumber: null, detectedTitle: null, choice: { kind: 'sheet', sheetId: 's2' }, confidence: 'low', reason: 'position_and_size' },
      // No number; A-103 was at position 2 but A1, and this page is A0.
      { pageId: 'p2', position: 2, detectedNumber: null, detectedTitle: null, choice: { kind: 'none' }, confidence: null, reason: 'no_number' },
      // A number no earlier sheet has.
      { pageId: 'p3', position: 3, detectedNumber: 'A-104', detectedTitle: 'Sections', choice: { kind: 'new', sheetNumber: 'A-104', title: 'Sections' }, confidence: null, reason: 'new_number' },
    ]);
    assert.deepEqual(proposal.missingSheetIds, ['s3']);
  });

  it('gives a number to its first page only', () => {
    const proposal = proposeSheetMatches({
      pages: [page('p0', 0), page('p1', 1), page('p2', 2), page('p3', 3)],
      detected: [
        { pageIndex: 0, sheetNumber: 'A-101', title: null },
        { pageIndex: 1, sheetNumber: 'a - 101', title: null },
        { pageIndex: 2, sheetNumber: 'A-105', title: null },
        { pageIndex: 3, sheetNumber: 'A-105.', title: null },
      ],
      sheets,
      latestPages: [latest('s1', 0)],
    });
    assert.deepEqual(
      proposal.rows.map((r) => [r.pageId, r.choice, r.reason]),
      [
        ['p0', { kind: 'sheet', sheetId: 's1' }, 'sheet_number'],
        ['p1', { kind: 'none' }, 'duplicate_number'],
        ['p2', { kind: 'new', sheetNumber: 'A-105', title: null }, 'new_number'],
        ['p3', { kind: 'none' }, 'duplicate_number'],
      ],
    );
    // A-102 and A-103 have no earlier page, so they are not missing from this revision.
    assert.deepEqual(proposal.missingSheetIds, []);
  });

  it('lets a number claim a sheet before a page is matched by position', () => {
    // A-101 moved from position 0 to 1; the page now at 0 has no number.
    const proposal = proposeSheetMatches({
      pages: [page('p0', 0), page('p1', 1)],
      detected: [{ pageIndex: 1, sheetNumber: 'A-101', title: null }],
      sheets,
      latestPages: [latest('s1', 0), latest('s2', 1)],
    });
    assert.deepEqual(
      proposal.rows.map((r) => [r.pageId, r.choice, r.confidence, r.reason]),
      [
        ['p0', { kind: 'none' }, null, 'no_number'],
        ['p1', { kind: 'sheet', sheetId: 's1' }, 'high', 'sheet_number'],
      ],
    );
    assert.deepEqual(proposal.missingSheetIds, ['s2']);
  });

  it('proposes the more recent of two sheets last seen at the same position', () => {
    const proposal = proposeSheetMatches({
      pages: [page('p0', 0)],
      detected: [],
      sheets,
      latestPages: [latest('s2', 0), latest('s1', 0)],
    });
    assert.deepEqual(proposal.rows[0]!.choice, { kind: 'sheet', sheetId: 's2' });
    assert.deepEqual(proposal.missingSheetIds, ['s1']);
  });

  it('counts sizes within a point as the same', () => {
    const proposal = proposeSheetMatches({
      pages: [page('p0', 0, { width: 842.6, height: 594.2 }), page('p1', 1, { width: 843.5, height: 595 })],
      detected: [],
      sheets,
      latestPages: [latest('s1', 0), latest('s2', 1)],
    });
    assert.deepEqual(
      proposal.rows.map((r) => r.choice),
      [{ kind: 'sheet', sheetId: 's1' }, { kind: 'none' }],
    );
  });
});

describe('parseConfirmation', () => {
  const pageIds = ['p0', 'p1', 'p2'];

  it('accepts one choice per page', () => {
    const result = parseConfirmation(
      [
        { pageId: 'p1', choice: { kind: 'new', sheetNumber: ' A-104 ', title: '  ' } },
        { pageId: 'p0', choice: { kind: 'sheet', sheetId: 's2' } },
        { pageId: 'p2', choice: { kind: 'none' } },
      ],
      pageIds,
      sheets,
    );
    assert.deepEqual(result, {
      ok: true,
      rows: [
        { pageId: 'p1', choice: { kind: 'new', sheetNumber: 'A-104', title: null } },
        { pageId: 'p0', choice: { kind: 'sheet', sheetId: 's2' } },
        { pageId: 'p2', choice: { kind: 'none' } },
      ],
    });
  });

  const none = (pageId: string) => ({ pageId, choice: { kind: 'none' } });
  const cases: [string, unknown, string][] = [
    ['not a list', { p0: 'none' }, 'invalid_rows'],
    ['more rows than pages', [none('p0'), none('p1'), none('p2'), none('p2')], 'invalid_rows'],
    ['an unknown kind', [none('p0'), none('p1'), { pageId: 'p2', choice: { kind: 'other' } }], 'invalid_rows'],
    ['a page of another revision', [none('p0'), none('p1'), none('p9')], 'unknown_page'],
    ['a page twice', [none('p0'), none('p0'), none('p1')], 'page_repeated'],
    ['a page left out', [none('p0'), none('p1')], 'page_missing'],
    ['a sheet of another document', [{ pageId: 'p0', choice: { kind: 'sheet', sheetId: 's9' } }, none('p1'), none('p2')], 'unknown_sheet'],
    [
      'one sheet on two pages',
      [{ pageId: 'p0', choice: { kind: 'sheet', sheetId: 's1' } }, { pageId: 'p1', choice: { kind: 'sheet', sheetId: 's1' } }, none('p2')],
      'sheet_chosen_twice',
    ],
    ['an empty new number', [{ pageId: 'p0', choice: { kind: 'new', sheetNumber: ' ' } }, none('p1'), none('p2')], 'invalid_sheet_number'],
    ['a new number too long', [{ pageId: 'p0', choice: { kind: 'new', sheetNumber: 'A'.repeat(65) } }, none('p1'), none('p2')], 'invalid_sheet_number'],
    ['a title too long', [{ pageId: 'p0', choice: { kind: 'new', sheetNumber: 'A-9', title: 'x'.repeat(257) } }, none('p1'), none('p2')], 'invalid_sheet_title'],
    ['a new number an earlier sheet has', [{ pageId: 'p0', choice: { kind: 'new', sheetNumber: 'a-101' } }, none('p1'), none('p2')], 'sheet_number_exists'],
    [
      'one new number twice',
      [{ pageId: 'p0', choice: { kind: 'new', sheetNumber: 'A-9' } }, { pageId: 'p1', choice: { kind: 'new', sheetNumber: 'a-9' } }, none('p2')],
      'sheet_number_repeated',
    ],
  ];
  for (const [what, raw, error] of cases) {
    it(`refuses ${what}`, () => {
      assert.deepEqual(parseConfirmation(raw, pageIds, sheets), { ok: false, error });
    });
  }
});
