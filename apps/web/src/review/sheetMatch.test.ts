import assert from 'node:assert/strict';
import test from 'node:test';
import type { SheetInfo } from '@nb/sheets';
import { ServerClientError } from '../connect/client.ts';
import {
  choiceFromValue,
  choiceProblems,
  choiceValue,
  confirmSheetMatch,
  isStaleMatchError,
  nextRevisionLabel,
  reconcileChoices,
  sheetNumberKey,
  suggestionsFromSheets,
  type SheetChoice,
  type SheetMatchView,
} from './sheetMatch.ts';

test('the next revision label follows the ones before it', () => {
  assert.equal(nextRevisionLabel([]), '1');
  assert.equal(nextRevisionLabel(['1', '2']), '3');
  // The highest, not the latest, when all are numbers.
  assert.equal(nextRevisionLabel(['1', '10', '2']), '11');
  assert.equal(nextRevisionLabel(['A']), 'B');
  assert.equal(nextRevisionLabel(['a', 'b']), 'c');
  assert.equal(nextRevisionLabel(['1', 'A']), 'B');
  assert.equal(nextRevisionLabel(['P01', 'P02']), 'P03');
  assert.equal(nextRevisionLabel(['P09']), 'P10');
  assert.equal(nextRevisionLabel(['C9']), 'C10');
  // Nothing sensible to count on from: left for the person to type.
  assert.equal(nextRevisionLabel(['Z']), '');
  assert.equal(nextRevisionLabel(['IFC']), '');
});

const sheet = (number: string | null, title: string | null = null): Pick<SheetInfo, 'number' | 'title'> => ({ number, title });

test('only pages with a sheet number are suggested, by page index', () => {
  assert.deepEqual(
    suggestionsFromSheets([sheet(' S-101 ', ' Ground floor '), null, sheet(null, 'Notes'), sheet('S-104', '   '), sheet('X'.repeat(65))]),
    [
      { pageIndex: 0, sheetNumber: 'S-101', title: 'Ground floor' },
      { pageIndex: 3, sheetNumber: 'S-104', title: null },
    ],
  );
});

test('a choice survives being a select value', () => {
  const row = { detectedNumber: 'S-104', detectedTitle: 'Sections', choice: { kind: 'none' } as SheetChoice };
  assert.equal(choiceValue({ kind: 'sheet', sheetId: 'sh-1' }), 'sheet:sh-1');
  assert.equal(choiceValue({ kind: 'new', sheetNumber: 'S-9', title: null }), 'new');
  assert.equal(choiceValue({ kind: 'none' }), 'none');
  assert.deepEqual(choiceFromValue('sheet:sh-1', row), { kind: 'sheet', sheetId: 'sh-1' });
  assert.deepEqual(choiceFromValue('none', row), { kind: 'none' });
  // A new sheet takes the number read on the page, or keeps the one already typed.
  assert.deepEqual(choiceFromValue('new', row), { kind: 'new', sheetNumber: 'S-104', title: 'Sections' });
  assert.deepEqual(choiceFromValue('new', { ...row, choice: { kind: 'new', sheetNumber: 'S-105', title: null } }), {
    kind: 'new',
    sheetNumber: 'S-105',
    title: null,
  });
  assert.deepEqual(choiceFromValue('new', { ...row, detectedNumber: null, detectedTitle: null }), { kind: 'new', sheetNumber: '', title: null });
});

test('choices that cannot be confirmed are marked on every page they involve', () => {
  const sheets = [{ sheetNumber: 'S-101' }, { sheetNumber: 'S-102' }];
  const choices = new Map<string, SheetChoice>([
    ['p0', { kind: 'sheet', sheetId: 'sh-101' }],
    ['p1', { kind: 'sheet', sheetId: 'sh-101' }],
    ['p2', { kind: 'new', sheetNumber: 's-102', title: null }],
    ['p3', { kind: 'new', sheetNumber: 'S-9', title: null }],
    ['p4', { kind: 'new', sheetNumber: ' s-9 ', title: null }],
    ['p5', { kind: 'new', sheetNumber: '  ', title: null }],
    ['p6', { kind: 'new', sheetNumber: 'S-10', title: null }],
    ['p7', { kind: 'none' }],
    ['p8', { kind: 'none' }],
  ]);
  assert.deepEqual([...choiceProblems(choices, sheets)].sort(), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
  assert.deepEqual([...choiceProblems(new Map([['p6', { kind: 'new', sheetNumber: 'S-10', title: null }]]), sheets)], []);
});

/** The same cases as in services/server/src/sheetMatch.test.ts, so the two sides compare sheet numbers alike. */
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

test('sheet numbers are compared as the server compares them', () => {
  for (const [text, key] of SHEET_NUMBER_CASES) assert.equal(sheetNumberKey(text), key, JSON.stringify(text));
  // So a number that differs only in spacing, dash or full stop is marked before sending.
  const problems = (sheetNumber: string) => [...choiceProblems(new Map([['p0', { kind: 'new', sheetNumber, title: null }]]), [{ sheetNumber: 'S-101' }])];
  assert.deepEqual(problems('s \u2013 101.'), ['p0']);
  assert.deepEqual(problems('S-1010'), []);
});

test('a very large set of sheets is cut to what the server takes', () => {
  const many = suggestionsFromSheets(Array.from({ length: 5_001 }, (_, i) => sheet(`S-${i}`)));
  assert.equal(many.length, 5_000);
  const wordy = suggestionsFromSheets(Array.from({ length: 4_000 }, (_, i) => sheet(`S-${i}`, 'T'.repeat(256))));
  assert.equal(wordy.length, 4_000);
  assert.ok(wordy.every((s) => s.title === null));
});

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

test('the size cap counts bytes, so multi-byte titles are dropped', () => {
  // 100 CJK characters are 300 bytes: 3,000 titles are 900,000 bytes, over the 800,000 cap,
  // though only 300,000 characters.
  const wordy = suggestionsFromSheets(Array.from({ length: 3_000 }, (_, i) => sheet(`S-${i}`, '\u56f3'.repeat(100))));
  assert.equal(wordy.length, 3_000);
  assert.ok(wordy.every((s) => s.title === null));
});

test('a set still too large without titles loses its last pages', () => {
  // `{"pageIndex":N,"sheetNumber":"…","title":null}` with a number of 64 CJK characters (192 bytes)
  // is 236 bytes plus the digits of N, and one more for the comma or bracket after it. With the
  // opening bracket: pages 0-999 take 1 + 10*238 + 90*239 + 900*240 = 239,891 bytes. Each later
  // page takes 241, and 2,324 of them fit in the 560,109 left.
  const fitted = suggestionsFromSheets(Array.from({ length: 5_000 }, () => sheet('\u56f3'.repeat(64), 'Plan')));
  assert.equal(fitted.length, 3_324);
  assert.equal(fitted.at(-1)!.pageIndex, 3_323);
  assert.equal(bytesOf(fitted), 799_975);
});

test('only refusals that mean the view is out of date have it read again', () => {
  for (const code of ['already_confirmed', 'sheet_number_exists', 'unknown_sheet']) {
    assert.equal(isStaleMatchError(new ServerClientError(409, code)), true, code);
  }
  assert.equal(isStaleMatchError(new ServerClientError(403, 'forbidden')), false);
  assert.equal(isStaleMatchError(new TypeError('network error')), false);
});

const viewRead = (state: 'proposed' | 'confirmed', choices: SheetChoice[]): SheetMatchView => ({
  revisionId: 'r2',
  state,
  confirmedAt: null,
  canConfirm: state === 'proposed',
  sheets: [
    { id: 'sh-1', sheetNumber: 'S-101', title: null },
    { id: 'sh-9', sheetNumber: 'S-109', title: null },
  ],
  rows: choices.map((choice, i) => ({ pageId: `p${i}`, position: i, detectedNumber: null, detectedTitle: null, choice, confidence: null, reason: null })),
  missingSheetIds: [],
});

test('a view read again keeps the choices that can still be made', () => {
  const mine = new Map<string, SheetChoice>([
    ['p0', { kind: 'none' }],
    // Gone from the document since.
    ['p1', { kind: 'sheet', sheetId: 'sh-2' }],
    // Someone else has added this number since.
    ['p2', { kind: 'new', sheetNumber: 's-109', title: null }],
    ['p3', { kind: 'new', sheetNumber: 'S-110', title: null }],
    ['p4', { kind: 'sheet', sheetId: 'sh-1' }],
  ]);
  const theirs: SheetChoice[] = [{ kind: 'sheet', sheetId: 'sh-1' }, { kind: 'none' }, { kind: 'sheet', sheetId: 'sh-9' }, { kind: 'none' }, { kind: 'none' }];
  assert.deepEqual([...reconcileChoices(viewRead('proposed', theirs), mine).values()], [
    { kind: 'none' },
    { kind: 'none' },
    { kind: 'sheet', sheetId: 'sh-9' },
    { kind: 'new', sheetNumber: 'S-110', title: null },
    { kind: 'sheet', sheetId: 'sh-1' },
  ]);
  // Once confirmed, what was confirmed is shown, whatever had been chosen here.
  assert.deepEqual([...reconcileChoices(viewRead('confirmed', theirs), mine).values()], theirs);
});

test('confirming sends every row and reads back what the server kept', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const view = { revisionId: 'r2', state: 'confirmed', confirmedAt: '2026-12-01T00:00:00.000Z', canConfirm: false, sheets: [], rows: [], missingSheetIds: [] };
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    sent.push({ url, init });
    return new Response(JSON.stringify(view), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const rows = [
    { pageId: 'p0', choice: { kind: 'sheet', sheetId: 'sh-1' } as SheetChoice },
    { pageId: 'p1', choice: { kind: 'none' } as SheetChoice },
  ];
  assert.deepEqual(await confirmSheetMatch({ projectId: 'p 1', documentId: 'd1', revisionId: 'r2' }, rows, fetchImpl), view);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, '/api/projects/p%201/documents/d1/revisions/r2/sheet-match');
  assert.equal(sent[0]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(sent[0]!.init.body)), { rows });
});

test('a refused confirmation is an error with the server code', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
  await assert.rejects(confirmSheetMatch({ projectId: 'p1', documentId: 'd1', revisionId: 'r2' }, [], fetchImpl), (err: unknown) => {
    const e = err as { status: number; code: string };
    return e.status === 403 && e.code === 'forbidden';
  });
});
