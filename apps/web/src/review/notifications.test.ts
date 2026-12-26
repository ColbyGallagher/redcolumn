import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyMarkAllRead,
  applyMarkRead,
  formatUnreadBadge,
  notificationKindLabel,
} from './notifications.ts';
import type { UserNotification } from './notificationsApi.ts';

function sampleNotification(overrides: Partial<UserNotification> = {}): UserNotification {
  return {
    id: 'n-1',
    projectId: 'p-1',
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
    assert.equal(notificationKindLabel('project_admin_assigned'), 'Project admin');
    assert.equal(notificationKindLabel('future_unknown_kind' as never), 'Notification');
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
});
