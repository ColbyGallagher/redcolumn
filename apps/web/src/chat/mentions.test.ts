import assert from 'node:assert/strict';
import test from 'node:test';
import { activeMention, chipBefore, insertMention, matchScore, mentionContext, mentionRanges, rankMentions, type Mentionable } from './mentions';

const ITEMS: Mentionable[] = [
  { kind: 'document', key: 'd1', label: 'Site plan.pdf', documentId: 'd1' },
  { kind: 'document', key: 'd2', label: 'Plan rev 2.pdf', documentId: 'd2' },
  { kind: 'sheet', key: 'd1:3', label: 'A-201', detail: 'Floor Plan', documentId: 'd1', pageIndex: 3 },
  { kind: 'image', key: 'markup:p1', label: 'Pump photo', documentId: 'd1', pageIndex: 0, markupId: 'p1' },
  { kind: 'model', key: 'm1', label: 'Tower.ifc', documentId: 'm1' },
];

test('a mention starts at "@" at the start of a word and runs to the caret', () => {
  assert.deepEqual(activeMention('look at @Si', 11), { start: 8, query: 'Si' });
  assert.deepEqual(activeMention('@', 1), { start: 0, query: '' });
  assert.deepEqual(activeMention('(@pl', 4), { start: 1, query: 'pl' });
  // An email address, a line break, or a caret before the "@" is not one.
  assert.equal(activeMention('mail a@b.com', 12), null);
  assert.equal(activeMention('@pl\nx', 5), null);
  assert.equal(activeMention('x @pl', 1), null);
});

test('match scores: exact, prefix, word start, substring, letters in order', () => {
  assert.equal(matchScore('Tower.ifc', 'tower.ifc'), 100);
  assert.ok(matchScore('Site plan.pdf', 'site') > matchScore('Site plan.pdf', 'plan'));
  assert.ok(matchScore('Site plan.pdf', 'plan') > matchScore('Site plan.pdf', 'lan'));
  assert.ok(matchScore('Site plan.pdf', 'lan') > matchScore('Site plan.pdf', 'spl'));
  assert.ok(matchScore('Site plan.pdf', 'spl') > 0);
  assert.equal(matchScore('Site plan.pdf', 'xyz'), 0);
});

test('ranking: best match first, then by kind, then as listed', () => {
  assert.deepEqual(
    rankMentions(ITEMS, 'plan').map((i) => i.key),
    // "Plan rev 2" starts with it; "Site plan" has it at a word start.
    ['d2', 'd1'],
  );
  // An empty query lists everything, documents first.
  assert.deepEqual(rankMentions(ITEMS, '').map((i) => i.kind), ['document', 'document', 'sheet', 'image', 'model']);
  assert.equal(rankMentions(ITEMS, '', 2).length, 2);
});

test('picking an item puts its token in and the caret after a space', () => {
  const text = 'check @si please';
  const out = insertMention(text, { start: 6, query: 'si' }, 9, ITEMS[0]!);
  assert.equal(out.text, 'check @Site plan.pdf please');
  assert.equal(out.caret, 'check @Site plan.pdf '.length);
  const end = insertMention('@a', { start: 0, query: 'a' }, 2, ITEMS[2]!);
  assert.deepEqual(end, { text: '@A-201 ', caret: 7 });
});

test('chips are found where their token still is; the longest label wins', () => {
  const picked = [ITEMS[1]!, { kind: 'document', key: 'x', label: 'Plan', documentId: 'x' } as Mentionable];
  const text = 'Compare @Plan rev 2.pdf with @Plan and email@Plan';
  const ranges = mentionRanges(text, picked);
  assert.deepEqual(
    ranges.map((r) => [r.start, r.end, r.item.key]),
    [
      [8, 8 + '@Plan rev 2.pdf'.length, 'd2'],
      [29, 34, 'x'],
    ],
  );
  assert.equal(chipBefore(text, 34, picked)?.item.key, 'x');
  assert.equal(chipBefore(text, 33, picked), null);
});

test('the context the AI gets lists each mention once, with its ids', () => {
  const text = 'Is @Pump photo on @A-201? And @Pump photo again';
  assert.equal(
    mentionContext(text, ITEMS),
    '[The person mentioned these. Use the ids with the tools.]\n' +
      '- @Pump photo: picture (document id d1, page 1, markup id p1)\n' +
      '- @A-201: sheet (document id d1, page 4, Floor Plan)',
  );
  assert.equal(mentionContext('no chips here', ITEMS), '');
});
