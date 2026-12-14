import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daOperands, daTokens, dsFontSize } from './daString.ts';
import { daTextColor } from './bluebeam.ts';
import { normalizeUrl } from './bookmarks.ts';
import { readingParts } from './measureLook.ts';
import { cdataText } from './toolchest.ts';
import { invertMatrix, markupsFromXfdf } from './xfdf.ts';
import type { Matrix } from './export.ts';

// Text read from a PDF, XFDF or tool set is whatever the file says. Each reader below walks it once,
// so a long run of the characters that made the old patterns backtrack is read like any other text.
const LONG = 50_000;

test('a /DA string is read by its words: colour, gray and font size', () => {
  assert.deepEqual(daTokens('1 0 0 rg/Helv 9 Tf'), ['1', '0', '0', 'rg', '/Helv', '9', 'Tf']);
  assert.deepEqual(daOperands('0 0 1 rg /Helv 12 Tf', 'rg', 3), [0, 0, 1]);
  assert.deepEqual(daOperands('0 0 1 rg /Helv 12 Tf', 'Tf', 1), [12]);
  // An operator without its numbers does not count; a later one with them does.
  assert.deepEqual(daOperands('/F rg 0.5 0.25 1 rg', 'rg', 3), [0.5, 0.25, 1]);
  assert.equal(daOperands('/Helv 12 Tf', 'rg', 3), null);
  assert.equal(daTextColor('0 0 1 rg /Helv 12 Tf'), '#0000ff');
  // 0.5 gray: 0.5 × 255 = 127.5, rounded to 128 = 0x80.
  assert.equal(daTextColor('/Helv 12 Tf 0.5 g'), '#808080');
  assert.equal(daTextColor('/Helv 12 Tf'), null);
});

test('damaged /DA and /DS strings of repeated dots, digits or spaces read as nothing', () => {
  assert.equal(daTextColor('.'.repeat(LONG)), null);
  assert.equal(daTextColor(`${'0 '.repeat(LONG)}x`), null);
  assert.equal(daOperands(`${'. '.repeat(LONG)}Tfx`, 'Tf', 1), null);
  assert.equal(dsFontSize(`font:${'.'.repeat(LONG)}`), null);
  assert.equal(dsFontSize(`font: ${'1.'.repeat(LONG)}`), null);
});

test("Revu's /DS font size comes from a font or font-size declaration in points", () => {
  assert.equal(dsFontSize('font: Arial 12pt; color:#FF0000'), 12);
  assert.equal(dsFontSize('font-size:9.5pt'), 9.5);
  assert.equal(dsFontSize('font: bold Arial; font-size: 8PT'), 8);
  assert.equal(dsFontSize('color:#FF0000; size: 12pt'), null);
});

test('an e-mail address gets mailto:, other bare addresses https:, even long odd ones', () => {
  assert.equal(normalizeUrl('ann@example.com'), 'mailto:ann@example.com');
  assert.equal(normalizeUrl('ann@localhost'), 'https://ann@localhost');
  assert.equal(normalizeUrl('ann@.com'), 'https://ann@.com');
  assert.equal(normalizeUrl('ann@example.'), 'https://ann@example.');
  assert.equal(normalizeUrl('@example.com'), 'https://@example.com');
  // One @ and a dot inside the host: an address, however long.
  const long = `!@!${'!.'.repeat(LONG)}`;
  assert.equal(normalizeUrl(long), `mailto:${long}`);
  // A second @ far along: not one.
  const twoAts = `a@${'.'.repeat(LONG)}@b.c`;
  assert.equal(normalizeUrl(twoAts), `https://${twoAts}`);
});

test('a saved measurement reading splits into its number, unit and last decimal place', () => {
  assert.deepEqual(readingParts('1,234.5 m'), { n: 1234.5, unit: 'm', step: 0.1 });
  assert.deepEqual(readingParts('-.25 ft'), { n: -0.25, unit: 'ft', step: 0.01 });
  // The number ends at its last digit: a trailing comma or point belongs to what follows.
  assert.deepEqual(readingParts('12, m'), { n: 12, unit: ', m', step: 1 });
  assert.deepEqual(readingParts('5.'), { n: 5, unit: '.', step: 1 });
  assert.equal(readingParts('-'), null);
  assert.equal(readingParts('m'), null);
  assert.deepEqual(readingParts(`${'0'.repeat(LONG)}\n`), { n: 0, unit: '', step: 1 });
  assert.equal(readingParts(`${','.repeat(LONG)}\n`), null);
});

test('CDATA sections in a tool set give their text; one left open stays as written', () => {
  assert.equal(cdataText('a<![CDATA[<b>]]>c<![CDATA[d]]>'), 'a<b>cd');
  assert.equal(cdataText('x<![CDATA[open'), 'x<![CDATA[open');
  const open = '<![CDATA[a'.repeat(LONG);
  assert.equal(cdataText(open), open);
});

const matrix: Matrix = [1, 0, 0, -1, 0, 300];

test('XFDF comments, declarations, spaced attributes and stray < are read past', () => {
  const xml = `<?xml version="1.0"?><!DOCTYPE xfdf><!-- made by hand --><xfdf><annots> <
    <square page = '0' rect="10,200,60,240" name="Q1" title="Cy"  /><square page="0" rect="0,0,1,1" name="Q2"></square>
  </annots></xfdf>`;
  assert.deepEqual(
    markupsFromXfdf(xml, () => invertMatrix(matrix)).map((m) => [m.id, m.type]),
    [['Q1', 'rect'], ['Q2', 'rect']],
  );
});

test('XFDF made of unclosed sections or endless names gives no markups', () => {
  for (const junk of ['<![CDATA[a'.repeat(LONG), '<!--'.repeat(LONG), '<?'.repeat(LONG), '<!DOCTYPE'.repeat(LONG), `<a ${'-'.repeat(LONG)}`, `<a${' '.repeat(LONG)}x`, `<a x="${'<a y="'.repeat(LONG)}`]) {
    assert.deepEqual(markupsFromXfdf(`<xfdf><annots>${junk}</annots></xfdf>`, () => invertMatrix(matrix)), []);
  }
});
