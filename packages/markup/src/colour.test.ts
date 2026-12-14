import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeColour, safeColour, withSafeColours } from './colour.ts';
import { DEFAULT_STYLES, type Markup, type MarkupStyle } from './model.ts';
import { invertMatrix, markupsFromXfdf } from './xfdf.ts';
import type { Matrix } from './export.ts';
import { importColumnsXml } from './columns.ts';
import { sanitizeTemplates } from './estimating.ts';

test('plain colours pass: hex of 3, 4, 6 and 8 digits, rgb()/rgba() of numbers or percentages, named colours', () => {
  for (const c of ['#f00', '#F00a', '#ff0000', '#FF000080', 'rgb(255, 0, 0)', 'rgba(255,0,0,0.5)', 'rgb(100%, 0%, 0%)', 'rgba(10%,20%,30%,50%)', 'red', 'RebeccaPurple', 'transparent']) {
    assert.equal(isSafeColour(c), true, c);
  }
});

test('colour text that could reach other CSS or make a request is refused', () => {
  const bad = [
    'url(https://example.com/x.png)',
    'URL(//example.com/x)',
    'red url(https://example.com/x)',
    'image-set("https://example.com/x" 1x)',
    'expression(alert(1))',
    'var(--x)',
    'red; background-image: url(https://example.com/x)',
    'red;',
    '#ff0000;',
    're\\64',
    '\\72\\65\\64',
    'red /* x */',
    'rgb(255 0 0)',
    'rgb(1e3, 0, 0)',
    'rgb(calc(1), 0, 0)',
    'rgb(255, 0, 0',
    '#ff00f',
    '#gg0000',
    '#ff0000ff00',
    'currentcolor x',
    ' red',
    '',
    'notacolour',
  ];
  for (const c of bad) assert.equal(isSafeColour(c), false, c);
  assert.equal(isSafeColour(null), false);
  assert.equal(isSafeColour(12), false);
  assert.equal(isSafeColour({ toString: () => 'red' }), false);
});

test('very long colour text is refused without being parsed', () => {
  // Past the length cap whatever it holds, including text that would otherwise match.
  assert.equal(isSafeColour('#' + 'f'.repeat(1_000_000)), false);
  assert.equal(isSafeColour('rgb(' + ' '.repeat(100_000) + '1,1,1)'), false);
  assert.equal(isSafeColour('rgb(1,1,1' + ','.repeat(100_000)), false);
});

test('safeColour gives the fallback for refused text', () => {
  assert.equal(safeColour('#123456', undefined), '#123456');
  assert.equal(safeColour('url(https://example.com/x)', undefined), undefined);
  assert.equal(safeColour('url(https://example.com/x)', '#9aa1a9'), '#9aa1a9');
});

test('a style with refused colours: line black, fill none, text and hatch colours unset; a clean style is the same object', () => {
  const clean: MarkupStyle = { ...DEFAULT_STYLES.rect, stroke: '#112233', fill: '#445566', textColor: 'red', hatchColor: '#abc' };
  assert.equal(withSafeColours(clean), clean);
  const bad = 'url(https://example.com/x)';
  const out = withSafeColours({ ...clean, stroke: bad, fill: bad, textColor: bad, hatchColor: bad });
  assert.equal(out.stroke, '#000000');
  assert.equal(out.fill, null);
  assert.equal('textColor' in out, false);
  assert.equal('hatchColor' in out, false);
  assert.equal(out.width, clean.width);
});

// A 400 × 300 page: page space is y down from the top, user space y up.
const matrix: Matrix = [1, 0, 0, -1, 0, 300];
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

test("an XFDF annotation's colour text that is not a plain colour does not reach the markup", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<square page="0" rect="10,200,110,280" color="url(https://example.com/a)" interior-color="var(--x)" width="2" name="sq" title="X"/>
<square page="0" rect="10,200,110,280" color="#00FF00" width="2" name="ok" title="X"/>
</annots></xfdf>`;
  const [sq, ok] = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.equal(sq!.style.stroke, '#000000');
  assert.equal(sq!.style.fill, null);
  assert.equal(ok!.style.stroke, '#00FF00');
});

test("this app's own markup data in XFDF has its colours checked too", () => {
  const m: Markup = { id: 'm1', type: 'rect', pageIndex: 0, points: [[0, 0], [10, 10]], style: { ...DEFAULT_STYLES.rect, stroke: 'red;background:url(https://example.com/x)', textColor: 'url(x)' }, status: 'none', author: 'Ann', createdAt: 1, modifiedAt: 2 };
  const xml = `<?xml version="1.0" encoding="UTF-8"?><xfdf xmlns="http://ns.adobe.com/xfdf/"><annots><square page="0" rect="0,0,10,10" name="m1" nb-data="${b64(JSON.stringify(m))}"/></annots></xfdf>`;
  const [back] = markupsFromXfdf(xml, () => invertMatrix(matrix));
  assert.equal(back!.style.stroke, '#000000');
  assert.equal(back!.style.textColor, undefined);
});

test('a status colour from a columns file that is not a plain colour gets the default grey', () => {
  // The two statuses as a DOM parser reads `<CustomColumns><Status .../><Status .../></CustomColumns>` (Node has no DOMParser).
  const status = (attrs: Record<string, string>) => ({ getAttribute: (n: string) => attrs[n] ?? null });
  const statuses = [status({ Id: 'a', Name: 'A', Color: 'url(https://example.com/s)' }), status({ Id: 'b', Name: 'B', Color: '#123456' })];
  const root = { nodeName: 'CustomColumns', getElementsByTagName: (n: string) => (n === 'Status' ? statuses : []) };
  const parser = { parseFromString: () => ({ documentElement: root, getElementsByTagName: () => [] }) } as unknown as DOMParser;
  const set = importColumnsXml('<CustomColumns/>', parser);
  assert.equal(set.statuses?.find((s) => s.id === 'a')?.color, '#9aa1a9');
  assert.equal(set.statuses?.find((s) => s.id === 'b')?.color, '#123456');
});

test("a takeoff template's style from an estimating file has its colours checked", () => {
  const [t] = sanitizeTemplates([{ id: 't', name: 'Walls', tool: 'polylength', preset: { style: { stroke: 'url(https://example.com/t)', fill: null, width: 2, opacity: 1 } } }]);
  assert.equal(t!.preset.style!.stroke, '#000000');
});
