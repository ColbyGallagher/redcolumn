// The history panel's wording and its call to the server. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StatusDef } from '@nb/ops';
import { getHistory, type HistoryEntry, type HistoryPage } from './historyApi.ts';
import { appendOlder, mergeNewest, resumeOlder, type HistoryView } from './historyPages.ts';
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

// The panel's list: new entries join the top, and older pages already loaded stay.
const at = (n: number): HistoryEntry => ({ id: `op${n}`, at: n, clientTime: null, actor: { userId: 'ada', name: 'Ada' }, type: 'markup.create', markupId: null, issueId: null, detail: {} });
/** The history as a server holds it, ops 1..total, paged newest first by cursors it made (and can forget). */
function pagedServer(total: number, size: number) {
  const state = { total, valid: new Set<string>(), epoch: 1, asked: [] as (string | null)[] };
  const page = (before: string | null): HistoryPage => {
    state.asked.push(before);
    let top = state.total;
    if (before !== null) {
      if (!state.valid.has(before)) throw new Error('404');
      top = Number(before.split(':')[2]);
    }
    const entries = Array.from({ length: Math.min(size, top) }, (_, i) => at(top - i));
    const last = top - entries.length;
    if (last <= 0) return { entries, next: null };
    const next = `c${state.epoch}:x:${last}`;
    state.valid.add(next);
    return { entries, next };
  };
  return { state, page, restart: () => { state.valid.clear(); state.epoch++; } };
}
const ids = (v: { entries: HistoryEntry[] }) => v.entries.map((e) => e.id);

test('a reload puts new entries on top and keeps the older pages that were loaded', () => {
  const server = pagedServer(10, 3);
  let view: HistoryView = mergeNewest(null, server.page(null)).view;
  view = appendOlder(view, server.page(view.next));
  view = appendOlder(view, server.page(view.next));
  assert.deepEqual(ids(view), ['op10', 'op9', 'op8', 'op7', 'op6', 'op5', 'op4', 'op3', 'op2']);
  const cursor = view.next;
  server.state.total = 11;
  const merged = mergeNewest(view, server.page(null));
  assert.equal(merged.restarted, false);
  assert.deepEqual(ids(merged.view), ['op11', 'op10', 'op9', 'op8', 'op7', 'op6', 'op5', 'op4', 'op3', 'op2']);
  assert.equal(merged.view.next, cursor, 'Show older still goes on from the oldest shown');
});

test('a reload with nothing new changes nothing, and an entry that changed is shown as it now is', () => {
  const server = pagedServer(6, 3);
  let view: HistoryView = mergeNewest(null, server.page(null)).view;
  view = appendOlder(view, server.page(view.next));
  const again = server.page(null);
  again.entries[1] = { ...again.entries[1]!, detail: { deleted: true } };
  const merged = mergeNewest(view, again).view;
  assert.deepEqual(ids(merged), ids(view));
  assert.deepEqual(merged.entries[1]!.detail, { deleted: true });
});

test('a reload that finds more than a page of new changes starts again from the newest page', () => {
  const server = pagedServer(10, 3);
  let view: HistoryView = mergeNewest(null, server.page(null)).view;
  server.state.total = 20;
  const merged = mergeNewest(view, server.page(null));
  assert.equal(merged.restarted, true);
  assert.deepEqual(ids(merged.view), ['op20', 'op19', 'op18']);
});

test('a page that holds the whole history is the list', () => {
  const server = pagedServer(2, 3);
  const merged = mergeNewest({ entries: [at(1)], next: 'old' }, server.page(null));
  assert.deepEqual([ids(merged.view), merged.view.next, merged.restarted], [['op2', 'op1'], null, false]);
});

test('older pages that overlap what is shown add nothing twice', () => {
  const view = appendOlder({ entries: [at(5), at(4)], next: 'c' }, { entries: [at(4), at(3)], next: null });
  assert.deepEqual([ids(view), view.next], [['op5', 'op4', 'op3'], null]);
});

test('after a server restart the way on is found again, keeping everything shown', async () => {
  const server = pagedServer(10, 3);
  let view: HistoryView = mergeNewest(null, server.page(null)).view;
  view = appendOlder(view, server.page(view.next));
  assert.deepEqual(ids(view), ['op10', 'op9', 'op8', 'op7', 'op6', 'op5']);
  server.restart();
  assert.throws(() => server.page(view.next), /404/);
  // New changes came in too: they are on top, and the page that holds the oldest shown one is read to its end.
  server.state.total = 11;
  const resumed = await resumeOlder(async (before) => server.page(before), view);
  assert.deepEqual(ids(resumed), ['op11', 'op10', 'op9', 'op8', 'op7', 'op6', 'op5', 'op4', 'op3']);
  const next = appendOlder(resumed, server.page(resumed.next));
  assert.deepEqual(ids(next), ['op11', 'op10', 'op9', 'op8', 'op7', 'op6', 'op5', 'op4', 'op3', 'op2', 'op1']);
  // A history that cannot be read again is an error, which the panel says.
  await assert.rejects(resumeOlder(async () => { throw new Error('offline'); }, view), /offline/);
  await assert.rejects(resumeOlder(async () => server.page(null), { entries: [at(1)], next: 'c' }, 3), /too long/);
});
