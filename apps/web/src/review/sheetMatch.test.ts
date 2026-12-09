import assert from 'node:assert/strict';
import test from 'node:test';
import type { SheetInfo } from '@nb/sheets';
import {
  choiceFromValue,
  choiceProblems,
  choiceValue,
  confirmSheetMatch,
  nextRevisionLabel,
  suggestionsFromSheets,
  type SheetChoice,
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
