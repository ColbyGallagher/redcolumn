import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MarkupStyle } from '@nb/markup';
import { editorBackground } from './editorBackground.ts';

const style = (over: Partial<MarkupStyle>): MarkupStyle => ({ stroke: '#e11d48', fill: null, width: 1, opacity: 1, ...over });

/** WCAG contrast ratio, worked here so the tests do not lean on the code under test. */
function ratio(a: string, b: string): number {
  const lum = (c: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const v = parseInt(c.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The editor is white when nothing is returned (styles.css). */
const shown = (s: MarkupStyle, spans: Parameters<typeof editorBackground>[1] = []) => editorBackground(s, spans) ?? '#ffffff';

for (const c of ['#eab308', '#facc15', '#00ffff', '#22d3ee', '#00ff00', '#ffffff']) {
  test(`${c} text from the line colour, no fill, is not typed on its own colour`, () => {
    assert.ok(ratio(c, shown(style({ stroke: c }))) >= 2);
  });
}

test('a fill the same colour as the text is not used', () => {
  assert.ok(ratio('#facc15', shown(style({ textColor: '#facc15', fill: '#facc15', fillOpacity: 0.2 }))) >= 2);
});

test('dark text is typed on white', () => {
  assert.equal(editorBackground(style({})), undefined);
  assert.equal(editorBackground(style({ stroke: '#000000', fill: '#000000', fillOpacity: 0.2 })), undefined);
});

test('light text keeps a fill it can be read on', () => {
  assert.equal(editorBackground(style({ stroke: '#7f1d1d', fill: '#7f1d1d', textColor: '#ffffff' })), '#7f1d1d');
});

test('light text with no fill keeps a dark line colour behind it', () => {
  assert.equal(editorBackground(style({ stroke: '#1e3a8a', textColor: '#ffffff' })), '#1e3a8a');
});

test('words coloured apart can be read along with the rest', () => {
  const cases: [string, string][] = [
    ['#000000', '#ffffff'],
    ['#000000', '#facc15'],
    ['#facc15', '#000000'],
  ];
  for (const [own, word] of cases) {
    const bg = shown(style({ textColor: own }), [{ start: 0, end: 4, style: { color: word } }]);
    assert.ok(ratio(own, bg) >= 2 && ratio(word, bg) >= 2, `${own} with ${word} on ${bg}`);
  }
});
