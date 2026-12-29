import { msg } from '@nb/i18n';
import type { UserNotification, UserNotificationKind } from './notificationsApi.ts';

/** Formats the unread badge label, returning `null` when there are no unread notifications. */
export function formatUnreadBadge(unreadCount: number): string | null {
  if (!Number.isFinite(unreadCount) || unreadCount <= 0) return null;
  const whole = Math.floor(unreadCount);
  if (whole <= 0) return null;
  return whole > 99 ? '99+' : String(whole);
}

/** Human-readable category label for a notification kind. */
export function notificationKindLabel(kind: UserNotificationKind | (string & {})): string {
  switch (kind) {
    case 'item_submitted':
      return msg('Submitted');
    case 'item_returned':
      return msg('Returned');
    case 'item_released':
      return msg('Released');
    case 'checker_edited':
      return msg('Edited by checker');
    case 'checker_deleted':
      return msg('Removed by checker');
    case 'lane_join':
      return msg('Side membership');
    case 'project_admin_assigned':
      return msg('Project admin');
    default:
      return msg('Notification');
  }
}

/** Optimistically marks one notification read in local state and updates `unreadCount`. */
export function applyMarkRead(
  items: readonly UserNotification[],
  unreadCount: number,
  id: string,
  nowIso: string = new Date().toISOString(),
): { notifications: UserNotification[]; unreadCount: number } {
  let decremented = false;
  const notifications = items.map((item) => {
    if (item.id !== id) return item;
    if (item.readAt === null) decremented = true;
    return item.readAt === null ? { ...item, readAt: nowIso } : item;
  });
  return {
    notifications,
    unreadCount: decremented ? Math.max(0, unreadCount - 1) : unreadCount,
  };
}

/** Optimistically marks all notifications read in local state. */
export function applyMarkAllRead(
  items: readonly UserNotification[],
  nowIso: string = new Date().toISOString(),
): { notifications: UserNotification[]; unreadCount: number } {
  return {
    notifications: items.map((item) => (item.readAt === null ? { ...item, readAt: nowIso } : item)),
    unreadCount: 0,
  };
}
