import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyMarkAllRead,
  applyMarkRead,
  formatNotificationText,
  formatUnreadBadge,
  mergeNotificationPages,
  mergePolledNotifications,
  notificationAction,
  notificationKindLabel,
  peekNotificationTarget,
  requestNotificationTarget,
  resolveDocumentNotificationOpen,
  takeNotificationTarget,
} from './notifications.ts';
import { formatLaneJoinNotice } from './accessPreview.ts';
import type { DocumentSummary } from './documentsApi.ts';
import type { UserNotification } from './notificationsApi.ts';

function sampleNotification(overrides: Partial<UserNotification> = {}): UserNotification {
  return {
    id: 'n-1',
    projectId: 'p-1',
    projectName: 'Kestrel Bridge',
    scopeId: 's-1',
    laneId: 'l-1',
    kind: 'item_released',
    itemKind: 'issue',
    itemId: 'i-1',
    title: 'Issue #1 released',
    body: 'Issue #1: Verify beam clearance',
    readAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('notifications web helpers', () => {
  it('formats unread badge counts cleanly and caps at 99+', () => {
    assert.equal(formatUnreadBadge(0), null);
    assert.equal(formatUnreadBadge(-3), null);
    assert.equal(formatUnreadBadge(Number.NaN), null);
    assert.equal(formatUnreadBadge(1), '1');
    assert.equal(formatUnreadBadge(42), '42');
    assert.equal(formatUnreadBadge(99), '99');
    assert.equal(formatUnreadBadge(100), '99+');
    assert.equal(formatUnreadBadge(500), '99+');
  });

  it('returns localized labels for every notification kind', () => {
    assert.equal(notificationKindLabel('item_submitted'), 'Submitted');
    assert.equal(notificationKindLabel('item_returned'), 'Returned');
    assert.equal(notificationKindLabel('item_released'), 'Released');
    assert.equal(notificationKindLabel('checker_edited'), 'Edited by checker');
    assert.equal(notificationKindLabel('checker_deleted'), 'Removed by checker');
    assert.equal(notificationKindLabel('lane_join'), 'Side membership');
    // A project with one side has no sides to speak of.
    assert.equal(notificationKindLabel('lane_join', { singleSide: true }), 'Member joined');
    assert.equal(notificationKindLabel('lane_join', { singleSide: false }), 'Side membership');
    assert.equal(notificationKindLabel('project_admin_assigned'), 'Project admin');
    assert.equal(notificationKindLabel('document_added'), 'Documents');
    assert.equal(notificationKindLabel('revision_added'), 'New revision');
    assert.equal(notificationKindLabel('derived_revision_issued'), 'Issued revision');
    assert.equal(notificationKindLabel('sheet_match_confirmed'), 'Sheets confirmed');
    assert.equal(notificationKindLabel('scope_revision_added'), 'Included revision');
    assert.equal(notificationKindLabel('review_session_created'), 'Review session');
    assert.equal(notificationKindLabel('review_session_updated'), 'Review updated');
    assert.equal(notificationKindLabel('review_session_closed'), 'Review closed');
    assert.equal(notificationKindLabel('review_session_reopened'), 'Review reopened');
    assert.equal(notificationKindLabel('review_session_reviewer_finished'), 'Review finished');
    assert.equal(notificationKindLabel('member_joined'), 'Member joined');
    assert.equal(notificationKindLabel('member_removed'), 'Member removed');
    assert.equal(notificationKindLabel('member_role_changed'), 'Role changed');
    assert.equal(notificationKindLabel('process_updated'), 'Process');
    assert.equal(notificationKindLabel('future_unknown_kind' as never), 'Notification');
  });

  it('formats project-level notifications from structured payload facts without relying on server text', () => {
    const singleDoc = formatNotificationText(
      sampleNotification({
        kind: 'document_added',
        title: 'IGNORED SERVER TEXT',
        body: 'IGNORED BODY',
        groupCount: 1,
        payload: { actorName: 'Alex Example', documentTitle: 'Bridge Plan.pdf', count: 1 },
      }),
    );
    assert.equal(singleDoc.title, 'Alex Example added Bridge Plan.pdf');
    assert.equal(singleDoc.body, 'In Kestrel Bridge');

    const groupedDocs = formatNotificationText(
      sampleNotification({
        kind: 'document_added',
        title: 'IGNORED',
        groupCount: 12,
        payload: { actorName: 'Alex Example', count: 12 },
      }),
    );
    assert.equal(groupedDocs.title, 'Alex Example added 12 documents');
    assert.equal(groupedDocs.body, 'In Kestrel Bridge');

    const revAdded = formatNotificationText(
      sampleNotification({
        kind: 'revision_added',
        payload: { actorName: 'Alex Example', documentTitle: 'S-101', revisionLabel: 'B' },
      }),
    );
    assert.equal(revAdded.title, 'Alex Example added revision B to S-101');
    assert.equal(revAdded.body, 'In Kestrel Bridge');

    const derivedRev = formatNotificationText(
      sampleNotification({
        kind: 'derived_revision_issued',
        payload: { actorName: 'Alex Example', documentTitle: 'S-101', revisionLabel: 'C' },
      }),
    );
    assert.equal(derivedRev.title, 'Alex Example issued revision C of S-101');

    const sheetMatch = formatNotificationText(
      sampleNotification({
        kind: 'sheet_match_confirmed',
        payload: { actorName: 'Alex Example', documentTitle: 'S-101', revisionLabel: 'B' },
      }),
    );
    assert.equal(sheetMatch.title, 'Alex Example confirmed sheet matches for S-101 (rev B)');

    const scopeRev = formatNotificationText(
      sampleNotification({
        kind: 'scope_revision_added',
        payload: { actorName: 'Alex Example', documentTitle: 'S-101', revisionLabel: 'B', scopeName: 'General review' },
      }),
    );
    assert.equal(scopeRev.title, 'Alex Example included revision B of S-101 in General review');

    const sessionCreated = formatNotificationText(
      sampleNotification({
        kind: 'review_session_created',
        payload: { actorName: 'Alex Example', sessionName: '50% Check' },
      }),
    );
    assert.equal(sessionCreated.title, 'Alex Example created review session 50% Check');
    assert.equal(sessionCreated.body, 'In Kestrel Bridge');

    const sessionUpdatedDocs = formatNotificationText(
      sampleNotification({
        kind: 'review_session_updated',
        payload: { actorName: 'Alex Example', sessionName: '50% Check', changes: ['documents'] },
      }),
    );
    assert.equal(sessionUpdatedDocs.title, 'Alex Example updated documents in 50% Check');

    const sessionUpdatedMulti = formatNotificationText(
      sampleNotification({
        kind: 'review_session_updated',
        payload: { actorName: 'Alex Example', sessionName: '50% Check', changes: ['documents', 'due_date'] },
      }),
    );
    assert.equal(sessionUpdatedMulti.title, 'Alex Example updated review session 50% Check');

    const sessionClosed = formatNotificationText(
      sampleNotification({
        kind: 'review_session_closed',
        payload: { actorName: 'Alex Example', sessionName: '50% Check' },
      }),
    );
    assert.equal(sessionClosed.title, 'Alex Example closed review session 50% Check');

    const sessionReopened = formatNotificationText(
      sampleNotification({
        kind: 'review_session_reopened',
        payload: { actorName: 'Alex Example', sessionName: '50% Check' },
      }),
    );
    assert.equal(sessionReopened.title, 'Alex Example reopened review session 50% Check');

    const reviewerFinished = formatNotificationText(
      sampleNotification({
        kind: 'review_session_reviewer_finished',
        payload: { actorName: 'Sam Example', sessionName: '50% Check' },
      }),
    );
    assert.equal(reviewerFinished.title, 'Sam Example finished reviewing 50% Check');

    const memberJoined = formatNotificationText(
      sampleNotification({
        kind: 'member_joined',
        payload: { actorName: 'Sam Example', role: 'reviewer' },
      }),
    );
    assert.equal(memberJoined.title, 'Sam Example joined Kestrel Bridge');

    const memberRemoved = formatNotificationText(
      sampleNotification({
        kind: 'member_removed',
        payload: { actorName: 'Alex Example', targetName: 'Pat Example', selfRemoved: false },
      }),
    );
    assert.equal(memberRemoved.title, 'Alex Example removed Pat Example');

    const memberLeft = formatNotificationText(
      sampleNotification({
        kind: 'member_removed',
        payload: { actorName: 'Pat Example', targetName: 'Pat Example', selfRemoved: true },
      }),
    );
    assert.equal(memberLeft.title, 'Pat Example left Kestrel Bridge');

    const roleChanged = formatNotificationText(
      sampleNotification({
        kind: 'member_role_changed',
        payload: { actorName: 'Alex Example', targetUserId: 'u-sam', targetName: 'Sam Example', nextRole: 'project_admin' },
      }),
      { currentUserId: 'u-other' },
    );
    assert.equal(roleChanged.title, 'Alex Example changed Sam Example to Admin');

    const ownRoleChanged = formatNotificationText(
      sampleNotification({
        kind: 'member_role_changed',
        payload: { actorName: 'Alex Example', targetUserId: 'u-sam', targetName: 'Sam Example', nextRole: 'viewer' },
      }),
      { currentUserId: 'u-sam' },
    );
    assert.equal(ownRoleChanged.title, 'Alex Example changed your role to Viewer');

    const singleSideJoin = formatNotificationText(
      sampleNotification({
        kind: 'lane_join',
        payload: { actorName: 'Sam Example', laneName: 'Team', singleSide: true },
      }),
    );
    assert.equal(singleSideJoin.title, 'Sam Example joined the project');

    const multiSideJoin = formatNotificationText(
      sampleNotification({
        kind: 'lane_join',
        payload: { actorName: 'Sam Example', laneName: 'Reviewer side', singleSide: false },
      }),
    );
    assert.equal(multiSideJoin.title, 'Sam Example joined your side (Reviewer side)');

    assert.equal(
      formatLaneJoinNotice({ displayName: 'Sam Example', laneName: 'Team', singleSide: true }),
      'Sam Example joined the project',
    );
    assert.equal(
      formatLaneJoinNotice({ displayName: 'Sam Example', laneName: 'Client', singleSide: false }),
      'Sam Example joined your side (Client)',
    );

    const processUpdated = formatNotificationText(
      sampleNotification({
        kind: 'process_updated',
        payload: { actorName: 'Alex Example', scopeName: 'General review' },
      }),
    );
    assert.equal(processUpdated.title, 'Alex Example updated process settings');

    // Unknown future kind falls back gracefully to server title/body.
    const unknown = formatNotificationText(
      sampleNotification({
        kind: 'future_event' as never,
        title: 'Fallback title',
        body: 'Fallback body',
      }),
    );
    assert.equal(unknown.title, 'Fallback title');
    assert.equal(unknown.body, 'Fallback body');
  });

  it('resolves click navigation targets for every notification item kind', () => {
    const sessionAct = notificationAction(sampleNotification({ itemKind: 'review_session', itemId: 'rs-1' }));
    assert.deepEqual(sessionAct, {
      label: 'Open session',
      target: { kind: 'review_session', projectId: 'p-1', sessionId: 'rs-1' },
    });

    const docAct = notificationAction(
      sampleNotification({
        kind: 'document_added',
        itemKind: 'document',
        itemId: 'doc-1',
        payload: { revisionId: 'rev-1' },
      }),
    );
    assert.deepEqual(docAct, {
      label: 'Open document',
      target: { kind: 'document', projectId: 'p-1', documentId: 'doc-1', revisionId: 'rev-1' },
    });

    const groupedDocAct = notificationAction(
      sampleNotification({ kind: 'document_added', itemKind: 'project', itemId: 'p-1', groupCount: 5 }),
    );
    assert.deepEqual(groupedDocAct, {
      label: 'Open project',
      target: { kind: 'project', projectId: 'p-1' },
    });

    const membersAct = notificationAction(sampleNotification({ kind: 'member_joined', itemKind: 'members', itemId: 'u-2' }));
    assert.deepEqual(membersAct, {
      label: 'Open members',
      target: { kind: 'members', projectId: 'p-1' },
    });

    const processAct = notificationAction(sampleNotification({ kind: 'process_updated', itemKind: 'process', itemId: 's-1' }));
    assert.deepEqual(processAct, {
      label: 'Open process',
      target: { kind: 'process', projectId: 'p-1' },
    });
  });

  it('queues, peeks, and consumes pending notification targets by project', () => {
    requestNotificationTarget({ kind: 'process', projectId: 'p-9' });
    assert.equal(peekNotificationTarget('p-1'), null);
    assert.deepEqual(peekNotificationTarget('p-9'), { kind: 'process', projectId: 'p-9' });
    assert.deepEqual(takeNotificationTarget('p-9'), { kind: 'process', projectId: 'p-9' });
    assert.equal(takeNotificationTarget('p-9'), null);
  });

  it('merges paginated notification pages without duplicates', () => {
    const page1 = [sampleNotification({ id: 'n-1' }), sampleNotification({ id: 'n-2' })];
    const page2 = [sampleNotification({ id: 'n-2' }), sampleNotification({ id: 'n-3' })];
    const merged = mergeNotificationPages(page1, page2);
    assert.deepEqual(
      merged.map((n) => n.id),
      ['n-1', 'n-2', 'n-3'],
    );
  });

  it('updates local notification state when marking one or all read', () => {
    const items = [
      sampleNotification({ id: 'n-1', readAt: null }),
      sampleNotification({ id: 'n-2', readAt: null }),
      sampleNotification({ id: 'n-3', readAt: '2026-01-01T01:00:00.000Z' }),
    ];

    const afterOne = applyMarkRead(items, 2, 'n-1', '2026-01-02T00:00:00.000Z');
    assert.equal(afterOne.unreadCount, 1);
    assert.equal(afterOne.notifications[0]?.readAt, '2026-01-02T00:00:00.000Z');
    assert.equal(afterOne.notifications[1]?.readAt, null);

    // Re-marking an already-read item does not decrement unreadCount again.
    const afterRepeat = applyMarkRead(afterOne.notifications, afterOne.unreadCount, 'n-1', '2026-01-03T00:00:00.000Z');
    assert.equal(afterRepeat.unreadCount, 1);
    assert.equal(afterRepeat.notifications[0]?.readAt, '2026-01-02T00:00:00.000Z');

    const afterAll = applyMarkAllRead(afterOne.notifications, '2026-01-04T00:00:00.000Z');
    assert.equal(afterAll.unreadCount, 0);
    assert.ok(afterAll.notifications.every((n) => n.readAt !== null));
  });

  it('merges background polls without discarding older loaded pages and reports changed items', () => {
    const prev = {
      notifications: [
        sampleNotification({ id: 'n-2', groupCount: 2, updatedAt: '2026-01-02T00:00:00.000Z' }),
        sampleNotification({ id: 'n-1', groupCount: 1, updatedAt: '2026-01-01T00:00:00.000Z' }),
        // Page 2 item already loaded via "Show more"
        sampleNotification({ id: 'n-0', groupCount: 1, updatedAt: '2025-12-31T00:00:00.000Z' }),
      ],
      unreadCount: 1,
      hasMore: true,
      nextCursor: 'cursor-page-2',
    };
    const incoming = {
      notifications: [
        sampleNotification({ id: 'n-3', groupCount: 1, updatedAt: '2026-01-03T00:00:00.000Z' }),
        sampleNotification({ id: 'n-2', groupCount: 4, updatedAt: '2026-01-02T01:00:00.000Z' }),
      ],
      unreadCount: 2,
      hasMore: true,
      nextCursor: 'cursor-page-1',
    };
    const { next, changed } = mergePolledNotifications(prev, incoming);
    assert.deepEqual(
      next.notifications.map((n) => n.id),
      ['n-3', 'n-2', 'n-1', 'n-0'],
    );
    assert.equal(next.notifications[1]?.groupCount, 4);
    assert.equal(next.unreadCount, 2);
    assert.equal(next.hasMore, true);
    assert.equal(next.nextCursor, 'cursor-page-2');
    assert.deepEqual(
      changed.map((n) => n.id),
      ['n-3', 'n-2'],
    );
  });

  it('resolves document notification open states (ready, preparing, failed, missing)', () => {
    const docs: DocumentSummary[] = [
      {
        id: 'd-ready',
        number: 'S-1',
        title: 'Ready',
        revisions: [{ id: 'r-1', label: 'A', fileSize: 100, pageCount: 1, processingStatus: 'ready', processingError: null, createdAt: null }],
      },
      {
        id: 'd-prep',
        number: 'S-2',
        title: 'Preparing',
        revisions: [{ id: 'r-2', label: 'A', fileSize: 100, pageCount: 0, processingStatus: 'pending', processingError: null, createdAt: null }],
      },
      {
        id: 'd-fail',
        number: 'S-3',
        title: 'Failed',
        revisions: [{ id: 'r-3', label: 'A', fileSize: 100, pageCount: 0, processingStatus: 'failed', processingError: 'bad pdf', createdAt: null }],
      },
    ];
    assert.deepEqual(resolveDocumentNotificationOpen(docs, 'd-ready', 'r-1'), { status: 'ready', revisionId: 'r-1' });
    const prep = resolveDocumentNotificationOpen(docs, 'd-prep', 'r-2');
    assert.equal(prep.status, 'preparing');
    assert.ok(prep.message.includes('still being prepared'));
    const fail = resolveDocumentNotificationOpen(docs, 'd-fail', 'r-3');
    assert.equal(fail.status, 'failed');
    assert.ok(fail.message.includes('could not be prepared'));
    const missing = resolveDocumentNotificationOpen(docs, 'd-gone');
    assert.equal(missing.status, 'missing');
    assert.ok(missing.message.includes('no longer available'));
  });
});
