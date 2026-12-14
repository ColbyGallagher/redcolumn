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
