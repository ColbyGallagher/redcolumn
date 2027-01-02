import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Markup, MarkupType } from '@nb/markup';
import { canNumber, formatNumber, nextNumber, nextStampNumber, numberTemplate } from './sequence.ts';

let id = 0;
const mk = (type: MarkupType, text?: string, extra: Partial<Markup> = {}): Markup => ({
  id: `m${id++}`,
  type,
  pageIndex: 0,
  points: [[0, 0], [10, 10]],
  style: { stroke: '#000000', fill: 'none', width: 1, opacity: 1 },
  status: 'none',
  author: '',
  createdAt: 0,
  modifiedAt: 0,
  ...(text === undefined ? {} : { text }),
  ...extra,
});
const FW = { start: 1, increment: 1, prefix: 'FW-' };

test('the next number is one increment past the highest, gaps left alone', () => {
  assert.equal(nextNumber(FW, []), 1);
  assert.equal(nextNumber(FW, [mk('callout', 'FW-2'), mk('text', 'FW-7'), mk('typewriter', ' FW-3 ')]), 8);
  assert.equal(nextNumber({ ...FW, start: 10, increment: 5 }, []), 10);
  assert.equal(nextNumber({ ...FW, start: 10, increment: 5 }, [mk('callout', 'FW-20')]), 25);
});

test('other prefixes, other text and shapes that are not text are not counted', () => {
  const markups = [mk('callout', 'EW-9'), mk('callout', 'FW-9a'), mk('callout', 'see FW-9'), mk('rect', 'FW-9'), mk('callout', '9')];
  assert.equal(nextNumber(FW, markups), 1);
});

test('prefix and suffix are matched as written, not as patterns', () => {
  const s = { start: 1, increment: 1, prefix: 'A.(', suffix: ')+' };
  assert.equal(nextNumber(s, [mk('text', 'A.(4)+')]), 5);
  assert.equal(nextNumber(s, [mk('text', 'AX(4)+'), mk('text', 'A.(4)))')]), 1);
});

test('zero padding, and a padded number read back', () => {
  assert.equal(formatNumber({ ...FW, digits: 3 }, 7), 'FW-007');
  assert.equal(formatNumber({ ...FW, digits: 2 }, 123), 'FW-123');
  assert.equal(nextNumber({ ...FW, digits: 3 }, [mk('callout', 'FW-009')]), 10);
});

test('a single callout is numbered on from the document, and its formatting runs are dropped', () => {
  const tool = [mk('callout', 'FW-1', { spans: [{ start: 0, end: 2, style: { bold: true } }] })];
  const [placed] = numberTemplate(tool, FW, [mk('callout', 'FW-3')]);
  assert.equal(placed!.text, 'FW-4');
  assert.equal(placed!.spans, undefined);
  // A tool saved with words, then given a sequence, numbers them.
  assert.equal(numberTemplate([mk('callout', 'note')], FW, [])[0]!.text, 'FW-1');
});

test('a group numbers the text that holds a number and keeps the rest', () => {
  const group = [mk('ellipse', undefined, { groupId: 'g' }), mk('text', '1', { groupId: 'g' }), mk('text', 'A101', { groupId: 'g' })];
  const out = numberTemplate(group, { start: 7, increment: 1 }, []);
  assert.deepEqual(out.map((m) => m.text), [undefined, '7', 'A101']);
});

test('without a prefix only markups like the tool count', () => {
  const s = { start: 1, increment: 1 };
  const tool = [mk('callout', '1', { subject: 'Wall' })];
  const all = [mk('text', '500'), mk('callout', '40', { subject: 'Door' }), mk('callout', '3', { subject: 'Wall' })];
  assert.equal(numberTemplate(tool, s, all)[0]!.text, '4');
});

test('which tools can be numbered', () => {
  assert.equal(canNumber({ type: 'callout' }), true);
  assert.equal(canNumber({ type: 'flagLabel' }), true);
  assert.equal(canNumber({ type: 'rect' }), false);
  assert.equal(canNumber({ type: 'ellipse', markups: [mk('ellipse'), mk('text', '1')] }), true);
});

test("a stamp's next number is read from the numbers placed stamps were given", () => {
  const stamp = (subject: string, number?: string) => mk('stamp', undefined, { subject, stamp: { lines: [], frame: 'box', ...(number ? { number } : {}) } });
  const si = { name: 'Instruction', sequence: { start: 1, increment: 1, prefix: 'SI-', digits: 3 } };
  assert.equal(nextStampNumber(si, []), 'SI-001');
  // Gaps are left; stamps sharing the prefix share the run; text markups and other prefixes do not count.
  assert.equal(nextStampNumber(si, [stamp('Instruction', 'SI-002'), stamp('Other', 'SI-007'), stamp('Instruction', 'RFI-040'), stamp('Instruction'), mk('text', 'SI-090')]), 'SI-008');
  // A bare number belongs to the stamps of that name.
  const bare = { name: 'Item', sequence: { start: 10, increment: 10 } };
  assert.equal(nextStampNumber(bare, [stamp('Item', '30'), stamp('Photo', '500')]), '40');
  assert.equal(nextStampNumber(bare, [stamp('Photo', '500')]), '10');
  assert.equal(nextStampNumber({ name: 'Draft' }, []), undefined);
});
