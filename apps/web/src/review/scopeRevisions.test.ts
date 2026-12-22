import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerClientError } from '../connect/client.ts';
import { addScopeRevision, awaitsProcessing, blockerMessage, newerRevisions, pollDelayMs, type ScopeRevisionsView } from './scopeRevisions.ts';

const view: ScopeRevisionsView = {
  scopeId: 's1',
  kind: 'session',
  canAdd: true,
  documents: [
    { id: 'd1', number: 'S-101', title: 'Roof', included: [{ id: 'r1', label: 'A' }], newer: [] },
    {
      id: 'd2',
      number: 'S-102',
      title: 'Sections',
      included: [
        { id: 'r2', label: 'A' },
        { id: 'r3', label: 'B' },
      ],
      newer: [
        { id: 'r4', label: 'C', blocker: null },
        { id: 'r5', label: 'D', blocker: 'sheets_not_confirmed' },
      ],
    },
    { id: 'd3', number: 'S-103', title: 'Details', included: [], newer: [{ id: 'r6', label: '1', blocker: null }] },
  ],
};

test('there is a notice for each newer revision, naming the newest one included', () => {
  assert.deepEqual(
    newerRevisions(view).map((n) => [n.documentNumber, n.currentLabel, n.revision.label]),
    [
      ['S-102', 'B', 'C'],
      ['S-102', 'B', 'D'],
      ['S-103', null, '1'],
    ],
  );
});

test('the list is read again only while a newer revision is being processed', () => {
  assert.equal(awaitsProcessing(view), false);
  const reading: ScopeRevisionsView = {
    ...view,
    documents: [{ ...view.documents[0]!, newer: [{ id: 'r7', label: 'B', blocker: 'revision_not_ready' }] }],
  };
  assert.equal(awaitsProcessing(reading), true);
  // So is it while the included one is being read.
  const base: ScopeRevisionsView = {
    ...view,
    documents: [{ ...view.documents[0]!, newer: [{ id: 'r7', label: 'B', blocker: 'base_not_ready' }] }],
  };
  assert.equal(awaitsProcessing(base), true);
});

test('each blocker has its own words, naming the included revision when that is the one being read', () => {
  assert.equal(blockerMessage('sheets_not_confirmed', 'session', 'A'), 'Confirm the sheets of this revision before adding it.');
  assert.equal(blockerMessage('revision_not_ready', 'session', 'A'), 'The server is reading the PDF…');
  assert.equal(blockerMessage('base_not_ready', 'session', 'A'), 'Revision A included in this session is still being read.');
  assert.equal(blockerMessage('base_not_ready', 'review', 'A'), 'Revision A included in this review is still being read.');
});

test('polling goes on after failed reads, waiting longer each time up to a limit', () => {
  const reading: ScopeRevisionsView = {
    ...view,
    documents: [{ ...view.documents[0]!, newer: [{ id: 'r7', label: 'B', blocker: 'revision_not_ready' }] }],
  };
  // 1.5 s, doubled for each failure, never more than 30 s.
  assert.deepEqual(
    [0, 1, 2, 4, 5, 2000].map((failures) => pollDelayMs(reading, failures)),
    [1500, 3000, 6000, 24_000, 30_000, 30_000],
  );
  assert.equal(pollDelayMs(view, 0), null);
  assert.equal(pollDelayMs(null, 3), null);
});

test('adding a revision posts its id, and a refusal keeps the code the server gave', async () => {
  const sent: [string, string | undefined, unknown][] = [];
  await addScopeRevision('p 1', 's/1', 'r4', async (input, init) => {
    sent.push([input, init?.method, init?.body]);
    return new Response('{"added":true}', { status: 201 });
  });
  assert.deepEqual(sent, [['/api/projects/p%201/scopes/s%2F1/revisions', 'POST', '{"revisionId":"r4"}']]);
  await assert.rejects(
    addScopeRevision('p1', 's1', 'r5', async () => new Response('{"error":"sheets_not_confirmed"}', { status: 409 })),
    (err: unknown) => err instanceof ServerClientError && err.status === 409 && err.code === 'sheets_not_confirmed',
  );
});
