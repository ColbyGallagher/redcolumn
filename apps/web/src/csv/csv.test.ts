import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvCell, csvCellFor, csvRow, neutralizeCsvFormula } from './csv.ts';

test('neutralizeCsvFormula prefixes spreadsheet formula triggers but leaves plain signed numbers alone', () => {
  assert.equal(neutralizeCsvFormula('=SUM(A1:A10)'), "'=SUM(A1:A10)");
  assert.equal(neutralizeCsvFormula('+1+2'), "'+1+2");
  assert.equal(neutralizeCsvFormula('- see detail 4'), "'- see detail 4");
  assert.equal(neutralizeCsvFormula('@user'), "'@user");
  assert.equal(neutralizeCsvFormula('\tcmd'), "'\tcmd");
  assert.equal(neutralizeCsvFormula('\rcmd'), "'\rcmd");

  // Signed numbers stay numeric so spreadsheets can sum them.
  assert.equal(neutralizeCsvFormula('-12.50'), '-12.50');
  assert.equal(neutralizeCsvFormula('-12,50'), '-12,50');
  assert.equal(neutralizeCsvFormula('+5'), '+5');
  assert.equal(neutralizeCsvFormula('3213.54'), '3213.54');
  assert.equal(neutralizeCsvFormula('> Reply'), '> Reply');
  assert.equal(neutralizeCsvFormula(''), '');
});

test('csvCell quotes active delimiter, quotes, CR and LF', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('line1\rline2'), '"line1\rline2"');
  assert.equal(csvCell('line1\nline2'), '"line1\nline2"');

  // With semicolon delimiter, decimal commas stay unquoted while semicolons are quoted.
  assert.equal(csvCellFor('3213,54', ';'), '3213,54');
  assert.equal(csvCellFor('a;b', ';'), '"a;b"');
  assert.equal(csvCellFor('a,b', ';'), 'a,b');

  // With tab delimiter, tabs are quoted while commas and semicolons are not.
  assert.equal(csvCellFor('a,b;c', '\t'), 'a,b;c');
  assert.equal(csvCellFor('a\tb', '\t'), '"a\tb"');

  // csvCell is safe to pass directly to Array.prototype.map (ignores index arg).
  assert.deepEqual(['a', 'b,c', '=1'].map(csvCell), ['a', '"b,c"', "'=1"]);
  assert.equal(csvRow(['3213,54', 'a;b'], ';'), '3213,54;"a;b"');
});
