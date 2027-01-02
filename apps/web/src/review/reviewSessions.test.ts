import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it, test } from 'node:test';
import { promisify } from 'node:util';
import { ServerClientError } from '../connect/client.ts';
import { notificationKindLabel } from './notifications.ts';
import {
  calendarDayDiff,
  canCreateReviewSession,
  canManageReviewSession,
  createSessionBlock,
  documentsAddedOrChanged,
  formatCalendarDate,
  hasNewerReadyRevision,
  latestReadyRevision,
  localTodayDate,
  onReviewSessionFocusRequested,
  OPEN_DOCUMENTS_CONFIRM_THRESHOLD,
  openSessionDocuments,
  parseYmd,
  partitionSessionDocuments,
  requestReviewSessionFocus,
  reviewersNoLongerAllowed,
  reviewersResetByEdit,
  reviewSessionDueStatus,
  reviewSessionsListState,
  sessionDocumentNames,
  sortReviewSessions,
  takeReviewSessionFocus,
  validateDueDateInput,
} from './reviewSessions.ts';
import type { DocumentSummary } from './documentsApi.ts';
import { isOlderServerReviewSessionsError, type ReviewSessionDocumentItem, type ReviewSessionRecord } from './reviewSessionsApi.ts';

const execFileAsync = promisify(execFile);

function makeSession(overrides: Partial<ReviewSessionRecord> & { id: string; name: string }): ReviewSessionRecord {
  return {
    projectId: 'p1',
    note: null,
    dueDate: null,
    state: 'open',
    version: 1,
    createdBy: { userId: 'u-admin', name: 'Mira Admin' },
    createdAt: '2026-06-01T00:00:00Z',
    updatedAt: '2026-06-01T00:00:00Z',
    closedAt: null,
    closedBy: null,
    documents: [],
    reviewers: [],
    ...overrides,
  };
}

describe('reviewSessions date and due status logic', () => {
  it('parses valid calendar dates and computes exact day differences', () => {
    assert.deepEqual(parseYmd('2026-07-04'), { year: 2026, month: 7, day: 4 });
    assert.deepEqual(parseYmd('2028-02-29'), { year: 2028, month: 2, day: 29 });
    assert.equal(parseYmd('2026-02-29'), null);
    assert.equal(parseYmd('2026-13-01'), null);

    assert.equal(calendarDayDiff('2026-07-04', '2026-07-04'), 0);
    assert.equal(calendarDayDiff('2026-07-04', '2026-07-07'), 3);
    assert.equal(calendarDayDiff('2026-07-04', '2026-07-01'), -3);
  });

  it('validates due date inputs, refusing new past dates while allowing unchanged overdue dates on edit', () => {
    const today = '2026-07-10';
    assert.equal(validateDueDateInput('', null, today), 'ok');
    assert.equal(validateDueDateInput('2026-07-10', null, today), 'ok');
    assert.equal(validateDueDateInput('2026-07-15', null, today), 'ok');
    assert.equal(validateDueDateInput('2026-07-09', null, today), 'past');
    assert.equal(validateDueDateInput('2026-02-29', null, today), 'invalid');

    // Editing an already-overdue session without changing its due date is allowed
    assert.equal(validateDueDateInput('2026-07-05', '2026-07-05', today), 'ok');
    // Changing an overdue session's due date to another past date is refused
    assert.equal(validateDueDateInput('2026-07-06', '2026-07-05', today), 'past');
    // Clearing an overdue due date is allowed
    assert.equal(validateDueDateInput('', '2026-07-05', today), 'ok');
  });

  it('computes due status: overdue only when open and unfinished for the reviewer', () => {
    const today = '2026-07-10';

    const overdueOpen = makeSession({
      id: 's1',
      name: 'Overdue',
      dueDate: '2026-07-08',
      reviewers: [
        { userId: 'u-a', name: 'Owen', email: 'owen@kestrel.example', role: 'reviewer', active: true, finishedAt: null },
        { userId: 'u-b', name: 'Priya', email: 'priya@kestrel.example', role: 'reviewer', active: true, finishedAt: '2026-07-07T10:00:00Z' },
      ],
    });
    assert.deepEqual(reviewSessionDueStatus(overdueOpen, 'u-a', today), { kind: 'overdue', daysOverdue: 2 });
    // Reviewer who finished does NOT see Overdue
    assert.deepEqual(reviewSessionDueStatus(overdueOpen, 'u-b', today), { kind: 'none' });
    // Non-reviewer observer still sees Overdue on an open session
    assert.deepEqual(reviewSessionDueStatus(overdueOpen, 'u-other', today), { kind: 'overdue', daysOverdue: 2 });

    // Closed sessions are never overdue
    const overdueClosed = { ...overdueOpen, state: 'closed' as const };
    assert.deepEqual(reviewSessionDueStatus(overdueClosed, 'u-a', today), { kind: 'none' });

    // Due today and upcoming
    assert.deepEqual(
      reviewSessionDueStatus(makeSession({ id: 's2', name: 'Today', dueDate: '2026-07-10' }), 'u-a', today),
      { kind: 'today' },
    );
    assert.deepEqual(
      reviewSessionDueStatus(makeSession({ id: 's3', name: 'Soon', dueDate: '2026-07-14' }), 'u-a', today),
      { kind: 'upcoming', days: 4 },
    );
  });

  it('sorts open unfinished sessions for current user first, soonest due first, no date last', () => {
    const revUnfinished = { userId: 'me', name: 'Me', email: 'me@kestrel.example', role: 'reviewer' as const, active: true, finishedAt: null };
    const revFinished = { ...revUnfinished, finishedAt: '2026-07-01T00:00:00Z' };

    const sClosed = makeSession({ id: 'closed', name: 'Closed', state: 'closed', dueDate: '2026-07-01', reviewers: [revUnfinished] });
    const sOtherDue = makeSession({ id: 'other-due', name: 'Other', dueDate: '2026-07-02', reviewers: [] });
    const sMineFinished = makeSession({ id: 'mine-fin', name: 'Mine Fin', dueDate: '2026-07-03', reviewers: [revFinished] });
    const sMineNoDate = makeSession({ id: 'mine-nodate', name: 'Mine No Date', dueDate: null, reviewers: [revUnfinished] });
    const sMineLater = makeSession({ id: 'mine-later', name: 'Mine Later', dueDate: '2026-07-20', reviewers: [revUnfinished] });
    const sMineSoon = makeSession({ id: 'mine-soon', name: 'Mine Soon', dueDate: '2026-07-05', reviewers: [revUnfinished] });

    const ordered = sortReviewSessions([sClosed, sOtherDue, sMineNoDate, sMineLater, sMineFinished, sMineSoon], 'me');
    assert.deepEqual(
      ordered.map((s) => s.id),
      ['mine-soon', 'mine-later', 'mine-nodate', 'mine-fin', 'other-due', 'closed'],
    );
  });

  it('formats YYYY-MM-DD without a 1-day shift in time zones ahead of and behind UTC', async () => {
    const script = `
      import { formatCalendarDate, localTodayDate } from './src/review/reviewSessions.ts';
      const formatted = formatCalendarDate('2026-07-04', 'en-US');
      const today = localTodayDate(new Date(2026, 6, 4, 0, 5, 0));
      process.stdout.write(JSON.stringify({ formatted, today }));
    `;
    const webDir = new URL('../..', import.meta.url);
    for (const tz of ['Pacific/Auckland', 'America/Los_Angeles']) {
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--experimental-transform-types', '--import', './test/resolve-ts.mjs', '--input-type=module', '-e', script],
        { cwd: webDir, env: { ...process.env, TZ: tz } },
      );
      const parsed = JSON.parse(stdout) as { formatted: string; today: string };
      assert.ok(parsed.formatted.includes('4') && parsed.formatted.includes('2026'), `TZ=${tz}: ${parsed.formatted}`);
      assert.equal(parsed.today, '2026-07-04', `TZ=${tz}`);
    }
  });

  it('checks permissions, older server detection, focus pub-sub, and notification labels', () => {
    assert.equal(canCreateReviewSession('project_admin'), true);
    assert.equal(canCreateReviewSession('reviewer'), true);
    assert.equal(canCreateReviewSession('viewer'), false);

    const ownedByA = makeSession({ id: 's1', name: 'Owned', createdBy: { userId: 'u-a', name: 'Owen' } });
    assert.equal(canManageReviewSession(ownedByA, 'project_admin', 'u-other'), true);
    assert.equal(canManageReviewSession(ownedByA, 'reviewer', 'u-a'), true);
    assert.equal(canManageReviewSession(ownedByA, 'reviewer', 'u-b'), false);
    assert.equal(canManageReviewSession(ownedByA, 'viewer', 'u-a'), false);

    assert.equal(isOlderServerReviewSessionsError(new ServerClientError(404, 'Not Found')), true);
    assert.equal(isOlderServerReviewSessionsError(new ServerClientError(404, 'http_404')), true);
    assert.equal(isOlderServerReviewSessionsError(new ServerClientError(404, 'not_found')), false);
    assert.equal(isOlderServerReviewSessionsError(new ServerClientError(500, 'internal')), false);

    let fired = 0;
    const off = onReviewSessionFocusRequested(() => {
      fired += 1;
    });
    requestReviewSessionFocus('p1', 'rs-99');
    assert.equal(fired, 1);
    assert.equal(takeReviewSessionFocus('p2'), null);
    assert.equal(takeReviewSessionFocus('p1'), 'rs-99');
    assert.equal(takeReviewSessionFocus('p1'), null);
    off();

    assert.equal(notificationKindLabel('review_session_assigned'), 'Review session');
    assert.equal(notificationKindLabel('review_session_due_date_changed'), 'Review due date');
    assert.equal(notificationKindLabel('review_session_documents_changed'), 'Review documents updated');
    assert.equal(typeof formatCalendarDate('2026-07-04', 'en-AU'), 'string');
  });

  it('distinguishes offline-unloaded from empty list and keeps loaded sessions read-only offline', () => {
    assert.equal(
      reviewSessionsListState({ olderServer: false, offline: true, hasLoaded: false, loading: false, count: 0 }),
      'offline_unloaded',
    );
    assert.equal(
      reviewSessionsListState({ olderServer: false, offline: true, hasLoaded: true, loading: false, count: 2 }),
      'list',
    );
    assert.equal(
      reviewSessionsListState({ olderServer: false, offline: true, hasLoaded: true, loading: false, count: 0 }),
      'empty',
    );
    assert.equal(
      reviewSessionsListState({ olderServer: true, offline: false, hasLoaded: false, loading: false, count: 0 }),
      'older_server',
    );
  });

  it('partitions ready vs skipped documents and carries on past open failures', async () => {
    assert.equal(OPEN_DOCUMENTS_CONFIRM_THRESHOLD, 10);
    const docs = [
      { documentId: 'd1', revisionId: 'r1', number: 'A-101', title: 'Floor', revisionLabel: '1', processingStatus: 'ready' as const },
      { documentId: 'd2', revisionId: 'r2', number: 'S-201', title: 'Roof', revisionLabel: '1', processingStatus: 'processing' as const },
      { documentId: 'd3', revisionId: 'r3', number: 'M-301', title: 'HVAC', revisionLabel: '1', processingStatus: 'ready' as const },
    ];
    const { ready, skipped } = partitionSessionDocuments(docs);
    assert.deepEqual(ready.map((d) => d.documentId), ['d1', 'd3']);
    assert.deepEqual(skipped.map((d) => d.documentId), ['d2']);

    const attempted: string[] = [];
    const res = await openSessionDocuments(ready, async (doc) => {
      attempted.push(doc.documentId);
      if (doc.documentId === 'd1') throw new Error('network error');
    });
    assert.deepEqual(attempted, ['d1', 'd3']);
    assert.equal(res.openedCount, 1);
    assert.deepEqual(res.failed.map((d) => d.documentId), ['d1']);
  });

  it('detects document additions/revision changes, finished reviewer resets, and newer revisions', () => {
    const session = makeSession({
      id: 's-edit',
      name: 'Edit Check',
      documents: [
        { documentId: 'd1', revisionId: 'r1', number: 'A-101', title: 'Floor', revisionLabel: '1', processingStatus: 'ready' },
        { documentId: 'd2', revisionId: 'r2', number: 'S-201', title: 'Roof', revisionLabel: '1', processingStatus: 'ready' },
      ],
      reviewers: [
        { userId: 'u-fin', name: 'Owen', email: 'owen@kestrel.example', role: 'reviewer', active: true, finishedAt: '2026-07-01T00:00:00Z' },
        { userId: 'u-open', name: 'Priya', email: 'priya@kestrel.example', role: 'reviewer', active: true, finishedAt: null },
      ],
    });

    // Removing d2 alone does NOT trigger reset
    const removedOnly = new Map([['d1', 'r1']]);
    assert.equal(documentsAddedOrChanged(session, removedOnly), false);
    assert.deepEqual(reviewersResetByEdit(session, removedOnly, new Set(['u-fin', 'u-open'])), []);

    // Changing d1 revision resets finished reviewer u-fin
    const changedRev = new Map([['d1', 'r1-v2'], ['d2', 'r2']]);
    assert.equal(documentsAddedOrChanged(session, changedRev), true);
    assert.deepEqual(
      reviewersResetByEdit(session, changedRev, new Set(['u-fin', 'u-open'])).map((r) => r.userId),
      ['u-fin'],
    );

    // Adding d3 resets finished reviewer u-fin
    const addedDoc = new Map([['d1', 'r1'], ['d2', 'r2'], ['d3', 'r3']]);
    assert.equal(documentsAddedOrChanged(session, addedDoc), true);
    assert.deepEqual(
      reviewersResetByEdit(session, addedDoc, new Set(['u-fin'])).map((r) => r.userId),
      ['u-fin'],
    );

    // Newer ready revision detection. The server lists revisions oldest first.
    const docSummary = {
      id: 'd1',
      number: 'A-101',
      title: 'Floor',
      revisions: [
        { id: 'r1', label: '1', fileSize: 100, pageCount: 1, processingStatus: 'ready' as const, processingError: null, createdAt: null },
        { id: 'r1-v2', label: '2', fileSize: 100, pageCount: 1, processingStatus: 'ready' as const, processingError: null, createdAt: null },
      ],
    };
    assert.equal(hasNewerReadyRevision(docSummary, 'r1'), true);
    assert.equal(hasNewerReadyRevision(docSummary, 'r1-v2'), false);
    assert.equal(latestReadyRevision(docSummary)?.id, 'r1-v2');
    // One the server is still reading is passed over.
    const reading = { ...docSummary.revisions[1]!, id: 'r3', processingStatus: 'processing' as const };
    assert.equal(latestReadyRevision({ ...docSummary, revisions: [...docSummary.revisions, reading] })?.id, 'r1-v2');
  });
});

const listed = (id: string, ready: boolean, fileName = `${id}.pdf`): DocumentSummary => ({
  id,
  number: id,
  title: null,
  revisions: [{ id: `${id}-1`, label: '1', fileName, processingStatus: ready ? 'ready' : 'processing' }],
} as unknown as DocumentSummary);

describe('a review session from ticked documents', () => {
  const connected = { offline: false, olderServer: false };

  it('can be started when one of them has a ready revision', () => {
    assert.equal(createSessionBlock([listed('A-1', false), listed('A-2', true)], connected), null);
  });

  it('says why not, the connection first', () => {
    const ready = [listed('A-1', true)];
    assert.equal(createSessionBlock(ready, { offline: true, olderServer: true }), 'offline');
    assert.equal(createSessionBlock(ready, { offline: false, olderServer: true }), 'older_server');
    assert.equal(createSessionBlock([listed('A-1', false)], connected), 'none_ready');
  });

  it('counts only ready documents against what a session holds', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => listed(`A-${i}`, true));
    assert.equal(createSessionBlock([...many(200), listed('B-1', false)], connected), null);
    assert.equal(createSessionBlock(many(201), connected), 'too_many');
  });
});

describe('how a session names a document', () => {
  const item = { documentId: 'd', revisionId: 'r1', number: 'S-101', title: 'Roof framing' } as ReviewSessionDocumentItem;
  const documents = [
    {
      id: 'd',
      number: 'S-101',
      title: 'Roof framing',
      revisions: [
        { id: 'r2', label: '2', fileName: 'roof rev 2.pdf' },
        { id: 'r1', label: '1', fileName: 'roof.pdf' },
      ],
    },
  ] as unknown as DocumentSummary[];

  it('puts the file of the revision in the session first, then its number and name', () => {
    assert.deepEqual(sessionDocumentNames(item, documents), { file: 'roof.pdf', under: ['S-101', 'Roof framing'] });
  });

  it('falls back to the name, then the number, where the file is not known', () => {
    assert.deepEqual(sessionDocumentNames(item, []), { file: 'Roof framing', under: ['S-101'] });
    assert.deepEqual(sessionDocumentNames({ ...item, title: null }, []), { file: 'S-101', under: ['S-101'] });
  });
});

test('who is chosen as a reviewer and may no longer be one is found, with why', () => {
  const member = (userId: string, role: 'reviewer' | 'viewer', state: 'active' | 'invited' = 'active') => ({ userId, role, state });
  const chosen = [
    { userId: 'ada', name: 'Ada' },
    { userId: 'ben', name: 'Ben' },
    { userId: 'cy', name: 'Cy' },
    { userId: 'di', name: 'Di' },
    { userId: 'eve', name: 'Eve', active: false },
  ];
  const members = [member('ada', 'reviewer'), member('ben', 'viewer'), member('di', 'reviewer', 'invited'), member('eve', 'reviewer')];
  assert.deepEqual(reviewersNoLongerAllowed(chosen, members), [
    { userId: 'ben', name: 'Ben', why: 'viewer' },
    { userId: 'cy', name: 'Cy', why: 'left' },
    { userId: 'di', name: 'Di', why: 'left' },
    // Still listed, but the session says they can no longer review: a disabled account.
    { userId: 'eve', name: 'Eve', why: 'left' },
  ]);
});
