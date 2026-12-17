import assert from 'node:assert/strict';
import test from 'node:test';
import { parseInline, parseMarkdown, safeHref, type Block } from './markdown';

test('inline: bold, italic, code, links, bare addresses and escapes', () => {
  assert.deepEqual(parseInline('a **b** *c* `d` _e_'), [
    { t: 'text', text: 'a ' },
    { t: 'strong', children: [{ t: 'text', text: 'b' }] },
    { t: 'text', text: ' ' },
    { t: 'em', children: [{ t: 'text', text: 'c' }] },
    { t: 'text', text: ' ' },
    { t: 'code', text: 'd' },
    { t: 'text', text: ' ' },
    { t: 'em', children: [{ t: 'text', text: 'e' }] },
  ]);
  assert.deepEqual(parseInline('see [the spec](https://example.com/a) or https://example.com/b.'), [
    { t: 'text', text: 'see ' },
    { t: 'link', href: 'https://example.com/a', children: [{ t: 'text', text: 'the spec' }] },
    { t: 'text', text: ' or ' },
    { t: 'link', href: 'https://example.com/b', children: [{ t: 'text', text: 'https://example.com/b' }] },
    { t: 'text', text: '.' },
  ]);
  // Unclosed markers and snake_case stay text; an escaped star is a star.
  assert.deepEqual(parseInline('2 * 3 and wall_area_total \\*x'), [{ t: 'text', text: '2 * 3 and wall_area_total *x' }]);
});

test('links to anything but the web or mail stay text', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('file:///etc/passwd'), null);
  assert.equal(safeHref('mailto:a@example.com'), 'mailto:a@example.com');
  assert.deepEqual(parseInline('[x](javascript:void)'), [{ t: 'text', text: 'x' }]);
});

test('blocks: headings, lists, quotes, rules, paragraphs with line breaks', () => {
  const blocks = parseMarkdown('## Totals\n\n- one\n- two **2**\n\n1. first\n2. second\n\n> note\n\n---\nline a\nline b');
  assert.deepEqual(
    blocks.map((b) => b.t),
    ['h', 'ul', 'ol', 'quote', 'hr', 'p'],
  );
  const ul = blocks[1] as { items: { t: string; children: unknown[] }[][] };
  assert.equal(ul.items.length, 2);
  assert.deepEqual(ul.items[1]![0]!.children, [{ t: 'text', text: 'two ' }, { t: 'strong', children: [{ t: 'text', text: '2' }] }]);
  assert.deepEqual((blocks[5] as { children: unknown[] }).children, [{ t: 'text', text: 'line a' }, { t: 'br' }, { t: 'text', text: 'line b' }]);
});

test('fenced code keeps its text, language and place in the reply', () => {
  const text = 'Here:\n```calc\ntotal = 2 * 3\n```\nDone';
  const blocks = parseMarkdown(text);
  assert.equal(blocks.length, 3);
  const code = blocks[1] as { t: string; lang: string; text: string; start: number };
  assert.equal(code.lang, 'calc');
  assert.equal(code.text, 'total = 2 * 3');
  assert.equal(text.slice(code.start, code.start + code.text.length), 'total = 2 * 3');
});

test('tables', () => {
  const blocks = parseMarkdown('| Item | Qty |\n|---|--:|\n| GWB | 12 |\n| Studs | 40 |');
  assert.equal(blocks.length, 1);
  const table = blocks[0] as { t: string; head: unknown[]; rows: unknown[][] };
  assert.equal(table.t, 'table');
  assert.deepEqual(table.head, [[{ t: 'text', text: 'Item' }], [{ t: 'text', text: 'Qty' }]]);
  assert.deepEqual(table.rows[1], [[{ t: 'text', text: 'Studs' }], [{ t: 'text', text: '40' }]]);
});

test('quotes nested without end stop nesting at 16 levels, the rest read as text', () => {
  // 100,000 levels would overflow the stack if each one were parsed inside the last.
  const blocks = parseMarkdown('>'.repeat(100_000) + ' deep');
  let depth = 0;
  let at: Block[] = blocks;
  while (at[0]?.t === 'quote') {
    depth++;
    at = at[0].children;
  }
  assert.equal(depth, 16);
  assert.equal(at[0]?.t, 'p');
});

// The inputs below are long enough that the old patterns (quadratic or cubic on them) would run for
// minutes; each test checks the result, which the linear parser reaches in one pass.
const N = 200_000;

test('headings and table separators on long lines of spaces are read in one pass', () => {
  assert.deepEqual(parseMarkdown('## Title ##  '), [{ t: 'h', level: 2, children: [{ t: 'text', text: 'Title' }] }]);
  assert.deepEqual(parseMarkdown('#notaheading'), [{ t: 'p', children: [{ t: 'text', text: '#notaheading' }] }]);
  const spaced = 'a' + ' '.repeat(N) + 'x';
  assert.deepEqual(parseMarkdown('# ' + spaced), [{ t: 'h', level: 1, children: [{ t: 'text', text: spaced }] }]);
  // Not a separator (it ends in x), so both lines are one paragraph.
  const notSeparator = '--' + ' '.repeat(N) + 'x';
  assert.deepEqual(parseMarkdown('a | b\n' + notSeparator), [{ t: 'p', children: [{ t: 'text', text: 'a | b' }, { t: 'br' }, { t: 'text', text: notSeparator }] }]);
  const table = parseMarkdown('a | b\n|' + ' '.repeat(N) + ':--|---:' + ' '.repeat(N) + '|\n1 | 2');
  assert.equal(table[0]?.t, 'table');
});

/** The text of inline nodes, markers dropped. */
const flat = (xs: ReturnType<typeof parseInline>): string => xs.map((x) => ('text' in x ? x.text : 'children' in x ? flat(x.children) : '')).join('');

test('unclosed links, emphasis and code repeated through a long reply stay text, read in one pass', () => {
  for (const text of ['['.repeat(N), '[a]('.repeat(N / 4), '[a](b '.repeat(N / 6), '*a '.repeat(N / 3), '_a _'.repeat(N / 4) + 'b', '``a`'.repeat(N / 4)]) {
    assert.ok(flat(parseInline(text)).length <= text.length);
  }
  assert.deepEqual(parseInline('['.repeat(N)), [{ t: 'text', text: '['.repeat(N) }]);
  assert.deepEqual(parseInline('*a '.repeat(N / 3)), [{ t: 'text', text: '*a '.repeat(N / 3) }]);
  assert.deepEqual(parseInline('[a]('.repeat(N / 4)), [{ t: 'text', text: '[a]('.repeat(N / 4) }]);
  // An unclosed run of backticks is text; a later run of the same length still closes code.
  assert.deepEqual(parseInline('```a``b``'), [{ t: 'text', text: '```a' }, { t: 'code', text: 'b' }]);
});

test('links and titles still read after the rewrite', () => {
  assert.deepEqual(parseInline('[x](https://a.test "T") [y](https://b.test)'), [
    { t: 'link', href: 'https://a.test', children: [{ t: 'text', text: 'x' }] },
    { t: 'text', text: ' ' },
    { t: 'link', href: 'https://b.test', children: [{ t: 'text', text: 'y' }] },
  ]);
  // Without its closing bracket it is no link, but the address in it is still a bare address.
  assert.deepEqual(parseInline('[x](https://a.test "T"'), [
    { t: 'text', text: '[x](' },
    { t: 'link', href: 'https://a.test', children: [{ t: 'text', text: 'https://a.test' }] },
    { t: 'text', text: ' "T"' },
  ]);
});

test('emphasis nested without end stops nesting at 16 levels', () => {
  const text = '*_'.repeat(1000) + 'x' + '_*'.repeat(1000);
  let depth = 0;
  let at = parseInline(text);
  while (at.length === 1 && (at[0]!.t === 'em' || at[0]!.t === 'strong')) {
    depth++;
    at = (at[0] as { children: ReturnType<typeof parseInline> }).children;
  }
  assert.ok(depth <= 16, `nested ${depth} deep`);
});
