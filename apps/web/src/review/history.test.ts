// The history panel's wording and its call to the server. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StatusDef } from '@nb/ops';
import { getHistory, type HistoryEntry } from './historyApi.ts';
import { historyLines } from './historyText.ts';

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'actioned', name: 'Actioned', category: 'open' },
];

const entry = (type: string, detail: Record<string, unknown> = {}, patch: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `${type}-${Math.random()}`,
  at: 1_700_000_000_000,
  clientTime: null,
  actor: { userId: 'ada', name: 'Ada' },
  type,
  markupId: 'm1',
  issueId: null,
  detail,
  ...patch,
});

test('each change reads as who did what, with what they said set apart', () => {
  const lines = historyLines(
    [
      entry('response.patch', { body: 'M20 grade 10.9' }, { actor: { userId: 'ben', name: 'Ben' } }),
      entry('status.transition', { from: 'open', to: 'actioned', note: 'Detail revised' }),
      entry('response.create', { body: 'Which bolt?', inReplyTo: null }),
      entry('response.create', { body: 'M20', inReplyTo: 'r1' }, { actor: { userId: 'ben', name: 'Ben' } }),
      entry('issue.create', { status: 'open' }),
      entry('issue.number', { number: 7 }),
      entry('issue.patch', { checked: true }),
      entry('response.delete'),
    ],
    STATUSES,
  );
  assert.deepEqual(
    lines.map((l) => [l.text, l.quote]),
    [
      ['Ben edited a reply', 'M20 grade 10.9'],
      ['Ada changed the status from Open to Actioned', 'Detail revised'],
      ['Ada replied', 'Which bolt?'],
      ['Ben replied to a reply', 'M20'],
      ['Ada raised an issue, set to Open', null],
      ['The issue was numbered 7', null],
      ['Ada checked the issue', null],
      ['Ada deleted a reply', null],
    ],
  );
});

test('a person who has left the project is still named as someone who did it', () => {
  const [line] = historyLines([entry('markup.delete', {}, { actor: { userId: 'gone', name: null } })], STATUSES);
  assert.equal(line!.text, 'Someone who has left the project deleted a markup');
});

test('a markup placed as it was made is one change, and a placement of an existing markup is its own', () => {
  const made = [entry('placement.create'), entry('markup.create')];
  assert.deepEqual(historyLines(made, STATUSES).map((l) => l.text), ['Ada added a markup']);
  const later = [entry('placement.create', {}, { markupId: 'm2' })];
  assert.deepEqual(historyLines(later, STATUSES).map((l) => l.text), ['Ada placed a markup on this revision']);
});

test('a change made offline says when it was made', () => {
  const [offline, live] = historyLines(
    [entry('markup.patch', {}, { clientTime: 1_700_000_000_000 - 3_600_000 }), entry('markup.patch', {}, { clientTime: 1_700_000_000_000 - 2_000 })],
    STATUSES,
  );
  assert.equal(offline!.madeAt, 1_700_000_000_000 - 3_600_000);
  assert.equal(live!.madeAt, null);
});

test('the call asks for one markup by its id, and says nothing of a stream position', async () => {
  const asked: string[] = [];
  const fetchImpl = async (input: string) => {
    asked.push(input);
    return new Response(JSON.stringify({ entries: [], next: null }), { status: 200 });
  };
  await getHistory({ projectId: 'p 1', documentId: 'd1' }, null, fetchImpl);
  await getHistory({ projectId: 'p 1', documentId: 'd1' }, 'm/1', fetchImpl);
  assert.deepEqual(asked, ['/api/projects/p%201/documents/d1/history', '/api/projects/p%201/documents/d1/history?markupId=m%2F1']);
});

test('an older page is asked for with the cursor the server gave, kept with the markup', async () => {
  const asked: string[] = [];
  const fetchImpl = async (input: string) => {
    asked.push(input);
    return new Response(JSON.stringify({ entries: [], next: null }), { status: 200 });
  };
  await getHistory({ projectId: 'p1', documentId: 'd1' }, null, fetchImpl, 'a+b/c');
  await getHistory({ projectId: 'p1', documentId: 'd1' }, 'm1', fetchImpl, 'xyz');
  assert.deepEqual(asked, ['/api/projects/p1/documents/d1/history?before=a%2Bb%2Fc', '/api/projects/p1/documents/d1/history?markupId=m1&before=xyz']);
});

test('a deleted reply shows that it was made or edited, and nothing of what it said', () => {
  const lines = historyLines(
    [
      entry('response.patch', { deleted: true }),
      entry('response.create', { inReplyTo: 'r1', kind: 'reply', deleted: true }),
      entry('response.create', { inReplyTo: null, kind: 'reply', deleted: true }),
    ],
    STATUSES,
  );
  assert.deepEqual(
    lines.map((l) => [l.text, l.quote]),
    [
      ['Ada edited a reply (since deleted)', null],
      ['Ada replied to a reply (since deleted)', null],
      ['Ada replied (since deleted)', null],
    ],
  );
});
